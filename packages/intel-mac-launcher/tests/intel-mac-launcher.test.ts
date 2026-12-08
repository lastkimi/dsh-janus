import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { JanusDshError, type PairingScope } from "@janus-dsh/shared-types";
import {
  ALLOWED_PAIRING_SCOPES,
  ScopedPairingManager,
  createZeroSpawnSystemProbe,
  generateCordisPatchYaml,
  generateMacAppInfoPlist,
  getSigningChecklist,
  probeLoopbackPort,
  runIntelMacPreflight,
  validateLoopbackHost,
  type SystemProbe,
} from "../src/index.ts";

function expectJanusErrorCode(fn: () => unknown, expectedCode: string): JanusDshError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(JanusDshError);
    const janusErr = err as JanusDshError;
    expect(janusErr.code).toBe(expectedCode);
    return janusErr;
  }
  throw new Error(`Expected JanusDshError(${expectedCode}) to be thrown`);
}

async function expectAsyncJanusErrorCode(
  fn: () => Promise<unknown>,
  expectedCode: string,
): Promise<JanusDshError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(JanusDshError);
    const janusErr = err as JanusDshError;
    expect(janusErr.code).toBe(expectedCode);
    return janusErr;
  }
  throw new Error(`Expected async JanusDshError(${expectedCode}) to reject`);
}

describe("validateLoopbackHost & probeLoopbackPort", () => {
  it("normalizes localhost -> 127.0.0.1 and allows 127.0.0.1 / ::1", () => {
    expect(validateLoopbackHost("localhost")).toBe("127.0.0.1");
    expect(validateLoopbackHost(" LOCALHOST ")).toBe("127.0.0.1");
    expect(validateLoopbackHost("127.0.0.1")).toBe("127.0.0.1");
    expect(validateLoopbackHost("::1")).toBe("::1");
    expect(validateLoopbackHost("[::1]")).toBe("::1");
  });

  it("rejects non-loopback or wildcard hosts with NON_LOOPBACK_FORBIDDEN", () => {
    for (const badHost of ["0.0.0.0", "::", "[::]", "192.168.1.25", "10.0.0.5", "evil.com", ""]) {
      expectJanusErrorCode(() => validateLoopbackHost(badHost), "NON_LOOPBACK_FORBIDDEN");
    }
  });

  it("probes an ephemeral loopback port cleanly via node:net and detects occupied ports", async () => {
    const ephemeral = await probeLoopbackPort("localhost", 0);
    expect(ephemeral.available).toBe(true);
    expect(ephemeral.host).toBe("127.0.0.1");
    expect(ephemeral.port).toBeGreaterThan(0);

    // Hold a real loopback port temporarily and verify probe reports unavailable
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => resolve());
    });

    try {
      const addr = blocker.address() as net.AddressInfo;
      const occupiedProbe = await probeLoopbackPort("127.0.0.1", addr.port);
      expect(occupiedProbe.available).toBe(false);
      expect(occupiedProbe.port).toBe(addr.port);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    await expectAsyncJanusErrorCode(
      () => probeLoopbackPort("0.0.0.0", 3080),
      "NON_LOOPBACK_FORBIDDEN",
    );
  });
});

describe("runIntelMacPreflight", () => {
  it("default zero-spawn preflight succeeds on darwin-x64 without spawning child processes", async () => {
    const preflightSource = await fs.readFile(
      path.resolve(import.meta.dir, "../src/preflight.ts"),
      "utf8",
    );
    expect(preflightSource).not.toContain("Bun.spawn");
    expect(preflightSource).not.toContain("child_process");

    const report = await runIntelMacPreflight({
      host: "localhost",
      port: 0,
      probe: createZeroSpawnSystemProbe(),
    });

    expect(report.bindHost).toBe("127.0.0.1");
    expect(report.port).toBeGreaterThan(0);
    expect(report.loopbackVerified).toBe(true);
    expect(report.platform).toBe(process.platform);
    expect(report.arch).toBe(process.arch);
    expect(report.checks.some((c) => c.name === "loopback_bind" && c.passed)).toBe(true);

    if (process.platform === "darwin" && process.arch === "x64") {
      expect(report.ready).toBe(true);
    }
  });

  it("rejects non-loopback host before socket probe and flags blocker failures from injected SystemProbe", async () => {
    await expectAsyncJanusErrorCode(
      () => runIntelMacPreflight({ host: "0.0.0.0", port: 3080 }),
      "NON_LOOPBACK_FORBIDDEN",
    );

    const mockNonIntelProbe: SystemProbe = {
      getPlatform: () => "linux",
      getArch: () => "arm64",
      getOsVersion: () => "6.8.0",
      isRosettaTranslated: () => true,
      which: (bin) => (bin === "bun" ? "/usr/local/bin/bun" : null),
      probePort: async (host, port) => ({
        available: false,
        host,
        port,
        detail: "EADDRINUSE",
      }),
    };

    const report = await runIntelMacPreflight({
      host: "127.0.0.1",
      port: 3080,
      probe: mockNonIntelProbe,
    });

    expect(report.ready).toBe(false);
    expect(report.rosettaTranslated).toBe(true);
    expect(report.loopbackVerified).toBe(false);
    expect(report.checks.find((c) => c.name === "platform_darwin")?.passed).toBe(false);
    expect(report.checks.find((c) => c.name === "arch_x86_64")?.passed).toBe(false);
    expect(report.checks.find((c) => c.name === "loopback_bind")?.passed).toBe(false);
  });
});

describe("ScopedPairingManager", () => {
  it("completes challenge -> exchange -> verify -> revoke lifecycle and enforces requiredScope", () => {
    let now = 1_750_000_000;
    const manager = new ScopedPairingManager({
      hmacSecret: "unit-test-hmac-secret-material",
      nowSec: () => now,
    });

    const challenge = manager.createPairingChallenge({
      clientId: "vscode-janus-client",
      origin: "http://127.0.0.1:3080",
      scopes: ["cua:read", "mcp:status"],
      ttlSeconds: 120,
    });

    expect(challenge.code.startsWith("jdc_")).toBe(true);
    expect(challenge.ttlSeconds).toBe(120);
    expect(challenge.expiresAtSec).toBe(now + 120);

    const exchanged = manager.exchangeChallenge(challenge.code, "vscode-janus-client");
    expect(exchanged.token.startsWith("jdp_")).toBe(true);
    expect(exchanged.claims.scopes).toEqual(["cua:read", "mcp:status"]);

    // Verify succeeds with granted scope
    const verified = manager.verifyToken(exchanged.token, "cua:read");
    expect(verified.jti).toBe(exchanged.claims.jti);
    expect(verified.clientId).toBe("vscode-janus-client");

    // Verify fails with missing scope
    expectJanusErrorCode(
      () => manager.verifyToken(exchanged.token, "cua:execute"),
      "INSUFFICIENT_PAIRING_SCOPE",
    );

    // Revoke prevents subsequent verification
    manager.revokeToken(verified.jti);
    expectJanusErrorCode(
      () => manager.verifyToken(exchanged.token),
      "TOKEN_REVOKED",
    );
  });

  it("enforces origin, scope, forbidden-scope, and TTL invariants", () => {
    const manager = new ScopedPairingManager({ hmacSecret: "test-secret" });

    // Allowed local IDE and loopback origins
    for (const validOrigin of [
      "http://127.0.0.1:3080",
      "http://localhost:5173",
      "http://[::1]:3080",
      "vscode://janus.dsh-companion",
      "dsh://localhost/pair",
    ]) {
      const res = manager.createPairingChallenge({
        clientId: "local-client",
        origin: validOrigin,
        scopes: ["mcp:status"],
      });
      expect(res.code.startsWith("jdc_")).toBe(true);
    }

    // Disallowed remote origins
    for (const badOrigin of [
      "https://evil.com",
      "http://192.168.1.50:3080",
      "http://0.0.0.0:3080",
      "dsh://evil.com/pair",
      "not-a-url",
    ]) {
      expectJanusErrorCode(
        () =>
          manager.createPairingChallenge({
            clientId: "remote",
            origin: badOrigin,
            scopes: ["cua:read"],
          }),
        "INVALID_PAIRING_ORIGIN",
      );
    }

    // Empty / unknown scopes
    expectJanusErrorCode(
      () =>
        manager.createPairingChallenge({
          clientId: "client-1",
          origin: "http://127.0.0.1:3080",
          scopes: [],
        }),
      "INVALID_PAIRING_SCOPE",
    );

    expectJanusErrorCode(
      () =>
        manager.createPairingChallenge({
          clientId: "client-1",
          origin: "http://127.0.0.1:3080",
          scopes: ["unknown:scope" as unknown as PairingScope],
        }),
      "INVALID_PAIRING_SCOPE",
    );

    // Forbidden high-privilege/wildcard scopes
    for (const forbidden of ["*", "credentials:read", "secrets:read", "admin:*", "credentials:*"]) {
      expectJanusErrorCode(
        () =>
          manager.createPairingChallenge({
            clientId: "client-1",
            origin: "http://127.0.0.1:3080",
            scopes: [forbidden as unknown as PairingScope],
          }),
        "FORBIDDEN_PAIRING_SCOPE",
      );
    }

    // TTL bounds [30, 3600]
    expectJanusErrorCode(
      () =>
        manager.createPairingChallenge({
          clientId: "client-1",
          origin: "http://127.0.0.1:3080",
          scopes: ["cua:read"],
          ttlSeconds: 29,
        }),
      "INVALID_PAIRING_TTL",
    );

    expectJanusErrorCode(
      () =>
        manager.createPairingChallenge({
          clientId: "client-1",
          origin: "http://127.0.0.1:3080",
          scopes: ["cua:read"],
          ttlSeconds: 3601,
        }),
      "INVALID_PAIRING_TTL",
    );
  });

  it("enforces single-use codes, expiry, client mismatch, and length-safe timingSafeEqual verification", () => {
    let now = 1_750_000_000;
    const manager = new ScopedPairingManager({
      hmacSecret: "test-secret",
      nowSec: () => now,
    });

    expectJanusErrorCode(
      () => manager.exchangeChallenge("jdc_nonexistent", "client-a"),
      "INVALID_PAIRING_CODE",
    );

    const ch1 = manager.createPairingChallenge({
      clientId: "client-a",
      origin: "http://localhost:3080",
      scopes: [...ALLOWED_PAIRING_SCOPES],
      ttlSeconds: 60,
    });

    expectJanusErrorCode(
      () => manager.exchangeChallenge(ch1.code, "client-b"),
      "PAIRING_CLIENT_MISMATCH",
    );

    const { token } = manager.exchangeChallenge(ch1.code, "client-a");

    // Replay rejected
    expectJanusErrorCode(
      () => manager.exchangeChallenge(ch1.code, "client-a"),
      "PAIRING_CODE_USED",
    );

    // Malformed / length-mismatched / tampered signatures must throw INVALID_PAIRING_TOKEN, never RangeError
    const [prefixPayload] = token.split(".");
    expectJanusErrorCode(() => manager.verifyToken(`${prefixPayload}.short`), "INVALID_PAIRING_TOKEN");
    expectJanusErrorCode(
      () => manager.verifyToken(`${prefixPayload}.${"A".repeat(120)}`),
      "INVALID_PAIRING_TOKEN",
    );
    expectJanusErrorCode(() => manager.verifyToken("not-a-jdp-token"), "INVALID_PAIRING_TOKEN");

    // Tampering signature with exact same byte length still fails cleanly
    const lastChar = token.at(-1) === "A" ? "B" : "A";
    const sameLengthTampered = `${token.slice(0, -1)}${lastChar}`;
    expectJanusErrorCode(
      () => manager.verifyToken(sameLengthTampered),
      "INVALID_PAIRING_TOKEN",
    );

    // Code expiry check
    const ch2 = manager.createPairingChallenge({
      clientId: "client-a",
      origin: "http://localhost:3080",
      scopes: ["session:read"],
      ttlSeconds: 30,
    });
    now += 31;
    expectJanusErrorCode(
      () => manager.exchangeChallenge(ch2.code, "client-a"),
      "PAIRING_CODE_EXPIRED",
    );

    // Token expiry check (token issued at t0 with ttl=60, now is t0+31 -> advance +30 -> expired)
    now += 30;
    expectJanusErrorCode(() => manager.verifyToken(token), "TOKEN_EXPIRED");
  });

  it("detects credential leaks across strings and nested objects", () => {
    const manager = new ScopedPairingManager({ hmacSecret: "test-secret" });

    // Safe payloads pass (including words like task-100 that shouldn't false-positive on sk-)
    expect(() =>
      manager.assertNoCredentialLeak({
        clientId: "task-100",
        note: "disk-check ok",
        scopes: ["cua:read"],
      }),
    ).not.toThrow();

    for (const leaky of [
      "sk-live-secret-123456",
      "DEEPSEEK_API_KEY=abc",
      "/Users/test/.dsh/.credentials.yaml",
      { nested: { apiKey: "secret" } },
      { header: "my api_key value" },
    ]) {
      expectJanusErrorCode(
        () => manager.assertNoCredentialLeak(leaky),
        "CREDENTIAL_LEAK_DETECTED",
      );
    }
  });
});

describe("artifact-generator", () => {
  it("generates Cordis patch YAML with loopbackOnly: true and rejects non-loopback hosts", () => {
    const yaml = generateCordisPatchYaml({ host: "localhost", port: 3080 });
    expect(yaml).toContain('bind: "127.0.0.1"');
    expect(yaml).toContain("port: 3080");
    expect(yaml).toContain("loopbackOnly: true");
    expect(yaml).toContain("janus-dsh/mcp-bridge:");
    expect(yaml).toContain("janus-dsh/vision-bypass:");
    expect(yaml).toContain("janus-dsh/local-pairing:");

    expectJanusErrorCode(
      () => generateCordisPatchYaml({ host: "0.0.0.0" }),
      "NON_LOOPBACK_FORBIDDEN",
    );
  });

  it("generates Intel x86_64 Mac Info.plist with AX/AppleEvents usage descriptions and signing checklist", () => {
    const plist = generateMacAppInfoPlist({
      displayName: "Janus & DSH <Intel>",
    });
    expect(plist).toContain("<key>LSArchitecturePriority</key>");
    expect(plist).toContain("<string>x86_64</string>");
    expect(plist).toContain("<key>NSAccessibilityUsageDescription</key>");
    expect(plist).toContain("<key>NSAppleEventsUsageDescription</key>");
    expect(plist).toContain("Janus &amp; DSH &lt;Intel&gt;");

    const checklist = getSigningChecklist();
    expect(checklist.length).toBeGreaterThanOrEqual(5);
    expect(checklist.some((item) => item.commandOrArtifact.includes("codesign"))).toBe(true);
    expect(checklist.some((item) => item.commandOrArtifact.includes("notarytool"))).toBe(true);
  });
});
