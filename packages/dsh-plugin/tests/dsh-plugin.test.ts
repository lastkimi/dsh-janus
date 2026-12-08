import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
  apply,
  type CordisContextLike,
  type DshPreExecuteEvent,
  type DshToolDefinition,
  type DshToolGuardVerdict,
  inject,
  name,
  resolveJanusPluginConfig,
  runCli,
} from "../src/index.ts";

function buildFakeCordisHost() {
  const registeredTools = new Map<string, DshToolDefinition>();
  const guards: Array<(call: DshPreExecuteEvent) => DshToolGuardVerdict | Promise<DshToolGuardVerdict>> = [];
  const preExecListeners: Array<
    (event: DshPreExecuteEvent, next: () => Promise<unknown>) => Promise<unknown> | unknown
  > = [];
  const effectCleanups: Array<() => void> = [];

  const ctx: CordisContextLike = {
    tools: {
      register(def) {
        registeredTools.set(def.name, def);
        return () => {
          registeredTools.delete(def.name);
        };
      },
      guard(fn) {
        guards.push(fn);
        return () => {
          const idx = guards.indexOf(fn);
          if (idx >= 0) guards.splice(idx, 1);
        };
      },
    },
    on(event, listener) {
      if (event === "tools/pre-execute") {
        preExecListeners.push(listener);
        return () => {
          const idx = preExecListeners.indexOf(listener);
          if (idx >= 0) preExecListeners.splice(idx, 1);
        };
      }
      return () => {};
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") {
        effectCleanups.push(cleanup);
      }
    },
  };

  return {
    ctx,
    registeredTools,
    guards,
    preExecListeners,
    effectCleanups,
  };
}

describe("@janus-dsh/dsh-plugin", () => {
  test("exports Cordis metadata and rejects invalid non-loopback or bad port plugin config", () => {
    expect(name).toBe("janus");
    expect(inject).toEqual(["tools"]);

    const resolved = resolveJanusPluginConfig({ cdpHost: "localhost", cdpPort: 9222 });
    expect(resolved.cdpHost).toBe("127.0.0.1");
    expect(resolved.deliveryMode).toBe("background");

    expect(() => resolveJanusPluginConfig({ cdpHost: "0.0.0.0" })).toThrow();
    expect(() => resolveJanusPluginConfig({ cdpPort: 70000 })).toThrow();
    expect(() => resolveJanusPluginConfig({ maxStubChars: 999 })).toThrow();
  });

  test("registers 4 DSH tools, pure presentCall/presentResult cards, waterfall next(), monotonic risk guard, and HMR dispose", async () => {
    const host = buildFakeCordisHost();
    const dispose = apply(host.ctx, { cdpPort: 9222 });

    expect(Array.from(host.registeredTools.keys()).sort()).toEqual([
      "janus_admit_attachment",
      "janus_load_mcp_tools",
      "janus_ptc_batch",
      "janus_status",
    ]);

    // Pure presentation cards
    const ptcTool = host.registeredTools.get("janus_ptc_batch")!;
    const pendingCard = ptcTool.presentCall?.({ windowId: "tab-9", steps: [1, 2] });
    expect(pendingCard?.card).toBe("generic");
    expect(pendingCard?.title).toContain("tab-9");
    const doneCard = ptcTool.presentResult?.(
      { windowId: "tab-9" },
      { content: [{ type: "text", text: "ok" }], isError: false },
    );
    expect(doneCard?.card).toBe("generic");

    // Guard blocks obfuscated credentials / destructive / payment payloads while allowing safe actions
    expect(host.guards.length).toBe(1);
    const guard = host.guards[0]!;
    expect(
      await guard({ serverName: "cua-driver", toolName: "click", arguments: { label: "Next" } }),
    ).toEqual({ allow: true });
    expect(
      (
        await guard({
          serverName: "cua-driver",
          toolName: "click",
          arguments: { target: "%2ecredentials.yaml" },
        })
      ).allow,
    ).toBe(false);
    expect(
      (
        await guard({
          serverName: "cua-driver",
          toolName: "click",
          arguments: { cmd: "rm  -rf /tmp/x" },
        })
      ).allow,
    ).toBe(false);

    // Waterfall listener delegates next() on safe calls and blocks high-risk calls
    const listener = host.preExecListeners[0]!;
    let nextCalled = false;
    const delegated = await listener(
      { serverName: "cua-driver", toolName: "click", arguments: { label: "Continue" } },
      async () => {
        nextCalled = true;
        return "delegated-ok";
      },
    );
    expect(nextCalled).toBe(true);
    expect(delegated).toBe("delegated-ok");

    await expect(
      listener(
        { serverName: "cua-driver", toolName: "click", arguments: { action: "creditCard" } },
        async () => "should-not-run",
      ),
    ).rejects.toMatchObject({ code: "POLICY_APPROVAL_REQUIRED" });

    // Execute janus_status and janus_admit_attachment
    const statusTool = host.registeredTools.get("janus_status")!;
    const statusResult = (await statusTool.execute({ checkLoopbackPort: true })) as {
      plugin: string;
      prefixDrift: { prefixDriftBytes: number };
      preflight?: { loopbackVerified: boolean };
    };
    expect(statusResult.plugin).toBe("janus");
    expect(statusResult.prefixDrift.prefixDriftBytes).toBe(0);
    expect(statusResult.preflight?.loopbackVerified).toBe(true);

    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0, 0, 0, 100, 0, 0, 0, 80, 0x08, 0x06, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const admitTool = host.registeredTools.get("janus_admit_attachment")!;
    const admitted = (await admitTool.execute({
      filename: "ui-bug.png",
      mimeType: "image/png",
      base64Bytes: Buffer.from(pngBytes).toString("base64"),
      inputModalities: ["text"],
    })) as { admitted: boolean; route: string };
    expect(admitted.admitted).toBe(true);
    expect(admitted.route).toBe("SIDECAR_VISION_MCP");

    // AbortSignal rejection honored
    const controller = new AbortController();
    controller.abort();
    await expect(statusTool.execute({}, { signal: controller.signal })).rejects.toMatchObject({
      code: "ABORTED",
    });

    // HMR dispose unregisters tools, guards, and pre-execute hooks
    dispose();
    expect(host.registeredTools.size).toBe(0);
    expect(host.guards.length).toBe(0);
    expect(host.preExecListeners.length).toBe(0);
  });

  test("runCli supports doctor, print-patch, and builds runnable Node.js ESM artifacts in lib/", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    };

    const patchCode = await runCli(["print-patch", "--cdp-port", "9333"], io);
    expect(patchCode).toBe(0);
    expect(out.join("\n")).toContain("cdpPort: 9333");

    out.length = 0;
    const doctorCode = await runCli(["doctor", "--json"], io);
    expect(doctorCode).toBe(0);
    const doctorJson = JSON.parse(out.join("\n")) as {
      ok: boolean;
      loopbackVerified: boolean;
    };
    expect(doctorJson.ok).toBe(true);
    expect(doctorJson.loopbackVerified).toBe(true);
    expect(err.length).toBe(0);

    const workspaceRoot = path.resolve(import.meta.dir, "../../..");
    const buildProc = Bun.spawn(["bun", "run", "scripts/build-lib.ts"], {
      cwd: workspaceRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await buildProc.exited).toBe(0);

    const nodeCli = Bun.spawn(["node", "lib/cli.js", "doctor", "--json"], {
      cwd: workspaceRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const nodeExit = await nodeCli.exited;
    const nodeStdout = await new Response(nodeCli.stdout).text();
    const nodeStderr = await new Response(nodeCli.stderr).text();
    expect(nodeStderr).toBe("");
    expect(nodeExit).toBe(0);
    const parsedNodeDoctor = JSON.parse(nodeStdout) as {
      ok: boolean;
      runtime: string;
      loopbackVerified: boolean;
    };
    expect(parsedNodeDoctor.ok).toBe(true);
    expect(parsedNodeDoctor.runtime.startsWith("node-")).toBe(true);
    expect(parsedNodeDoctor.loopbackVerified).toBe(true);

    const nodeRubric = Bun.spawn(["node", "lib/cli.js", "rubric", "--json"], {
      cwd: workspaceRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    const rubricExit = await nodeRubric.exited;
    const rubricStdout = await new Response(nodeRubric.stdout).text();
    const rubricStderr = await new Response(nodeRubric.stderr).text();
    expect(rubricStderr).toBe("");
    expect(rubricExit).toBe(0);
    const parsedRubric = JSON.parse(rubricStdout) as {
      passed: boolean;
      passedCount: number;
      totalCount: number;
    };
    expect(parsedRubric.passed).toBe(true);
    expect(parsedRubric.passedCount).toBe(5);
    expect(parsedRubric.totalCount).toBe(5);
  });
});
