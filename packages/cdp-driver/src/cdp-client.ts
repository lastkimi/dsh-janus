import { validateLoopbackHost } from "@janus-dsh/intel-mac-launcher";
import { JanusDshError } from "@janus-dsh/shared-types";

export const DEFAULT_CDP_PORT = 9222;
export const DEFAULT_CDP_TIMEOUT_MS = 10_000;

export interface CdpTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export interface CdpVersionInfo {
  Browser?: string;
  "Protocol-Version"?: string;
  webSocketDebuggerUrl?: string;
}

export interface WebSocketMessageEventLike {
  data: unknown;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  onopen?: ((event: unknown) => void) | null;
  onmessage?: ((event: WebSocketMessageEventLike) => void) | null;
  onerror?: ((event: unknown) => void) | null;
  onclose?: ((event: unknown) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface DiscoverCdpTargetsOptions {
  host?: string;
  port?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface CdpRpcSessionOptions {
  timeoutMs?: number;
  webSocketFactory?: WebSocketFactory;
}

export interface CdpDiagnosticsSnapshot {
  consoleErrors: string[];
  failedRequests: number;
}

interface PendingRpcCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function formatHostForUrl(normalizedHost: string): string {
  return normalizedHost === "::1" ? "[::1]" : normalizedHost;
}

function assertLoopbackWebSocketUrl(rawWsUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawWsUrl);
  } catch {
    throw new JanusDshError("INVALID_CDP_WS_URL", `Invalid CDP WebSocket URL "${rawWsUrl}".`, {
      wsUrl: rawWsUrl,
    });
  }

  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new JanusDshError(
      "INVALID_CDP_WS_URL",
      `Unsupported CDP WebSocket protocol "${parsed.protocol}".`,
      { wsUrl: rawWsUrl },
    );
  }

  const hostWithoutBrackets = parsed.hostname.replace(/^\[|\]$/g, "");
  validateLoopbackHost(hostWithoutBrackets);
  return parsed.toString();
}

/**
 * Discovers open Chromium / Electron targets via loopback `/json/list`.
 * Enforces loopback-only host validation on both the HTTP endpoint and returned `webSocketDebuggerUrl`.
 */
export async function discoverCdpTargets(
  options: DiscoverCdpTargetsOptions = {},
): Promise<CdpTargetInfo[]> {
  const normalizedHost = validateLoopbackHost(options.host ?? "127.0.0.1");
  const port = options.port ?? DEFAULT_CDP_PORT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new JanusDshError("INVALID_PORT", `Invalid CDP port "${String(port)}".`, { port });
  }
  if (typeof fetchFn !== "function") {
    throw new JanusDshError("FETCH_UNAVAILABLE", "Global fetch API is unavailable.");
  }

  const endpoint = `http://${formatHostForUrl(normalizedHost)}:${port}/json/list`;
  const response = await fetchFn(endpoint, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new JanusDshError(
      "CDP_DISCOVERY_FAILED",
      `CDP /json/list returned HTTP ${response.status}`,
      { endpoint, status: response.status },
    );
  }

  const rawList = (await response.json()) as unknown;
  if (!Array.isArray(rawList)) {
    throw new JanusDshError("CDP_DISCOVERY_FAILED", "CDP /json/list did not return an array.", {
      endpoint,
    });
  }

  const targets: CdpTargetInfo[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const wsUrl =
      typeof rec.webSocketDebuggerUrl === "string"
        ? assertLoopbackWebSocketUrl(rec.webSocketDebuggerUrl)
        : undefined;
    targets.push({
      id: typeof rec.id === "string" ? rec.id : "",
      type: typeof rec.type === "string" ? rec.type : "page",
      title: typeof rec.title === "string" ? rec.title : "",
      url: typeof rec.url === "string" ? rec.url : "",
      ...(wsUrl !== undefined ? { webSocketDebuggerUrl: wsUrl } : {}),
    });
  }

  return targets;
}

/**
 * Probes `/json/version` on a loopback CDP endpoint without throwing on connection refused.
 */
export async function probeCdpEndpoint(
  options: DiscoverCdpTargetsOptions = {},
): Promise<{ reachable: boolean; endpoint: string; version?: CdpVersionInfo; detail: string }> {
  const normalizedHost = validateLoopbackHost(options.host ?? "127.0.0.1");
  const port = options.port ?? DEFAULT_CDP_PORT;
  const timeoutMs = options.timeoutMs ?? 800;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const endpoint = `http://${formatHostForUrl(normalizedHost)}:${port}/json/version`;

  try {
    const res = await fetchFn(endpoint, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return {
        reachable: false,
        endpoint,
        detail: `CDP endpoint responded with HTTP ${res.status}`,
      };
    }
    const version = (await res.json()) as CdpVersionInfo;
    return {
      reachable: true,
      endpoint,
      version,
      detail: `CDP reachable (${version.Browser ?? "Chromium"})`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      reachable: false,
      endpoint,
      detail: `CDP not listening on ${endpoint} (${msg})`,
    };
  }
}

function extractRemoteObjectText(entry: Record<string, unknown>): string {
  if (typeof entry.value === "string") {
    return entry.value;
  }
  if (entry.value !== undefined) {
    try {
      return JSON.stringify(entry.value);
    } catch {
      return String(entry.value);
    }
  }
  if (typeof entry.description === "string") {
    return entry.description;
  }
  return typeof entry.type === "string" ? entry.type : "unknown";
}

export class CdpRpcSession {
  private readonly ws: WebSocketLike;
  private readonly defaultTimeoutMs: number;
  private nextId = 1;
  private closed = false;
  private diagnosticsEnabled = false;
  private readonly pending = new Map<number, PendingRpcCall>();
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private consoleErrors: string[] = [];
  private failedRequests = 0;

  private constructor(ws: WebSocketLike, defaultTimeoutMs: number) {
    this.ws = ws;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.attachSocketHandlers();
  }

  static async connect(
    wsUrl: string,
    options: CdpRpcSessionOptions = {},
  ): Promise<CdpRpcSession> {
    const safeUrl = assertLoopbackWebSocketUrl(wsUrl);
    const timeoutMs = options.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
    const factory =
      options.webSocketFactory ??
      ((targetUrl: string) => {
        if (typeof globalThis.WebSocket !== "function") {
          throw new JanusDshError(
            "WEBSOCKET_UNAVAILABLE",
            "Global WebSocket client is unavailable in this runtime.",
          );
        }
        return new globalThis.WebSocket(targetUrl) as unknown as WebSocketLike;
      });

    const ws = factory(safeUrl);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // Ignore close failure on timeout
          }
          reject(
            new JanusDshError("CDP_CONNECT_TIMEOUT", `Timed out connecting to CDP at ${safeUrl}`),
          );
        }
      }, timeoutMs);

      const onOpen = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const onError = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(
            new JanusDshError("CDP_CONNECT_ERROR", `Failed to connect to CDP at ${safeUrl}`),
          );
        }
      };

      if (ws.readyState === 1) {
        onOpen();
        return;
      }

      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", onOpen);
        ws.addEventListener("error", onError);
      } else {
        ws.onopen = onOpen;
        ws.onerror = onError;
      }
    });

    return new CdpRpcSession(ws, timeoutMs);
  }

  private attachSocketHandlers(): void {
    const handleMessage = (rawEvent: unknown) => {
      const event = rawEvent as WebSocketMessageEventLike;
      const text = typeof event?.data === "string" ? event.data : String(event?.data ?? "");
      if (!text) {
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof msg.id === "number") {
        const call = this.pending.get(msg.id);
        if (!call) {
          return;
        }
        this.pending.delete(msg.id);
        clearTimeout(call.timer);
        if (msg.error && typeof msg.error === "object") {
          const errObj = msg.error as { message?: string; code?: number };
          call.reject(
            new JanusDshError(
              "CDP_RPC_ERROR",
              errObj.message ?? "CDP command failed",
              { code: errObj.code },
            ),
          );
        } else {
          call.resolve((msg.result as Record<string, unknown>) ?? {});
        }
        return;
      }

      if (typeof msg.method === "string") {
        const params = (msg.params as Record<string, unknown>) ?? {};
        const listeners = this.eventListeners.get(msg.method);
        if (listeners) {
          for (const listener of listeners) {
            listener(params);
          }
        }
      }
    };

    const handleClose = () => {
      this.closed = true;
      for (const [id, call] of this.pending.entries()) {
        clearTimeout(call.timer);
        call.reject(new JanusDshError("CDP_SESSION_CLOSED", "CDP WebSocket session closed."));
        this.pending.delete(id);
      }
    };

    if (typeof this.ws.addEventListener === "function") {
      this.ws.addEventListener("message", handleMessage);
      this.ws.addEventListener("close", handleClose);
    } else {
      this.ws.onmessage = handleMessage;
      this.ws.onclose = handleClose;
    }
  }

  onEvent(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  async enableDiagnostics(): Promise<void> {
    if (this.diagnosticsEnabled) {
      return;
    }
    this.diagnosticsEnabled = true;

    this.onEvent("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        const args = Array.isArray(params.args)
          ? (params.args as Array<Record<string, unknown>>).map(extractRemoteObjectText).join(" ")
          : "console.error";
        this.consoleErrors.push(args || "console.error");
      }
    });

    this.onEvent("Runtime.exceptionThrown", (params) => {
      const details = (params.exceptionDetails ?? {}) as Record<string, unknown>;
      const exc = (details.exception ?? {}) as Record<string, unknown>;
      const text =
        typeof exc.description === "string"
          ? exc.description
          : typeof details.text === "string"
            ? details.text
            : "Uncaught page exception";
      this.consoleErrors.push(text);
    });

    this.onEvent("Network.loadingFailed", () => {
      this.failedRequests += 1;
    });

    this.onEvent("Network.responseReceived", (params) => {
      const response = (params.response ?? {}) as Record<string, unknown>;
      if (typeof response.status === "number" && response.status >= 400) {
        this.failedRequests += 1;
      }
    });

    await this.send("Runtime.enable");
    await this.send("Network.enable");
  }

  getDiagnostics(): CdpDiagnosticsSnapshot {
    return {
      consoleErrors: [...this.consoleErrors],
      failedRequests: this.failedRequests,
    };
  }

  resetDiagnostics(): void {
    this.consoleErrors = [];
    this.failedRequests = 0;
  }

  async send<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<T> {
    if (this.closed) {
      throw new JanusDshError("CDP_SESSION_CLOSED", `Cannot send "${method}" on a closed session.`);
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new JanusDshError("CDP_RPC_TIMEOUT", `CDP method "${method}" timed out after ${timeoutMs}ms`, {
            method,
            timeoutMs,
          }),
        );
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(
          err instanceof Error
            ? err
            : new JanusDshError("CDP_SEND_FAILED", `Failed to send CDP method "${method}"`),
        );
      }
    });
  }

  async evaluate<T = unknown>(expression: string, timeoutMs = this.defaultTimeoutMs): Promise<T> {
    const res = await this.send<{
      result?: { value?: T; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      timeoutMs,
    );

    if (res.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ??
        res.exceptionDetails.text ??
        "Runtime.evaluate threw an exception";
      throw new JanusDshError("CDP_EVALUATE_ERROR", msg);
    }

    return res.result?.value as T;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const [id, call] of this.pending.entries()) {
      clearTimeout(call.timer);
      call.reject(new JanusDshError("CDP_SESSION_CLOSED", "CDP WebSocket session closed."));
      this.pending.delete(id);
    }
    try {
      this.ws.close(1000, "closed");
    } catch {
      // Ignore socket close error
    }
  }
}
