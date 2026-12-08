import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  CUA_CORE_WHITELIST,
  DEFAULT_DSH_PORT,
  DEFAULT_LOOPBACK_HOST,
  JanusDshError,
  MAX_LAZY_STUB_CHARS,
  type CuaWindowState,
  type McpToolSchema,
} from "@janus-dsh/shared-types";
import {
  ConfigHotSyncManager,
  LazyToolRegistry,
  NamespacePolicyEngine,
} from "@janus-dsh/mcp-bridge";
import {
  GhostWorkerChannel,
  InMemoryCuaEnvironment,
  LiveDomVerifyChannel,
  PtcBatchRunner,
} from "@janus-dsh/dual-channel-cua";
import {
  AttachmentAdmissionGateway,
  AttachmentHandleRegistry,
  LocalOcrFallbackProvider,
  MockSidecarVisionProvider,
} from "@janus-dsh/multimodal-gateway";
import {
  createZeroSpawnSystemProbe,
  generateCordisPatchYaml,
  generateMacAppInfoPlist,
  getSigningChecklist,
  probeLoopbackPort,
  runIntelMacPreflight,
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

function buildSamplePng(width = 800, height = 600, text = "Submit Order"): Uint8Array {
  const header = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, // IHDR length
    0x49, 0x48, 0x44, 0x52, // IHDR
    0, 0, 0, 0, // width placeholder
    0, 0, 0, 0, // height placeholder
    0x08, 0x06, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ]);
  const view = new DataView(header.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  const textBytes = new TextEncoder().encode(text);
  const combined = new Uint8Array(header.length + textBytes.length);
  combined.set(header, 0);
  combined.set(textBytes, header.length);
  return combined;
}

function buildSamplePdf(bodyText = "Invoice #2026-001 Total $49.00"): Uint8Array {
  return new TextEncoder().encode(`%PDF-1.7\n1 0 obj\n(${bodyText})\nendobj\n%%EOF\n`);
}

function buildToolSchemas(serverName: string, names: readonly string[], tokensEach = 180): McpToolSchema[] {
  return names.map((toolName) => ({
    serverName,
    toolName,
    qualifiedName: `mcp__${serverName}__${toolName}`,
    description: `Detailed tool description for ${serverName}.${toolName} with extended parameter guidance.`,
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: `Target parameter for ${toolName}` },
        options: {
          type: "object",
          properties: {
            timeoutMs: { type: "number" },
            verify: { type: "boolean" },
          },
        },
      },
      required: ["target"],
    },
    estimatedTokens: tokensEach,
  }));
}

function makeSeedWindow(windowId = "win-app-1"): CuaWindowState {
  return {
    windowId,
    appName: "Chromium",
    title: "Checkout Dashboard",
    url: "https://app.local/dashboard",
    isFocused: false,
    isCanvasOnly: false,
    axNodes: [
      {
        element_token: "ax_btn_continue",
        role: "button",
        label: "Continue",
        valueType: "button",
        bounds: { x: 40, y: 120, width: 120, height: 36 },
        interactive: true,
      },
      {
        element_token: "ax_input_note",
        role: "textbox",
        label: "Order Note",
        value: "",
        valueType: "text",
        bounds: { x: 40, y: 60, width: 240, height: 32 },
        interactive: true,
      },
    ],
    fields: {},
    domVersion: 1,
  };
}

describe("Janus-DSH Black-Box Acceptance Suite", () => {
  test("R1/R2 ConfigHotSync: merges ephemeral mcp_config.json + .mcp.json (last-wins), skips ENOENT, filters profiles & disabled servers", async () => {
    const dir = await makeTempDir("janus-accept-cfg-");
    const globalCfgPath = path.join(dir, "mcp_config.json");
    const projectCfgPath = path.join(dir, ".mcp.json");
    const missingOptionalPath = path.join(dir, "optional.missing.json");

    await fs.writeFile(
      globalCfgPath,
      JSON.stringify({
        mcpServers: {
          "chrome-devtools": {
            command: "/usr/local/opt/node@20/bin/npx",
            args: ["-y", "chrome-devtools-mcp@latest", "--autoConnect"],
            profiles: ["web", "desktop"],
          },
          "legacy-disabled": {
            command: "/usr/bin/true",
            disabled: true,
          },
          "acp-only": {
            url: "http://127.0.0.1:9090/mcp",
            profiles: ["acp"],
          },
        },
      }),
      "utf8",
    );

    await fs.writeFile(
      projectCfgPath,
      JSON.stringify({
        mcpServers: {
          "chrome-devtools": {
            command: "/usr/local/opt/node@20/bin/npx",
            args: ["-y", "chrome-devtools-mcp@2.0.0", "--headless"],
            profiles: ["web"],
          },
          "vision-sidecar": {
            url: "http://127.0.0.1:4100/sse",
            transport: "sse",
          },
        },
      }),
      "utf8",
    );

    const manager = new ConfigHotSyncManager();
    const activeWeb = await manager.syncFromFiles(
      [globalCfgPath, missingOptionalPath, projectCfgPath],
      "web",
    );

    // Last-wins override on chrome-devtools, disabled server excluded, acp-only excluded on "web"
    const names = activeWeb.map((s) => s.serverName).sort();
    expect(names).toEqual(["chrome-devtools", "vision-sidecar"]);

    const chrome = activeWeb.find((s) => s.serverName === "chrome-devtools")!;
    expect(chrome.transport).toBe("stdio");
    expect(chrome.args).toEqual(["-y", "chrome-devtools-mcp@2.0.0", "--headless"]);
    expect(chrome.profiles).toEqual(["web"]);

    const sidecar = activeWeb.find((s) => s.serverName === "vision-sidecar")!;
    expect(sidecar.transport).toBe("sse");
    expect(sidecar.profiles).toEqual(["web", "desktop", "acp"]); // default profiles

    const acpServers = manager.getServersForProfile("acp").map((s) => s.serverName).sort();
    expect(acpServers).toEqual(["acp-only", "vision-sidecar"]);

    // Second sync with updated file produces diff audit entries
    await fs.writeFile(
      projectCfgPath,
      JSON.stringify({
        mcpServers: {
          "vision-sidecar": {
            url: "http://127.0.0.1:4100/sse",
            transport: "sse",
            profiles: ["desktop"],
          },
        },
      }),
      "utf8",
    );
    await manager.syncFromFiles([globalCfgPath, projectCfgPath], "desktop");
    const audit = manager.getAuditLog();
    expect(audit.some((e) => e.serverName === "chrome-devtools" && e.action === "updated")).toBe(true);
    expect(audit.some((e) => e.serverName === "vision-sidecar" && e.action === "updated")).toBe(true);
  });

  test("R1/R2 LazyToolRegistry: enforces <=160 char stubs, 11-tool CUA core pruning (>=60% token drop), and 0-byte KV prefix drift", () => {
    const legacyCuaTools = [
      ...CUA_CORE_WHITELIST,
      ...Array.from({ length: 24 }, (_, idx) => `extended_cua_action_${idx + 1}`),
    ];
    const cuaSchemas = buildToolSchemas("cua-driver", legacyCuaTools, 200);
    const chromeSchemas = buildToolSchemas("chrome-devtools", [
      "list_pages",
      "navigate_page",
      "evaluate_script",
      "list_console_messages",
      "list_network_requests",
      "take_snapshot",
    ], 180);

    // Eager baseline
    const eagerRegistry = new LazyToolRegistry();
    eagerRegistry.registerServerTools("cua-driver", cuaSchemas, { mode: "eager" });
    eagerRegistry.registerServerTools("chrome-devtools", chromeSchemas, { mode: "eager" });
    const eagerSnapshot = eagerRegistry.anchorPrefix("System Prompt");

    // On-demand Janus registry
    const lazyRegistry = new LazyToolRegistry();
    expect(() =>
      lazyRegistry.registerServerTools("bad-stub", chromeSchemas, {
        mode: "on-demand",
        stubDescription: "x".repeat(MAX_LAZY_STUB_CHARS + 1),
      }),
    ).toThrowError(JanusDshError);

    const cuaStub = lazyRegistry.registerServerTools("cua-driver", cuaSchemas, {
      mode: "on-demand",
    });
    const chromeStub = lazyRegistry.registerServerTools("chrome-devtools", chromeSchemas, {
      mode: "on-demand",
    });

    expect(cuaStub.description.length).toBeLessThanOrEqual(MAX_LAZY_STUB_CHARS);
    expect(chromeStub.description.length).toBeLessThanOrEqual(MAX_LAZY_STUB_CHARS);

    const frozenBaseline = lazyRegistry.anchorPrefix("System Prompt", {
      includeCuaCoreWhitelist: true,
    });

    // 11 core tools + 2 load_tools stubs in staticTools
    const schemaItems = frozenBaseline.staticTools.filter(
      (item): item is McpToolSchema => "toolName" in item,
    );
    const stubItems = frozenBaseline.staticTools.filter(
      (item) => "stubName" in item,
    );
    expect(schemaItems.map((t) => t.toolName)).toEqual([...CUA_CORE_WHITELIST]);
    expect(stubItems.map((s) => s.stubName).sort()).toEqual([
      "mcp__chrome-devtools__load_tools",
      "mcp__cua-driver__load_tools",
    ]);

    // >= 60% byte/token reduction on initial static prefix vs eager
    const reductionRatio = 1 - frozenBaseline.byteLength / eagerSnapshot.byteLength;
    expect(reductionRatio).toBeGreaterThanOrEqual(0.6);

    // Post-anchor dynamic hot-sync + hydration MUST NOT drift frozen prefix
    lazyRegistry.registerServerTools(
      "hot-synced-server",
      buildToolSchemas("hot-synced-server", ["ping", "status"], 150),
      { mode: "on-demand" },
    );

    const loaded = lazyRegistry.loadTools("chrome-devtools", ["navigate_page", "evaluate_script"]);
    expect(loaded.stubName).toBe("mcp__chrome-devtools__load_tools");
    expect(loaded.hydratedTools.map((t) => t.toolName)).toEqual([
      "navigate_page",
      "evaluate_script",
    ]);
    expect(loaded.prefixDriftBytes).toBe(0);
    expect(loaded.turnDeltaTokens).toBe(360);

    const hotLoaded = lazyRegistry.loadTools("hot-synced-server");
    expect(hotLoaded.hydratedTools).toHaveLength(2);
    expect(hotLoaded.prefixDriftBytes).toBe(0);

    const drift = lazyRegistry.measurePrefixDrift(frozenBaseline);
    expect(drift.prefixDriftBytes).toBe(0);
    expect(drift.sha256Changed).toBe(false);
    expect(drift.currentSha256).toBe(frozenBaseline.sha256);
  });

  test("R1/R2 Dual-Channel CUA: Ghost-Worker zero focus-steal & zero screenshot bytes, plus Live DOM verify pass & fail", async () => {
    const env = new InMemoryCuaEnvironment();
    env.seedWindow(makeSeedWindow("win-bg"));
    env.setActiveForegroundWindow("win-user-editor");
    env.seedSelectorText("win-bg", "#status", "Ready");

    const ghost = new GhostWorkerChannel(env);
    const step1 = ghost.executeStep("win-bg", {
      kind: "cua",
      tool: "type_text",
      element_token: "ax_input_note",
      text: "Priority shipping",
    });
    expect(step1.deliveryMode).toBe("background");
    expect(step1.focusStolen).toBe(false);
    expect(step1.screenshotBytes).toBe(0);
    expect(env.activeForegroundWindowId).toBe("win-user-editor");

    const domVerify = new LiveDomVerifyChannel(env);
    const passCheck = domVerify.verify("win-bg", {
      kind: "dom_verify",
      expectedUrlPrefix: "https://app.local/",
      expectedSelectorText: { "#status": "Ready" },
      requireZeroConsoleErrors: true,
      requireZeroFailedRequests: true,
    });
    expect(passCheck.passed).toBe(true);
    expect(passCheck.matchedAssertions).toBe(4);

    // Trigger DOM failures (console error + failed request + text mismatch)
    env.seedConsoleError("win-bg", "Uncaught TypeError: null");
    env.seedFailedRequest("win-bg", 1);
    const failCheck = domVerify.verify("win-bg", {
      kind: "dom_verify",
      expectedSelectorText: { "#status": "Confirmed" },
      requireZeroConsoleErrors: true,
      requireZeroFailedRequests: true,
    });
    expect(failCheck.passed).toBe(false);
    expect(failCheck.consoleErrors).toEqual(["Uncaught TypeError: null"]);
    expect(failCheck.failedRequests).toBe(1);

    // Full PTC batch commits in 1 round-trip with 0 focus steals & 0 screenshot bytes
    const policy = new NamespacePolicyEngine();
    policy.addRule("mcp(cua-driver/*)", "ALLOW");
    const runner = new PtcBatchRunner({
      env,
      policyEvaluator: policy,
    });
    env.seedWindow(makeSeedWindow("win-ptc"));
    env.setActiveForegroundWindow("win-user-editor");
    env.seedSelectorText("win-ptc", "#order-state", "Submitted");

    const batchResult = await runner.executeBatch({
      sessionId: "sess-1",
      windowId: "win-ptc",
      steps: [
        { kind: "cua", tool: "type_text", element_token: "ax_input_note", text: "Clean run" },
        { kind: "cua", tool: "click", element_token: "ax_btn_continue" },
        {
          kind: "dom_verify",
          expectedUrlPrefix: "https://app.local/",
          expectedSelectorText: { "#order-state": "Submitted" },
          requireZeroConsoleErrors: true,
          requireZeroFailedRequests: true,
        },
      ],
    });
    expect(batchResult.ok).toBe(true);
    expect(batchResult.status).toBe("COMMITTED");
    expect(batchResult.telemetry.roundTrips).toBe(1);
    expect(batchResult.telemetry.focusSteals).toBe(0);
    expect(batchResult.telemetry.screenshotBytes).toBe(0);
    expect(env.activeForegroundWindowId).toBe("win-user-editor");
  });

  test("R1/R2 Multimodal Vision-Bypass: eliminates MODEL_DOES_NOT_SUPPORT_IMAGES across PDF & image modalities and fallback tiers", async () => {
    const sidecar = new MockSidecarVisionProvider({ healthy: true });
    const gateway = new AttachmentAdmissionGateway({
      registry: new AttachmentHandleRegistry(),
      sidecarProvider: sidecar,
      localOcrProvider: new LocalOcrFallbackProvider(),
    });

    const pngBytes = buildSamplePng(1024, 768, "Confirm Checkout");
    const pdfBytes = buildSamplePdf("Quarterly Report Q4");

    // 1) Trapped text-only DeepSeek model + healthy sidecar -> SIDECAR_VISION_MCP
    const textOnlyModel = {
      modelId: "deepseek-chat",
      adapter: "llm-deepseek" as const,
      inputModalities: ["text" as const],
    };
    const imgViaSidecar = await gateway.admit(
      {
        filename: "checkout.png",
        mimeType: "image/png",
        bytes: pngBytes,
        source: "user_upload",
      },
      textOnlyModel,
    );
    expect(imgViaSidecar.admitted).toBe(true);
    expect(imgViaSidecar.route).toBe("SIDECAR_VISION_MCP");
    expect(imgViaSidecar.trappedTextDefault).toBe(false);
    expect(imgViaSidecar.injectedTextPromptBlock).toContain(imgViaSidecar.handle.handleId);

    // 2) Empty inputModalities ([]) defaults to text-trapped and falls back cleanly when sidecar offline -> LOCAL_OCR_FALLBACK
    sidecar.setHealthy(false);
    const pdfViaLocalOcr = await gateway.admit(
      {
        filename: "report.pdf",
        mimeType: "application/pdf",
        bytes: pdfBytes,
        source: "user_upload",
      },
      {
        modelId: "pi-ai-default",
        adapter: "llm-pi-ai",
        inputModalities: [],
      },
    );
    expect(pdfViaLocalOcr.admitted).toBe(true);
    expect(pdfViaLocalOcr.route).toBe("LOCAL_OCR_FALLBACK");
    expect(pdfViaLocalOcr.trappedTextDefault).toBe(true);
    expect(pdfViaLocalOcr.synthesis.extractedText.join(" ")).toContain("Quarterly Report Q4");

    // 3) Image-capable model gets PASS_THROUGH_NATIVE_VISION for image, but SIDECAR/OCR for PDF when "pdf" is missing
    const imageOnlyNative = {
      modelId: "vision-preview",
      adapter: "custom" as const,
      inputModalities: ["text" as const, "image" as const],
    };
    const nativeImg = await gateway.admit(
      {
        filename: "native.png",
        mimeType: "image/png",
        bytes: pngBytes,
        source: "browser_capture",
      },
      imageOnlyNative,
    );
    expect(nativeImg.route).toBe("PASS_THROUGH_NATIVE_VISION");
    expect(nativeImg.trappedTextDefault).toBe(false);

    sidecar.setHealthy(true);
    const pdfNeedsSidecar = await gateway.admit(
      {
        filename: "needs-pdf-route.pdf",
        mimeType: "application/pdf",
        bytes: pdfBytes,
        source: "user_upload",
      },
      imageOnlyNative,
    );
    expect(pdfNeedsSidecar.route).toBe("SIDECAR_VISION_MCP");
  });

  test("R2 Intel Mac Launcher: zero-spawn darwin-x64 preflight + loopback port probe + cordis.patch.yml & Info.plist generation", async () => {
    // 1) Zero-spawn default probe runs cleanly without spawning any child processes
    const defaultProbe = createZeroSpawnSystemProbe();
    expect(defaultProbe.getPlatform().length).toBeGreaterThan(0);

    // 2) Ephemeral loopback probe works via real net.createServer
    const portResult = await probeLoopbackPort("localhost", 0);
    expect(portResult.available).toBe(true);
    expect(portResult.host).toBe(DEFAULT_LOOPBACK_HOST);
    expect(portResult.port).toBeGreaterThan(0);

    // 3) Deterministic darwin-x64 preflight check
    const intelProbe: SystemProbe = {
      getPlatform: () => "darwin",
      getArch: () => "x64",
      getOsVersion: () => "26.7.3",
      isRosettaTranslated: () => false,
      which: (bin) => (bin === "bun" || bin === "swiftc" ? `/usr/local/bin/${bin}` : null),
      probePort: async (host, port) => probeLoopbackPort(host, port),
    };

    const report = await runIntelMacPreflight({
      host: "127.0.0.1",
      port: 0,
      probe: intelProbe,
    });
    expect(report.ready).toBe(true);
    expect(report.platform).toBe("darwin");
    expect(report.arch).toBe("x64");
    expect(report.rosettaTranslated).toBe(false);
    expect(report.loopbackVerified).toBe(true);

    // 4) cordis.patch.yml + Info.plist + signing checklist
    const cordisYaml = generateCordisPatchYaml({
      host: "localhost",
      port: DEFAULT_DSH_PORT,
    });
    expect(cordisYaml).toContain('bind: "127.0.0.1"');
    expect(cordisYaml).toContain(`port: ${DEFAULT_DSH_PORT}`);
    expect(cordisYaml).toContain("loopbackOnly: true");
    expect(cordisYaml).toContain("janus-dsh/mcp-bridge:");
    expect(cordisYaml).toContain("janus-dsh/vision-bypass:");
    expect(cordisYaml).toContain("janus-dsh/local-pairing:");

    const plist = generateMacAppInfoPlist({
      bundleId: "io.janus-dsh.acceptance",
      displayName: "Janus-DSH Acceptance",
    });
    expect(plist).toContain("<key>LSArchitecturePriority</key>");
    expect(plist).toContain("<string>x86_64</string>");
    expect(plist).toContain("<key>NSAccessibilityUsageDescription</key>");
    expect(plist).toContain("<key>NSAppleEventsUsageDescription</key>");

    const checklist = getSigningChecklist();
    expect(checklist.length).toBeGreaterThanOrEqual(4);
    expect(checklist.some((item) => item.requiredForRelease)).toBe(true);
  });
});
