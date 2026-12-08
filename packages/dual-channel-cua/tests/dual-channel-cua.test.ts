import { describe, expect, test } from "bun:test";
import type {
  AxElementNode,
  CuaWindowState,
  PolicyEvaluationRequest,
  PolicyEvaluator,
  PtcBatchRequest,
} from "@janus-dsh/shared-types";
import { JanusDshError } from "@janus-dsh/shared-types";
import {
  calculateBaselineTelemetry,
  calculateBatchTelemetry,
  computeCanonicalStateHash,
  DEFAULT_SCREENSHOT_BYTES,
  GhostWorkerChannel,
  InMemoryCuaEnvironment,
  LiveDomVerifyChannel,
  PtcBatchRunner,
  simulateBaselineTurnByTurn,
  StateSnapshotManager,
  WindowMutexManager,
} from "../src/index.ts";

function createSampleWindow(overrides?: Partial<CuaWindowState>): CuaWindowState {
  return {
    windowId: "win-browser-1",
    appName: "Chromium",
    title: "Dashboard",
    url: "https://app.local/dashboard",
    isFocused: false,
    isCanvasOnly: false,
    axNodes: [
      {
        element_token: "el_email",
        role: "textbox",
        label: "Email",
        value: "",
        valueType: "text",
        bounds: { x: 100, y: 120, width: 240, height: 32 },
        interactive: true,
      },
      {
        element_token: "el_submit",
        role: "button",
        label: "Save Changes",
        valueType: "button",
        bounds: { x: 100, y: 180, width: 140, height: 36 },
        interactive: true,
      },
      {
        element_token: "el_pay",
        role: "button",
        label: "Pay Now",
        valueType: "payment",
        bounds: { x: 260, y: 180, width: 140, height: 36 },
        interactive: true,
      },
    ],
    fields: {},
    domVersion: 1,
    ...overrides,
  };
}

describe("GhostWorkerChannel & InMemoryCuaEnvironment", () => {
  test("executes background steps with zero focus steals and zero screenshot bytes by default", () => {
    const env = new InMemoryCuaEnvironment();
    env.seedWindow(createSampleWindow({ windowId: "win-user", isFocused: true }));
    env.seedWindow(createSampleWindow({ windowId: "win-bg", isFocused: false }));
    expect(env.activeForegroundWindowId).toBe("win-user");

    const ghost = new GhostWorkerChannel(env);
    const res = ghost.executeStep("win-bg", {
      kind: "cua",
      tool: "type_text",
      element_token: "el_email",
      text: "alice@example.com",
    });

    expect(res.deliveryMode).toBe("background");
    expect(res.includeScreenshot).toBe(false);
    expect(res.focusStolen).toBe(false);
    expect(res.screenshotBytes).toBe(0);
    expect(env.activeForegroundWindowId).toBe("win-user");

    const updated = env.getWindowState("win-bg");
    expect(updated.fields.el_email).toBe("alice@example.com");
    expect(updated.domVersion).toBe(2);
  });

  test("foreground delivery steals focus and include_screenshot captures screenshot bytes", () => {
    const env = new InMemoryCuaEnvironment();
    env.seedWindow(createSampleWindow({ windowId: "win-user", isFocused: true }));
    env.seedWindow(createSampleWindow({ windowId: "win-target", isFocused: false }));

    const ghost = new GhostWorkerChannel(env);
    const res = ghost.executeStep("win-target", {
      kind: "cua",
      tool: "click",
      element_token: "el_submit",
      delivery_mode: "foreground",
      include_screenshot: true,
    });

    expect(res.focusStolen).toBe(true);
    expect(res.screenshotBytes).toBe(DEFAULT_SCREENSHOT_BYTES);
    expect(env.activeForegroundWindowId).toBe("win-target");
    expect(env.getWindowState("win-target").isFocused).toBe(true);
    expect(env.getWindowState("win-user").isFocused).toBe(false);
  });

  test("requires element_token unless allowCoordinateFallback is true with finite coordinates", () => {
    const env = new InMemoryCuaEnvironment();
    env.seedWindow(createSampleWindow());
    const ghost = new GhostWorkerChannel(env);

    expect(() =>
      ghost.executeStep("win-browser-1", {
        kind: "cua",
        tool: "click",
        coordinates: { x: 120, y: 190 },
      }),
    ).toThrow(JanusDshError);

    try {
      ghost.executeStep("win-browser-1", {
        kind: "cua",
        tool: "click",
      });
    } catch (err) {
      expect(err).toBeInstanceOf(JanusDshError);
      expect((err as JanusDshError).code).toBe("MISSING_ELEMENT_TOKEN");
    }

    expect(() =>
      ghost.executeStep("win-browser-1", {
        kind: "cua",
        tool: "click",
        allowCoordinateFallback: true,
      }),
    ).toThrow(JanusDshError);

    const fallbackRes = ghost.executeStep("win-browser-1", {
      kind: "cua",
      tool: "click",
      allowCoordinateFallback: true,
      coordinates: { x: 120, y: 190 },
    });
    expect(fallbackRes.focusStolen).toBe(false);
  });
});

describe("LiveDomVerifyChannel", () => {
  test("evaluates URL prefix, selector text, console errors, and failed requests", () => {
    const env = new InMemoryCuaEnvironment();
    env.seedWindow(createSampleWindow());
    env.seedSelectorText("win-browser-1", "#status", "Saved");

    const verifier = new LiveDomVerifyChannel(env);
    const passResult = verifier.verify("win-browser-1", {
      kind: "dom_verify",
      expectedUrlPrefix: "https://app.local/",
      expectedSelectorText: { "#status": "Saved" },
      requireZeroConsoleErrors: true,
      requireZeroFailedRequests: true,
    });

    expect(passResult.passed).toBe(true);
    expect(passResult.matchedAssertions).toBe(4);
    expect(passResult.consoleErrors).toEqual([]);
    expect(passResult.failedRequests).toBe(0);

    env.seedConsoleError("win-browser-1", "Uncaught TypeError: cannot read x");
    env.seedFailedRequest("win-browser-1", 2);

    const failResult = verifier.verify("win-browser-1", {
      kind: "dom_verify",
      expectedUrlPrefix: "https://app.local/",
      expectedSelectorText: { "#status": "Missing" },
      requireZeroConsoleErrors: true,
      requireZeroFailedRequests: true,
    });

    expect(failResult.passed).toBe(false);
    expect(failResult.failures.length).toBe(3);
    expect(failResult.consoleErrors).toEqual(["Uncaught TypeError: cannot read x"]);
    expect(failResult.failedRequests).toBe(2);

    env.clearDiagnostics("win-browser-1");
    const cleared = env.getDomDiagnostics("win-browser-1");
    expect(cleared.consoleErrors).toEqual([]);
    expect(cleared.failedRequests).toBe(0);
    expect(cleared.selectorText).toEqual({});
  });
});

describe("WindowMutexManager", () => {
  test("validates TTL, enforces exclusive locks, supports same-session re-entrancy, and reaps expired leases", () => {
    let clock = 1000;
    const mutex = new WindowMutexManager({ nowMs: () => clock, defaultTtlMs: 5000 });

    for (const badTtl of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      try {
        mutex.acquire("win-1", "sess-a", badTtl);
        throw new Error("Expected INVALID_LEASE_TTL");
      } catch (err) {
        expect(err).toBeInstanceOf(JanusDshError);
        expect((err as JanusDshError).code).toBe("INVALID_LEASE_TTL");
      }
    }

    const leaseA = mutex.acquire("win-1", "sess-a", 1000);
    expect(leaseA.expiresAtMs).toBe(2000);
    expect(mutex.isLocked("win-1")).toBe(true);

    // Same-session re-entrant acquire refreshes expiry without conflict
    clock = 1500;
    const refreshed = mutex.acquire("win-1", "sess-a", 1000);
    expect(refreshed.leaseToken).toBe(leaseA.leaseToken);
    expect(refreshed.expiresAtMs).toBe(2500);

    // Different session conflicts while active
    try {
      mutex.acquire("win-1", "sess-b", 1000);
      throw new Error("Expected WINDOW_LOCK_CONFLICT");
    } catch (err) {
      expect(err).toBeInstanceOf(JanusDshError);
      expect((err as JanusDshError).code).toBe("WINDOW_LOCK_CONFLICT");
    }

    // Wrong ownership on release
    try {
      mutex.release("win-1", "sess-b", leaseA.leaseToken);
      throw new Error("Expected LOCK_OWNERSHIP_MISMATCH");
    } catch (err) {
      expect((err as JanusDshError).code).toBe("LOCK_OWNERSHIP_MISMATCH");
    }
    try {
      mutex.release("win-1", "sess-a", "wrong-token");
      throw new Error("Expected LOCK_OWNERSHIP_MISMATCH");
    } catch (err) {
      expect((err as JanusDshError).code).toBe("LOCK_OWNERSHIP_MISMATCH");
    }

    // Expiry reaping & LOCK_EXPIRED on release
    clock = 2500;
    expect(mutex.isLocked("win-1")).toBe(false);
    try {
      mutex.release("win-1", "sess-a", leaseA.leaseToken);
      throw new Error("Expected LOCK_EXPIRED");
    } catch (err) {
      expect((err as JanusDshError).code).toBe("LOCK_EXPIRED");
    }

    // Second release after expiry throws LOCK_NOT_FOUND
    try {
      mutex.release("win-1", "sess-a", leaseA.leaseToken);
      throw new Error("Expected LOCK_NOT_FOUND");
    } catch (err) {
      expect((err as JanusDshError).code).toBe("LOCK_NOT_FOUND");
    }

    // Automatic reap on acquire when expired without prior release
    const leaseA2 = mutex.acquire("win-1", "sess-a", 500);
    clock = 3100;
    const leaseB = mutex.acquire("win-1", "sess-b", 500);
    expect(leaseB.sessionId).toBe("sess-b");
    expect(leaseB.leaseToken).not.toBe(leaseA2.leaseToken);
    mutex.release("win-1", "sess-b", leaseB.leaseToken);
    expect(mutex.isLocked("win-1")).toBe(false);
  });
});

describe("StateSnapshotManager", () => {
  test("deep-clones state on capture/rollback, computes canonical SHA-256 hash, and throws ROLLBACK_FAILED on error", () => {
    const snapshots = new StateSnapshotManager({ nowMs: () => 5000 });
    const state = createSampleWindow();
    const snap = snapshots.capture("win-browser-1", "sess-1", state);

    // Mutate original state and returned snapshot state after capture
    state.fields.injected = "mutated";
    state.axNodes[0]!.value = "mutated";
    snap.state.title = "Mutated Title";

    const stored = snapshots.getSnapshot(snap.snapshotId);
    expect(stored).toBeDefined();
    expect(stored!.state.fields).toEqual({});
    expect(stored!.state.axNodes[0]!.value).toBe("");
    expect(stored!.state.title).toBe("Dashboard");

    // Canonical hash is invariant to key insertion order
    const reordered: CuaWindowState = {
      domVersion: state.domVersion,
      fields: {},
      axNodes: createSampleWindow().axNodes,
      isCanvasOnly: false,
      isFocused: false,
      url: "https://app.local/dashboard",
      title: "Dashboard",
      appName: "Chromium",
      windowId: "win-browser-1",
    };
    expect(computeCanonicalStateHash(reordered)).toBe(snap.stateHash);

    let appliedTitle: string | undefined;
    const restored = snapshots.rollback(snap.snapshotId, (s) => {
      appliedTitle = s.title;
      // Mutating applied state does not corrupt stored snapshot
      s.title = "Caller Mutated";
    });
    expect(restored.stateHash).toBe(snap.stateHash);
    expect(restored.state.title).toBe("Dashboard");
    expect(appliedTitle).toBe("Dashboard");
    expect(snapshots.getSnapshot(snap.snapshotId)!.state.title).toBe("Dashboard");

    try {
      snapshots.rollback(snap.snapshotId, () => {
        throw new Error("disk failure");
      });
      throw new Error("Expected ROLLBACK_FAILED");
    } catch (err) {
      expect(err).toBeInstanceOf(JanusDshError);
      expect((err as JanusDshError).code).toBe("ROLLBACK_FAILED");
    }
  });
});

describe("PtcBatchRunner & Telemetry", () => {
  test("handles empty steps cleanly with COMMITTED and stepsExecuted: 0", async () => {
    const env = new InMemoryCuaEnvironment();
    env.seedWindow(createSampleWindow());
    const mutex = new WindowMutexManager();
    const runner = new PtcBatchRunner({ env, mutex });

    const res = await runner.executeBatch({
      sessionId: "sess-empty",
      windowId: "win-browser-1",
      steps: [],
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("COMMITTED");
    expect(res.stepsExecuted).toBe(0);
    expect(res.telemetry.roundTrips).toBe(1);
    expect(res.telemetry.screenshotBytes).toBe(0);
    expect(res.telemetry.focusSteals).toBe(0);
    expect(mutex.isLocked("win-browser-1")).toBe(false);
  });

  test("executes 12-step dual-channel batch and matches exact deterministic telemetry vs baseline", async () => {
    const env = new InMemoryCuaEnvironment();
    env.seedWindow(createSampleWindow({ windowId: "win-user", isFocused: true }));
    env.seedWindow(createSampleWindow({ windowId: "win-work", isFocused: false }));
    env.seedSelectorText("win-work", "#result", "OK");

    const runner = new PtcBatchRunner({ env });
    const steps: PtcBatchRequest["steps"] = [
      { kind: "cua", tool: "type_text", element_token: "el_email", text: "user@janus.dev" },
      { kind: "cua", tool: "click", element_token: "el_submit" },
      { kind: "cua", tool: "type_text", element_token: "el_email", text: "user2@janus.dev" },
      { kind: "cua", tool: "click", element_token: "el_submit" },
      { kind: "cua", tool: "scroll", element_token: "el_submit" },
      { kind: "cua", tool: "press_key", key: "Tab" },
      { kind: "cua", tool: "type_text", element_token: "el_email", text: "final@janus.dev" },
      { kind: "cua", tool: "double_click", element_token: "el_submit" },
      { kind: "cua", tool: "wait_for_element", element_token: "el_submit" },
      { kind: "cua", tool: "get_ax_tree" },
      { kind: "cua", tool: "click", element_token: "el_submit" },
      {
        kind: "dom_verify",
        expectedUrlPrefix: "https://app.local/",
        expectedSelectorText: { "#result": "OK" },
        requireZeroConsoleErrors: true,
        requireZeroFailedRequests: true,
      },
    ];

    const req: PtcBatchRequest = {
      sessionId: "sess-12",
      windowId: "win-work",
      steps,
    };

    const result = await runner.executeBatch(req);
    const baseline = runner.simulateBaselineTurnByTurn(req);

    expect(result.ok).toBe(true);
    expect(result.status).toBe("COMMITTED");
    expect(result.stepsExecuted).toBe(12);
    expect(result.domVerification?.passed).toBe(true);
    expect(result.telemetry).toEqual({
      mode: "janus_ptc_dual_channel",
      roundTrips: 1,
      inputTokens: 420 + 12 * 28,
      outputTokens: 85 + 12 * 18,
      screenshotBytes: 0,
      latencyMs: 45 + 12 * 12,
      focusSteals: 0,
      stepsExecuted: 12,
      rolledBack: false,
    });
    expect(env.activeForegroundWindowId).toBe("win-user");

    expect(baseline).toEqual({
      mode: "baseline_turn_by_turn",
      roundTrips: 13,
      inputTokens: 13 * 3250,
      outputTokens: 13 * 95,
      screenshotBytes: 12 * DEFAULT_SCREENSHOT_BYTES,
      latencyMs: 13 * 420,
      focusSteals: 11,
      stepsExecuted: 12,
      rolledBack: false,
    });

    // Direct helper parity check
    expect(calculateBatchTelemetry(12)).toEqual(result.telemetry);
    expect(calculateBaselineTelemetry(12, { focusSteals: 11 })).toEqual(baseline);
    expect(simulateBaselineTurnByTurn(req)).toEqual(baseline);
  });

  test("rolls back atomically on dom_verify or policy failure and restores exact pre-batch stateHash", async () => {
    const env = new InMemoryCuaEnvironment();
    const initial = createSampleWindow();
    env.seedWindow(initial);
    const initialHash = computeCanonicalStateHash(env.getWindowState("win-browser-1"));

    const mutex = new WindowMutexManager();
    const policyEvaluator: PolicyEvaluator = {
      evaluate(req: PolicyEvaluationRequest) {
        if (req.elementValueType === "payment") {
          return {
            decision: "REQUIRE_APPROVAL",
            matchedRule: "mcp(cua-driver/*)",
            riskTriggered: true,
            riskCategory: "payment",
            reason: "Payment action requires explicit approval",
          };
        }
        return {
          decision: "ALLOW",
          matchedRule: "mcp(cua-driver/*)",
          riskTriggered: false,
          reason: "Allowed",
        };
      },
    };

    const runner = new PtcBatchRunner({ env, mutex, policyEvaluator });

    // Policy block on step 1 after step 0 mutated state
    const policyFail = await runner.executeBatch({
      sessionId: "sess-policy",
      windowId: "win-browser-1",
      steps: [
        { kind: "cua", tool: "type_text", element_token: "el_email", text: "changed@test.dev" },
        { kind: "cua", tool: "click", element_token: "el_pay" },
      ],
    });

    expect(policyFail.ok).toBe(false);
    expect(policyFail.status).toBe("ROLLED_BACK");
    expect(policyFail.failedStepIndex).toBe(1);
    expect(policyFail.errorCode).toBe("POLICY_APPROVAL_REQUIRED");
    expect(policyFail.telemetry.rolledBack).toBe(true);
    expect(computeCanonicalStateHash(env.getWindowState("win-browser-1"))).toBe(initialHash);
    expect(mutex.isLocked("win-browser-1")).toBe(false);

    // DOM verification failure on step 1 triggers rollback
    env.seedConsoleError("win-browser-1", "500 Internal Server Error");
    const domFail = await runner.executeBatch({
      sessionId: "sess-dom",
      windowId: "win-browser-1",
      steps: [
        { kind: "cua", tool: "type_text", element_token: "el_email", text: "bad@test.dev" },
        { kind: "dom_verify", requireZeroConsoleErrors: true },
      ],
    });

    expect(domFail.ok).toBe(false);
    expect(domFail.status).toBe("ROLLED_BACK");
    expect(domFail.errorCode).toBe("DOM_VERIFICATION_FAILED");
    expect(computeCanonicalStateHash(env.getWindowState("win-browser-1"))).toBe(initialHash);
    expect(mutex.isLocked("win-browser-1")).toBe(false);

    // rollbackOnFailure: false leaves mutations intact
    const noRollbackFail = await runner.executeBatch({
      sessionId: "sess-no-rb",
      windowId: "win-browser-1",
      rollbackOnFailure: false,
      steps: [
        { kind: "cua", tool: "type_text", element_token: "el_email", text: "persisted@test.dev" },
        { kind: "dom_verify", requireZeroConsoleErrors: true },
      ],
    });

    expect(noRollbackFail.ok).toBe(false);
    expect(noRollbackFail.status).toBe("FAILED_NO_ROLLBACK");
    expect(noRollbackFail.telemetry.rolledBack).toBe(false);
    expect(env.getWindowState("win-browser-1").fields.el_email).toBe("persisted@test.dev");
    expect(mutex.isLocked("win-browser-1")).toBe(false);
  });

  test("triggers visionFallbackHook on empty-AX / canvas-only windows and rejects concurrent lock conflict", async () => {
    const env = new InMemoryCuaEnvironment();
    env.seedWindow(
      createSampleWindow({
        windowId: "win-canvas",
        isCanvasOnly: true,
        axNodes: [],
      }),
    );

    const synthesized: AxElementNode[] = [
      {
        element_token: "vis_canvas_btn_1",
        role: "button",
        label: "Canvas Confirm",
        valueType: "button",
        bounds: { x: 400, y: 300, width: 120, height: 40 },
        interactive: true,
      },
    ];

    const mutex = new WindowMutexManager();
    const runner = new PtcBatchRunner({
      env,
      mutex,
      visionFallbackHook: () => synthesized,
    });

    const res = await runner.executeBatch({
      sessionId: "sess-canvas",
      windowId: "win-canvas",
      steps: [
        { kind: "cua", tool: "get_ax_tree" },
        { kind: "cua", tool: "click", element_token: "vis_canvas_btn_1" },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.visionFallbackUsed).toBe(true);
    expect(env.getWindowState("win-canvas").axNodes.map((n) => n.element_token)).toContain(
      "vis_canvas_btn_1",
    );

    // Concurrent session conflict check
    const heldLease = mutex.acquire("win-canvas", "sess-holder");
    try {
      await runner.executeBatch({
        sessionId: "sess-intruder",
        windowId: "win-canvas",
        steps: [{ kind: "cua", tool: "get_ax_tree" }],
      });
      throw new Error("Expected WINDOW_LOCK_CONFLICT");
    } catch (err) {
      expect(err).toBeInstanceOf(JanusDshError);
      expect((err as JanusDshError).code).toBe("WINDOW_LOCK_CONFLICT");
    } finally {
      mutex.release("win-canvas", "sess-holder", heldLease.leaseToken);
    }
  });

  test("rejects concurrent same-session executeBatch in-flight and preserves outer same-session mutex lease", async () => {
    const env = new InMemoryCuaEnvironment();
    env.seedWindow(
      createSampleWindow({
        windowId: "win-reentrant",
        isCanvasOnly: true,
        axNodes: [],
      }),
    );

    const mutex = new WindowMutexManager();
    const runner = new PtcBatchRunner({
      env,
      mutex,
      visionFallbackHook: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return [
          {
            element_token: "el_ok",
            role: "button",
            label: "OK",
            bounds: { x: 0, y: 0, width: 20, height: 20 },
            interactive: true,
          },
        ];
      },
    });

    // 1. Concurrent same-session calls must reject the second caller without dropping the lock
    const p1 = runner.executeBatch({
      sessionId: "sess-1",
      windowId: "win-reentrant",
      steps: [{ kind: "cua", tool: "click", element_token: "el_ok" }],
    });

    let sameSessionRejected = false;
    try {
      await runner.executeBatch({
        sessionId: "sess-1",
        windowId: "win-reentrant",
        steps: [{ kind: "cua", tool: "click", element_token: "el_ok" }],
      });
    } catch (err) {
      if (err instanceof JanusDshError && err.code === "WINDOW_LOCK_CONFLICT") {
        sameSessionRejected = true;
      }
    }

    expect(sameSessionRejected).toBe(true);
    expect(mutex.isLocked("win-reentrant")).toBe(true);
    const res1 = await p1;
    expect(res1.ok).toBe(true);
    expect(mutex.isLocked("win-reentrant")).toBe(false);

    // 2. Outer same-session lease must remain locked after executeBatch completes
    const outerLease = mutex.acquire("win-reentrant", "sess-outer");
    const nestedRes = await runner.executeBatch({
      sessionId: "sess-outer",
      windowId: "win-reentrant",
      steps: [{ kind: "cua", tool: "click", element_token: "el_ok" }],
    });
    expect(nestedRes.ok).toBe(true);
    expect(mutex.isLocked("win-reentrant")).toBe(true);
    mutex.release("win-reentrant", "sess-outer", outerLease.leaseToken);
    expect(mutex.isLocked("win-reentrant")).toBe(false);
  });
});
