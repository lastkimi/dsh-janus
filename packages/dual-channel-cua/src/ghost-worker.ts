import {
  CUA_CORE_WHITELIST,
  type CuaCoreToolName,
  type CuaEnvironmentDriver,
  type CuaWindowState,
  type DeliveryMode,
  type DomDiagnosticSnapshot,
  JanusDshError,
  type PtcStepAction,
} from "@janus-dsh/shared-types";
import { deepCloneWindowState } from "./snapshot-rollback.ts";

const ELEMENT_TARGETED_TOOLS = new Set<CuaCoreToolName>([
  "click",
  "double_click",
  "type_text",
  "drag",
]);

const CUA_TOOL_SET = new Set<string>(CUA_CORE_WHITELIST);

export interface GhostWorkerStepResult {
  tool: CuaCoreToolName;
  deliveryMode: DeliveryMode;
  includeScreenshot: boolean;
  focusStolen: boolean;
  screenshotBytes: number;
  canvasFallbackNeeded: boolean;
}

export class InMemoryCuaEnvironment implements CuaEnvironmentDriver {
  private readonly windows = new Map<string, CuaWindowState>();
  private readonly diagnostics = new Map<string, DomDiagnosticSnapshot>();
  private _activeForegroundWindowId = "__host_foreground__";

  get activeForegroundWindowId(): string {
    return this._activeForegroundWindowId;
  }

  seedWindow(state: CuaWindowState): void {
    const cloned = deepCloneWindowState(state);
    this.windows.set(cloned.windowId, cloned);
    if (!this.diagnostics.has(cloned.windowId)) {
      this.diagnostics.set(cloned.windowId, {
        url: cloned.url ?? "",
        selectorText: {},
        consoleErrors: [],
        failedRequests: 0,
      });
    } else {
      const existingDiag = this.diagnostics.get(cloned.windowId)!;
      existingDiag.url = cloned.url ?? existingDiag.url;
    }
    if (cloned.isFocused) {
      this._activeForegroundWindowId = cloned.windowId;
    }
  }

  setActiveForegroundWindow(windowId: string): void {
    this._activeForegroundWindowId = windowId;
    for (const [id, win] of this.windows.entries()) {
      win.isFocused = id === windowId;
    }
  }

  seedConsoleError(windowId: string, message: string): void {
    const diag = this.ensureDiagnostics(windowId);
    diag.consoleErrors.push(message);
  }

  seedFailedRequest(windowId: string, count = 1): void {
    const diag = this.ensureDiagnostics(windowId);
    diag.failedRequests += Math.max(0, Math.trunc(count));
  }

  seedSelectorText(windowId: string, selector: string, text: string): void {
    const diag = this.ensureDiagnostics(windowId);
    diag.selectorText[selector] = text;
  }

  setCanvasOnly(windowId: string, isCanvasOnly: boolean): void {
    const win = this.windows.get(windowId);
    if (!win) {
      throw new JanusDshError("WINDOW_NOT_FOUND", `Window "${windowId}" is not registered`, {
        windowId,
      });
    }
    win.isCanvasOnly = isCanvasOnly;
  }

  clearDiagnostics(windowId: string): void {
    const win = this.windows.get(windowId);
    this.diagnostics.set(windowId, {
      url: win?.url ?? "",
      selectorText: {},
      consoleErrors: [],
      failedRequests: 0,
    });
  }

  getWindowState(windowId: string): CuaWindowState {
    const win = this.windows.get(windowId);
    if (!win) {
      throw new JanusDshError("WINDOW_NOT_FOUND", `Window "${windowId}" is not registered`, {
        windowId,
      });
    }
    return deepCloneWindowState(win);
  }

  setWindowState(windowId: string, state: CuaWindowState): void {
    const cloned = deepCloneWindowState(state);
    this.windows.set(windowId, cloned);
    const diag = this.diagnostics.get(windowId);
    if (diag) {
      diag.url = cloned.url ?? "";
    }
  }

  getDomDiagnostics(windowId: string): DomDiagnosticSnapshot {
    const win = this.windows.get(windowId);
    if (!win) {
      throw new JanusDshError("WINDOW_NOT_FOUND", `Window "${windowId}" is not registered`, {
        windowId,
      });
    }
    const diag = this.ensureDiagnostics(windowId);
    return {
      url: win.url ?? diag.url,
      selectorText: { ...diag.selectorText },
      consoleErrors: [...diag.consoleErrors],
      failedRequests: diag.failedRequests,
    };
  }

  applyCuaAction(
    windowId: string,
    step: Extract<PtcStepAction, { kind: "cua" }>,
    deliveryMode: DeliveryMode,
  ): {
    focusStolen: boolean;
    screenshotBytes: number;
    canvasFallbackNeeded: boolean;
  } {
    const win = this.windows.get(windowId);
    if (!win) {
      throw new JanusDshError("WINDOW_NOT_FOUND", `Window "${windowId}" is not registered`, {
        windowId,
      });
    }

    let focusStolen = false;
    if (deliveryMode === "foreground") {
      if (this._activeForegroundWindowId !== windowId) {
        focusStolen = true;
      }
      this.setActiveForegroundWindow(windowId);
    }

    const targetNode = step.element_token
      ? win.axNodes.find((node) => node.element_token === step.element_token)
      : undefined;

    switch (step.tool) {
      case "type_text": {
        const value = step.text ?? "";
        if (targetNode) {
          targetNode.value = value;
        }
        const fieldKey = step.element_token ?? targetNode?.label ?? "text_input";
        win.fields[fieldKey] = value;
        win.domVersion += 1;
        break;
      }
      case "click":
      case "double_click":
      case "drag":
      case "press_key":
      case "scroll": {
        const key = step.element_token ?? step.tool;
        win.fields[`last_${step.tool}`] = key;
        if (step.tool === "press_key" && step.key) {
          win.fields.last_key = step.key;
        }
        win.domVersion += 1;
        break;
      }
      case "focus_window": {
        if (deliveryMode === "foreground") {
          win.isFocused = true;
        }
        win.domVersion += 1;
        break;
      }
      case "list_windows":
      case "get_ax_tree":
      case "find_element":
      case "wait_for_element": {
        // Read-only / query actions do not mutate DOM version
        break;
      }
    }

    const screenshotBytes = step.include_screenshot === true ? 184_320 : 0;
    const canvasFallbackNeeded = win.isCanvasOnly || win.axNodes.length === 0;

    return {
      focusStolen,
      screenshotBytes,
      canvasFallbackNeeded,
    };
  }

  private ensureDiagnostics(windowId: string): DomDiagnosticSnapshot {
    let diag = this.diagnostics.get(windowId);
    if (!diag) {
      const win = this.windows.get(windowId);
      diag = {
        url: win?.url ?? "",
        selectorText: {},
        consoleErrors: [],
        failedRequests: 0,
      };
      this.diagnostics.set(windowId, diag);
    }
    return diag;
  }
}

export class GhostWorkerChannel {
  private readonly env: CuaEnvironmentDriver;

  constructor(env: CuaEnvironmentDriver) {
    this.env = env;
  }

  executeStep(
    windowId: string,
    step: Extract<PtcStepAction, { kind: "cua" }>,
    defaults?: { delivery_mode?: DeliveryMode; include_screenshot?: boolean },
  ): GhostWorkerStepResult {
    if (!CUA_TOOL_SET.has(step.tool)) {
      throw new JanusDshError(
        "UNSUPPORTED_CUA_TOOL",
        `CUA tool "${String(step.tool)}" is not in CUA_CORE_WHITELIST`,
        { tool: step.tool },
      );
    }

    const deliveryMode: DeliveryMode =
      step.delivery_mode ?? defaults?.delivery_mode ?? "background";
    const includeScreenshot =
      step.include_screenshot ?? defaults?.include_screenshot ?? false;

    const hasToken =
      typeof step.element_token === "string" && step.element_token.trim().length > 0;

    if (ELEMENT_TARGETED_TOOLS.has(step.tool) && !hasToken) {
      if (step.allowCoordinateFallback !== true) {
        throw new JanusDshError(
          "MISSING_ELEMENT_TOKEN",
          `CUA tool "${step.tool}" requires element_token unless allowCoordinateFallback is true`,
          { tool: step.tool, windowId },
        );
      }
      if (
        !step.coordinates ||
        !Number.isFinite(step.coordinates.x) ||
        !Number.isFinite(step.coordinates.y)
      ) {
        throw new JanusDshError(
          "MISSING_COORDINATES",
          `CUA tool "${step.tool}" with allowCoordinateFallback requires finite coordinates`,
          { tool: step.tool, windowId },
        );
      }
    }

    const normalizedStep: Extract<PtcStepAction, { kind: "cua" }> = {
      ...step,
      delivery_mode: deliveryMode,
      include_screenshot: includeScreenshot,
    };

    const result = this.env.applyCuaAction(windowId, normalizedStep, deliveryMode);

    return {
      tool: step.tool,
      deliveryMode,
      includeScreenshot,
      focusStolen: deliveryMode === "background" ? false : result.focusStolen,
      screenshotBytes: includeScreenshot ? result.screenshotBytes : 0,
      canvasFallbackNeeded: result.canvasFallbackNeeded,
    };
  }
}
