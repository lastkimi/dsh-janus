import { describe, expect, test } from "bun:test";
import { MAX_LAZY_STUB_CHARS } from "@janus-dsh/shared-types";
import {
  runRubricEvaluation,
  runScenario1KvPrefixAndLazyOverhead,
  runScenario2PtcDualChannel12Step,
  runScenario3MutexAndRollback,
  runScenario4TextDefaultVisionBypass,
  runScenario5ZeroTrustPairingAndRiskGate,
} from "../rubric-harness.ts";

describe("Janus-DSH Quantitative Rubric Harness", () => {
  test("runRubricEvaluation passes all 5 gates with expected scenario IDs", async () => {
    const report = await runRubricEvaluation();
    expect(report.passed).toBe(true);
    expect(report.passedCount).toBe(5);
    expect(report.totalCount).toBe(5);
    expect(report.scenarios.map((s) => s.id)).toEqual([
      "kv_prefix_and_lazy_overhead",
      "ptc_dual_channel_12_step",
      "mutex_and_rollback",
      "text_default_vision_bypass",
      "zero_trust_pairing_and_risk_gate",
    ]);
    for (const s of report.scenarios) {
      expect(s.passed).toBe(true);
    }
  });

  test("Scenario 1: kv_prefix_and_lazy_overhead enforces 0 drift, <=160 stub, >=60% token reduction", () => {
    const s1 = runScenario1KvPrefixAndLazyOverhead();
    expect(s1.passed).toBe(true);
    expect(s1.metrics.prefixDriftBytes).toBe(0);
    expect(s1.metrics.sha256Changed).toBe(false);
    expect(Number(s1.metrics.maxStubChars)).toBeLessThanOrEqual(MAX_LAZY_STUB_CHARS);
    expect(Number(s1.metrics.tokenReductionPct)).toBeGreaterThanOrEqual(60);
    expect(s1.metrics.cuaCoreWhitelistCount).toBe(11);
  });

  test("Scenario 2: ptc_dual_channel_12_step enforces >=85% round-trip reduction, >=60% output token reduction, 0 screenshots, 0 focus steals", async () => {
    const s2 = await runScenario2PtcDualChannel12Step();
    expect(s2.passed).toBe(true);
    expect(s2.metrics.baselineRoundTrips).toBe(13);
    expect(s2.metrics.janusRoundTrips).toBe(1);
    expect(Number(s2.metrics.roundTripReductionPct)).toBeGreaterThanOrEqual(85);
    expect(Number(s2.metrics.outputTokenReductionPct)).toBeGreaterThanOrEqual(60);
    expect(s2.metrics.janusScreenshotBytes).toBe(0);
    expect(s2.metrics.janusFocusSteals).toBe(0);
    expect(s2.metrics.domVerifyPassed).toBe(true);
  });

  test("Scenario 3: mutex_and_rollback enforces 100% conflict rejection and 100% stateHash match after rollback", async () => {
    const s3 = await runScenario3MutexAndRollback();
    expect(s3.passed).toBe(true);
    expect(s3.metrics.conflictRejectionPct).toBe(100);
    expect(s3.metrics.failedBatchStatus).toBe("ROLLED_BACK");
    expect(s3.metrics.stateHashMatchPct).toBe(100);
    expect(s3.metrics.lockReleasedAfterBatch).toBe(true);
  });

  test("Scenario 4: text_default_vision_bypass enforces 100% admission, sidecar/OCR fallback, and empty-AX canvas recovery", async () => {
    const s4 = await runScenario4TextDefaultVisionBypass();
    expect(s4.passed).toBe(true);
    expect(s4.metrics.admissionSuccessRatePct).toBe(100);
    expect(s4.metrics.trappedTextDefaultDetected).toBe(true);
    expect(s4.metrics.localOcrFallbackRoute).toBe("LOCAL_OCR_FALLBACK");
    expect(s4.metrics.emptyAxCanvasFallbackTriggered).toBe(true);
    expect(Number(s4.metrics.synthesizedCanvasElements)).toBeGreaterThanOrEqual(2);
  });

  test("Scenario 5: zero_trust_pairing_and_risk_gate enforces 100% risk escalation, 100% non-loopback/scope rejection, and 0 leaked keys", async () => {
    const s5 = await runScenario5ZeroTrustPairingAndRiskGate();
    expect(s5.passed).toBe(true);
    expect(s5.metrics.wildcardSafeActionDecision).toBe("ALLOW");
    expect(s5.metrics.riskEscalationPct).toBe(100);
    expect(s5.metrics.nonLoopbackRejectionPct).toBe(100);
    expect(s5.metrics.forbiddenScopeRejectionPct).toBe(100);
    expect(s5.metrics.leakedKeys).toBe(0);
    expect(s5.metrics.preflightLoopbackVerified).toBe(true);
  });

  test("CLI execution exits 0 and emits valid JSON report", async () => {
    const proc = Bun.spawn(["bun", "run", "benchmarks/rubric-harness.ts"], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    expect(exitCode).toBe(0);
    const jsonStart = stdout.indexOf('\n{\n  "harness":');
    expect(jsonStart).toBeGreaterThan(-1);
    const parsed = JSON.parse(stdout.slice(jsonStart + 1)) as {
      passed: boolean;
      passedCount: number;
      totalCount: number;
    };
    expect(parsed.passed).toBe(true);
    expect(parsed.passedCount).toBe(5);
    expect(parsed.totalCount).toBe(5);
  });
});
