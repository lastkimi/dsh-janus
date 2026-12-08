import {
  calculateBatchTelemetry,
  GhostWorkerChannel,
  InMemoryCuaEnvironment,
  LiveDomVerifyChannel,
  StateSnapshotManager,
  WindowMutexManager,
} from "@janus-dsh/dual-channel-cua";
import {
  type AxElementNode,
  type CuaWindowState,
  JanusDshError,
  type PolicyEvaluationRequest,
  type PolicyEvaluator,
  type PtcBatchRequest,
  type PtcBatchResult,
  type PtcStepAction,
  type VisionFallbackHook,
  type WindowLease,
} from "@janus-dsh/shared-types";
import type { CdpRpcSession } from "./cdp-client.ts";

export interface CdpDualChannelBridgeOptions {
  session: CdpRpcSession;
  env?: InMemoryCuaEnvironment;
  mutex?: WindowMutexManager;
  snapshots?: StateSnapshotManager;
  policyEvaluator?: PolicyEvaluator;
  visionFallbackHook?: VisionFallbackHook;
}

export interface CdpExecuteBatchOptions {
  watchSelectors?: readonly string[];
}

interface RemoteDomSnapshotPayload {
  title: string;
  url: string;
  isCanvasOnly: boolean;
  axNodes: AxElementNode[];
  fields: Record<string, string>;
  selectorText: Record<string, string>;
}

function buildDomSnapshotExpression(selectors: readonly string[]): string {
  const encodedSelectors = JSON.stringify([...selectors]);
  return `(() => {
    const selectors = ${encodedSelectors};
    const nodes = Array.from(
      document.querySelectorAll('button, input, textarea, select, a[href], [role="button"], canvas')
    );
    const axNodes = [];
    const fields = {};
    let idx = 0;
    let nonCanvasInteractive = 0;
    let hasCanvas = false;

    for (const el of nodes) {
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'canvas') {
        hasCanvas = true;
      } else {
        nonCanvasInteractive += 1;
      }
      let token = el.getAttribute('data-janus-token');
      if (!token) {
        token = 'ax_cdp_' + idx;
        el.setAttribute('data-janus-token', token);
      }
      idx += 1;
      const inputType = (el.getAttribute('type') || '').toLowerCase();
      const hint = [
        el.getAttribute('name') || '',
        el.getAttribute('id') || '',
        el.getAttribute('aria-label') || '',
        el.getAttribute('placeholder') || '',
        el.getAttribute('autocomplete') || '',
        el.textContent || ''
      ].join(' ').toLowerCase();

      let valueType = 'text';
      if (tag === 'canvas') {
        valueType = 'canvas';
      } else if (tag === 'button' || tag === 'a' || el.getAttribute('role') === 'button' || inputType === 'submit' || inputType === 'button') {
        valueType = 'button';
      } else if (inputType === 'password' || hint.includes('password')) {
        valueType = 'password';
      } else if (/card|cvv|payment|checkout|pay\\b/.test(hint)) {
        valueType = 'payment';
      }

      const label = (
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        (tag === 'input' || tag === 'textarea' || tag === 'select' ? (el.getAttribute('name') || el.id) : el.textContent) ||
        tag
      ).trim();

      const rect = typeof el.getBoundingClientRect === 'function'
        ? el.getBoundingClientRect()
        : { x: 0, y: 0, width: 100, height: 32 };

      const val = typeof el.value === 'string' ? el.value : undefined;
      if (val !== undefined) {
        fields[token] = val;
      }

      axNodes.push({
        element_token: token,
        role: el.getAttribute('role') || (tag === 'canvas' ? 'canvas' : tag === 'a' ? 'link' : tag === 'input' ? 'textbox' : tag),
        label,
        ...(val !== undefined ? { value: val } : {}),
        valueType,
        bounds: {
          x: Math.round(rect.x || 0),
          y: Math.round(rect.y || 0),
          width: Math.round(rect.width || 100),
          height: Math.round(rect.height || 32),
        },
        interactive: tag !== 'canvas',
      });
    }

    const selectorText = {};
    for (const sel of selectors) {
      const match = document.querySelector(sel);
      if (match) {
        selectorText[sel] = (match.textContent || '').trim();
      }
    }

    return {
      title: document.title || '',
      url: location.href || '',
      isCanvasOnly: hasCanvas && nonCanvasInteractive === 0,
      axNodes,
      fields,
      selectorText,
    };
  })()`;
}

function buildRemoteActionExpression(step: Extract<PtcStepAction, { kind: "cua" }>): string {
  const payload = JSON.stringify({
    tool: step.tool,
    element_token: step.element_token ?? null,
    text: step.text ?? null,
    key: step.key ?? null,
  });

  return `(() => {
    const step = ${payload};
    if (!step.element_token) {
      return { applied: true };
    }
    const el = document.querySelector('[data-janus-token="' + step.element_token + '"]');
    if (!el) {
      throw new Error('Element token not found in remote DOM: ' + step.element_token);
    }
    if (step.tool === 'click' || step.tool === 'double_click') {
      if (typeof el.click === 'function') {
        el.click();
      } else {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
      return { applied: true };
    }
    if (step.tool === 'type_text') {
      el.value = step.text ?? '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { applied: true };
    }
    if (step.tool === 'press_key') {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: step.key || 'Enter', bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: step.key || 'Enter', bubbles: true }));
      return { applied: true };
    }
    return { applied: true };
  })()`;
}

function buildRollbackFieldsExpression(fields: Record<string, string>): string {
  const encoded = JSON.stringify(fields);
  return `(() => {
    const fields = ${encoded};
    for (const [token, val] of Object.entries(fields)) {
      const el = document.querySelector('[data-janus-token="' + token + '"]');
      if (el && 'value' in el) {
        el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    return { restoredCount: Object.keys(fields).length };
  })()`;
}

function collectWatchSelectors(
  steps: readonly PtcStepAction[],
  extraSelectors: readonly string[] = [],
): string[] {
  const selectors = new Set<string>(extraSelectors);
  for (const step of steps) {
    if (step.kind === "dom_verify" && step.expectedSelectorText) {
      for (const selector of Object.keys(step.expectedSelectorText)) {
        selectors.add(selector);
      }
    }
  }
  return [...selectors];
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

export class CdpDualChannelBridge {
  private readonly session: CdpRpcSession;
  readonly env: InMemoryCuaEnvironment;
  readonly mutex: WindowMutexManager;
  readonly snapshots: StateSnapshotManager;
  private readonly policyEvaluator?: PolicyEvaluator;
  private readonly visionFallbackHook?: VisionFallbackHook;
  private readonly ghostWorker: GhostWorkerChannel;
  private readonly domVerifier: LiveDomVerifyChannel;
  private readonly inFlightWindows = new Set<string>();
  private domVersionCounter = 1;

  constructor(options: CdpDualChannelBridgeOptions) {
    this.session = options.session;
    this.env = options.env ?? new InMemoryCuaEnvironment();
    this.mutex = options.mutex ?? new WindowMutexManager();
    this.snapshots = options.snapshots ?? new StateSnapshotManager();
    this.policyEvaluator = options.policyEvaluator;
    this.visionFallbackHook = options.visionFallbackHook;
    this.ghostWorker = new GhostWorkerChannel(this.env);
    this.domVerifier = new LiveDomVerifyChannel(this.env);
  }

  /**
   * Reads a zero-focus-steal, zero-screenshot DOM + diagnostic snapshot over CDP
   * and hydrates the local `InMemoryCuaEnvironment` window state.
   */
  async syncDomSnapshot(
    windowId: string,
    selectors: readonly string[] = [],
  ): Promise<CuaWindowState> {
    await this.session.enableDiagnostics();
    const remote = await this.session.evaluate<RemoteDomSnapshotPayload>(
      buildDomSnapshotExpression(selectors),
    );
    const diag = this.session.getDiagnostics();

    const state: CuaWindowState = {
      windowId,
      appName: "Chromium-CDP",
      title: remote?.title ?? "",
      url: remote?.url ?? "",
      isFocused: false,
      isCanvasOnly: Boolean(remote?.isCanvasOnly),
      axNodes: Array.isArray(remote?.axNodes) ? remote.axNodes : [],
      fields: remote?.fields ?? {},
      domVersion: this.domVersionCounter++,
    };

    this.env.seedWindow(state);
    this.env.clearDiagnostics(windowId);
    for (const [selector, text] of Object.entries(remote?.selectorText ?? {})) {
      this.env.seedSelectorText(windowId, selector, text);
    }
    for (const errMsg of diag.consoleErrors) {
      this.env.seedConsoleError(windowId, errMsg);
    }
    if (diag.failedRequests > 0) {
      this.env.seedFailedRequest(windowId, diag.failedRequests);
    }

    return this.env.getWindowState(windowId);
  }

  /**
   * Executes a multi-step CUA + live DOM verification batch inside 1 PTC turn over Chrome CDP.
   * Enforces window mutex, host risk gates, zero focus steals, zero screenshots, and atomic
   * remote + local rollback on verification or policy failures.
   */
  async executeBatch(
    req: PtcBatchRequest,
    options: CdpExecuteBatchOptions = {},
  ): Promise<PtcBatchResult> {
    if (this.inFlightWindows.has(req.windowId)) {
      throw new JanusDshError(
        "WINDOW_LOCK_CONFLICT",
        `Window "${req.windowId}" already has an in-flight CDP batch execution`,
        { windowId: req.windowId, sessionId: req.sessionId },
      );
    }

    this.inFlightWindows.add(req.windowId);
    let lease: WindowLease | undefined;
    let hadOuterLease = false;

    try {
      hadOuterLease = this.mutex.isLocked(req.windowId);
      lease = this.mutex.acquire(req.windowId, req.sessionId);

      const watchSelectors = collectWatchSelectors(req.steps, options.watchSelectors);
      const initialState = await this.syncDomSnapshot(req.windowId, watchSelectors);
      const snapshot = this.snapshots.capture(req.windowId, req.sessionId, initialState);
      const preActionFields = { ...initialState.fields };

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
                preActionFields,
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
            await this.session.evaluate(buildRemoteActionExpression(step));
            stepsExecuted += 1;
            if (stepExec.focusStolen) {
              focusSteals += 1;
            }
            screenshotBytes += stepExec.screenshotBytes;
          } catch (err) {
            const errorCode = err instanceof JanusDshError ? err.code : "CDP_EXECUTION_ERROR";
            const errorMessage = err instanceof Error ? err.message : String(err);
            return await this.handleFailure({
              req,
              snapshotId: snapshot.snapshotId,
              preActionFields,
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
          await this.syncDomSnapshot(req.windowId, watchSelectors);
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
              preActionFields,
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
        // Ignore release errors if lease already expired
      } finally {
        this.inFlightWindows.delete(req.windowId);
      }
    }
  }

  private async handleFailure(params: {
    req: PtcBatchRequest;
    snapshotId: string;
    preActionFields: Record<string, string>;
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
      await this.session.evaluate(buildRollbackFieldsExpression(params.preActionFields));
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
