import { DEFAULT_CDP_PORT, probeCdpEndpoint } from "@janus-dsh/cdp-driver";
import { runIntelMacPreflight } from "@janus-dsh/intel-mac-launcher";
import { runRubricEvaluation } from "../../../benchmarks/rubric-harness.ts";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

const CLI_VERSION = "0.1.0";

function parsePortFlag(argv: readonly string[], flag: string, fallback: number): number {
  const idx = argv.indexOf(flag);
  if (idx === -1) {
    return fallback;
  }
  const raw = argv[idx + 1];
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid port for ${flag}: ${String(raw)}`);
  }
  return parsed;
}

function buildPatchYaml(cdpPort: number): string {
  return [
    "# Paste into ~/.dsh/profiles/web/cordis.patch.yml",
    "- insert:",
    "    - id: janus",
    "      name: 'dsh-janus'",
    "      config:",
    "        cdpHost: '127.0.0.1'",
    `        cdpPort: ${cdpPort}`,
    "        deliveryMode: 'background'",
    "        maxStubChars: 160",
    "        enableVisionBypass: true",
    "        enableRiskGate: true",
  ].join("\n");
}

function helpText(): string {
  return [
    `dsh-janus v${CLI_VERSION} — DeepSeek Harness Optimization Bridge & Dual-Channel CDP CLI`,
    "",
    "Usage:",
    "  dsh-janus doctor [--json] [--dsh-port <port>] [--cdp-port <port>]",
    "  dsh-janus rubric [--json]",
    "  dsh-janus print-patch [--cdp-port <port>]",
    "  dsh-janus --help | --version",
  ].join("\n");
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = DEFAULT_IO,
): Promise<number> {
  const args = [...argv];
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    io.stdout(helpText());
    return 0;
  }

  if (args.includes("--version") || args.includes("-v")) {
    io.stdout(`dsh-janus v${CLI_VERSION}`);
    return 0;
  }

  const command = args[0];
  const asJson = args.includes("--json");

  try {
    if (command === "doctor") {
      const dshPort = parsePortFlag(args, "--dsh-port", 0);
      const cdpPort = parsePortFlag(args, "--cdp-port", DEFAULT_CDP_PORT);
      const preflight = await runIntelMacPreflight({ host: "127.0.0.1", port: dshPort });
      const cdpProbe = await probeCdpEndpoint({ host: "127.0.0.1", port: cdpPort, timeoutMs: 400 });

      const payload = {
        ok: preflight.loopbackVerified,
        version: CLI_VERSION,
        runtime: typeof Bun !== "undefined" ? `bun-${Bun.version}` : `node-${process.version}`,
        platform: preflight.platform,
        arch: preflight.arch,
        rosettaTranslated: preflight.rosettaTranslated,
        loopbackVerified: preflight.loopbackVerified,
        intelMacReady: preflight.ready,
        dshPortProbe: preflight.port,
        cdpEndpoint: cdpProbe,
        checks: preflight.checks,
      };

      if (asJson) {
        io.stdout(JSON.stringify(payload, null, 2));
      } else {
        io.stdout(
          `[dsh-janus doctor] ${payload.platform}/${payload.arch} (${payload.runtime}) | loopback=${payload.loopbackVerified} | intelMacReady=${payload.intelMacReady} | cdp=${cdpProbe.detail}`,
        );
      }
      return payload.ok ? 0 : 1;
    }

    if (command === "rubric") {
      const report = await runRubricEvaluation();
      if (asJson) {
        io.stdout(JSON.stringify(report, null, 2));
      } else {
        io.stdout(
          `[dsh-janus rubric] ${report.passed ? "PASS" : "FAIL"} (${report.passedCount}/${report.totalCount} gates, ${report.platform}/${report.arch})`,
        );
      }
      return report.passed ? 0 : 1;
    }

    if (command === "print-patch") {
      const cdpPort = parsePortFlag(args, "--cdp-port", DEFAULT_CDP_PORT);
      io.stdout(buildPatchYaml(cdpPort));
      return 0;
    }

    io.stderr(`Unknown command "${String(command)}". Run "dsh-janus --help" for usage.`);
    return 1;
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const isEntrypoint =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === "string" &&
  /(?:cli\.ts|cli\.js|dsh-janus)$/.test(process.argv[1]);

if (isEntrypoint) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
