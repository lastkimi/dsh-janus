// packages/shared-types/src/index.ts

export type DshProfile = "web" | "desktop" | "acp";

export type Modality = "text" | "image" | "audio" | "pdf";

export type RiskCategory = "payment" | "credentials" | "destructive";

export type PolicyDecision = "ALLOW" | "REQUIRE_APPROVAL" | "DENY";

export type DeliveryMode = "background" | "foreground";

export type VisionRouteKind =
  | "PASS_THROUGH_NATIVE_VISION"
  | "SIDECAR_VISION_MCP"
  | "LOCAL_OCR_FALLBACK";

export const CUA_CORE_WHITELIST = [
  "click",
  "double_click",
  "type_text",
  "press_key",
  "scroll",
  "focus_window",
  "list_windows",
  "get_ax_tree",
  "find_element",
  "drag",
  "wait_for_element",
] as const;

export type CuaCoreToolName = (typeof CUA_CORE_WHITELIST)[number];

export const MAX_LAZY_STUB_CHARS = 160;
export const DEFAULT_LOOPBACK_HOST = "127.0.0.1";
export const DEFAULT_DSH_PORT = 3080;

export class JanusDshError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "JanusDshError";
    this.code = code;
    this.details = details;
  }
}

// --- MCP Bridge Contracts ---

export interface RawMcpServerEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  transport?: "stdio" | "sse" | "streamable-http";
  disabled?: boolean;
  allowEnvKeys?: string[];
  profiles?: DshProfile[];
}

export interface RawMcpConfigFile {
  mcpServers: Record<string, RawMcpServerEntry>;
}

export interface SanitizedMcpServerConfig {
  serverName: string;
  transport: "stdio" | "sse" | "streamable-http";
  command?: string;
  args: string[];
  url?: string;
  env: Record<string, string>;
  redactedEnvKeys: string[];
  profiles: DshProfile[];
  disabled: boolean;
  configHash: string;
}

export interface McpToolSchema {
  serverName: string;
  toolName: string;
  qualifiedName: string; // e.g., mcp__cua-driver__click
  description: string;
  inputSchema: Record<string, unknown>;
  estimatedTokens: number;
}

export interface LazyToolStub {
  serverName: string;
  stubName: string; // mcp__<server>__load_tools
  description: string; // MUST be <= 160 chars
  availableTools: string[];
}

export interface FrozenPrefixSnapshot {
  systemPrompt: string;
  staticTools: Array<LazyToolStub | McpToolSchema>;
  canonicalPayload: string;
  byteLength: number;
  sha256: string;
}

export interface PolicyEvaluationRequest {
  serverName: string;
  toolName: string;
  arguments: Record<string, unknown>;
  elementLabel?: string;
  elementRole?: string;
  elementValueType?: string;
  targetUrl?: string;
  targetPath?: string;
}

export interface PolicyEvaluationResult {
  decision: PolicyDecision;
  matchedRule: string;
  riskTriggered: boolean;
  riskCategory?: RiskCategory;
  reason: string;
}

// --- Dual-Channel CUA Contracts ---

export interface AxElementNode {
  element_token: string;
  role: string;
  label: string;
  value?: string;
  valueType?: "text" | "password" | "payment" | "button" | "canvas";
  bounds: { x: number; y: number; width: number; height: number };
  interactive: boolean;
}

export interface CuaWindowState {
  windowId: string;
  appName: string;
  title: string;
  url?: string;
  isFocused: boolean;
  isCanvasOnly: boolean;
  axNodes: AxElementNode[];
  fields: Record<string, string>;
  domVersion: number;
}

export interface WindowStateSnapshot {
  snapshotId: string;
  windowId: string;
  sessionId: string;
  capturedAtMs: number;
  state: CuaWindowState;
  stateHash: string;
}

export interface WindowLease {
  leaseToken: string;
  windowId: string;
  sessionId: string;
  acquiredAtMs: number;
  expiresAtMs: number;
}

export type PtcStepAction =
  | {
      kind: "cua";
      tool: CuaCoreToolName;
      element_token?: string;
      text?: string;
      key?: string;
      coordinates?: { x: number; y: number };
      allowCoordinateFallback?: boolean;
      delivery_mode?: DeliveryMode; // defaults to "background"
      include_screenshot?: boolean; // defaults to false
    }
  | {
      kind: "dom_verify";
      expectedUrlPrefix?: string;
      expectedSelectorText?: Record<string, string>;
      requireZeroConsoleErrors?: boolean;
      requireZeroFailedRequests?: boolean;
    };

export interface PtcBatchRequest {
  sessionId: string;
  windowId: string;
  steps: PtcStepAction[];
  rollbackOnFailure?: boolean; // defaults to true
  delivery_mode?: DeliveryMode; // defaults to "background"
  include_screenshot?: boolean; // defaults to false
}

export interface CuaTelemetryRecord {
  mode: "baseline_turn_by_turn" | "janus_ptc_dual_channel";
  roundTrips: number;
  inputTokens: number;
  outputTokens: number;
  screenshotBytes: number;
  latencyMs: number;
  focusSteals: number;
  stepsExecuted: number;
  rolledBack: boolean;
}

export interface PtcBatchResult {
  ok: boolean;
  status: "COMMITTED" | "ROLLED_BACK" | "FAILED_NO_ROLLBACK";
  stepsExecuted: number;
  failedStepIndex?: number;
  errorCode?: string;
  errorMessage?: string;
  snapshotId: string;
  domVerification?: {
    passed: boolean;
    consoleErrors: string[];
    failedRequests: number;
    matchedAssertions: number;
  };
  visionFallbackUsed: boolean;
  telemetry: CuaTelemetryRecord;
}

// --- Cross-Module Driver & Hook Contracts ---

export interface DomDiagnosticSnapshot {
  url: string;
  selectorText: Record<string, string>;
  consoleErrors: string[];
  failedRequests: number;
}

export interface PolicyEvaluator {
  evaluate(req: PolicyEvaluationRequest): PolicyEvaluationResult;
}

export type VisionFallbackHook = (
  window: CuaWindowState
) => Promise<AxElementNode[]> | AxElementNode[];

export interface CuaEnvironmentDriver {
  readonly activeForegroundWindowId: string;
  getWindowState(windowId: string): CuaWindowState;
  setWindowState(windowId: string, state: CuaWindowState): void;
  getDomDiagnostics(windowId: string): DomDiagnosticSnapshot;
  applyCuaAction(
    windowId: string,
    step: Extract<PtcStepAction, { kind: "cua" }>,
    deliveryMode: DeliveryMode
  ): {
    focusStolen: boolean;
    screenshotBytes: number;
    canvasFallbackNeeded: boolean;
  };
}

export interface PtcBatchRunnerOptions {
  env: CuaEnvironmentDriver;
  mutex?: unknown;
  snapshots?: unknown;
  policyEvaluator?: PolicyEvaluator;
  visionFallbackHook?: VisionFallbackHook;
}

// --- Multimodal Gateway Contracts ---

export interface AttachmentPayloadInput {
  filename: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "application/pdf";
  bytes: Uint8Array;
  source: "user_upload" | "empty_ax_canvas" | "browser_capture";
  windowId?: string;
}

export interface ImmutableAttachmentHandle {
  readonly handleId: string; // att_<16 hex>
  readonly filename: string;
  readonly mimeType: AttachmentPayloadInput["mimeType"];
  readonly byteLength: number;
  readonly sha256: string;
  readonly source: AttachmentPayloadInput["source"];
  readonly createdAtMs: number;
}

export interface ModelModalityConfig {
  modelId: string;
  adapter: "llm-deepseek" | "llm-pi-ai" | "custom";
  inputModalities: Modality[];
}

export interface VisionSynthesisOutput {
  provider: "native_vision" | "sidecar_vision_mcp" | "local_ocr_fallback";
  summary: string;
  extractedText: string[];
  detectedElements: Array<{
    suggestedToken: string;
    role: string;
    label: string;
    bounds: { x: number; y: number; width: number; height: number };
  }>;
}

export interface VisionBypassAdmissionResult {
  admitted: true; // Never rejects with MODEL_DOES_NOT_SUPPORT_IMAGES
  route: VisionRouteKind;
  trappedTextDefault: boolean;
  handle: ImmutableAttachmentHandle;
  synthesis: VisionSynthesisOutput;
  injectedTextPromptBlock: string;
}

// --- Intel Mac Launcher & Pairing Contracts ---

export interface PreflightCheckItem {
  name: string;
  passed: boolean;
  severity: "blocker" | "warning" | "info";
  detail: string;
}

export interface IntelMacPreflightReport {
  ready: boolean;
  platform: string;
  arch: string;
  osVersion: string;
  rosettaTranslated: boolean;
  bindHost: string;
  port: number;
  loopbackVerified: boolean;
  checks: PreflightCheckItem[];
}

export type PairingScope =
  | "cua:read"
  | "cua:execute"
  | "mcp:status"
  | "mcp:invoke"
  | "session:read"
  | "vision:attach";

export interface ScopedPairingTokenClaims {
  jti: string;
  clientId: string;
  origin: string;
  scopes: PairingScope[];
  issuedAtSec: number;
  expiresAtSec: number;
}

export interface PairingChallengeRequest {
  clientId: string;
  origin: string;
  scopes: PairingScope[];
  ttlSeconds?: number;
}

export interface PairingChallengeResult {
  code: string;
  clientId: string;
  origin: string;
  scopes: PairingScope[];
  expiresAtSec: number;
  ttlSeconds: number;
}

export interface PairingExchangeResult {
  token: string;
  claims: ScopedPairingTokenClaims;
}
