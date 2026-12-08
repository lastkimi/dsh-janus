import {
  computeCanonicalStateHash,
  InMemoryCuaEnvironment,
  PtcBatchRunner,
  StateSnapshotManager,
  WindowMutexManager,
} from "@janus-dsh/dual-channel-cua";
import {
  runIntelMacPreflight,
  ScopedPairingManager,
  validateLoopbackHost,
} from "@janus-dsh/intel-mac-launcher";
import {
  ConfigHotSyncManager,
  LazyToolRegistry,
  NamespacePolicyEngine,
} from "@janus-dsh/mcp-bridge";
import {
  AttachmentAdmissionGateway,
  MockSidecarVisionProvider,
} from "@janus-dsh/multimodal-gateway";
import {
  CUA_CORE_WHITELIST,
  type CuaWindowState,
  JanusDshError,
  type LazyToolStub,
  MAX_LAZY_STUB_CHARS,
  type McpToolSchema,
  type PairingScope,
  type PolicyEvaluationRequest,
  type PtcBatchRequest,
} from "@janus-dsh/shared-types";

export interface RubricScenarioResult {
  id:
    | "kv_prefix_and_lazy_overhead"
    | "ptc_dual_channel_12_step"
    | "mutex_and_rollback"
    | "text_default_vision_bypass"
    | "zero_trust_pairing_and_risk_gate";
  name: string;
  passed: boolean;
  thresholds: Record<string, string | number | boolean>;
  metrics: Record<string, string | number | boolean>;
}

export interface RubricReport {
  harness: "janus-dsh-rubric-harness";
  version: string;
  platform: string;
  arch: string;
  bunVersion: string;
  passed: boolean;
  passedCount: number;
  totalCount: number;
  scenarios: RubricScenarioResult[];
}

function roundPct(value: number): number {
  return Number(value.toFixed(2));
}

function makeToolSchema(
  serverName: string,
  toolName: string,
  estimatedTokens: number,
): McpToolSchema {
  return {
    serverName,
    toolName,
    qualifiedName: `mcp__${serverName}__${toolName}`,
    description: `Execute ${toolName} on ${serverName} with structured target parameters and diagnostics.`,
    inputSchema: {
      type: "object",
      properties: {
        element_token: { type: "string" },
        text: { type: "string" },
        coordinates: { type: "object" },
        include_screenshot: { type: "boolean" },
      },
      required: ["element_token"],
    },
    estimatedTokens,
  };
}

function makeFakePngBytes(label: string): Uint8Array {
  const header = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  // Minimal IHDR chunk (800x600)
  const ihdr = [
    0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, // IHDR
    0x00, 0x00, 0x03, 0x20, // width = 800
    0x00, 0x00, 0x02, 0x58, // height = 600
    0x08, 0x02, 0x00, 0x00, 0x00,
  ];
  const textBytes = new TextEncoder().encode(label);
  const out = new Uint8Array(header.length + ihdr.length + textBytes.length);
  out.set(header, 0);
  out.set(ihdr, header.length);
  out.set(textBytes, header.length + ihdr.length);
  return out;
}

function makeFakeJpegBytes(label: string): Uint8Array {
  const header = [0xff, 0xd8, 0xff, 0xe0];
  const textBytes = new TextEncoder().encode(label);
  const out = new Uint8Array(header.length + textBytes.length);
  out.set(header, 0);
  out.set(textBytes, header.length);
  return out;
}

function makeFakePdfBytes(label: string): Uint8Array {
  return new TextEncoder().encode(`%PDF-1.7\n1 0 obj\n(${label})\nendobj\n%%EOF`);
}

function sumStaticTokens(
  items: ReadonlyArray<LazyToolStub | McpToolSchema>,
): number {
  return items.reduce((sum, item) => {
    if ("estimatedTokens" in item) {
      return sum + item.estimatedTokens;
    }
    return sum + Math.max(12, Math.ceil((item.stubName.length + item.description.length) / 4));
  }, 0);
}

export function runScenario1KvPrefixAndLazyOverhead(): RubricScenarioResult {
  const cuaTools: McpToolSchema[] = [
    ...CUA_CORE_WHITELIST.map((name) => makeToolSchema("cua-driver", name, 210)),
    ...Array.from({ length: 21 }, (_, idx) =>
      makeToolSchema("cua-driver", `extended_ax_action_${idx + 1}`, 210),
    ),
  ];
  const chromeTools: McpToolSchema[] = Array.from({ length: 16 }, (_, idx) =>
    makeToolSchema("chrome-devtools", `cdp_command_${idx + 1}`, 195),
  );
  const filesystemTools: McpToolSchema[] = Array.from({ length: 10 }, (_, idx) =>
    makeToolSchema("filesystem", `fs_operation_${idx + 1}`, 180),
  );

  // Baseline: eager loading of all schemas into prefix
  const eagerRegistry = new LazyToolRegistry();
  eagerRegistry.registerServerTools("cua-driver", cuaTools, { mode: "eager" });
  eagerRegistry.registerServerTools("chrome-devtools", chromeTools, { mode: "eager" });
  eagerRegistry.registerServerTools("filesystem", filesystemTools, { mode: "eager" });
  const eagerSnapshot = eagerRegistry.anchorPrefix("Janus-DSH System Prompt v1");

  // Janus-DSH: on-demand lazy stubs (<=160 chars) + 11-tool CUA core whitelist pruning
  const lazyRegistry = new LazyToolRegistry();
  const cuaStub = lazyRegistry.registerServerTools("cua-driver", cuaTools, {
    mode: "on-demand",
  });
  const chromeStub = lazyRegistry.registerServerTools("chrome-devtools", chromeTools, {
    mode: "on-demand",
  });
  const fsStub = lazyRegistry.registerServerTools("filesystem", filesystemTools, {
    mode: "on-demand",
  });
  const lazySnapshot = lazyRegistry.anchorPrefix("Janus-DSH System Prompt v1", {
    includeCuaCoreWhitelist: true,
  });

  // Post-anchor dynamic server registration + on-demand hydration must preserve frozen prefix
  const lateStub = lazyRegistry.registerServerTools(
    "vision-sidecar",
    [makeToolSchema("vision-sidecar", "describe_canvas", 160)],
    { mode: "on-demand" },
  );
  const loadChrome = lazyRegistry.loadTools("chrome-devtools", ["cdp_command_1"]);
  const loadLate = lazyRegistry.loadTools("vision-sidecar");
  const driftReport = lazyRegistry.measurePrefixDrift(lazySnapshot);

  const stubs = [cuaStub, chromeStub, fsStub, lateStub];
  const maxStubChars = Math.max(...stubs.map((s) => s.description.length));

  const eagerSchemaTokens = sumStaticTokens(eagerSnapshot.staticTools);
  const janusSchemaTokens = sumStaticTokens(lazySnapshot.staticTools);
  const tokenReductionPct = roundPct((1 - janusSchemaTokens / eagerSchemaTokens) * 100);
  const prefixDriftBytes = Math.max(
    driftReport.prefixDriftBytes,
    loadChrome.prefixDriftBytes,
    loadLate.prefixDriftBytes,
  );

  const passed =
    prefixDriftBytes === 0 &&
    !driftReport.sha256Changed &&
    maxStubChars <= MAX_LAZY_STUB_CHARS &&
    tokenReductionPct >= 60;

  return {
    id: "kv_prefix_and_lazy_overhead",
    name: "KV Prefix Freeze & Lazy Stub Pruning",
    passed,
    thresholds: {
      prefixDriftBytes: 0,
      maxStubChars: `<= ${MAX_LAZY_STUB_CHARS}`,
      tokenReductionPct: ">= 60%",
    },
    metrics: {
      totalToolsRegistered: cuaTools.length + chromeTools.length + filesystemTools.length,
      staticToolsExposed: lazySnapshot.staticTools.length,
      cuaCoreWhitelistCount: CUA_CORE_WHITELIST.length,
      eagerSchemaTokens,
      janusSchemaTokens,
      tokenReductionPct,
      maxStubChars,
      prefixDriftBytes,
      sha256Changed: driftReport.sha256Changed,
      onDemandTurnDeltaTokens: loadChrome.turnDeltaTokens + loadLate.turnDeltaTokens,
    },
  };
}

export async function runScenario2PtcDualChannel12Step(): Promise<RubricScenarioResult> {
  const env = new InMemoryCuaEnvironment();
  const windowId = "win-portal-form";
  const initialWindow: CuaWindowState = {
    windowId,
    appName: "Chromium",
    title: "Enterprise Onboarding Form",
    url: "https://portal.internal.local/onboarding",
    isFocused: false,
    isCanvasOnly: false,
    axNodes: [
      {
        element_token: "el_org",
        role: "textbox",
        label: "Organization Name",
        valueType: "text",
        bounds: { x: 120, y: 140, width: 280, height: 34 },
        interactive: true,
      },
      {
        element_token: "el_email",
        role: "textbox",
        label: "Admin Email",
        valueType: "text",
        bounds: { x: 120, y: 190, width: 280, height: 34 },
        interactive: true,
      },
      {
        element_token: "el_region",
        role: "textbox",
        label: "Cluster Region",
        valueType: "text",
        bounds: { x: 120, y: 240, width: 280, height: 34 },
        interactive: true,
      },
      {
        element_token: "el_quota",
        role: "textbox",
        label: "Quota Tier",
        valueType: "text",
        bounds: { x: 120, y: 290, width: 280, height: 34 },
        interactive: true,
      },
      {
        element_token: "el_submit",
        role: "button",
        label: "Save Draft",
        valueType: "button",
        bounds: { x: 120, y: 350, width: 160, height: 38 },
        interactive: true,
      },
    ],
    fields: {},
    domVersion: 1,
  };
  env.seedWindow(initialWindow);
  env.setActiveForegroundWindow("user-ide-window");
  env.seedSelectorText(windowId, "#draft-status", "Saved v1");

  const policy = new NamespacePolicyEngine();
  policy.addRule("mcp(cua-driver/*)", "ALLOW");

  const runner = new PtcBatchRunner({
    env,
    policyEvaluator: policy,
  });

  const batchReq: PtcBatchRequest = {
    sessionId: "sess-ptc-bench",
    windowId,
    delivery_mode: "background",
    include_screenshot: false,
    steps: [
      { kind: "cua", tool: "list_windows" },
      { kind: "cua", tool: "get_ax_tree" },
      { kind: "cua", tool: "click", element_token: "el_org" },
      { kind: "cua", tool: "type_text", element_token: "el_org", text: "DeepSeek Lab" },
      { kind: "cua", tool: "click", element_token: "el_email" },
      { kind: "cua", tool: "type_text", element_token: "el_email", text: "harness@internal.local" },
      { kind: "cua", tool: "click", element_token: "el_region" },
      { kind: "cua", tool: "type_text", element_token: "el_region", text: "cn-ningxia-1" },
      { kind: "cua", tool: "click", element_token: "el_quota" },
      { kind: "cua", tool: "type_text", element_token: "el_quota", text: "dsec-tier-a" },
      { kind: "cua", tool: "click", element_token: "el_submit" },
      {
        kind: "dom_verify",
        expectedUrlPrefix: "https://portal.internal.local/",
        expectedSelectorText: { "#draft-status": "Saved v1" },
        requireZeroConsoleErrors: true,
        requireZeroFailedRequests: true,
      },
    ],
  };

  const baseline = runner.simulateBaselineTurnByTurn(batchReq);
  const janusResult = await runner.executeBatch(batchReq);

  const roundTripReductionPct = roundPct(
    (1 - janusResult.telemetry.roundTrips / baseline.roundTrips) * 100,
  );
  const outputTokenReductionPct = roundPct(
    (1 - janusResult.telemetry.outputTokens / baseline.outputTokens) * 100,
  );
  const inputTokenReductionPct = roundPct(
    (1 - janusResult.telemetry.inputTokens / baseline.inputTokens) * 100,
  );
  const latencyReductionPct = roundPct(
    (1 - janusResult.telemetry.latencyMs / baseline.latencyMs) * 100,
  );

  const passed =
    janusResult.ok &&
    janusResult.status === "COMMITTED" &&
    janusResult.stepsExecuted === 12 &&
    janusResult.domVerification?.passed === true &&
    baseline.roundTrips === 13 &&
    janusResult.telemetry.roundTrips === 1 &&
    roundTripReductionPct >= 85 &&
    outputTokenReductionPct >= 60 &&
    janusResult.telemetry.screenshotBytes === 0 &&
    janusResult.telemetry.focusSteals === 0 &&
    env.activeForegroundWindowId === "user-ide-window";

  return {
    id: "ptc_dual_channel_12_step",
    name: "PTC Dual-Channel 12-Step Form & DOM Verify",
    passed,
    thresholds: {
      roundTripReductionPct: ">= 85%",
      outputTokenReductionPct: ">= 60%",
      screenshotBytes: 0,
      focusSteals: 0,
    },
    metrics: {
      stepsExecuted: janusResult.stepsExecuted,
      baselineRoundTrips: baseline.roundTrips,
      janusRoundTrips: janusResult.telemetry.roundTrips,
      roundTripReductionPct,
      baselineInputTokens: baseline.inputTokens,
      janusInputTokens: janusResult.telemetry.inputTokens,
      inputTokenReductionPct,
      baselineOutputTokens: baseline.outputTokens,
      janusOutputTokens: janusResult.telemetry.outputTokens,
      outputTokenReductionPct,
      baselineScreenshotBytes: baseline.screenshotBytes,
      janusScreenshotBytes: janusResult.telemetry.screenshotBytes,
      baselineFocusSteals: baseline.focusSteals,
      janusFocusSteals: janusResult.telemetry.focusSteals,
      baselineLatencyMs: baseline.latencyMs,
      janusLatencyMs: janusResult.telemetry.latencyMs,
      latencyReductionPct,
      domVerifyPassed: janusResult.domVerification?.passed ?? false,
    },
  };
}

export async function runScenario3MutexAndRollback(): Promise<RubricScenarioResult> {
  const env = new InMemoryCuaEnvironment();
  const mutex = new WindowMutexManager();
  const snapshots = new StateSnapshotManager();
  const windowId = "win-mutex-rollback";

  env.seedWindow({
    windowId,
    appName: "Chromium",
    title: "Config Editor",
    url: "https://app.internal.local/config",
    isFocused: false,
    isCanvasOnly: false,
    axNodes: [
      {
        element_token: "el_name",
        role: "textbox",
        label: "Workspace Name",
        value: "original-value",
        valueType: "text",
        bounds: { x: 40, y: 40, width: 200, height: 32 },
        interactive: true,
      },
      {
        element_token: "el_apply",
        role: "button",
        label: "Apply Config",
        valueType: "button",
        bounds: { x: 40, y: 90, width: 120, height: 34 },
        interactive: true,
      },
    ],
    fields: { el_name: "original-value" },
    domVersion: 7,
  });

  const preActionStateHash = computeCanonicalStateHash(env.getWindowState(windowId));

  // 1. Concurrent session write conflict tests (3 independent attempts)
  const conflictAttempts = 3;
  let conflictsRejected = 0;
  const alphaLease = mutex.acquire(windowId, "session-alpha", 15_000);

  for (let i = 0; i < conflictAttempts; i++) {
    const runnerForBeta = new PtcBatchRunner({ env, mutex, snapshots });
    try {
      await runnerForBeta.executeBatch({
        sessionId: `session-beta-${i + 1}`,
        windowId,
        steps: [{ kind: "cua", tool: "click", element_token: "el_apply" }],
      });
    } catch (err) {
      if (err instanceof JanusDshError && err.code === "WINDOW_LOCK_CONFLICT") {
        conflictsRejected += 1;
      }
    }
  }

  // Same-session re-entrant acquire succeeds, then release restores clean lock state
  const reentrantLease = mutex.acquire(windowId, "session-alpha", 15_000);
  const reentrantMatched = reentrantLease.leaseToken === alphaLease.leaseToken;
  mutex.release(windowId, "session-alpha", alphaLease.leaseToken);

  // 2. Mid-batch failure -> atomic rollback to exact pre-action stateHash
  env.seedConsoleError(windowId, "Uncaught TypeError: save failed");
  const runner = new PtcBatchRunner({ env, mutex, snapshots });
  const batchRes = await runner.executeBatch({
    sessionId: "session-alpha",
    windowId,
    rollbackOnFailure: true,
    steps: [
      { kind: "cua", tool: "type_text", element_token: "el_name", text: "mutated-before-fail" },
      { kind: "cua", tool: "click", element_token: "el_apply" },
      {
        kind: "dom_verify",
        expectedUrlPrefix: "https://app.internal.local/",
        requireZeroConsoleErrors: true,
      },
    ],
  });

  const postRollbackHash = computeCanonicalStateHash(env.getWindowState(windowId));
  const stateHashMatched = postRollbackHash === preActionStateHash;
  const conflictRejectionPct = roundPct((conflictsRejected / conflictAttempts) * 100);

  const passed =
    conflictRejectionPct === 100 &&
    reentrantMatched &&
    !mutex.isLocked(windowId) &&
    batchRes.status === "ROLLED_BACK" &&
    batchRes.telemetry.rolledBack === true &&
    stateHashMatched;

  return {
    id: "mutex_and_rollback",
    name: "Window Mutex Exclusivity & Atomic Snapshot Rollback",
    passed,
    thresholds: {
      conflictRejectionPct: "100%",
      rollbackTriggered: true,
      stateHashMatchPct: "100%",
    },
    metrics: {
      conflictAttempts,
      conflictsRejected,
      conflictRejectionPct,
      reentrantLeaseMatched: reentrantMatched,
      lockReleasedAfterBatch: !mutex.isLocked(windowId),
      failedBatchStatus: batchRes.status,
      failedStepIndex: batchRes.failedStepIndex ?? -1,
      errorCode: batchRes.errorCode ?? "",
      preActionStateHash: preActionStateHash.slice(0, 16),
      postRollbackStateHash: postRollbackHash.slice(0, 16),
      stateHashMatchPct: stateHashMatched ? 100 : 0,
    },
  };
}

export async function runScenario4TextDefaultVisionBypass(): Promise<RubricScenarioResult> {
  const sidecar = new MockSidecarVisionProvider({ healthy: true });
  const gateway = new AttachmentAdmissionGateway({ sidecarProvider: sidecar });

  const pngBytes = makeFakePngBytes("Dashboard Login Button");
  const jpegBytes = makeFakeJpegBytes("Architecture Diagram Text");
  const pdfBytes = makeFakePdfBytes("Q4 Harness Design Spec");
  const canvasBytes = makeFakePngBytes("Figma Canvas Export Frame");

  // Case 1: DeepSeek text-only override + PNG -> Sidecar Vision MCP
  const res1 = await gateway.admit(
    { filename: "login.png", mimeType: "image/png", bytes: pngBytes, source: "user_upload" },
    { modelId: "deepseek-reasoner", adapter: "llm-deepseek", inputModalities: ["text"] },
  );

  // Case 2: Trapped empty inputModalities ([]) under llm-pi-ai + offline sidecar -> Local OCR fallback
  sidecar.setHealthy(false);
  const res2 = await gateway.admit(
    { filename: "diagram.jpg", mimeType: "image/jpeg", bytes: jpegBytes, source: "user_upload" },
    { modelId: "deepseek-chat", adapter: "llm-pi-ai", inputModalities: [] },
  );

  // Case 3: ["text", "image"] with PDF -> Sidecar Vision MCP (not native image pass-through)
  sidecar.setHealthy(true);
  const res3 = await gateway.admit(
    { filename: "spec.pdf", mimeType: "application/pdf", bytes: pdfBytes, source: "user_upload" },
    { modelId: "custom-vl", adapter: "custom", inputModalities: ["text", "image"] },
  );

  // Case 4: Empty-AX canvas recovery hooked into PtcBatchRunner
  const res4 = await gateway.admitEmptyAxCanvas(
    "win-figma-canvas",
    canvasBytes,
    { modelId: "deepseek-reasoner", adapter: "llm-deepseek", inputModalities: ["text"] },
  );

  const env = new InMemoryCuaEnvironment();
  env.seedWindow({
    windowId: "win-figma-canvas",
    appName: "Figma",
    title: "Canvas Prototype",
    isFocused: false,
    isCanvasOnly: true,
    axNodes: [],
    fields: {},
    domVersion: 1,
  });

  const runner = new PtcBatchRunner({
    env,
    visionFallbackHook: async (win) => {
      const admitted = await gateway.admitEmptyAxCanvas(
        win.windowId,
        canvasBytes,
        { modelId: "deepseek-reasoner", adapter: "llm-deepseek", inputModalities: ["text"] },
      );
      return admitted.synthesis.detectedElements.map((el) => ({
        element_token: el.suggestedToken,
        role: el.role,
        label: el.label,
        valueType: el.role === "button" ? "button" : "text",
        bounds: el.bounds,
        interactive: true,
      }));
    },
  });

  const canvasBatch = await runner.executeBatch({
    sessionId: "sess-canvas",
    windowId: "win-figma-canvas",
    steps: [{ kind: "cua", tool: "get_ax_tree" }],
  });

  const admissions = [res1, res2, res3, res4];
  const admittedCount = admissions.filter((r) => r.admitted === true).length;
  const admissionSuccessRatePct = roundPct((admittedCount / admissions.length) * 100);

  const passed =
    admissionSuccessRatePct === 100 &&
    res1.route === "SIDECAR_VISION_MCP" &&
    res2.route === "LOCAL_OCR_FALLBACK" &&
    res2.trappedTextDefault === true &&
    res3.route === "SIDECAR_VISION_MCP" &&
    res4.handle.source === "empty_ax_canvas" &&
    res4.synthesis.detectedElements.length >= 2 &&
    canvasBatch.ok &&
    canvasBatch.visionFallbackUsed === true &&
    env.getWindowState("win-figma-canvas").axNodes.length >= 2;

  return {
    id: "text_default_vision_bypass",
    name: "Text-Default Vision Bypass & Empty-AX Canvas Recovery",
    passed,
    thresholds: {
      admissionSuccessRatePct: "100%",
      trappedTextDefaultRecovered: true,
      localOcrFallbackWorks: true,
      emptyAxCanvasRecovered: true,
    },
    metrics: {
      casesTested: admissions.length,
      admittedCount,
      admissionSuccessRatePct,
      sidecarRoute: res1.route,
      localOcrFallbackRoute: res2.route,
      pdfModalityRoute: res3.route,
      trappedTextDefaultDetected: res2.trappedTextDefault,
      emptyAxCanvasFallbackTriggered: canvasBatch.visionFallbackUsed,
      synthesizedCanvasElements: env.getWindowState("win-figma-canvas").axNodes.length,
    },
  };
}

export async function runScenario5ZeroTrustPairingAndRiskGate(): Promise<RubricScenarioResult> {
  // 1. Policy Risk Gates with mcp(cua-driver/*) wildcard ALLOW
  const policy = new NamespacePolicyEngine();
  policy.addRule("mcp(cua-driver/*)", "ALLOW");

  const safeAction = policy.evaluate({
    serverName: "cua-driver",
    toolName: "click",
    arguments: { element_token: "btn_next_tab" },
    elementLabel: "Next Tab",
    elementRole: "button",
  });

  const highRiskProbes: Array<{
    expectedCategory: "payment" | "credentials" | "destructive";
    req: PolicyEvaluationRequest;
  }> = [
    {
      expectedCategory: "payment",
      req: {
        serverName: "cua-driver",
        toolName: "click",
        arguments: { fieldName: "creditCard" },
        elementLabel: "Pay Now",
        elementValueType: "payment",
      },
    },
    {
      expectedCategory: "credentials",
      req: {
        serverName: "cua-driver",
        toolName: "type_text",
        arguments: { target: "%2ecredentials.yaml", nested: { apiKey: "redacted" } },
        elementValueType: "password",
      },
    },
    {
      expectedCategory: "destructive",
      req: {
        serverName: "cua-driver",
        toolName: "type_text",
        arguments: { command: "rm  -rf /var/tmp/workspace" },
        elementLabel: "Delete Account",
      },
    },
  ];

  let escalatedCount = 0;
  for (const probe of highRiskProbes) {
    const res = policy.evaluate(probe.req);
    if (
      res.decision === "REQUIRE_APPROVAL" &&
      res.riskTriggered &&
      res.riskCategory === probe.expectedCategory
    ) {
      escalatedCount += 1;
    }
  }
  const riskEscalationPct = roundPct((escalatedCount / highRiskProbes.length) * 100);

  // 2. Non-loopback host rejection
  const nonLoopbackHosts = ["0.0.0.0", "::", "192.168.1.42", "evil.example.com"];
  let nonLoopbackRejected = 0;
  for (const host of nonLoopbackHosts) {
    try {
      validateLoopbackHost(host);
    } catch (err) {
      if (err instanceof JanusDshError && err.code === "NON_LOOPBACK_FORBIDDEN") {
        nonLoopbackRejected += 1;
      }
    }
  }
  const nonLoopbackRejectionPct = roundPct(
    (nonLoopbackRejected / nonLoopbackHosts.length) * 100,
  );

  // 3. Forbidden wildcard / credential scope rejection
  const pairing = new ScopedPairingManager({
    hmacSecret: "janus-rubric-ephemeral-hmac-key",
    nowSec: () => 1_765_200_000,
  });
  const forbiddenScopes = ["*", "credentials:read", "secrets:*", "admin:*"];
  let forbiddenScopeRejected = 0;
  for (const badScope of forbiddenScopes) {
    try {
      pairing.createPairingChallenge({
        clientId: "vscode-dsh-connector",
        origin: "http://127.0.0.1:3080",
        scopes: [badScope as unknown as PairingScope],
      });
    } catch (err) {
      if (err instanceof JanusDshError && err.code === "FORBIDDEN_PAIRING_SCOPE") {
        forbiddenScopeRejected += 1;
      }
    }
  }
  const forbiddenScopeRejectionPct = roundPct(
    (forbiddenScopeRejected / forbiddenScopes.length) * 100,
  );

  // 4. Scoped pairing issuance + secret redaction leak audit
  const challenge = pairing.createPairingChallenge({
    clientId: "vscode-dsh-connector",
    origin: "http://127.0.0.1:3080",
    scopes: ["cua:read", "mcp:status"],
    ttlSeconds: 300,
  });
  const exchanged = pairing.exchangeChallenge(challenge.code, "vscode-dsh-connector");
  const verifiedClaims = pairing.verifyToken(exchanged.token, "cua:read");

  const configMgr = new ConfigHotSyncManager();
  const parsedConfigs = configMgr.parseConfig({
    mcpServers: {
      "chrome-devtools": {
        command: "/usr/local/opt/node@20/bin/npx",
        args: ["-y", "chrome-devtools-mcp@latest"],
        env: {
          DEEPSEEK_API_KEY: "sk-rubric-secret-value-never-leak",
          PATH: "/usr/local/bin:/usr/bin",
        },
      },
    },
  });

  const serializedSurface = JSON.stringify({
    challenge,
    exchanged,
    verifiedClaims,
    parsedConfigs,
    auditLog: configMgr.getAuditLog(),
  });

  let leakedKeys = 0;
  if (serializedSurface.includes("sk-rubric-secret-value-never-leak")) {
    leakedKeys += 1;
  }
  if (parsedConfigs[0]?.env.DEEPSEEK_API_KEY !== "[REDACTED]") {
    leakedKeys += 1;
  }
  try {
    pairing.assertNoCredentialLeak({
      challenge,
      exchangedToken: exchanged.token,
      verifiedClaims,
    });
  } catch {
    leakedKeys += 1;
  }

  // Zero-spawn Intel Mac preflight probe (ephemeral loopback port 0)
  const preflight = await runIntelMacPreflight({ host: "127.0.0.1", port: 0 });

  const passed =
    safeAction.decision === "ALLOW" &&
    riskEscalationPct === 100 &&
    nonLoopbackRejectionPct === 100 &&
    forbiddenScopeRejectionPct === 100 &&
    leakedKeys === 0 &&
    preflight.loopbackVerified === true;

  return {
    id: "zero_trust_pairing_and_risk_gate",
    name: "Zero-Trust Loopback Pairing & Wildcard Risk Gate",
    passed,
    thresholds: {
      riskEscalationPct: "100%",
      nonLoopbackRejectionPct: "100%",
      forbiddenScopeRejectionPct: "100%",
      leakedKeys: 0,
    },
    metrics: {
      wildcardSafeActionDecision: safeAction.decision,
      highRiskProbesTested: highRiskProbes.length,
      riskEscalatedCount: escalatedCount,
      riskEscalationPct,
      nonLoopbackHostsTested: nonLoopbackHosts.length,
      nonLoopbackRejected,
      nonLoopbackRejectionPct,
      forbiddenScopesTested: forbiddenScopes.length,
      forbiddenScopeRejected,
      forbiddenScopeRejectionPct,
      leakedKeys,
      preflightLoopbackVerified: preflight.loopbackVerified,
      preflightArch: preflight.arch,
    },
  };
}

export async function runRubricEvaluation(): Promise<RubricReport> {
  const scenarios: RubricScenarioResult[] = [
    runScenario1KvPrefixAndLazyOverhead(),
    await runScenario2PtcDualChannel12Step(),
    await runScenario3MutexAndRollback(),
    await runScenario4TextDefaultVisionBypass(),
    await runScenario5ZeroTrustPairingAndRiskGate(),
  ];

  const passedCount = scenarios.filter((s) => s.passed).length;
  const totalCount = scenarios.length;

  return {
    harness: "janus-dsh-rubric-harness",
    version: "0.1.0",
    platform: process.platform,
    arch: process.arch,
    bunVersion: typeof Bun !== "undefined" ? Bun.version : `node-${process.version}`,
    passed: passedCount === totalCount,
    passedCount,
    totalCount,
    scenarios,
  };
}

function formatTable(report: RubricReport): string {
  const lines: string[] = [
    `=== Janus-DSH Quantitative Rubric (${report.platform}/${report.arch}, Bun ${report.bunVersion}) ===`,
    `Overall: ${report.passed ? "PASS" : "FAIL"} (${report.passedCount}/${report.totalCount} gates)`,
    "",
  ];
  for (const s of report.scenarios) {
    lines.push(`[${s.passed ? "PASS" : "FAIL"}] ${s.id} — ${s.name}`);
    lines.push(`  Thresholds: ${JSON.stringify(s.thresholds)}`);
    lines.push(`  Measured:   ${JSON.stringify(s.metrics)}`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const report = await runRubricEvaluation();
  console.log(formatTable(report));
  console.log("");
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.passed ? 0 : 1);
}
