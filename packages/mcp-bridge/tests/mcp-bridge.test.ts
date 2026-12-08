import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  CUA_CORE_WHITELIST,
  JanusDshError,
  MAX_LAZY_STUB_CHARS,
  type McpToolSchema,
} from "@janus-dsh/shared-types";
import {
  ConfigHotSyncManager,
  LazyToolRegistry,
  NamespacePolicyEngine,
} from "@janus-dsh/mcp-bridge";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "janus-mcp-bridge-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeTool(
  serverName: string,
  toolName: string,
  estimatedTokens = 180,
  description = `Execute ${toolName} on ${serverName} with verbose parameters and full contextual metadata`,
): McpToolSchema {
  return {
    serverName,
    toolName,
    qualifiedName: `mcp__${serverName}__${toolName}`,
    description,
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Target identifier or element token" },
        timeoutMs: { type: "number", description: "Execution timeout in milliseconds" },
      },
      required: ["target"],
    },
    estimatedTokens,
  };
}

describe("ConfigHotSyncManager", () => {
  test("infers transport, defaults profiles, and enforces non-execution", () => {
    const mgr = new ConfigHotSyncManager();
    const parsed = mgr.parseConfig({
      mcpServers: {
        "local-browser": {
          command: "/usr/local/bin/node",
          args: ["server.js", "--stdio"],
        },
        "remote-http": {
          url: "http://127.0.0.1:4100/mcp",
          profiles: ["desktop"],
        },
      },
    });

    expect(parsed).toHaveLength(2);
    const local = parsed.find((s) => s.serverName === "local-browser")!;
    const remote = parsed.find((s) => s.serverName === "remote-http")!;

    expect(local.transport).toBe("stdio");
    expect(local.profiles).toEqual(["web", "desktop", "acp"]);
    expect(local.disabled).toBe(false);

    expect(remote.transport).toBe("streamable-http");
    expect(remote.profiles).toEqual(["desktop"]);
  });

  test("rejects missing mcpServers or servers lacking both command and url", () => {
    const mgr = new ConfigHotSyncManager();
    expect(() =>
      mgr.parseConfig({} as never),
    ).toThrow(JanusDshError);

    try {
      mgr.parseConfig({ mcpServers: { broken: { args: ["--foo"] } } });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(JanusDshError);
      expect((err as JanusDshError).code).toBe("INVALID_MCP_CONFIG");
    }
  });

  test("redacts bare, prefixed, suffixed, and value-pattern secrets unless allowlisted", () => {
    const mgr = new ConfigHotSyncManager();
    const [srv] = mgr.parseConfig({
      mcpServers: {
        vault: {
          command: "node",
          args: ["vault.js"],
          allowEnvKeys: ["PUBLIC_ALLOWED_TOKEN"],
          env: {
            PATH: "/usr/local/bin:/usr/bin",
            TOKEN: "raw-bare-token",
            SECRET_PROD: "prod-secret",
            OPENAI_API_KEY: "sk-1234567890",
            AUTH_MODE: "Bearer my-jwt-token",
            CUSTOM_VAR: "ghp_abcdef123456",
            X_VALUE: "Bearer ",
            apiKey: "camel-case-secret",
            PUBLIC_ALLOWED_TOKEN: "allow-me-please",
          },
        },
      },
    });

    expect(srv).toBeDefined();
    expect(srv!.env.PATH).toBe("/usr/local/bin:/usr/bin");
    expect(srv!.env.PUBLIC_ALLOWED_TOKEN).toBe("allow-me-please");

    for (const secretKey of [
      "TOKEN",
      "SECRET_PROD",
      "OPENAI_API_KEY",
      "AUTH_MODE",
      "CUSTOM_VAR",
      "X_VALUE",
      "apiKey",
    ]) {
      expect(srv!.env[secretKey]).toBe("[REDACTED]");
      expect(srv!.redactedEnvKeys).toContain(secretKey);
    }

    const serialized = JSON.stringify(srv);
    expect(serialized).not.toContain("raw-bare-token");
    expect(serialized).not.toContain("prod-secret");
    expect(serialized).not.toContain("sk-1234567890");
    expect(serialized).not.toContain("my-jwt-token");
    expect(serialized).not.toContain("ghp_abcdef123456");
    expect(serialized).not.toContain("camel-case-secret");
  });

  test("blocks shell metacharacters in command and args with UNSAFE_MCP_COMMAND", () => {
    const mgr = new ConfigHotSyncManager();
    const badPayloads = [
      { command: "node; rm -rf /", args: [] },
      { command: "node", args: ["--flag", "x && whoami"] },
      { command: "node", args: ["a || b"] },
      { command: "node", args: ["`id`"] },
      { command: "node", args: ["$(cat /etc/passwd)"] },
      { command: "node", args: ["out > /tmp/pwn"] },
      { command: "node", args: ["in < /etc/passwd"] },
      { command: "node", args: ["a | b"] },
      { command: "node", args: ["a & b"] },
      { command: "node", args: ["line1\nline2"] },
      { command: "node", args: ["line1\rline2"] },
      { command: "node", args: ["null\0byte"] },
    ];

    for (const payload of badPayloads) {
      try {
        mgr.parseConfig({ mcpServers: { bad: payload } });
        expect.unreachable(`Expected UNSAFE_MCP_COMMAND for ${JSON.stringify(payload)}`);
      } catch (err) {
        expect(err).toBeInstanceOf(JanusDshError);
        expect((err as JanusDshError).code).toBe("UNSAFE_MCP_COMMAND");
      }
    }
  });

  test("syncFromFiles skips ENOENT, throws on malformed JSON, applies last-wins precedence, filters disabled, and logs diffs", async () => {
    const dir = await makeTempDir();
    const missingPath = path.join(dir, "missing.mcp.json");
    const basePath = path.join(dir, "base.mcp.json");
    const overridePath = path.join(dir, "override.mcp.json");
    const malformedPath = path.join(dir, "malformed.mcp.json");

    await fs.writeFile(
      basePath,
      JSON.stringify({
        mcpServers: {
          "chrome-devtools": {
            command: "/usr/local/opt/node@20/bin/npx",
            args: ["-y", "chrome-devtools-mcp@latest"],
            env: { API_KEY: "sk-secret" },
          },
          "disabled-srv": {
            command: "node",
            args: ["disabled.js"],
            disabled: true,
          },
        },
      }),
    );

    await fs.writeFile(
      overridePath,
      JSON.stringify({
        mcpServers: {
          "chrome-devtools": {
            command: "/usr/local/opt/node@20/bin/npx",
            args: ["-y", "chrome-devtools-mcp@latest", "--autoConnect"],
            profiles: ["desktop", "web"],
          },
          "vision-sidecar": {
            url: "http://127.0.0.1:3099/mcp",
            profiles: ["acp"],
          },
        },
      }),
    );

    await fs.writeFile(malformedPath, "{ invalid json ");

    const mgr = new ConfigHotSyncManager();
    const desktopServers = await mgr.syncFromFiles(
      [missingPath, basePath, overridePath],
      "desktop",
    );

    expect(desktopServers.map((s) => s.serverName)).toEqual(["chrome-devtools"]);
    expect(desktopServers[0]!.args).toEqual([
      "-y",
      "chrome-devtools-mcp@latest",
      "--autoConnect",
    ]);

    const acpServers = mgr.getServersForProfile("acp");
    expect(acpServers.map((s) => s.serverName)).toEqual(["vision-sidecar"]);

    // Second sync removing vision-sidecar should emit removed/unchanged
    await fs.writeFile(
      overridePath,
      JSON.stringify({
        mcpServers: {
          "chrome-devtools": {
            command: "/usr/local/opt/node@20/bin/npx",
            args: ["-y", "chrome-devtools-mcp@latest", "--autoConnect"],
            profiles: ["desktop", "web"],
          },
        },
      }),
    );

    await mgr.syncFromFiles([basePath, overridePath]);
    const audit = mgr.getAuditLog();
    expect(audit.some((e) => e.serverName === "chrome-devtools" && e.action === "added")).toBe(
      true,
    );
    expect(
      audit.some((e) => e.serverName === "chrome-devtools" && e.action === "unchanged"),
    ).toBe(true);
    expect(audit.some((e) => e.serverName === "vision-sidecar" && e.action === "removed")).toBe(
      true,
    );

    // Malformed JSON throws INVALID_MCP_CONFIG
    try {
      await mgr.syncFromFiles([malformedPath]);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(JanusDshError);
      expect((err as JanusDshError).code).toBe("INVALID_MCP_CONFIG");
    }
  });
});

describe("LazyToolRegistry", () => {
  test("enforces <= 160 char stub cap and throws STUB_TOO_LONG", () => {
    const registry = new LazyToolRegistry();
    expect(() =>
      registry.registerServerTools("oversized", [makeTool("oversized", "ping")], {
        stubDescription: "x".repeat(MAX_LAZY_STUB_CHARS + 1),
      }),
    ).toThrow(JanusDshError);

    try {
      registry.registerServerTools("oversized", [makeTool("oversized", "ping")], {
        stubDescription: "x".repeat(MAX_LAZY_STUB_CHARS + 1),
      });
      expect.unreachable();
    } catch (err) {
      expect((err as JanusDshError).code).toBe("STUB_TOO_LONG");
    }

    const manyTools = Array.from({ length: 30 }, (_, i) =>
      makeTool("many", `very_long_tool_name_${i}`),
    );
    const stub = registry.registerServerTools("many", manyTools);
    expect(stub.description.length).toBeLessThanOrEqual(MAX_LAZY_STUB_CHARS);
    expect(stub.stubName).toBe("mcp__many__load_tools");
  });

  test("prunes >= 60% tokens vs eager baseline while exposing stub + 11 CUA_CORE_WHITELIST tools", () => {
    const cuaTools: McpToolSchema[] = [
      ...CUA_CORE_WHITELIST.map((name) => makeTool("cua-driver", name, 220)),
      ...Array.from({ length: 22 }, (_, i) =>
        makeTool("cua-driver", `legacy_extra_tool_${i}`, 220),
      ),
    ];
    const extraServerTools = Array.from({ length: 12 }, (_, i) =>
      makeTool("chrome-devtools", `cdp_extra_${i}`, 200),
    );

    const eagerRegistry = new LazyToolRegistry();
    eagerRegistry.registerServerTools("cua-driver", cuaTools, { mode: "eager" });
    eagerRegistry.registerServerTools("chrome-devtools", extraServerTools, {
      mode: "eager",
    });
    const eagerSnap = eagerRegistry.anchorPrefix("You are Janus-DSH.");

    const lazyRegistry = new LazyToolRegistry();
    lazyRegistry.registerServerTools("cua-driver", cuaTools, { mode: "on-demand" });
    lazyRegistry.registerServerTools("chrome-devtools", extraServerTools, {
      mode: "on-demand",
    });
    const lazySnap = lazyRegistry.anchorPrefix("You are Janus-DSH.", {
      includeCuaCoreWhitelist: true,
    });

    // staticTools should contain: 1 chrome-devtools stub + 1 cua-driver stub + 11 CUA core tools = 13
    expect(lazySnap.staticTools).toHaveLength(13);

    const cuaStaticTools = lazySnap.staticTools.filter(
      (item): item is McpToolSchema =>
        "toolName" in item && item.serverName === "cua-driver",
    );
    expect(cuaStaticTools.map((t) => t.toolName)).toEqual([...CUA_CORE_WHITELIST]);

    const eagerTokens = eagerSnap.staticTools.reduce(
      (acc, t) => acc + ("estimatedTokens" in t ? t.estimatedTokens : 30),
      0,
    );
    const lazyTokens = lazySnap.staticTools.reduce(
      (acc, t) => acc + ("estimatedTokens" in t ? t.estimatedTokens : 30),
      0,
    );
    const reduction = 1 - lazyTokens / eagerTokens;
    expect(reduction).toBeGreaterThanOrEqual(0.6);
  });

  test("maintains zero KV prefix drift across post-anchor registrations and loadTools hydration", () => {
    const registry = new LazyToolRegistry();
    registry.registerServerTools("chrome-devtools", [
      makeTool("chrome-devtools", "navigate_page", 150),
      makeTool("chrome-devtools", "take_snapshot", 175),
    ]);

    const baseline = registry.anchorPrefix("System Anchor v1");
    expect(Object.isFrozen(baseline)).toBe(true);

    // Post-anchor server registration routes to pendingDynamicServers without mutating prefix
    registry.registerServerTools("late-server", [
      makeTool("late-server", "dynamic_probe", 120),
    ]);
    expect(registry.getPendingDynamicServerNames()).toEqual(["late-server"]);

    const driftAfterRegister = registry.measurePrefixDrift(baseline);
    expect(driftAfterRegister.prefixDriftBytes).toBe(0);
    expect(driftAfterRegister.sha256Changed).toBe(false);

    const loaded = registry.loadTools("chrome-devtools", ["take_snapshot"]);
    expect(loaded.stubName).toBe("mcp__chrome-devtools__load_tools");
    expect(loaded.hydratedTools).toHaveLength(1);
    expect(loaded.hydratedTools[0]!.toolName).toBe("take_snapshot");
    expect(loaded.turnDeltaTokens).toBe(175);
    expect(loaded.prefixDriftBytes).toBe(0);

    const lateLoaded = registry.loadTools("late-server");
    expect(lateLoaded.hydratedTools).toHaveLength(1);
    expect(lateLoaded.prefixDriftBytes).toBe(0);

    expect(() => registry.loadTools("missing-server")).toThrow(JanusDshError);
    try {
      registry.loadTools("chrome-devtools", ["nonexistent_tool"]);
      expect.unreachable();
    } catch (err) {
      expect((err as JanusDshError).code).toBe("UNKNOWN_MCP_TOOL");
    }
  });
});

describe("NamespacePolicyEngine", () => {
  test("enforces DENY > REQUIRE_APPROVAL > ALLOW precedence across wildcard and exact patterns", () => {
    const engine = new NamespacePolicyEngine();
    engine.addRule("mcp(cua-driver/*)", "ALLOW");
    engine.addRule("cua-driver/focus_window", "REQUIRE_APPROVAL");
    engine.addRule("mcp(cua-driver/drop_database)", "DENY");

    const allowRes = engine.evaluate({
      serverName: "cua-driver",
      toolName: "click",
      arguments: { element_token: "btn_next" },
      elementLabel: "Next Step",
      elementRole: "button",
    });
    expect(allowRes.decision).toBe("ALLOW");
    expect(allowRes.riskTriggered).toBe(false);

    const tokenValueRiskRes = engine.evaluate({
      serverName: "cua-driver",
      toolName: "type_text",
      arguments: { element_token: "api_token_input", text: "abc" },
    });
    expect(tokenValueRiskRes.decision).toBe("REQUIRE_APPROVAL");
    expect(tokenValueRiskRes.riskTriggered).toBe(true);
    expect(tokenValueRiskRes.riskCategory).toBe("credentials");

    const approvalRes = engine.evaluate({
      serverName: "cua-driver",
      toolName: "focus_window",
      arguments: { windowId: "win-1" },
    });
    expect(approvalRes.decision).toBe("REQUIRE_APPROVAL");

    // Explicit DENY is preserved even if wildcard ALLOW exists and risk triggers
    const denyRes = engine.evaluate({
      serverName: "cua-driver",
      toolName: "drop_database",
      arguments: { cmd: "rm -rf /" },
    });
    expect(denyRes.decision).toBe("DENY");
    expect(denyRes.riskTriggered).toBe(true);
    expect(denyRes.riskCategory).toBe("destructive");
  });

  test("normalizes URL encoding, case, camelCase, and whitespace across credentials, payment, and destructive gates", () => {
    const engine = new NamespacePolicyEngine();
    engine.addRule("mcp(cua-driver/*)", "ALLOW");

    const cases: Array<{
      name: string;
      req: Parameters<NamespacePolicyEngine["evaluate"]>[0];
      expectedCategory: "credentials" | "payment" | "destructive";
    }> = [
      {
        name: "URL-encoded .credentials.yaml",
        req: {
          serverName: "cua-driver",
          toolName: "type_text",
          arguments: {},
          targetPath: "/Users/alice/%2ecredentials.yaml",
        },
        expectedCategory: "credentials",
      },
      {
        name: "Uppercase .CREDENTIALS.YAML",
        req: {
          serverName: "cua-driver",
          toolName: "click",
          arguments: { path: "~/.CREDENTIALS.YAML" },
        },
        expectedCategory: "credentials",
      },
      {
        name: "camelCase apiKey in argument key",
        req: {
          serverName: "cua-driver",
          toolName: "type_text",
          arguments: { nested: { apiKey: "val" } },
        },
        expectedCategory: "credentials",
      },
      {
        name: "camelCase creditCard + Pay Now",
        req: {
          serverName: "cua-driver",
          toolName: "click",
          arguments: { fieldName: "creditCard" },
          elementLabel: "Pay Now",
        },
        expectedCategory: "payment",
      },
      {
        name: "spaced rm  -rf",
        req: {
          serverName: "cua-driver",
          toolName: "type_text",
          arguments: { text: "rm  -rf /tmp/demo" },
        },
        expectedCategory: "destructive",
      },
      {
        name: "zero-width payment",
        req: {
          serverName: "cua-driver",
          toolName: "type_text",
          arguments: { text: "pay\u200bment" },
        },
        expectedCategory: "payment",
      },
      {
        name: "zero-width .credentials.yaml",
        req: {
          serverName: "cua-driver",
          toolName: "click",
          arguments: {},
          targetPath: "/tmp/.cre\u200bdentials.yaml",
        },
        expectedCategory: "credentials",
      },
      {
        name: "NFKC full-width homoglyph password",
        req: {
          serverName: "cua-driver",
          toolName: "type_text",
          arguments: { text: "\uff50\uff41\uff53\uff53\uff57\uff4f\uff52\uff44" },
        },
        expectedCategory: "credentials",
      },
      {
        name: "stray % alongside %2e",
        req: {
          serverName: "cua-driver",
          toolName: "click",
          arguments: {},
          targetPath: "/tmp/100%/%2ecredentials.yaml",
        },
        expectedCategory: "credentials",
      },
    ];

    for (const c of cases) {
      const res = engine.evaluate(c.req);
      expect(res.decision).toBe("REQUIRE_APPROVAL");
      expect(res.riskTriggered).toBe(true);
      expect(res.riskCategory).toBe(c.expectedCategory);
    }

    // blockHighRisk option elevates risk matches to DENY
    const strictEngine = new NamespacePolicyEngine({ blockHighRisk: true });
    strictEngine.addRule("mcp(cua-driver/*)", "ALLOW");
    const strictRes = strictEngine.evaluate({
      serverName: "cua-driver",
      toolName: "click",
      arguments: {},
      elementLabel: "Checkout",
      elementValueType: "payment",
    });
    expect(strictRes.decision).toBe("DENY");
    expect(strictRes.riskTriggered).toBe(true);
    expect(strictRes.riskCategory).toBe("payment");
  });

  test("handles circular references and deep nesting without throwing", () => {
    const engine = new NamespacePolicyEngine();
    engine.addRule("mcp(cua-driver/*)", "ALLOW");

    const cyclic: Record<string, unknown> = { label: "safe" };
    cyclic.self = cyclic;

    let deep: Record<string, unknown> = { hidden: "password" };
    for (let i = 0; i < 25; i++) {
      deep = { child: deep };
    }

    const cyclicRes = engine.evaluate({
      serverName: "cua-driver",
      toolName: "click",
      arguments: cyclic,
    });
    expect(cyclicRes.decision).toBe("ALLOW");

    // Depth > 16 is safely bounded
    const deepRes = engine.evaluate({
      serverName: "cua-driver",
      toolName: "click",
      arguments: deep,
    });
    expect(deepRes.decision).toBe("ALLOW");
  });
});
