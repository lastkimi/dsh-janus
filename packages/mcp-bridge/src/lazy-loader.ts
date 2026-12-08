import * as crypto from "node:crypto";
import {
  CUA_CORE_WHITELIST,
  type FrozenPrefixSnapshot,
  JanusDshError,
  type LazyToolStub,
  MAX_LAZY_STUB_CHARS,
  type McpToolSchema,
} from "@janus-dsh/shared-types";

export interface RegisterServerToolsOptions {
  mode?: "on-demand" | "eager";
  stubDescription?: string;
}

export interface AnchorPrefixOptions {
  includeCuaCoreWhitelist?: boolean;
}

export interface LoadToolsResult {
  stubName: string;
  hydratedTools: McpToolSchema[];
  turnDeltaTokens: number;
  prefixDriftBytes: number;
}

export interface PrefixDriftReport {
  prefixDriftBytes: number;
  sha256Changed: boolean;
  baselineSha256: string;
  currentSha256: string;
}

interface RegisteredServerEntry {
  serverName: string;
  mode: "on-demand" | "eager";
  stub: LazyToolStub;
  tools: McpToolSchema[];
}

const CUA_WHITELIST_SET = new Set<string>(CUA_CORE_WHITELIST);

function deepClone<T>(value: T): T {
  return structuredClone(value);
}

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== "object") {
    return obj;
  }
  Object.freeze(obj);
  for (const val of Object.values(obj as Record<string, unknown>)) {
    deepFreeze(val);
  }
  return obj;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${pairs.join(",")}}`;
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function buildAutoStubDescription(serverName: string, tools: McpToolSchema[]): string {
  const names = tools.map((t) => t.toolName).join(", ");
  const raw = `On-demand loader for ${serverName} (${tools.length} tools): ${names}`;
  if (raw.length <= MAX_LAZY_STUB_CHARS) {
    return raw;
  }
  return `${raw.slice(0, MAX_LAZY_STUB_CHARS - 3)}...`;
}

function compactSchemaForWhitelist(tool: McpToolSchema): McpToolSchema {
  const shortDesc =
    tool.description.length <= 80
      ? tool.description
      : `${tool.description.slice(0, 77)}...`;

  const rawProps =
    tool.inputSchema &&
    typeof tool.inputSchema === "object" &&
    "properties" in tool.inputSchema &&
    tool.inputSchema.properties &&
    typeof tool.inputSchema.properties === "object"
      ? (tool.inputSchema.properties as Record<string, unknown>)
      : undefined;

  const compactProps: Record<string, { type: string }> = {};
  if (rawProps) {
    for (const [key, propVal] of Object.entries(rawProps)) {
      const typeVal =
        propVal && typeof propVal === "object" && "type" in propVal
          ? String((propVal as { type: unknown }).type)
          : "string";
      compactProps[key] = { type: typeVal };
    }
  }

  const required =
    tool.inputSchema &&
    typeof tool.inputSchema === "object" &&
    "required" in tool.inputSchema &&
    Array.isArray(tool.inputSchema.required)
      ? (tool.inputSchema.required as string[])
      : undefined;

  const compactInputSchema: Record<string, unknown> = {
    type: "object",
    ...(Object.keys(compactProps).length > 0 ? { properties: compactProps } : {}),
    ...(required && required.length > 0 ? { required: [...required] } : {}),
  };

  const compactApproxTokens = Math.max(
    16,
    Math.ceil(
      JSON.stringify({
        qualifiedName: tool.qualifiedName,
        description: shortDesc,
        inputSchema: compactInputSchema,
      }).length / 4,
    ),
  );

  return {
    serverName: tool.serverName,
    toolName: tool.toolName,
    qualifiedName: tool.qualifiedName,
    description: shortDesc,
    inputSchema: compactInputSchema,
    estimatedTokens: Math.min(tool.estimatedTokens, compactApproxTokens),
  };
}

export class LazyToolRegistry {
  private readonly registeredServers = new Map<string, RegisteredServerEntry>();
  private readonly pendingDynamicServers = new Map<string, RegisteredServerEntry>();
  private anchoredSnapshot: FrozenPrefixSnapshot | null = null;

  registerServerTools(
    serverName: string,
    tools: McpToolSchema[],
    options?: RegisterServerToolsOptions,
  ): LazyToolStub {
    const mode = options?.mode ?? "on-demand";
    let description: string;

    if (options?.stubDescription !== undefined) {
      if (options.stubDescription.length > MAX_LAZY_STUB_CHARS) {
        throw new JanusDshError(
          "STUB_TOO_LONG",
          `Lazy stub description for "${serverName}" exceeds ${MAX_LAZY_STUB_CHARS} characters (got ${options.stubDescription.length})`,
          { serverName, length: options.stubDescription.length, max: MAX_LAZY_STUB_CHARS },
        );
      }
      description = options.stubDescription;
    } else {
      description = buildAutoStubDescription(serverName, tools);
    }

    const clonedTools = deepClone(tools);
    const stub: LazyToolStub = {
      serverName,
      stubName: `mcp__${serverName}__load_tools`,
      description,
      availableTools: clonedTools.map((t) => t.toolName),
    };

    const entry: RegisteredServerEntry = {
      serverName,
      mode,
      stub,
      tools: clonedTools,
    };

    if (this.anchoredSnapshot !== null) {
      // Post-anchor registrations NEVER mutate the anchored prefix
      this.pendingDynamicServers.set(serverName, entry);
    } else {
      this.registeredServers.set(serverName, entry);
    }

    return deepClone(stub);
  }

  anchorPrefix(
    systemPrompt: string,
    options?: AnchorPrefixOptions,
  ): FrozenPrefixSnapshot {
    const includeCuaCoreWhitelist = options?.includeCuaCoreWhitelist ?? true;
    const staticTools: Array<LazyToolStub | McpToolSchema> = [];

    const sortedServerNames = Array.from(this.registeredServers.keys()).sort();
    for (const serverName of sortedServerNames) {
      const entry = this.registeredServers.get(serverName)!;

      if (entry.mode === "eager") {
        for (const tool of entry.tools) {
          staticTools.push(deepClone(tool));
        }
        continue;
      }

      // on-demand mode: always emit <=160-char stub
      staticTools.push(deepClone(entry.stub));

      if (serverName === "cua-driver" && includeCuaCoreWhitelist) {
        for (const tool of entry.tools) {
          if (CUA_WHITELIST_SET.has(tool.toolName)) {
            staticTools.push(compactSchemaForWhitelist(tool));
          }
        }
      }
    }

    const canonicalPayload = canonicalJson({ systemPrompt, staticTools });
    const byteLength = Buffer.byteLength(canonicalPayload, "utf8");
    const sha256 = sha256Hex(canonicalPayload);

    const snapshot: FrozenPrefixSnapshot = {
      systemPrompt,
      staticTools,
      canonicalPayload,
      byteLength,
      sha256,
    };

    this.anchoredSnapshot = deepFreeze(deepClone(snapshot));
    return deepFreeze(deepClone(snapshot));
  }

  loadTools(serverName: string, requestedTools?: string[]): LoadToolsResult {
    const entry =
      this.pendingDynamicServers.get(serverName) ??
      this.registeredServers.get(serverName);

    if (!entry) {
      throw new JanusDshError(
        "UNKNOWN_MCP_SERVER",
        `Unknown MCP server "${serverName}"`,
        { serverName },
      );
    }

    let hydratedTools: McpToolSchema[];
    if (requestedTools === undefined) {
      hydratedTools = deepClone(entry.tools);
    } else {
      const byName = new Map<string, McpToolSchema>();
      for (const tool of entry.tools) {
        byName.set(tool.toolName, tool);
      }

      hydratedTools = [];
      for (const reqName of requestedTools) {
        const found = byName.get(reqName);
        if (!found) {
          throw new JanusDshError(
            "UNKNOWN_MCP_TOOL",
            `Unknown MCP tool "${reqName}" on server "${serverName}"`,
            { serverName, toolName: reqName },
          );
        }
        hydratedTools.push(deepClone(found));
      }
    }

    const turnDeltaTokens = hydratedTools.reduce(
      (sum, t) => sum + t.estimatedTokens,
      0,
    );

    const prefixDriftBytes =
      this.anchoredSnapshot !== null
        ? this.measurePrefixDrift(this.anchoredSnapshot).prefixDriftBytes
        : 0;

    return {
      stubName: entry.stub.stubName,
      hydratedTools,
      turnDeltaTokens,
      prefixDriftBytes,
    };
  }

  measurePrefixDrift(baseline: FrozenPrefixSnapshot): PrefixDriftReport {
    const currentSnapshot = this.anchoredSnapshot ?? baseline;
    const currentCanonical = canonicalJson({
      systemPrompt: currentSnapshot.systemPrompt,
      staticTools: currentSnapshot.staticTools,
    });
    const currentBytes = Buffer.byteLength(currentCanonical, "utf8");
    const currentSha256 = sha256Hex(currentCanonical);

    const sha256Changed = currentSha256 !== baseline.sha256;
    const prefixDriftBytes = sha256Changed
      ? Math.max(1, Math.abs(currentBytes - baseline.byteLength))
      : 0;

    return {
      prefixDriftBytes,
      sha256Changed,
      baselineSha256: baseline.sha256,
      currentSha256,
    };
  }

  getPendingDynamicServerNames(): string[] {
    return Array.from(this.pendingDynamicServers.keys()).sort();
  }
}
