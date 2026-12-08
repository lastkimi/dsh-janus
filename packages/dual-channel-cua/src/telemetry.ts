import type { CuaTelemetryRecord, PtcBatchRequest } from "@janus-dsh/shared-types";

export const DEFAULT_SCREENSHOT_BYTES = 184_320;

export interface BatchTelemetryOptions {
  steps?: number;
  stepsExecuted?: number;
  includeScreenshot?: boolean;
  include_screenshot?: boolean;
  screenshotBytes?: number;
  focusSteals?: number;
  rolledBack?: boolean;
}

export interface BaselineTelemetryOptions {
  steps?: number;
  stepsExecuted?: number;
  focusSteals?: number;
  rolledBack?: boolean;
}

export function calculateBatchTelemetry(
  stepsOrOptions: number | BatchTelemetryOptions,
  extraOptions?: Omit<BatchTelemetryOptions, "steps" | "stepsExecuted">,
): CuaTelemetryRecord {
  const opts: BatchTelemetryOptions =
    typeof stepsOrOptions === "number"
      ? { steps: stepsOrOptions, ...extraOptions }
      : stepsOrOptions;

  const steps = Math.max(0, Math.trunc(opts.steps ?? opts.stepsExecuted ?? 0));
  const includeScreenshot = opts.includeScreenshot ?? opts.include_screenshot ?? false;
  const screenshotBytes =
    opts.screenshotBytes !== undefined
      ? opts.screenshotBytes
      : includeScreenshot
        ? steps * DEFAULT_SCREENSHOT_BYTES
        : 0;

  return {
    mode: "janus_ptc_dual_channel",
    roundTrips: 1,
    inputTokens: 420 + steps * 28,
    outputTokens: 85 + steps * 18,
    screenshotBytes,
    latencyMs: 45 + steps * 12,
    focusSteals: opts.focusSteals ?? 0,
    stepsExecuted: steps,
    rolledBack: opts.rolledBack ?? false,
  };
}

export function calculateBaselineTelemetry(
  stepsOrOptions: number | BaselineTelemetryOptions,
  extraOptions?: Omit<BaselineTelemetryOptions, "steps" | "stepsExecuted">,
): CuaTelemetryRecord {
  const opts: BaselineTelemetryOptions =
    typeof stepsOrOptions === "number"
      ? { steps: stepsOrOptions, ...extraOptions }
      : stepsOrOptions;

  const steps = Math.max(0, Math.trunc(opts.steps ?? opts.stepsExecuted ?? 0));

  return {
    mode: "baseline_turn_by_turn",
    roundTrips: steps + 1,
    inputTokens: (steps + 1) * (2400 + 850),
    outputTokens: (steps + 1) * 95,
    screenshotBytes: steps * DEFAULT_SCREENSHOT_BYTES,
    latencyMs: (steps + 1) * 420,
    focusSteals: opts.focusSteals ?? steps,
    stepsExecuted: steps,
    rolledBack: opts.rolledBack ?? false,
  };
}

export function simulateBaselineTurnByTurn(req: PtcBatchRequest): CuaTelemetryRecord {
  const steps = req.steps.length;
  const cuaSteps = req.steps.filter((step) => step.kind === "cua").length;
  return calculateBaselineTelemetry({
    steps,
    focusSteals: cuaSteps,
    rolledBack: false,
  });
}
