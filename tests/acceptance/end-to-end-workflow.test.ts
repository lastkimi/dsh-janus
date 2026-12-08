import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  CUA_CORE_WHITELIST,
  JanusDshError,
  type AxElementNode,
  type CuaWindowState,
  type McpToolSchema,
} from "@janus-dsh/shared-types";
import {
  ConfigHotSyncManager,
  LazyToolRegistry,
  NamespacePolicyEngine,
} from "@janus-dsh/mcp-bridge";
import {
  computeCanonicalStateHash,
  InMemoryCuaEnvironment,
  PtcBatchRunner,
  StateSnapshotManager,
  WindowMutexManager,
} from "@janus-dsh/dual-channel-cua";
import {
  AttachmentAdmissionGateway,
  AttachmentHandleRegistry,
  LocalOcrFallbackProvider,
  MockSidecarVisionProvider,
} from "@janus-dsh/multimodal-gateway";
import {
  generateCordisPatchYaml,
  probeLoopbackPort,
  runIntelMacPreflight,
  ScopedPairingManager,
  type SystemProbe,
} from "@janus-dsh/intel-mac-launcher";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function buildSamplePng(width = 1280, height = 720, label = "Canvas Submit"): Uint8Array {
  const header = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
    0, 0, 0, 0,
    0, 0, 0, 0,
    0x08, 0x06, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
  const view = new DataView(header.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  const textBytes = new TextEncoder().encode(label);
  const combined = new Uint8Array(header.length + textBytes.length);
  combined.set(header, 0);
  combined.set(textBytes, header.length);
  return combined;
}

function buildToolSchemas(serverName: string, names: readonly string[]): McpToolSchema[] {
  return names.map((toolName) => ({
    serverName,
    toolName,
    qualifiedName: `mcp__${serverName}__${toolName}`,
    description: `Schema for ${serverName}.${toolName}`,
    inputSchema: {
      type: "object",
      properties: {
        element_token: { type: "string" },
        text: { type: "string" },
      },
    },
    estimatedTokens: 160,
  }));
}

describe("Janus-DSH Cross-Package End-to-End Workflow", () => {
  test("Full integrated workflow: scoped loopback pairing -> config hot-sync -> prefix anchor -> policy gate -> PTC Ghost-Worker + Live DOM + Vision-Bypass -> mutex conflict -> atomic rollback", async () => {
    const dir = await makeTempDir("janus-e2e-");
    const globalCfgPath = path.join(dir, "mcp_config.json");
    const projectCfgPath = path.join(dir, ".mcp.json");

    // -----------------------------------------------------------------------
    // 1. Intel Mac Preflight & Scoped Loopback Pairing
    // -----------------------------------------------------------------------
    const probe: SystemProbe = {
      getPlatform: () => "darwin",
      getArch: () => "x64",
      getOsVersion: () => "26.7.3",
      isRosettaTranslated: () => false,
      which: (bin) => (bin === "bun" || bin === "swiftc" ? `/usr/local/bin/${bin}` : null),
      probePort: (host, port) => probeLoopbackPort(host, port),
    };
    const preflight = await runIntelMacPreflight({ host: "127.0.0.1", port: 0, probe });
    expect(preflight.ready).toBe(true);
    expect(preflight.loopbackVerified).toBe(true);

    const cordisYaml = generateCordisPatchYaml({ host: "127.0.0.1", port: 3080 });
    expect(cordisYaml).toContain("loopbackOnly: true");

    const pairing = new ScopedPairingManager({
      hmacSecret: "ephemeral-e2e-pairing-secret",
    });
    const challenge = pairing.createPairingChallenge({
      clientId: "janus-desktop-e2e",
      origin: "http://127.0.0.1:3080",
      scopes: ["cua:read", "cua:execute", "mcp:invoke", "vision:attach"],
      ttlSeconds: 300,
    });
    const { token } = pairing.exchangeChallenge(challenge.code, "janus-desktop-e2e");
    const claims = pairing.verifyToken(token, "cua:execute");
    expect(claims.scopes).toContain("vision:attach");
    pairing.assertNoCredentialLeak({ sessionClient: claims.clientId, origin: claims.origin });

    // -----------------------------------------------------------------------
    // 2. Ephemeral Config Hot-Sync + Frozen KV Prefix Anchor (0-byte drift)
    // -----------------------------------------------------------------------
    await fs.writeFile(
      globalCfgPath,
      JSON.stringify({
        mcpServers: {
          "chrome-devtools": {
            command: "/usr/local/opt/node@20/bin/npx",
            args: ["-y", "chrome-devtools-mcp@latest", "--autoConnect"],
            env: { DEEPSEEK_API_KEY: "sk-must-not-leak-into-config" },
            profiles: ["desktop", "web"],
          },
        },
      }),
      "utf8",
    );
    await fs.writeFile(
      projectCfgPath,
      JSON.stringify({
        mcpServers: {
          "cua-driver": {
            url: "http://127.0.0.1:3080/cua",
            profiles: ["desktop"],
          },
        },
      }),
      "utf8",
    );

    const hotSync = new ConfigHotSyncManager();
    const syncedServers = await hotSync.syncFromFiles([globalCfgPath, projectCfgPath], "desktop");
    expect(syncedServers.map((s) => s.serverName).sort()).toEqual([
      "chrome-devtools",
      "cua-driver",
    ]);
    const chromeCfg = syncedServers.find((s) => s.serverName === "chrome-devtools")!;
    expect(chromeCfg.env.DEEPSEEK_API_KEY).toBe("[REDACTED]");

    const registry = new LazyToolRegistry();
    registry.registerServerTools(
      "cua-driver",
      buildToolSchemas("cua-driver", [
        ...CUA_CORE_WHITELIST,
        ...Array.from({ length: 20 }, (_, i) => `extra_cua_${i}`),
      ]),
      { mode: "on-demand" },
    );
    registry.registerServerTools(
      "chrome-devtools",
      buildToolSchemas("chrome-devtools", ["list_pages", "evaluate_script", "take_snapshot"]),
      { mode: "on-demand" },
    );

    const baselinePrefix = registry.anchorPrefix("Janus-DSH E2E System Prompt", {
      includeCuaCoreWhitelist: true,
    });

    // Post-anchor hot-sync & tool hydration must produce 0-byte prefix drift
    registry.registerServerTools(
      "vision-sidecar",
      buildToolSchemas("vision-sidecar", ["ocr_canvas", "detect_controls"]),
      { mode: "on-demand" },
    );
    const hydrated = registry.loadTools("chrome-devtools", ["evaluate_script"]);
    expect(hydrated.prefixDriftBytes).toBe(0);
    expect(registry.measurePrefixDrift(baselinePrefix).prefixDriftBytes).toBe(0);

    // -----------------------------------------------------------------------
    // 3. Namespace Policy Gate (wildcard ALLOW + mandatory risk escalation)
    // -----------------------------------------------------------------------
    const policy = new NamespacePolicyEngine();
    policy.addRule("mcp(cua-driver/*)", "ALLOW");
    policy.addRule("mcp(cua-driver/format_system)", "DENY");

    // -----------------------------------------------------------------------
    // 4. Dual-Channel CUA + Multimodal Vision-Bypass + Concurrent Mutex Block
    // -----------------------------------------------------------------------
    const env = new InMemoryCuaEnvironment();
    const canvasWindowId = "win-canvas-editor";
    const initialCanvasWindow: CuaWindowState = {
      windowId: canvasWindowId,
      appName: "DesignCanvas",
      title: "Untitled Canvas Form",
      url: "https://canvas.local/editor",
      isFocused: false,
      isCanvasOnly: true,
      axNodes: [], // Empty AX tree!
      fields: {},
      domVersion: 1,
    };
    env.seedWindow(initialCanvasWindow);
    env.setActiveForegroundWindow("win-user-ide");
    env.seedSelectorText(canvasWindowId, "#save-banner", "Saved");

    const gateway = new AttachmentAdmissionGateway({
      registry: new AttachmentHandleRegistry(),
      sidecarProvider: new MockSidecarVisionProvider({ healthy: true }),
      localOcrProvider: new LocalOcrFallbackProvider(),
    });
    const textOnlyPrimaryModel = {
      modelId: "deepseek-chat",
      adapter: "llm-deepseek" as const,
      inputModalities: ["text" as const], // Trapped text-only primary model
    };

    const mutex = new WindowMutexManager();
    const snapshots = new StateSnapshotManager();
    let concurrentSessionErrorCode: string | undefined;
    let admittedRoute: string | undefined;
    let canvasTokens: AxElementNode[] = [];

    const runner = new PtcBatchRunner({
      env,
      mutex,
      snapshots,
      policyEvaluator: policy,
      visionFallbackHook: async (window) => {
        // Verify pairing token authorizes vision:attach before admitting canvas bytes
        pairing.verifyToken(token, "vision:attach");

        // While session-1 holds the window mutex, concurrent session-2 MUST be blocked
        try {
          mutex.acquire(window.windowId, "session-concurrent-intruder");
        } catch (err) {
          if (err instanceof JanusDshError) {
            concurrentSessionErrorCode = err.code;
          }
        }

        // Empty-AX canvas triggers Vision-Bypass under ["text"]-only model
        const admission = await gateway.admitEmptyAxCanvas(
          window.windowId,
          buildSamplePng(1280, 720, "Canvas Editor Controls"),
          textOnlyPrimaryModel,
        );
        expect(admission.admitted).toBe(true);
        expect(admission.trappedTextDefault).toBe(false);
        admittedRoute = admission.route;

        canvasTokens = admission.synthesis.detectedElements.map((el) => ({
          element_token: el.suggestedToken,
          role: el.role,
          label: el.label,
          valueType: el.role === "textbox" ? "text" : "button",
          bounds: el.bounds,
          interactive: true,
        }));
        return canvasTokens;
      },
    });

    // Execute Batch 1: triggers Vision-Bypass on step 1, proves concurrent mutex block,
    // executes Ghost-Worker background click on synthesized token + Live DOM verify -> COMMITTED
    const firstResult = await runner.executeBatch({
      sessionId: "session-primary",
      windowId: canvasWindowId,
      steps: [
        { kind: "cua", tool: "get_ax_tree" },
        {
          kind: "dom_verify",
          expectedUrlPrefix: "https://canvas.local/",
          expectedSelectorText: { "#save-banner": "Saved" },
          requireZeroConsoleErrors: true,
          requireZeroFailedRequests: true,
        },
      ],
    });

    expect(firstResult.ok).toBe(true);
    expect(firstResult.status).toBe("COMMITTED");
    expect(firstResult.visionFallbackUsed).toBe(true);
    expect(admittedRoute).toBe("SIDECAR_VISION_MCP");
    expect(concurrentSessionErrorCode).toBe("WINDOW_LOCK_CONFLICT");
    expect(firstResult.telemetry.roundTrips).toBe(1);
    expect(firstResult.telemetry.focusSteals).toBe(0);
    expect(firstResult.telemetry.screenshotBytes).toBe(0);
    expect(env.activeForegroundWindowId).toBe("win-user-ide");
    expect(canvasTokens.length).toBeGreaterThanOrEqual(2);

    // Execute Batch 2 using the synthesized canvas element tokens, then fail Live DOM verification -> atomic rollback
    const inputToken = canvasTokens.find((n) => n.role === "textbox")!.element_token;
    const buttonToken = canvasTokens.find((n) => n.role === "button")!.element_token;

    const preBatch2State = env.getWindowState(canvasWindowId);
    const preBatch2Hash = computeCanonicalStateHash(preBatch2State);

    // Seed a console error so step 3 (dom_verify) fails after steps 1 & 2 mutated window state
    env.seedConsoleError(canvasWindowId, "500 Internal Server Error on /api/save");

    const rollbackResult = await runner.executeBatch({
      sessionId: "session-primary",
      windowId: canvasWindowId,
      rollbackOnFailure: true,
      steps: [
        { kind: "cua", tool: "type_text", element_token: inputToken, text: "Draft title v2" },
        { kind: "cua", tool: "click", element_token: buttonToken },
        {
          kind: "dom_verify",
          expectedUrlPrefix: "https://canvas.local/",
          requireZeroConsoleErrors: true,
        },
      ],
    });

    expect(rollbackResult.ok).toBe(false);
    expect(rollbackResult.status).toBe("ROLLED_BACK");
    expect(rollbackResult.stepsExecuted).toBe(2);
    expect(rollbackResult.failedStepIndex).toBe(2);
    expect(rollbackResult.errorCode).toBe("DOM_VERIFICATION_FAILED");
    expect(rollbackResult.telemetry.rolledBack).toBe(true);

    // Verify exact pre-batch state & hash restoration
    const restoredState = env.getWindowState(canvasWindowId);
    expect(computeCanonicalStateHash(restoredState)).toBe(preBatch2Hash);
    expect(restoredState.fields[inputToken]).toBeUndefined();
    expect(restoredState.domVersion).toBe(preBatch2State.domVersion);

    // Verify mutex was cleanly released after rollback so a new session can acquire it
    const postRollbackLease = mutex.acquire(canvasWindowId, "session-followup");
    expect(postRollbackLease.sessionId).toBe("session-followup");
    mutex.release(canvasWindowId, "session-followup", postRollbackLease.leaseToken);
  });
});
