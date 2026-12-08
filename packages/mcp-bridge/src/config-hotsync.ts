import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import {
  type DshProfile,
  JanusDshError,
  type RawMcpConfigFile,
  type RawMcpServerEntry,
  type SanitizedMcpServerConfig,
} from "@janus-dsh/shared-types";

const DEFAULT_PROFILES: DshProfile[] = ["web", "desktop", "acp"];
const VALID_PROFILES = new Set<DshProfile>(["web", "desktop", "acp"]);
const VALID_TRANSPORTS = new Set(["stdio", "sse", "streamable-http"] as const);

// Matches bare keys, prefixed keys (SECRET_FOO), suffixed keys (FOO_SECRET), and camelCase variants
const SECRET_KEY_REGEX =
  /^(.*_(KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|CREDENTIAL|CREDENTIALS|AUTH).*|(KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|CREDENTIAL|CREDENTIALS|AUTH|API_KEY)_.*|KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|CREDENTIAL|CREDENTIALS|AUTH|AUTHORIZATION|COOKIE|SET_COOKIE|SESSION_ID|API_KEY)$/i;

const CAMEL_SECRET_KEY_REGEX =
  /(?:[a-z0-9](?:Key|Token|Secret|Password|Pass|Pwd|Credential|Credentials|Auth)|^(?:apiKey|authToken|accessToken|refreshToken|clientSecret|bearerToken))$/;

const SECRET_VALUE_REGEX = /^(sk-|ghp_|xoxb-|AIza|bearer\s)/i;
const BEARER_ANYWHERE_REGEX = /(?:^|\s)bearer\s+\S+/i;

const SHELL_METACHAR_REGEX = /[;|&`><\n\r\0]|\$\(/;

export interface ParseConfigOptions {
  strictCommandValidation?: boolean;
}

export interface ConfigAuditEntry {
  timestampMs: number;
  serverName: string;
  action: "added" | "updated" | "removed" | "unchanged";
  configHash?: string;
  redactedEnvKeys: string[];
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

function isSensitiveEnvKey(key: string): boolean {
  return SECRET_KEY_REGEX.test(key) || CAMEL_SECRET_KEY_REGEX.test(key);
}

function isSensitiveEnvValue(value: string): boolean {
  const leftTrimmed = value.trimStart();
  return (
    SECRET_VALUE_REGEX.test(leftTrimmed) ||
    BEARER_ANYWHERE_REGEX.test(leftTrimmed)
  );
}

function assertSafeCommandToken(
  token: string,
  serverName: string,
  field: "command" | "args",
): void {
  if (SHELL_METACHAR_REGEX.test(token)) {
    throw new JanusDshError(
      "UNSAFE_MCP_COMMAND",
      `Server "${serverName}" ${field} contains forbidden shell metacharacters`,
      { serverName, field },
    );
  }
}

export class ConfigHotSyncManager {
  private readonly strictCommandValidation: boolean;
  private servers = new Map<string, SanitizedMcpServerConfig>();
  private readonly auditLog: ConfigAuditEntry[] = [];

  constructor(options?: ParseConfigOptions) {
    this.strictCommandValidation = options?.strictCommandValidation ?? true;
  }

  parseConfig(
    raw: RawMcpConfigFile,
    options?: ParseConfigOptions,
  ): SanitizedMcpServerConfig[] {
    const strictValidation =
      options?.strictCommandValidation ?? this.strictCommandValidation;

    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      !raw.mcpServers ||
      typeof raw.mcpServers !== "object" ||
      Array.isArray(raw.mcpServers)
    ) {
      throw new JanusDshError(
        "INVALID_MCP_CONFIG",
        "MCP configuration must be an object containing a valid mcpServers map",
      );
    }

    const sanitizedList: SanitizedMcpServerConfig[] = [];

    for (const [serverName, rawEntry] of Object.entries(raw.mcpServers)) {
      if (!serverName || !rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        throw new JanusDshError(
          "INVALID_MCP_CONFIG",
          `Invalid server entry for "${serverName}"`,
          { serverName },
        );
      }

      const entry = rawEntry as RawMcpServerEntry;
      const hasCommand = typeof entry.command === "string" && entry.command.trim().length > 0;
      const hasUrl = typeof entry.url === "string" && entry.url.trim().length > 0;

      if (!hasCommand && !hasUrl) {
        throw new JanusDshError(
          "INVALID_MCP_CONFIG",
          `Server "${serverName}" must define either "command" or "url"`,
          { serverName },
        );
      }

      let transport: SanitizedMcpServerConfig["transport"];
      if (entry.transport !== undefined) {
        if (!VALID_TRANSPORTS.has(entry.transport)) {
          throw new JanusDshError(
            "INVALID_MCP_CONFIG",
            `Server "${serverName}" has invalid transport "${String(entry.transport)}"`,
            { serverName },
          );
        }
        transport = entry.transport;
        if (transport === "stdio" && !hasCommand) {
          throw new JanusDshError(
            "INVALID_MCP_CONFIG",
            `Server "${serverName}" uses stdio transport without a command`,
            { serverName },
          );
        }
        if ((transport === "sse" || transport === "streamable-http") && !hasUrl) {
          throw new JanusDshError(
            "INVALID_MCP_CONFIG",
            `Server "${serverName}" uses ${transport} transport without a url`,
            { serverName },
          );
        }
      } else {
        transport = hasCommand ? "stdio" : "streamable-http";
      }

      if (entry.args !== undefined) {
        if (!Array.isArray(entry.args) || entry.args.some((a) => typeof a !== "string")) {
          throw new JanusDshError(
            "INVALID_MCP_CONFIG",
            `Server "${serverName}" args must be an array of strings`,
            { serverName },
          );
        }
      }
      const args = entry.args ? [...entry.args] : [];

      if (strictValidation) {
        if (hasCommand && entry.command !== undefined) {
          assertSafeCommandToken(entry.command, serverName, "command");
        }
        for (const arg of args) {
          assertSafeCommandToken(arg, serverName, "args");
        }
      }

      let profiles: DshProfile[];
      if (entry.profiles !== undefined) {
        if (
          !Array.isArray(entry.profiles) ||
          entry.profiles.some((p) => !VALID_PROFILES.has(p))
        ) {
          throw new JanusDshError(
            "INVALID_MCP_CONFIG",
            `Server "${serverName}" contains invalid profile entries`,
            { serverName },
          );
        }
        profiles = Array.from(new Set(entry.profiles));
      } else {
        profiles = [...DEFAULT_PROFILES];
      }

      if (entry.allowEnvKeys !== undefined) {
        if (
          !Array.isArray(entry.allowEnvKeys) ||
          entry.allowEnvKeys.some((k) => typeof k !== "string")
        ) {
          throw new JanusDshError(
            "INVALID_MCP_CONFIG",
            `Server "${serverName}" allowEnvKeys must be an array of strings`,
            { serverName },
          );
        }
      }
      const allowEnvKeys = new Set(entry.allowEnvKeys ?? []);

      const sanitizedEnv: Record<string, string> = {};
      const redactedEnvKeys: string[] = [];

      if (entry.env !== undefined) {
        if (typeof entry.env !== "object" || entry.env === null || Array.isArray(entry.env)) {
          throw new JanusDshError(
            "INVALID_MCP_CONFIG",
            `Server "${serverName}" env must be a string record`,
            { serverName },
          );
        }
        for (const [envKey, envVal] of Object.entries(entry.env)) {
          const strVal = String(envVal);
          if (
            !allowEnvKeys.has(envKey) &&
            (isSensitiveEnvKey(envKey) || isSensitiveEnvValue(strVal))
          ) {
            sanitizedEnv[envKey] = "[REDACTED]";
            redactedEnvKeys.push(envKey);
          } else {
            sanitizedEnv[envKey] = strVal;
          }
        }
      }

      redactedEnvKeys.sort();

      const disabled = Boolean(entry.disabled);
      const baseRecord = {
        serverName,
        transport,
        ...(hasCommand ? { command: entry.command } : {}),
        args,
        ...(hasUrl ? { url: entry.url } : {}),
        env: sanitizedEnv,
        redactedEnvKeys,
        profiles,
        disabled,
      };

      const configHash = crypto
        .createHash("sha256")
        .update(canonicalJson(baseRecord), "utf8")
        .digest("hex");

      sanitizedList.push({
        ...baseRecord,
        configHash,
      });
    }

    return sanitizedList;
  }

  async syncFromFiles(
    paths: string[],
    profile?: DshProfile,
    options?: ParseConfigOptions,
  ): Promise<SanitizedMcpServerConfig[]> {
    const merged = new Map<string, SanitizedMcpServerConfig>();

    for (const filePath of paths) {
      let rawText: string;
      try {
        rawText = await fs.readFile(filePath, "utf8");
      } catch (err) {
        const nodeErr = err as NodeJS.ErrnoException;
        if (nodeErr.code === "ENOENT") {
          continue;
        }
        throw new JanusDshError(
          "INVALID_MCP_CONFIG",
          `Failed to read MCP config file "${filePath}": ${nodeErr.message}`,
          { filePath },
        );
      }

      let parsedJson: RawMcpConfigFile;
      try {
        parsedJson = JSON.parse(rawText) as RawMcpConfigFile;
      } catch (err) {
        throw new JanusDshError(
          "INVALID_MCP_CONFIG",
          `Malformed JSON in MCP config file "${filePath}": ${(err as Error).message}`,
          { filePath },
        );
      }

      const parsedServers = this.parseConfig(parsedJson, options);
      for (const srv of parsedServers) {
        merged.set(srv.serverName, srv);
      }
    }

    const now = Date.now();
    const allServerNames = new Set<string>([
      ...this.servers.keys(),
      ...merged.keys(),
    ]);

    for (const name of Array.from(allServerNames).sort()) {
      const prev = this.servers.get(name);
      const next = merged.get(name);

      if (!prev && next) {
        this.auditLog.push({
          timestampMs: now,
          serverName: name,
          action: "added",
          configHash: next.configHash,
          redactedEnvKeys: [...next.redactedEnvKeys],
        });
      } else if (prev && !next) {
        this.auditLog.push({
          timestampMs: now,
          serverName: name,
          action: "removed",
          redactedEnvKeys: [],
        });
      } else if (prev && next) {
        const action = prev.configHash === next.configHash ? "unchanged" : "updated";
        this.auditLog.push({
          timestampMs: now,
          serverName: name,
          action,
          configHash: next.configHash,
          redactedEnvKeys: [...next.redactedEnvKeys],
        });
      }
    }

    this.servers = merged;

    if (profile !== undefined) {
      return this.getServersForProfile(profile);
    }

    return Array.from(this.servers.values()).map((srv) => ({
      ...srv,
      args: [...srv.args],
      env: { ...srv.env },
      redactedEnvKeys: [...srv.redactedEnvKeys],
      profiles: [...srv.profiles],
    }));
  }

  getServersForProfile(profile: DshProfile): SanitizedMcpServerConfig[] {
    return Array.from(this.servers.values())
      .filter((srv) => !srv.disabled && srv.profiles.includes(profile))
      .map((srv) => ({
        ...srv,
        args: [...srv.args],
        env: { ...srv.env },
        redactedEnvKeys: [...srv.redactedEnvKeys],
        profiles: [...srv.profiles],
      }));
  }

  getAuditLog(): ConfigAuditEntry[] {
    return this.auditLog.map((entry) => ({
      ...entry,
      redactedEnvKeys: [...entry.redactedEnvKeys],
    }));
  }
}
