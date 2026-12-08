import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import {
  InMemoryCuaEnvironment,
  PtcBatchRunner,
  WindowMutexManager,
} from "@janus-dsh/dual-channel-cua";
import {
  probeLoopbackPort,
  ScopedPairingManager,
  validateLoopbackHost,
} from "@janus-dsh/intel-mac-launcher";
import {
  LazyToolRegistry,
  NamespacePolicyEngine,
} from "@janus-dsh/mcp-bridge";
import {
  AttachmentAdmissionGateway,
  AttachmentHandleRegistry,
  MockSidecarVisionProvider,
} from "@janus-dsh/multimodal-gateway";
import { JanusDshError, type McpToolSchema } from "@janus-dsh/shared-types";

function expectJanusError(fn: () => unknown, expectedCode: string): JanusDshError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(JanusDshError);
    const jErr = err as JanusDshError;
    expect(jErr.code).toBe(expectedCode);
    return jErr;
  }
  throw new Error(`Expected JanusDshError(${expectedCode}), but function did not throw`);
}

function makeTool(serverName: string, toolName: string, tokens = 120): McpToolSchema {
  return {
    serverName,
    toolName,
    qualifiedName: `mcp__${serverName}__${toolName}`,
    description: `Tool ${toolName} on ${serverName}`,
    inputSchema: { type: "object", properties: { target: { type: "string" } } },
    estimatedTokens: tokens,
  };
}

describe("Challenger Regression Suite", () => {
  test("mcp-bridge: double URL-encoding, nested array objects, stub cap 160 vs 161, post-anchor drift, unknown load, and DENY precedence", () => {
    const policy = new NamespacePolicyEngine();
    policy.addRule("mcp(cua-driver/*)", "ALLOW");
    policy.addRule("mcp(cua-driver/blocked)", "DENY");
    policy.addRule("mcp(cua-driver/blocked)", "ALLOW"); // Must never downgrade DENY

    // Double URL-encoding (%252ecredentials.yaml)
    const doubleUrl = policy.evaluate({
      serverName: "cua-driver",
      toolName: "click",
      arguments: {},
      targetPath: "/Users/demo/%252ecredentials.yaml",
    });
    expect(doubleUrl.decision).toBe("REQUIRE_APPROVAL");
    expect(doubleUrl.riskTriggered).toBe(true);
    expect(doubleUrl.riskCategory).toBe("credentials");

    // Deeply nested arrays of objects inside arguments
    const nestedArray = policy.evaluate({
      serverName: "cua-driver",
      toolName: "click",
      arguments: {
        batch: [[[{ items: [{ label: "creditCard" }] }]]],
      },
    });
    expect(nestedArray.decision).toBe("REQUIRE_APPROVAL");
    expect(nestedArray.riskTriggered).toBe(true);
    expect(nestedArray.riskCategory).toBe("payment");

    // Explicit DENY dominates even subsequent exact ALLOW
    const denyWins = policy.evaluate({
      serverName: "cua-driver",
      toolName: "blocked",
      arguments: {},
    });
    expect(denyWins.decision).toBe("DENY");

    // LazyToolRegistry boundaries: 160 allowed, 161 rejected, post-anchor drift = 0, unknown errors
    const registry = new LazyToolRegistry();
    expectJanusError(
      () =>
        registry.registerServerTools("bad", [makeTool("bad", "ping")], {
          stubDescription: "a".repeat(161),
        }),
      "STUB_TOO_LONG",
    );
    const stub160 = registry.registerServerTools("ok160", [makeTool("ok160", "ping")], {
      stubDescription: "a".repeat(160),
    });
    expect(stub160.description.length).toBe(160);

    const baseline = registry.anchorPrefix("System Prompt");
    registry.registerServerTools("late-server", [makeTool("late-server", "status")]);
    expect(registry.measurePrefixDrift(baseline).prefixDriftBytes).toBe(0);

    expectJanusError(() => registry.loadTools("unknown-server"), "UNKNOWN_MCP_SERVER");
    expectJanusError(() => registry.loadTools("late-server", ["missing"]), "UNKNOWN_MCP_TOOL");
  });

  test("mcp-bridge: risk-gate normalization resists zero-width Unicode, NFKC full-width homoglyphs, and stray % alongside %2e", () => {
    const policy = new NamespacePolicyEngine();
    policy.addRule("mcp(cua-driver/*)", "ALLOW");

    // Zero-width space obfuscation
    const zwPayment = policy.evaluate({
      serverName: "cua-driver",
      toolName: "type_text",
      arguments: { text: "pay\u200bment" },
    });
    expect(zwPayment.decision).toBe("REQUIRE_APPROVAL");
    expect(zwPayment.riskTriggered).toBe(true);
    expect(zwPayment.riskCategory).toBe("payment");

    const zwCreds = policy.evaluate({
      serverName: "cua-driver",
      toolName: "click",
      arguments: {},
      targetPath: "/tmp/.cre\u200bdentials.yaml",
    });
    expect(zwCreds.decision).toBe("REQUIRE_APPROVAL");
    expect(zwCreds.riskTriggered).toBe(true);
    expect(zwCreds.riskCategory).toBe("credentials");

    // Full-width NFKC homoglyphs ("ｐａｓｓｗｏｒｄ")
    const fullwidthPassword = policy.evaluate({
      serverName: "cua-driver",
      toolName: "type_text",
      arguments: { text: "\uff50\uff41\uff53\uff53\uff57\uff4f\uff52\uff44" },
    });
    expect(fullwidthPassword.decision).toBe("REQUIRE_APPROVAL");
    expect(fullwidthPassword.riskTriggered).toBe(true);
    expect(fullwidthPassword.riskCategory).toBe("credentials");

    // Stray literal '%' must not disable %2e decoding in the same string
    const strayPercent = policy.evaluate({
      serverName: "cua-driver",
      toolName: "click",
      arguments: {},
      targetPath: "/tmp/100%/%2ecredentials.yaml",
    });
    expect(strayPercent.decision).toBe("REQUIRE_APPROVAL");
    expect(strayPercent.riskTriggered).toBe(true);
    expect(strayPercent.riskCategory).toBe("credentials");
  });

  test("dual-channel-cua: lease expiry at now === expiresAtMs, ROLLBACK_FAILED, empty steps, and screenshot toggle", async () => {
    let now = 1_000;
    const mutex = new WindowMutexManager({ nowMs: () => now, defaultTtlMs: 500 });
    const lease = mutex.acquire("win-1", "sess-1", 500);
    now = 1_500; // exact boundary: now === expiresAtMs
    expect(mutex.isLocked("win-1")).toBe(false);
    expectJanusError(() => mutex.release("win-1", "sess-1", lease.leaseToken), "LOCK_EXPIRED");

    // Re-acquiring after exact expiry succeeds for another session
    const lease2 = mutex.acquire("win-1", "sess-2", 500);
    expect(lease2.sessionId).toBe("sess-2");
    mutex.release("win-1", "sess-2", lease2.leaseToken);

    // ROLLBACK_FAILED when applyFn throws, while still releasing mutex
    const baseEnv = new InMemoryCuaEnvironment();
    baseEnv.seedWindow({
      windowId: "win-rb",
      appName: "App",
      title: "Rollback Test",
      isFocused: false,
      isCanvasOnly: false,
      axNodes: [],
      fields: {},
      domVersion: 1,
    });
    const throwingEnv = {
      activeForegroundWindowId: baseEnv.activeForegroundWindowId,
      getWindowState: (id: string) => baseEnv.getWindowState(id),
      setWindowState: () => {
        throw new Error("simulated write failure during rollback");
      },
      getDomDiagnostics: (id: string) => baseEnv.getDomDiagnostics(id),
      applyCuaAction: (id: string, step: any, mode: any) =>
        baseEnv.applyCuaAction(id, step, mode),
    };
    const failRunner = new PtcBatchRunner({ env: throwingEnv, mutex });
    let rbErr: unknown;
    try {
      await failRunner.executeBatch({
        sessionId: "sess-rb",
        windowId: "win-rb",
        rollbackOnFailure: true,
        steps: [{ kind: "cua", tool: "click" }], // fails MISSING_ELEMENT_TOKEN -> triggers rollback
      });
    } catch (err) {
      rbErr = err;
    }
    expect(rbErr).toBeInstanceOf(JanusDshError);
    expect((rbErr as JanusDshError).code).toBe("ROLLBACK_FAILED");
    expect(mutex.isLocked("win-rb")).toBe(false);

    // Empty steps: [] and include_screenshot true vs false
    const okRunner = new PtcBatchRunner({ env: baseEnv, mutex });
    const emptyRes = await okRunner.executeBatch({
      sessionId: "sess-empty",
      windowId: "win-rb",
      steps: [],
    });
    expect(emptyRes.ok).toBe(true);
    expect(emptyRes.status).toBe("COMMITTED");
    expect(emptyRes.stepsExecuted).toBe(0);
    expect(mutex.isLocked("win-rb")).toBe(false);

    const ssTrue = await okRunner.executeBatch({
      sessionId: "sess-ss",
      windowId: "win-rb",
      include_screenshot: true,
      steps: [{ kind: "cua", tool: "list_windows" }, { kind: "cua", tool: "get_ax_tree" }],
    });
    const ssFalse = await okRunner.executeBatch({
      sessionId: "sess-ss",
      windowId: "win-rb",
      include_screenshot: false,
      steps: [{ kind: "cua", tool: "list_windows" }, { kind: "cua", tool: "get_ax_tree" }],
    });
    expect(ssTrue.telemetry.screenshotBytes).toBe(368_640);
    expect(ssFalse.telemetry.screenshotBytes).toBe(0);
  });

  test("dual-channel-cua: concurrent same-session executeBatch calls must not prematurely drop window mutex mid-flight", async () => {
    const env = new InMemoryCuaEnvironment();
    env.seedWindow({
      windowId: "win-race",
      appName: "App",
      title: "Race Test",
      isFocused: false,
      isCanvasOnly: true,
      axNodes: [],
      fields: {},
      domVersion: 1,
    });
    const mutex = new WindowMutexManager();
    let hookCalls = 0;
    const runner = new PtcBatchRunner({
      env,
      mutex,
      visionFallbackHook: async () => {
        hookCalls += 1;
        const delayMs = hookCalls === 1 ? 60 : 10;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return [
          {
            element_token: "el_btn",
            role: "button",
            label: "Go",
            bounds: { x: 0, y: 0, width: 20, height: 20 },
            interactive: true,
          },
        ];
      },
    });

    const p1 = runner.executeBatch({
      sessionId: "same-sess",
      windowId: "win-race",
      steps: [{ kind: "cua", tool: "click", element_token: "el_btn" }],
    });
    const p2 = runner.executeBatch({
      sessionId: "same-sess",
      windowId: "win-race",
      steps: [{ kind: "cua", tool: "click", element_token: "el_btn" }],
    });
    const settledPromise = Promise.allSettled([p1, p2]);

    // Wait while p1 is still mid-flight inside visionFallbackHook
    await new Promise((resolve) => setTimeout(resolve, 25));
    // While p1 is still mid-flight, another session MUST NOT be able to steal the window
    let otherSessionRejected = false;
    try {
      await runner.executeBatch({
        sessionId: "other-sess",
        windowId: "win-race",
        steps: [{ kind: "cua", tool: "click", element_token: "el_btn" }],
      });
    } catch (err) {
      if (err instanceof JanusDshError && err.code === "WINDOW_LOCK_CONFLICT") {
        otherSessionRejected = true;
      }
    }

    const [r1, r2] = await settledPromise;
    expect(r1.status).toBe("fulfilled");
    if (r1.status === "fulfilled") {
      expect(r1.value.status).toBe("COMMITTED");
    }
    expect(r2.status).toBe("rejected");
    if (r2.status === "rejected") {
      expect(r2.reason).toBeInstanceOf(JanusDshError);
      expect((r2.reason as JanusDshError).code).toBe("WINDOW_LOCK_CONFLICT");
    }
    expect(otherSessionRejected).toBe(true);
    expect(mutex.isLocked("win-race")).toBe(false);

    // Outer same-session lease preservation: inner executeBatch must NOT release outer lease
    const outerLease = mutex.acquire("win-race", "same-sess", 10_000);
    const innerRes = await runner.executeBatch({
      sessionId: "same-sess",
      windowId: "win-race",
      steps: [{ kind: "cua", tool: "click", element_token: "el_btn" }],
    });
    expect(innerRes.status).toBe("COMMITTED");
    expect(mutex.isLocked("win-race")).toBe(true);
    mutex.release("win-race", "same-sess", outerLease.leaseToken);
    expect(mutex.isLocked("win-race")).toBe(false);
  });

  test("multimodal-gateway: exact maxBytes vs maxBytes+1, empty modalities, PDF with [text,image], tampered bytes, offline canvas", async () => {
    const registry = new AttachmentHandleRegistry({ maxBytes: 16 });
    const exact = registry.register({
      filename: "exact.png",
      mimeType: "image/png",
      bytes: new Uint8Array(16).fill(0x41),
      source: "user_upload",
    });
    expect(exact.byteLength).toBe(16);

    expectJanusError(
      () =>
        registry.register({
          filename: "too-big.png",
          mimeType: "image/png",
          bytes: new Uint8Array(17).fill(0x41),
          source: "user_upload",
        }),
      "ATTACHMENT_TOO_LARGE",
    );

    registry.corruptStoredBytesForTest(exact.handleId, new Uint8Array(16).fill(0x42));
    expectJanusError(() => registry.readVerifiedBytes(exact.handleId), "HANDLE_INTEGRITY_MISMATCH");

    const sidecar = new MockSidecarVisionProvider({ healthy: false });
    const gateway = new AttachmentAdmissionGateway({ sidecarProvider: sidecar });

    const emptyMod = await gateway.admit(
      {
        filename: "pic.png",
        mimeType: "image/png",
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        source: "user_upload",
      },
      { modelId: "deepseek-chat", adapter: "llm-deepseek", inputModalities: [] },
    );
    expect(emptyMod.admitted).toBe(true);
    expect(emptyMod.trappedTextDefault).toBe(true);
    expect(emptyMod.route).toBe("LOCAL_OCR_FALLBACK");

    const pdfWithImageModel = await gateway.admit(
      {
        filename: "doc.pdf",
        mimeType: "application/pdf",
        bytes: new TextEncoder().encode("%PDF-1.7\n(Quarterly Spec)\n%%EOF"),
        source: "user_upload",
      },
      { modelId: "vl-model", adapter: "custom", inputModalities: ["text", "image"] },
    );
    expect(pdfWithImageModel.admitted).toBe(true);
    expect(pdfWithImageModel.route).toBe("LOCAL_OCR_FALLBACK");

    const canvasOffline = await gateway.admitEmptyAxCanvas(
      "win-canvas",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      { modelId: "deepseek-chat", adapter: "llm-deepseek", inputModalities: ["text"] },
    );
    expect(canvasOffline.admitted).toBe(true);
    expect(canvasOffline.route).toBe("LOCAL_OCR_FALLBACK");
    expect(canvasOffline.synthesis.detectedElements.length).toBeGreaterThanOrEqual(2);
  });

  test("intel-mac-launcher: odd/mismatched token lengths, loopback vs evil origins, ttlSeconds boundaries, socket cleanup, and zero-spawn static scan", async () => {
    const pairing = new ScopedPairingManager({
      hmacSecret: "challenger-test-secret",
      nowSec: () => 1_700_000_000,
    });

    // Odd/mismatched byte-length & multi-byte UTF-8 tokens must throw INVALID_PAIRING_TOKEN, never RangeError
    for (const bad of [
      "jdp_a.b",
      "jdp_abc.1",
      `jdp_abc.${"x".repeat(43)}`,
      `jdp_abc.${"🔥".repeat(10)}`,
      "jdp_abc.",
    ]) {
      expectJanusError(() => pairing.verifyToken(bad), "INVALID_PAIRING_TOKEN");
    }

    // Loopback vs non-loopback hosts & origins
    expect(validateLoopbackHost("127.0.0.1")).toBe("127.0.0.1");
    expect(validateLoopbackHost("[::1]")).toBe("::1");
    expectJanusError(() => validateLoopbackHost("0.0.0.0"), "NON_LOOPBACK_FORBIDDEN");
    expectJanusError(() => validateLoopbackHost("http://evil.com:3080"), "NON_LOOPBACK_FORBIDDEN");

    const chV4 = pairing.createPairingChallenge({
      clientId: "c1",
      origin: "http://127.0.0.1:3080",
      scopes: ["cua:read"],
    });
    expect(chV4.origin).toBe("http://127.0.0.1:3080");
    const chV6 = pairing.createPairingChallenge({
      clientId: "c1",
      origin: "http://[::1]:3080",
      scopes: ["cua:read"],
    });
    expect(chV6.origin).toBe("http://[::1]:3080");
    expectJanusError(
      () =>
        pairing.createPairingChallenge({
          clientId: "c1",
          origin: "http://0.0.0.0:3080",
          scopes: ["cua:read"],
        }),
      "INVALID_PAIRING_ORIGIN",
    );
    expectJanusError(
      () =>
        pairing.createPairingChallenge({
          clientId: "c1",
          origin: "http://evil.com:3080",
          scopes: ["cua:read"],
        }),
      "INVALID_PAIRING_ORIGIN",
    );

    // TTL boundaries: 29, 30, 3600, 3601
    expectJanusError(
      () =>
        pairing.createPairingChallenge({
          clientId: "c1",
          origin: "http://127.0.0.1:3080",
          scopes: ["cua:read"],
          ttlSeconds: 29,
        }),
      "INVALID_PAIRING_TTL",
    );
    expect(
      pairing.createPairingChallenge({
        clientId: "c1",
        origin: "http://127.0.0.1:3080",
        scopes: ["cua:read"],
        ttlSeconds: 30,
      }).ttlSeconds,
    ).toBe(30);
    expect(
      pairing.createPairingChallenge({
        clientId: "c1",
        origin: "http://127.0.0.1:3080",
        scopes: ["cua:read"],
        ttlSeconds: 3600,
      }).ttlSeconds,
    ).toBe(3600);
    expectJanusError(
      () =>
        pairing.createPairingChallenge({
          clientId: "c1",
          origin: "http://127.0.0.1:3080",
          scopes: ["cua:read"],
          ttlSeconds: 3601,
        }),
      "INVALID_PAIRING_TTL",
    );

    // Real probeLoopbackPort socket cleanup check
    const probeRes = await probeLoopbackPort("127.0.0.1", 0);
    expect(probeRes.available).toBe(true);
    expect(probeRes.port).toBeGreaterThan(0);
    const rebindOk = await new Promise<boolean>((resolve) => {
      const server = net.createServer();
      server.once("error", () => resolve(false));
      server.once("listening", () => server.close(() => resolve(true)));
      server.listen({ host: "127.0.0.1", port: probeRes.port, exclusive: true });
    });
    expect(rebindOk).toBe(true);

    // Static scan of preflight.ts for zero Bun.spawn / child_process
    const preflightPath = path.resolve(
      import.meta.dir,
      "../../packages/intel-mac-launcher/src/preflight.ts",
    );
    const preflightSrc = await fs.readFile(preflightPath, "utf8");
    expect(preflightSrc).not.toContain("Bun.spawn");
    expect(preflightSrc).not.toContain("child_process");
    expect(preflightSrc).not.toContain("execSync");
    expect(preflightSrc).not.toContain("spawnSync");
  });
});
