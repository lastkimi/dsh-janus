import {
  type AxElementNode,
  type CuaEnvironmentDriver,
  type CuaTelemetryRecord,
  type CuaWindowState,
  JanusDshError,
  type PolicyEvaluationRequest,
  type PolicyEvaluator,
  type PtcBatchRequest,
  type PtcBatchResult,
  type PtcBatchRunnerOptions,
  type VisionFallbackHook,
  type WindowLease,
  type WindowStateSnapshot,
} from "@janus-dsh/shared-types";
import { GhostWorkerChannel } from "./ghost-worker.ts";
import { LiveDomVerifyChannel } from "./live-dom-verify.ts";
import { StateSnapshotManager } from "./snapshot-rollback.ts";
import {
  calculateBatchTelemetry,
  simulateBaselineTurnByTurn as computeBaselineTurnByTurn,
} from "./telemetry.ts";
import { WindowMutexManager } from "./window-mutex.ts";

interface MutexLike {
  acquire(windowId: string, sessionId: string, ttlMs?: number): WindowLease;
  release(windowId: string, sessionId: string, leaseToken: string): void;
  isLocked?(windowId: string): boolean;
}

interface SnapshotManagerLike {
  capture(windowId: string, sessionId: string, state: CuaWindowState): WindowStateSnapshot;
  rollback(
    snapshotId: string,
    applyFn: (restoredState: CuaWindowState) => void | Promise<void>,
  ): WindowStateSnapshot | Promise<WindowStateSnapshot>;
}

function isMutexLike(value: unknown): value is MutexLike {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Partial<MutexLike>).acquire === "function" &&
    typeof (value as Partial<MutexLike>).release === "function"
  );
}

function isSnapshotManagerLike(value: unknown): value is SnapshotManagerLike {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Partial<SnapshotManagerLike>).capture === "function" &&
    typeof (value as Partial<SnapshotManagerLike>).rollback === "function"
  );
}

function mergeSynthesizedAxNodes(
  existing: AxElementNode[],
  synthesized: AxElementNode[],
): AxElementNode[] {
  const merged = [...existing];
  const seen = new Set(existing.map((n) => n.element_token));
  for (const node of synthesized) {
    if (!seen.has(node.element_token)) {
      seen.add(node.element_token);
      merged.push(node);
    }
  }
  return merged;
}

export class PtcBatchRunner {
  private readonly env: CuaEnvironmentDriver;
  private readonly mutex: MutexLike;
  private readonly snapshots: SnapshotManagerLike;
  private readonly policyEvaluator?: PolicyEvaluator;
  private readonly visionFallbackHook?: VisionFallbackHook;
  private readonly ghostWorker: GhostWorkerChannel;
  private readonly domVerifier: LiveDomVerifyChannel;
  private readonly inFlightWindows = new Set<string>();

  constructor(options: PtcBatchRunnerOptions) {
    this.env = options.env;
    this.mutex = isMutexLike(options.mutex) ? options.mutex : new WindowMutexManager();
    this.snapshots = isSnapshotManagerLike(options.snapshots)
      ? options.snapshots
      : new StateSnapshotManager();
    this.policyEvaluator = options.policyEvaluator;
    this.visionFallbackHook = options.visionFallbackHook;
    this.ghostWorker = new GhostWorkerChannel(this.env);
    this.domVerifier = new LiveDomVerifyChannel(this.env);
  }

  simulateBaselineTurnByTurn(req: PtcBatchRequest): CuaTelemetryRecord {
    return computeBaselineTurnByTurn(req);
  }

  async executeBatch(req: PtcBatchRequest): Promise<PtcBatchResult> {
    if (this.inFlightWindows.has(req.windowId)) {
      throw new JanusDshError(
        "WINDOW_LOCK_CONFLICT",
        `Window "${req.windowId}" already has an in-flight batch execution`,
        { windowId: req.windowId, sessionId: req.sessionId },
      );
    }

    this.inFlightWindows.add(req.windowId);
    let lease: WindowLease | undefined;
    let hadOuterLease = false;

    try {
      hadOuterLease =
        typeof this.mutex.isLocked === "function" ? this.mutex.isLocked(req.windowId) : false;
      lease = this.mutex.acquire(req.windowId, req.sessionId);

      const initialState = this.env.getWindowState(req.windowId);
      const snapshot = this.snapshots.capture(req.windowId, req.sessionId, initialState);

      const defaultDeliveryMode = req.delivery_mode ?? "background";
      const defaultIncludeScreenshot = req.include_screenshot ?? false;
      const rollbackOnFailure = req.rollbackOnFailure ?? true;

      if (req.steps.length === 0) {
        return {
          ok: true,
          status: "COMMITTED",
          stepsExecuted: 0,
          snapshotId: snapshot.snapshotId,
          visionFallbackUsed: false,
          telemetry: calculateBatchTelemetry({
            steps: 0,
            includeScreenshot: defaultIncludeScreenshot,
            screenshotBytes: 0,
            focusSteals: 0,
            rolledBack: false,
          }),
        };
      }

      let stepsExecuted = 0;
      let focusSteals = 0;
      let screenshotBytes = 0;
      let visionFallbackUsed = false;
      let visionFallbackAttempted = false;
      let lastDomVerification: PtcBatchResult["domVerification"];

      for (let i = 0; i < req.steps.length; i++) {
        const step = req.steps[i]!;

        if (step.kind === "cua") {
          let currentWindow = this.env.getWindowState(req.windowId);

          if (
            this.visionFallbackHook &&
            !visionFallbackAttempted &&
            (currentWindow.isCanvasOnly || currentWindow.axNodes.length === 0)
          ) {
            visionFallbackAttempted = true;
            const synthesized = await this.visionFallbackHook(currentWindow);
            visionFallbackUsed = true;
            if (synthesized.length > 0) {
              currentWindow = {
                ...currentWindow,
                axNodes: mergeSynthesizedAxNodes(currentWindow.axNodes, synthesized),
              };
              this.env.setWindowState(req.windowId, currentWindow);
            }
          }

          if (this.policyEvaluator) {
            const targetNode = step.element_token
              ? currentWindow.axNodes.find((n) => n.element_token === step.element_token)
              : undefined;

            const policyReq: PolicyEvaluationRequest = {
              serverName: "cua-driver",
              toolName: step.tool,
              arguments: {
                ...(step.element_token !== undefined ? { element_token: step.element_token } : {}),
                ...(step.text !== undefined ? { text: step.text } : {}),
                ...(step.key !== undefined ? { key: step.key } : {}),
                ...(step.coordinates !== undefined ? { coordinates: step.coordinates } : {}),
              },
              elementLabel: targetNode?.label,
              elementRole: targetNode?.role,
              elementValueType: targetNode?.valueType,
              targetUrl: currentWindow.url,
            };

            const policyResult = this.policyEvaluator.evaluate(policyReq);
            if (policyResult.decision !== "ALLOW") {
              const errorCode =
                policyResult.decision === "DENY" ? "POLICY_DENIED" : "POLICY_APPROVAL_REQUIRED";
              return await this.handleFailure({
                req,
                snapshotId: snapshot.snapshotId,
                rollbackOnFailure,
                stepsExecuted,
                failedStepIndex: i,
                errorCode,
                errorMessage: policyResult.reason,
                focusSteals,
                screenshotBytes,
                includeScreenshot: defaultIncludeScreenshot,
                visionFallbackUsed,
                domVerification: lastDomVerification,
              });
            }
          }

          try {
            const stepExec = this.ghostWorker.executeStep(req.windowId, step, {
              delivery_mode: defaultDeliveryMode,
              include_screenshot: defaultIncludeScreenshot,
            });
            stepsExecuted += 1;
            if (stepExec.focusStolen) {
              focusSteals += 1;
            }
            screenshotBytes += stepExec.screenshotBytes;

            if (
              stepExec.canvasFallbackNeeded &&
              this.visionFallbackHook &&
              !visionFallbackAttempted
            ) {
              visionFallbackAttempted = true;
              const afterWindow = this.env.getWindowState(req.windowId);
              const synthesized = await this.visionFallbackHook(afterWindow);
              visionFallbackUsed = true;
              if (synthesized.length > 0) {
                this.env.setWindowState(req.windowId, {
                  ...afterWindow,
                  axNodes: mergeSynthesizedAxNodes(afterWindow.axNodes, synthesized),
                });
              }
            }
          } catch (err) {
            const errorCode = err instanceof JanusDshError ? err.code : "CUA_EXECUTION_ERROR";
            const errorMessage = err instanceof Error ? err.message : String(err);
            return await this.handleFailure({
              req,
              snapshotId: snapshot.snapshotId,
              rollbackOnFailure,
              stepsExecuted,
              failedStepIndex: i,
              errorCode,
              errorMessage,
              focusSteals,
              screenshotBytes,
              includeScreenshot: defaultIncludeScreenshot,
              visionFallbackUsed,
              domVerification: lastDomVerification,
            });
          }
        } else {
          const verification = this.domVerifier.verify(req.windowId, step);
          lastDomVerification = {
            passed: verification.passed,
            consoleErrors: verification.consoleErrors,
            failedRequests: verification.failedRequests,
            matchedAssertions: verification.matchedAssertions,
          };

          if (!verification.passed) {
            return await this.handleFailure({
              req,
              snapshotId: snapshot.snapshotId,
              rollbackOnFailure,
              stepsExecuted,
              failedStepIndex: i,
              errorCode: "DOM_VERIFICATION_FAILED",
              errorMessage: verification.failures.join("; "),
              focusSteals,
              screenshotBytes,
              includeScreenshot: defaultIncludeScreenshot,
              visionFallbackUsed,
              domVerification: lastDomVerification,
            });
          }

          stepsExecuted += 1;
        }
      }

      return {
        ok: true,
        status: "COMMITTED",
        stepsExecuted,
        snapshotId: snapshot.snapshotId,
        ...(lastDomVerification ? { domVerification: lastDomVerification } : {}),
        visionFallbackUsed,
        telemetry: calculateBatchTelemetry({
          steps: stepsExecuted,
          includeScreenshot: defaultIncludeScreenshot,
          screenshotBytes,
          focusSteals,
          rolledBack: false,
        }),
      };
    } finally {
      try {
        if (lease && !hadOuterLease) {
          this.mutex.release(req.windowId, req.sessionId, lease.leaseToken);
        }
      } catch {
        // Ignore release errors if lease already expired during execution
      } finally {
        this.inFlightWindows.delete(req.windowId);
      }
    }
  }

  private async handleFailure(params: {
    req: PtcBatchRequest;
    snapshotId: string;
    rollbackOnFailure: boolean;
    stepsExecuted: number;
    failedStepIndex: number;
    errorCode: string;
    errorMessage: string;
    focusSteals: number;
    screenshotBytes: number;
    includeScreenshot: boolean;
    visionFallbackUsed: boolean;
    domVerification?: PtcBatchResult["domVerification"];
  }): Promise<PtcBatchResult> {
    if (params.rollbackOnFailure) {
      await this.snapshots.rollback(params.snapshotId, (restoredState) => {
        this.env.setWindowState(params.req.windowId, restoredState);
      });
      return {
        ok: false,
        status: "ROLLED_BACK",
        stepsExecuted: params.stepsExecuted,
        failedStepIndex: params.failedStepIndex,
        errorCode: params.errorCode,
        errorMessage: params.errorMessage,
        snapshotId: params.snapshotId,
        ...(params.domVerification ? { domVerification: params.domVerification } : {}),
        visionFallbackUsed: params.visionFallbackUsed,
        telemetry: calculateBatchTelemetry({
          steps: params.stepsExecuted,
          includeScreenshot: params.includeScreenshot,
          screenshotBytes: params.screenshotBytes,
          focusSteals: params.focusSteals,
          rolledBack: true,
        }),
      };
    }

    return {
      ok: false,
      status: "FAILED_NO_ROLLBACK",
      stepsExecuted: params.stepsExecuted,
      failedStepIndex: params.failedStepIndex,
      errorCode: params.errorCode,
      errorMessage: params.errorMessage,
      snapshotId: params.snapshotId,
      ...(params.domVerification ? { domVerification: params.domVerification } : {}),
      visionFallbackUsed: params.visionFallbackUsed,
      telemetry: calculateBatchTelemetry({
        steps: params.stepsExecuted,
        includeScreenshot: params.includeScreenshot,
        screenshotBytes: params.screenshotBytes,
        focusSteals: params.focusSteals,
        rolledBack: false,
      }),
    };
  }
}

export { computeBaselineTurnByTurn as simulateBaselineTurnByTurn };
