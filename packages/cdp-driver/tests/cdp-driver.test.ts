import { afterEach, describe, expect, test } from "bun:test";
import { computeCanonicalStateHash } from "@janus-dsh/dual-channel-cua";
import { NamespacePolicyEngine } from "@janus-dsh/mcp-bridge";
import { JanusDshError } from "@janus-dsh/shared-types";
import {
  CdpDualChannelBridge,
  CdpRpcSession,
  discoverCdpTargets,
  probeCdpEndpoint,
} from "../src/index.ts";

interface MockDomElement {
  tagName: string;
  id: string;
  name: string;
  type: string;
  value?: string;
  textContent: string;
  attrs: Record<string, string>;
  onClick?: () => void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, val: string): void;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
  click(): void;
  dispatchEvent(ev: unknown): boolean;
}

function createMockCdpServer(options?: { failOnSubmit?: boolean; ssrfWsUrl?: string }) {
  let activeWs: { send(data: string): void } | null = null;
  let statusText = "Ready";

  const elements: MockDomElement[] = [];
  const makeEl = (spec: {
    tagName: string;
    id?: string;
    name?: string;
    type?: string;
    value?: string;
    textContent?: string;
    attrs?: Record<string, string>;
    onClick?: () => void;
  }): MockDomElement => {
    const attrs: Record<string, string> = { ...(spec.attrs ?? {}) };
    if (spec.id) attrs.id = spec.id;
    if (spec.name) attrs.name = spec.name;
    if (spec.type) attrs.type = spec.type;
    const el: MockDomElement = {
      tagName: spec.tagName.toUpperCase(),
      id: spec.id ?? "",
      name: spec.name ?? "",
      type: spec.type ?? "",
      ...(spec.value !== undefined ? { value: spec.value } : {}),
      textContent: spec.textContent ?? "",
      attrs,
      onClick: spec.onClick,
      getAttribute(attr: string) {
        return attr in this.attrs ? this.attrs[attr]! : null;
      },
      setAttribute(attr: string, val: string) {
        this.attrs[attr] = val;
      },
      getBoundingClientRect() {
        return { x: 20, y: 40, width: 140, height: 34 };
      },
      click() {
        this.onClick?.();
      },
      dispatchEvent() {
        return true;
      },
    };
    elements.push(el);
    return el;
  };

  const nameInput = makeEl({
    tagName: "input",
    id: "full-name",
    name: "fullName",
    type: "text",
    value: "",
    attrs: { "aria-label": "Full Name" },
  });
  const emailInput = makeEl({
    tagName: "input",
    id: "work-email",
    name: "workEmail",
    type: "text",
    value: "",
    attrs: { "aria-label": "Work Email" },
  });
  const submitBtn = makeEl({
    tagName: "button",
    id: "submit-btn",
    type: "button",
    textContent: "Save Profile",
    onClick: () => {
      if (options?.failOnSubmit) {
        statusText = "Validation Error";
        if (activeWs) {
          activeWs.send(
            JSON.stringify({
              method: "Runtime.consoleAPICalled",
              params: {
                type: "error",
                args: [{ type: "string", value: "TypeError: Remote validation failed" }],
              },
            }),
          );
        }
      } else {
        statusText = `Saved:${nameInput.value}:${emailInput.value}`;
      }
    },
  });
  const payBtn = makeEl({
    tagName: "button",
    id: "pay-btn",
    type: "button",
    textContent: "Pay Now",
    attrs: { "aria-label": "Pay Now creditCard" },
  });

  const statusNode = {
    get textContent() {
      return statusText;
    },
  };

  const fakeDocument = {
    title: "Profile Portal",
    querySelectorAll(selector: string) {
      if (selector.includes("button")) {
        return [nameInput, emailInput, submitBtn, payBtn];
      }
      return [];
    },
    querySelector(selector: string) {
      if (selector === "#status") {
        return statusNode;
      }
      const tokenMatch = selector.match(/^\[data-janus-token="([^"]+)"\]$/);
      if (tokenMatch) {
        const tok = tokenMatch[1]!;
        return elements.find((el) => el.getAttribute("data-janus-token") === tok) ?? null;
      }
      return null;
    },
  };

  const fakeLocation = { href: "http://127.0.0.1:4100/profile" };
  class FakeEvent {
    constructor(public type: string, public init?: Record<string, unknown>) {}
  }

  let serverPort = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/devtools/page/tab-1") {
        if (srv.upgrade(req)) {
          return undefined;
        }
        return new Response("Upgrade failed", { status: 400 });
      }
      if (url.pathname === "/json/version") {
        return Response.json({
          Browser: "Chromium/132.0.0.0",
          "Protocol-Version": "1.3",
          webSocketDebuggerUrl: `ws://127.0.0.1:${serverPort}/devtools/browser/1`,
        });
      }
      if (url.pathname === "/json/list") {
        return Response.json([
          {
            id: "tab-1",
            type: "page",
            title: fakeDocument.title,
            url: fakeLocation.href,
            webSocketDebuggerUrl:
              options?.ssrfWsUrl ?? `ws://127.0.0.1:${serverPort}/devtools/page/tab-1`,
          },
        ]);
      }
      return new Response("Not Found", { status: 404 });
    },
    websocket: {
      open(ws) {
        activeWs = ws;
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === "Runtime.enable" || msg.method === "Network.enable") {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
          return;
        }
        if (msg.method === "Runtime.evaluate") {
          try {
            const expr = String(msg.params?.expression ?? "null");
            const fn = new Function(
              "document",
              "location",
              "MouseEvent",
              "KeyboardEvent",
              "Event",
              `return (${expr});`,
            );
            const value = fn(fakeDocument, fakeLocation, FakeEvent, FakeEvent, FakeEvent);
            ws.send(JSON.stringify({ id: msg.id, result: { result: { value } } }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: {
                  exceptionDetails: {
                    text: err instanceof Error ? err.message : String(err),
                  },
                },
              }),
            );
          }
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      },
      close() {
        activeWs = null;
      },
    },
  });

  serverPort = server.port ?? 0;

  return {
    port: serverPort,
    getValues: () => ({
      name: nameInput.value ?? "",
      email: emailInput.value ?? "",
      statusText,
    }),
    stop: () => server.stop(true),
  };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("@janus-dsh/cdp-driver", () => {
  test("discovers loopback CDP targets and rejects non-loopback hosts or SSRF websocket redirects", async () => {
    const srv = createMockCdpServer();
    cleanups.push(() => srv.stop());

    const probe = await probeCdpEndpoint({ host: "127.0.0.1", port: srv.port });
    expect(probe.reachable).toBe(true);
    expect(probe.version?.Browser).toContain("Chromium");

    const targets = await discoverCdpTargets({ host: "localhost", port: srv.port });
    expect(targets.length).toBe(1);
    expect(targets[0]!.id).toBe("tab-1");
    expect(targets[0]!.webSocketDebuggerUrl).toBe(
      `ws://127.0.0.1:${srv.port}/devtools/page/tab-1`,
    );

    await expect(
      discoverCdpTargets({ host: "0.0.0.0", port: srv.port }),
    ).rejects.toMatchObject({ code: "NON_LOOPBACK_FORBIDDEN" });

    const ssrfSrv = createMockCdpServer({
      ssrfWsUrl: "ws://evil.example.com:9222/devtools/page/1",
    });
    cleanups.push(() => ssrfSrv.stop());

    await expect(
      discoverCdpTargets({ host: "127.0.0.1", port: ssrfSrv.port }),
    ).rejects.toMatchObject({ code: "NON_LOOPBACK_FORBIDDEN" });

    await expect(
      CdpRpcSession.connect("ws://192.168.1.42:9222/devtools/page/1"),
    ).rejects.toMatchObject({ code: "NON_LOOPBACK_FORBIDDEN" });
  });

  test("executes 1-turn dual-channel background form fill + live DOM verification over real WebSocket CDP", async () => {
    const srv = createMockCdpServer();
    cleanups.push(() => srv.stop());

    const targets = await discoverCdpTargets({ host: "127.0.0.1", port: srv.port });
    const session = await CdpRpcSession.connect(targets[0]!.webSocketDebuggerUrl!);
    cleanups.push(() => session.close());

    const policy = new NamespacePolicyEngine();
    policy.addRule("mcp(cua-driver/*)", "ALLOW");
    const bridge = new CdpDualChannelBridge({ session, policyEvaluator: policy });

    const initial = await bridge.syncDomSnapshot("tab-1", ["#status"]);
    const nameTok = initial.axNodes.find((n) => n.label === "Full Name")!.element_token;
    const emailTok = initial.axNodes.find((n) => n.label === "Work Email")!.element_token;
    const submitTok = initial.axNodes.find((n) => n.label === "Save Profile")!.element_token;

    const result = await bridge.executeBatch({
      sessionId: "sess-cdp-1",
      windowId: "tab-1",
      steps: [
        { kind: "cua", tool: "type_text", element_token: nameTok, text: "Ada Lovelace" },
        { kind: "cua", tool: "type_text", element_token: emailTok, text: "ada@deepseek.local" },
        { kind: "cua", tool: "click", element_token: submitTok },
        {
          kind: "dom_verify",
          expectedUrlPrefix: "http://127.0.0.1:4100/profile",
          expectedSelectorText: { "#status": "Saved:Ada Lovelace:ada@deepseek.local" },
          requireZeroConsoleErrors: true,
          requireZeroFailedRequests: true,
        },
      ],
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe("COMMITTED");
    expect(result.stepsExecuted).toBe(4);
    expect(result.telemetry.roundTrips).toBe(1);
    expect(result.telemetry.focusSteals).toBe(0);
    expect(result.telemetry.screenshotBytes).toBe(0);
    expect(result.domVerification?.passed).toBe(true);
    expect(srv.getValues()).toEqual({
      name: "Ada Lovelace",
      email: "ada@deepseek.local",
      statusText: "Saved:Ada Lovelace:ada@deepseek.local",
    });
  });

  test("escalates high-risk payment action and rolls back remote browser fields + local stateHash on live DOM/console failure", async () => {
    const srv = createMockCdpServer({ failOnSubmit: true });
    cleanups.push(() => srv.stop());

    const targets = await discoverCdpTargets({ host: "127.0.0.1", port: srv.port });
    const session = await CdpRpcSession.connect(targets[0]!.webSocketDebuggerUrl!);
    cleanups.push(() => session.close());

    const policy = new NamespacePolicyEngine();
    policy.addRule("mcp(cua-driver/*)", "ALLOW");
    const bridge = new CdpDualChannelBridge({ session, policyEvaluator: policy });

    const initial = await bridge.syncDomSnapshot("tab-1", ["#status"]);
    const nameTok = initial.axNodes.find((n) => n.label === "Full Name")!.element_token;
    const submitTok = initial.axNodes.find((n) => n.label === "Save Profile")!.element_token;
    const payTok = initial.axNodes.find((n) => n.label.includes("Pay Now"))!.element_token;

    // 1. Payment action must be escalated by host risk gate even under cua-driver/* wildcard ALLOW
    const payAttempt = await bridge.executeBatch({
      sessionId: "sess-cdp-risk",
      windowId: "tab-1",
      steps: [{ kind: "cua", tool: "click", element_token: payTok }],
    });
    expect(payAttempt.ok).toBe(false);
    expect(payAttempt.status).toBe("ROLLED_BACK");
    expect(payAttempt.errorCode).toBe("POLICY_APPROVAL_REQUIRED");

    // 2. Live DOM / console error triggers atomic rollback of BOTH remote fields and local stateHash
    const failedRun = await bridge.executeBatch({
      sessionId: "sess-cdp-fail",
      windowId: "tab-1",
      steps: [
        { kind: "cua", tool: "type_text", element_token: nameTok, text: "Dirty Value" },
        { kind: "cua", tool: "click", element_token: submitTok },
        {
          kind: "dom_verify",
          expectedSelectorText: { "#status": "Saved:Dirty Value:" },
          requireZeroConsoleErrors: true,
        },
      ],
    });

    expect(failedRun.ok).toBe(false);
    expect(failedRun.status).toBe("ROLLED_BACK");
    expect(failedRun.errorCode).toBe("DOM_VERIFICATION_FAILED");
    expect(failedRun.domVerification?.consoleErrors.length).toBeGreaterThan(0);

    // Remote browser DOM input rolled back to pre-action ""
    expect(srv.getValues().name).toBe("");

    // Local snapshot stateHash matches post-rollback window state 100%
    const snap = bridge.snapshots.getSnapshot(failedRun.snapshotId);
    expect(snap).toBeDefined();
    const postHash = computeCanonicalStateHash(bridge.env.getWindowState("tab-1"));
    expect(postHash).toBe(snap!.stateHash);
  });
});
