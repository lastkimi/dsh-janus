import {
  CdpDualChannelBridge,
  CdpRpcSession,
  DEFAULT_CDP_PORT,
  discoverCdpTargets,
} from "@janus-dsh/cdp-driver";
import {
  InMemoryCuaEnvironment,
  PtcBatchRunner,
  StateSnapshotManager,
  WindowMutexManager,
} from "@janus-dsh/dual-channel-cua";
import {
  generateCordisPatchYaml,
  runIntelMacPreflight,
  validateLoopbackHost,
} from "@janus-dsh/intel-mac-launcher";
import { LazyToolRegistry, NamespacePolicyEngine } from "@janus-dsh/mcp-bridge";
import {
  AttachmentAdmissionGateway,
  AttachmentHandleRegistry,
} from "@janus-dsh/multimodal-gateway";
import {
  type AttachmentPayloadInput,
  DEFAULT_DSH_PORT,
  type DeliveryMode,
  type FrozenPrefixSnapshot,
  JanusDshError,
  MAX_LAZY_STUB_CHARS,
  type Modality,
  type PtcBatchRequest,
  type PtcStepAction,
} from "@janus-dsh/shared-types";

export const name = "janus";
export const inject = ["tools"] as const;

export interface JanusPluginConfig {
  cdpHost: string;
  cdpPort: number;
  dshHost: string;
  dshPort: number;
  deliveryMode: DeliveryMode;
  maxStubChars: number;
  enableVisionBypass: boolean;
  enableRiskGate: boolean;
  blockHighRisk: boolean;
  wildcardAllowServers: string[];
}

export interface ResolvedJanusPluginConfig extends JanusPluginConfig {
  readonly cdpHost: string;
  readonly dshHost: string;
}

export interface DshToolContentBlock {
  type: "text";
  text: string;
}

export interface DshToolCallView {
  card: "generic";
  title: string;
  kind?: "read" | "execute" | "other";
  rawInput?: unknown;
}

export interface DshToolExecutionContext {
  signal?: AbortSignal;
  callId?: string;
}

export interface DshToolDefinition<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TOut = unknown,
> {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render: (args: TArgs, value: TOut) => DshToolContentBlock[];
  };
  presentCall?: (args: TArgs) => DshToolCallView;
  presentResult?: (
    args: TArgs,
    outcome: { content: DshToolContentBlock[]; isError: boolean },
  ) => DshToolCallView;
  execute: (args: TArgs, exec?: DshToolExecutionContext) => Promise<TOut>;
}

export interface DshPreExecuteEvent {
  name?: string;
  toolName?: string;
  serverName?: string;
  arguments?: Record<string, unknown>;
}

export interface DshToolGuardVerdict {
  allow: boolean;
  reason?: string;
}

export interface CordisContextLike {
  tools: {
    register(definition: DshToolDefinition<any, any>): (() => void) | void;
    guard?(
      fn: (call: DshPreExecuteEvent) => DshToolGuardVerdict | Promise<DshToolGuardVerdict>,
    ): (() => void) | void;
  };
  on?(
    event: string,
    listener: (event: DshPreExecuteEvent, next: () => Promise<unknown>) => Promise<unknown> | unknown,
  ): (() => void) | void;
  effect?(fn: () => (() => void) | void): void;
}

export interface JanusRuntime {
  readonly config: ResolvedJanusPluginConfig;
  readonly lazyRegistry: LazyToolRegistry;
  readonly policyEngine: NamespacePolicyEngine;
  readonly mutex: WindowMutexManager;
  readonly snapshots: StateSnapshotManager;
  readonly cuaEnv: InMemoryCuaEnvironment;
  readonly attachmentGateway: AttachmentAdmissionGateway;
  readonly ptcRunner: PtcBatchRunner;
  getFrozenPrefixSnapshot(): FrozenPrefixSnapshot;
}

const DEFAULT_SYSTEM_PROMPT =
  "DeepSeek Harness + dsh-janus: byte-frozen prefix, lazy MCP stubs, dual-channel CUA.";

export function resolveJanusPluginConfig(
  raw: Partial<JanusPluginConfig> = {},
): ResolvedJanusPluginConfig {
  let cdpHost: string;
  let dshHost: string;
  try {
    cdpHost = validateLoopbackHost(raw.cdpHost ?? "127.0.0.1");
    dshHost = validateLoopbackHost(raw.dshHost ?? "127.0.0.1");
  } catch (err) {
    throw new JanusDshError(
      "INVALID_PLUGIN_CONFIG",
      err instanceof Error ? err.message : "Invalid loopback host in plugin config",
    );
  }

  const cdpPort = raw.cdpPort ?? DEFAULT_CDP_PORT;
  const dshPort = raw.dshPort ?? DEFAULT_DSH_PORT;
  if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) {
    throw new JanusDshError(
      "INVALID_PLUGIN_CONFIG",
      `cdpPort must be an integer between 1 and 65535; received ${String(cdpPort)}`,
    );
  }
  if (!Number.isInteger(dshPort) || dshPort < 1 || dshPort > 65535) {
    throw new JanusDshError(
      "INVALID_PLUGIN_CONFIG",
      `dshPort must be an integer between 1 and 65535; received ${String(dshPort)}`,
    );
  }

  const maxStubChars = raw.maxStubChars ?? MAX_LAZY_STUB_CHARS;
  if (!Number.isInteger(maxStubChars) || maxStubChars < 32 || maxStubChars > MAX_LAZY_STUB_CHARS) {
    throw new JanusDshError(
      "INVALID_PLUGIN_CONFIG",
      `maxStubChars must be an integer between 32 and ${MAX_LAZY_STUB_CHARS}`,
    );
  }

  const deliveryMode: DeliveryMode = raw.deliveryMode ?? "background";
  if (deliveryMode !== "background" && deliveryMode !== "foreground") {
    throw new JanusDshError(
      "INVALID_PLUGIN_CONFIG",
      `deliveryMode must be "background" or "foreground"`,
    );
  }

  const wildcardAllowServers = Array.isArray(raw.wildcardAllowServers)
    ? raw.wildcardAllowServers.filter((s) => typeof s === "string" && s.trim().length > 0)
    : ["cua-driver"];

  return {
    cdpHost,
    cdpPort,
    dshHost,
    dshPort,
    deliveryMode,
    maxStubChars,
    enableVisionBypass: raw.enableVisionBypass ?? true,
    enableRiskGate: raw.enableRiskGate ?? true,
    blockHighRisk: raw.blockHighRisk ?? false,
    wildcardAllowServers,
  };
}

export function createJanusRuntime(rawConfig: Partial<JanusPluginConfig> = {}): JanusRuntime {
  const config = resolveJanusPluginConfig(rawConfig);
  const lazyRegistry = new LazyToolRegistry();
  const policyEngine = new NamespacePolicyEngine({ blockHighRisk: config.blockHighRisk });
  for (const server of config.wildcardAllowServers) {
    policyEngine.addRule(`mcp(${server}/*)`, "ALLOW");
  }

  const mutex = new WindowMutexManager();
  const snapshots = new StateSnapshotManager();
  const cuaEnv = new InMemoryCuaEnvironment();
  const attachmentGateway = new AttachmentAdmissionGateway({
    registry: new AttachmentHandleRegistry(),
  });
  const ptcRunner = new PtcBatchRunner({
    env: cuaEnv,
    mutex,
    snapshots,
    policyEvaluator: config.enableRiskGate ? policyEngine : undefined,
  });

  const frozenPrefix = lazyRegistry.anchorPrefix(DEFAULT_SYSTEM_PROMPT);

  return {
    config,
    lazyRegistry,
    policyEngine,
    mutex,
    snapshots,
    cuaEnv,
    attachmentGateway,
    ptcRunner,
    getFrozenPrefixSnapshot: () => frozenPrefix,
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new JanusDshError("ABORTED", "Tool execution was aborted by caller signal.");
  }
}

function splitToolIdentifier(event: DshPreExecuteEvent): {
  serverName: string;
  toolName: string;
} {
  if (event.serverName && event.toolName) {
    return { serverName: event.serverName, toolName: event.toolName };
  }
  const rawName = event.toolName ?? event.name ?? "";
  if (rawName.startsWith("mcp__")) {
    const parts = rawName.slice("mcp__".length).split("__");
    if (parts.length >= 2 && parts[0]) {
      return {
        serverName: parts[0],
        toolName: parts.slice(1).join("__"),
      };
    }
  }
  return {
    serverName: event.serverName ?? "cua-driver",
    toolName: rawName || "unknown",
  };
}

export function apply(
  ctx: CordisContextLike,
  rawConfig: Partial<JanusPluginConfig> = {},
): () => void {
  const runtime = createJanusRuntime(rawConfig);
  const disposers: Array<() => void> = [];
  let disposed = false;

  const trackDisposer = (fn: (() => void) | void) => {
    if (typeof fn === "function") {
      disposers.push(fn);
    }
  };

  if (runtime.config.enableRiskGate && typeof ctx.tools.guard === "function") {
    trackDisposer(
      ctx.tools.guard((call) => {
        const { serverName, toolName } = splitToolIdentifier(call);
        const verdict = runtime.policyEngine.evaluate({
          serverName,
          toolName,
          arguments: call.arguments ?? {},
        });
        if (verdict.decision === "ALLOW" || !verdict.riskTriggered) {
          return { allow: true };
        }
        return { allow: false, reason: verdict.reason };
      }),
    );
  }

  if (runtime.config.enableRiskGate && typeof ctx.on === "function") {
    trackDisposer(
      ctx.on("tools/pre-execute", async (event, next) => {
        const { serverName, toolName } = splitToolIdentifier(event);
        const verdict = runtime.policyEngine.evaluate({
          serverName,
          toolName,
          arguments: event.arguments ?? {},
        });
        if (verdict.riskTriggered && verdict.decision !== "ALLOW") {
          throw new JanusDshError(
            verdict.decision === "DENY" ? "POLICY_DENIED" : "POLICY_APPROVAL_REQUIRED",
            verdict.reason,
            { serverName, toolName, riskCategory: verdict.riskCategory },
          );
        }
        return await next();
      }),
    );
  }

  // Tool 1: janus_ptc_batch — 1-turn dual-channel CUA + live DOM verification
  trackDisposer(
    ctx.tools.register({
      name: "janus_ptc_batch",
      description:
        "Execute a multi-step dual-channel Computer Use and live DOM verification batch in one turn with zero focus steals and atomic rollback.",
      parameters: {
        sessionId: { type: "string", required: true },
        windowId: { type: "string", required: true },
        steps: { type: "array", required: true },
        rollbackOnFailure: { type: "boolean" },
        useLiveCdp: { type: "boolean" },
        cdpWebSocketUrl: { type: "string" },
        watchSelectors: { type: "array" },
      },
      output: {
        schema: { type: "object" },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
      },
      presentCall: (args) => ({
        card: "generic",
        kind: "execute",
        title: `janus_ptc_batch(${String(args.windowId ?? "tab")})`,
        rawInput: { windowId: args.windowId, stepCount: Array.isArray(args.steps) ? args.steps.length : 0 },
      }),
      presentResult: (args, outcome) => ({
        card: "generic",
        kind: "execute",
        title: outcome.isError
          ? `janus_ptc_batch failed (${String(args.windowId ?? "tab")})`
          : `janus_ptc_batch completed (${String(args.windowId ?? "tab")})`,
        rawInput: { windowId: args.windowId },
      }),
      execute: async (
        args: {
          sessionId: string;
          windowId: string;
          steps: PtcStepAction[];
          rollbackOnFailure?: boolean;
          useLiveCdp?: boolean;
          cdpWebSocketUrl?: string;
          watchSelectors?: string[];
        },
        exec,
      ) => {
        throwIfAborted(exec?.signal);
        const batchReq: PtcBatchRequest = {
          sessionId: args.sessionId,
          windowId: args.windowId,
          steps: args.steps,
          rollbackOnFailure: args.rollbackOnFailure ?? true,
          delivery_mode: runtime.config.deliveryMode,
          include_screenshot: false,
        };

        if (args.useLiveCdp || args.cdpWebSocketUrl) {
          let wsUrl = args.cdpWebSocketUrl;
          if (!wsUrl) {
            const targets = await discoverCdpTargets({
              host: runtime.config.cdpHost,
              port: runtime.config.cdpPort,
            });
            const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? targets[0];
            if (!page?.webSocketDebuggerUrl) {
              throw new JanusDshError(
                "CDP_TARGET_NOT_FOUND",
                `No loopback CDP target found on ${runtime.config.cdpHost}:${runtime.config.cdpPort}`,
              );
            }
            wsUrl = page.webSocketDebuggerUrl;
          }

          const session = await CdpRpcSession.connect(wsUrl);
          try {
            const bridge = new CdpDualChannelBridge({
              session,
              env: runtime.cuaEnv,
              mutex: runtime.mutex,
              snapshots: runtime.snapshots,
              policyEvaluator: runtime.config.enableRiskGate ? runtime.policyEngine : undefined,
            });
            return await bridge.executeBatch(batchReq, {
              watchSelectors: args.watchSelectors,
            });
          } finally {
            await session.close();
          }
        }

        return await runtime.ptcRunner.executeBatch(batchReq);
      },
    }),
  );

  // Tool 2: janus_load_mcp_tools — lazy on-demand hydration with 0 prefix drift
  trackDisposer(
    ctx.tools.register({
      name: "janus_load_mcp_tools",
      description:
        "Hydrate on-demand MCP server tool schemas while preserving the byte-frozen KV-Cache prefix.",
      parameters: {
        serverName: { type: "string", required: true },
        requestedTools: { type: "array" },
      },
      output: {
        schema: { type: "object" },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
      },
      presentCall: (args) => ({
        card: "generic",
        kind: "read",
        title: `janus_load_mcp_tools(${String(args.serverName ?? "")})`,
      }),
      execute: async (args: { serverName: string; requestedTools?: string[] }, exec) => {
        throwIfAborted(exec?.signal);
        return runtime.lazyRegistry.loadTools(args.serverName, args.requestedTools);
      },
    }),
  );

  // Tool 3: janus_admit_attachment — Vision-Bypass admission for text-default adapters
  trackDisposer(
    ctx.tools.register({
      name: "janus_admit_attachment",
      description:
        "Admit image or PDF attachments across text-default DeepSeek models via native/sidecar/OCR cascade.",
      parameters: {
        filename: { type: "string", required: true },
        mimeType: { type: "string", required: true },
        base64Bytes: { type: "string", required: true },
        modelId: { type: "string" },
        adapter: { type: "string" },
        inputModalities: { type: "array" },
      },
      output: {
        schema: { type: "object" },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
      },
      presentCall: (args) => ({
        card: "generic",
        kind: "read",
        title: `janus_admit_attachment(${String(args.filename ?? "attachment")})`,
      }),
      execute: async (
        args: {
          filename: string;
          mimeType: AttachmentPayloadInput["mimeType"];
          base64Bytes: string;
          modelId?: string;
          adapter?: "llm-deepseek" | "llm-pi-ai" | "custom";
          inputModalities?: Modality[];
        },
        exec,
      ) => {
        throwIfAborted(exec?.signal);
        if (!runtime.config.enableVisionBypass) {
          throw new JanusDshError(
            "VISION_BYPASS_DISABLED",
            "Vision-Bypass admission is disabled by plugin configuration.",
          );
        }
        const rawBytes = new Uint8Array(Buffer.from(args.base64Bytes, "base64"));
        return await runtime.attachmentGateway.admit(
          {
            filename: args.filename,
            mimeType: args.mimeType,
            bytes: rawBytes,
            source: "user_upload",
          },
          {
            modelId: args.modelId ?? "deepseek-reasoner",
            adapter: args.adapter ?? "llm-deepseek",
            inputModalities: args.inputModalities ?? ["text"],
          },
        );
      },
    }),
  );

  // Tool 4: janus_status — deterministic runtime & preflight report
  trackDisposer(
    ctx.tools.register({
      name: "janus_status",
      description: "Inspect dsh-janus KV prefix integrity, plugin configuration, and loopback preflight.",
      parameters: {
        checkLoopbackPort: { type: "boolean" },
      },
      output: {
        schema: { type: "object" },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
      },
      presentCall: () => ({
        card: "generic",
        kind: "read",
        title: "janus_status",
      }),
      execute: async (args: { checkLoopbackPort?: boolean }, exec) => {
        throwIfAborted(exec?.signal);
        const baseline = runtime.getFrozenPrefixSnapshot();
        const drift = runtime.lazyRegistry.measurePrefixDrift(baseline);
        const preflight = args.checkLoopbackPort
          ? await runIntelMacPreflight({ host: runtime.config.dshHost, port: 0 })
          : undefined;
        return {
          plugin: name,
          config: runtime.config,
          prefixDrift: drift,
          cordisPatchPreview: generateCordisPatchYaml({
            host: runtime.config.dshHost,
            port: runtime.config.dshPort,
          }),
          ...(preflight ? { preflight } : {}),
        };
      },
    }),
  );

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    while (disposers.length > 0) {
      const fn = disposers.pop()!;
      try {
        fn();
      } catch {
        // Best-effort cleanup of remaining registered hooks/tools
      }
    }
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => dispose);
  }

  return dispose;
}
