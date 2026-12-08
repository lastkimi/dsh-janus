import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_DSH_PORT,
  DEFAULT_LOOPBACK_HOST,
  JanusDshError,
  type IntelMacPreflightReport,
  type PreflightCheckItem,
} from "@janus-dsh/shared-types";

export interface PortProbeResult {
  available: boolean;
  host: string;
  port: number;
  detail: string;
}

export interface SystemProbe {
  getPlatform(): string;
  getArch(): string;
  getOsVersion(): string;
  isRosettaTranslated?(): boolean;
  which(binary: string): string | null;
  probePort(host: string, port: number): Promise<PortProbeResult>;
}

const LOOPBACK_IPV4 = "127.0.0.1";
const LOOPBACK_IPV6 = "::1";

/**
 * Validates and normalizes loopback-only bind hosts.
 * Normalizes "localhost" -> "127.0.0.1", allows "127.0.0.1" and "::1" (or "[::1]"),
 * and throws JanusDshError("NON_LOOPBACK_FORBIDDEN") on "0.0.0.0", "::", or external IPs/hosts.
 */
export function validateLoopbackHost(host: string): string {
  if (typeof host !== "string") {
    throw new JanusDshError(
      "NON_LOOPBACK_FORBIDDEN",
      "Bind host must be a loopback address string.",
      { host },
    );
  }

  const trimmed = host.trim();
  const lowered = trimmed.toLowerCase();

  if (lowered === "localhost" || lowered === LOOPBACK_IPV4) {
    return LOOPBACK_IPV4;
  }

  if (lowered === LOOPBACK_IPV6 || lowered === "[::1]") {
    return LOOPBACK_IPV6;
  }

  throw new JanusDshError(
    "NON_LOOPBACK_FORBIDDEN",
    `Refusing non-loopback bind host "${host}". Only loopback bindings (127.0.0.1, localhost, ::1) are permitted.`,
    { host },
  );
}

/**
 * Real Node `net.createServer` loopback availability probe.
 * Supports ephemeral port `0` and always closes the probe socket cleanly.
 */
export async function probeLoopbackPort(
  host: string,
  port: number,
): Promise<PortProbeResult> {
  const normalizedHost = validateLoopbackHost(host);

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new JanusDshError(
      "INVALID_PORT",
      `Port must be an integer between 0 and 65535; received ${String(port)}.`,
      { port },
    );
  }

  return new Promise<PortProbeResult>((resolve) => {
    const server = net.createServer();
    let settled = false;

    const finish = (result: PortProbeResult) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    const closeAndFinish = (result: PortProbeResult) => {
      try {
        if (server.listening) {
          server.close(() => finish(result));
        } else {
          finish(result);
        }
      } catch {
        finish(result);
      }
    };

    server.once("error", (err: NodeJS.ErrnoException) => {
      closeAndFinish({
        available: false,
        host: normalizedHost,
        port,
        detail: `Loopback probe failed on ${normalizedHost}:${port} (${err.code ?? err.message})`,
      });
    });

    server.once("listening", () => {
      const addr = server.address();
      const boundPort =
        addr && typeof addr === "object" && typeof addr.port === "number"
          ? addr.port
          : port;

      closeAndFinish({
        available: true,
        host: normalizedHost,
        port: boundPort,
        detail: `Loopback bind verified on ${normalizedHost}:${boundPort}`,
      });
    });

    try {
      server.listen({
        host: normalizedHost,
        port,
        exclusive: true,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      closeAndFinish({
        available: false,
        host: normalizedHost,
        port,
        detail: `Loopback probe threw synchronously: ${message}`,
      });
    }
  });
}

function whichViaPath(binary: string): string | null {
  if (typeof Bun !== "undefined" && typeof Bun.which === "function") {
    return Bun.which(binary);
  }
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${binary}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) {
          continue;
        }
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Continue scanning PATH entries
      }
    }
  }
  return null;
}

/**
 * Zero-spawn default SystemProbe: uses only `process`, `node:fs`, `node:path`, `node:os`, `node:net`, and `Bun.which`.
 * Never launches or forks external subprocesses.
 */
export function createZeroSpawnSystemProbe(): SystemProbe {
  return {
    getPlatform: () => process.platform,
    getArch: () => process.arch,
    getOsVersion: () => os.release(),
    isRosettaTranslated: () => false,
    which: (binary: string) => whichViaPath(binary),
    probePort: (host: string, port: number) => probeLoopbackPort(host, port),
  };
}

export interface IntelMacPreflightOptions {
  host?: string;
  port?: number;
  probe?: SystemProbe;
}

export async function runIntelMacPreflight(
  options: IntelMacPreflightOptions = {},
): Promise<IntelMacPreflightReport> {
  const bindHost = validateLoopbackHost(options.host ?? DEFAULT_LOOPBACK_HOST);
  const requestedPort = options.port ?? DEFAULT_DSH_PORT;
  const probe = options.probe ?? createZeroSpawnSystemProbe();

  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new JanusDshError(
      "INVALID_PORT",
      `Preflight port must be an integer between 0 and 65535; received ${String(requestedPort)}.`,
      { port: requestedPort },
    );
  }

  const platform = probe.getPlatform();
  const arch = probe.getArch();
  const osVersion = probe.getOsVersion();
  const rosettaTranslated = probe.isRosettaTranslated?.() ?? false;
  const portProbe = await probe.probePort(bindHost, requestedPort);
  const bunPath = probe.which("bun");
  const swiftcPath = probe.which("swiftc");
  const nodePath = probe.which("node");

  const checks: PreflightCheckItem[] = [
    {
      name: "platform_darwin",
      passed: platform === "darwin",
      severity: "blocker",
      detail:
        platform === "darwin"
          ? `Verified macOS host platform (darwin, kernel ${osVersion})`
          : `Unsupported platform "${platform}"; Intel Mac launcher requires darwin`,
    },
    {
      name: "arch_x86_64",
      passed: arch === "x64",
      severity: "blocker",
      detail:
        arch === "x64"
          ? "Verified native Intel x86_64 architecture (process.arch === x64)"
          : `Architecture "${arch}" is not Intel x86_64 (x64)`,
    },
    {
      name: "rosetta_translation",
      passed: !rosettaTranslated,
      severity: "warning",
      detail: rosettaTranslated
        ? "Process is running under Rosetta 2 translation; native x86_64 slice recommended"
        : "Zero-spawn check reports native execution (not Rosetta-translated)",
    },
    {
      name: "loopback_bind",
      passed: portProbe.available,
      severity: "blocker",
      detail: portProbe.detail,
    },
    {
      name: "bun_runtime",
      passed: bunPath !== null,
      severity: "blocker",
      detail:
        bunPath !== null
          ? `Found bun runtime at ${bunPath}`
          : "bun binary not found on PATH",
    },
    {
      name: "swiftc_toolchain",
      passed: swiftcPath !== null,
      severity: "warning",
      detail:
        swiftcPath !== null
          ? `Found swiftc toolchain at ${swiftcPath} for x86_64 AX helper builds`
          : "swiftc not found on PATH (optional unless building native x86_64 AX helper)",
    },
    {
      name: "node_runtime",
      passed: nodePath !== null,
      severity: "info",
      detail:
        nodePath !== null
          ? `Found node runtime at ${nodePath}`
          : "node binary not found on PATH (optional for external stdio MCP servers)",
    },
  ];

  const ready = checks
    .filter((item) => item.severity === "blocker")
    .every((item) => item.passed);

  return {
    ready,
    platform,
    arch,
    osVersion,
    rosettaTranslated,
    bindHost,
    port: portProbe.port,
    loopbackVerified: portProbe.available,
    checks,
  };
}
