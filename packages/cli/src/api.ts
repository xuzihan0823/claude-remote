// daemon 的业务 HTTP / WS 与本机管理 Socket 客户端。

import { randomUUID } from "node:crypto";
import { request } from "node:http";
import type { PairInfo } from "@claude-remote/daemon/pair";
import WebSocket from "ws";
import { createE2eeClientHandshake, type E2eeFrameSession } from "@claude-remote/daemon/e2ee-session";

export type SessionStatus = "idle" | "terminal-driving" | "daemon-driving";

export interface SessionSummary {
  sessionId: string;
  cwd: string;
  projectDirName: string;
  title: string;
  lastPreview: string;
  lastActiveAt: number;
  sizeBytes: number;
  status: SessionStatus;
}

export interface SearchMatch {
  field: "title" | "cwd" | "preview" | "content";
  snippet: string;
  seq?: number;
}

export interface SearchResultItem extends SessionSummary {
  match: SearchMatch;
}

export interface RenderMessage {
  seq: number;
  blockIndex: number;
  uuid: string;
  apiMessageId?: string;
  role: "user" | "assistant";
  kind: "text" | "tool_use" | "tool_result" | "thinking" | "meta" | "media" | "command_output" | "compact_boundary";
  text?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolUseId?: string;
  isError?: boolean;
  timestamp?: string;
}

export interface QuestionItem {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

export interface ApprovalCard {
  interactionId: string;
  sessionId: string;
  kind: "approval" | "question";
  toolName: string;
  input: Record<string, unknown>;
  prompt: string;
  expiresAt: number;
  questions?: QuestionItem[];
}

export type Decision =
  | { type: "allow_once" }
  | { type: "deny"; message?: string }
  | { type: "answer"; answers: Record<string, string> };

export interface TaskSnapshot {
  runId: string;
  taskId: string;
  revision: number;
  status: "running" | "completed" | "failed" | "stopped";
  toolUseId?: string;
  description?: string;
  summary?: string;
  output?: string;
  subagentType?: string;
}

export interface SteerReceipt {
  runId: string;
  clientMessageId: string;
  text: string;
  state: "queued" | "delivered" | "processed" | "cancelled" | "failed";
  revision: number;
  error?: string;
}

export type StreamFrame =
  | { type: "stream"; sessionId: string; key: string; offset: number; text: string; done?: true }
  | { type: "stream"; sessionId: string; clear: true };

export type ServerFrame =
  | StreamFrame
  | { type: "session-state"; sessionId: string; status: SessionStatus; activeRunId: string | null; tasks?: TaskSnapshot[]; steering?: SteerReceipt[] }
  | ({ type: "task"; sessionId: string } & TaskSnapshot)
  | ({ type: "steer"; sessionId: string } & SteerReceipt)
  | { type: "channels" }
  | { type: "message"; sessionId: string; message: RenderMessage }
  | { type: "resync"; sessionId: string }
  | { type: "status"; sessionId: string; status: SessionStatus }
  | { type: "run"; sessionId: string; runId: string; state: "started" | "done" | "error"; error?: string }
  | { type: "approval"; interaction: ApprovalCard }
  | { type: "approval.resolved"; interactionId: string; status: string };

/** relay connector 状态（daemon /api/connect-info 的 relays 字段）。 */
export interface RelayStatus {
  state: "disabled" | "connecting" | "connected" | "error";
  error?: string;
  base?: string;
  since?: number;
}

export interface ConnectInfo {
  bases: string[];
  relays: RelayStatus[];
  daemonId?: string;
}

/**
 * 内置 Tailscale 节点状态（daemon 本机管理端点）。
 * `authURL` 只在 login 期间由本机管理端点给出，配对码、connect-info 和 relay 都不会返回它。
 */
export interface TailscaleStatus {
  state: "disabled" | "starting" | "needs-login" | "needs-approval" | "running" | "stopped" | "unavailable";
  enabled: boolean;
  helperMissing?: boolean;
  base?: string;
  authURL?: string;
  error?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** 服务端附带的说明（如 invalid_relay_config 的原因）。 */
    readonly detail?: string,
    readonly sessionStatus?: SessionStatus,
  ) {
    super(`HTTP ${status} ${code}`);
  }
}

function decodeJson<T>(status: number, body: string): T {
  let parsed: unknown;
  try {
    parsed = body === "" ? {} : JSON.parse(body);
  } catch {
    parsed = {};
  }
  if (status < 200 || status >= 300) {
    const error = parsed as { error?: unknown; message?: unknown; status?: unknown } | null;
    const state = error?.status;
    throw new ApiError(status, typeof error?.error === "string" ? error.error : "http_error",
      typeof error?.message === "string" ? error.message : undefined,
      state === "idle" || state === "terminal-driving" || state === "daemon-driving" ? state : undefined);
  }
  return parsed as T;
}

export class AdminSocketError extends Error {
  readonly unavailable: boolean;

  constructor(error: NodeJS.ErrnoException) {
    const unavailable = error.code === "ENOENT" || error.code === "ECONNREFUSED";
    const denied = error.code === "EACCES" || error.code === "EPERM";
    const detail = unavailable ? "请确认 daemon 已启动、已升级，且 ADMIN_SOCKET_PATH 一致"
      : denied ? "请用启动 daemon 的本机用户运行 cr，并检查 Socket 权限"
      : error.message;
    super(`无法连接 daemon 的本机管理 Socket：${detail}`, { cause: error });
    this.unavailable = unavailable;
  }
}

export class AdminApi {
  constructor(readonly socketPath: string, readonly timeoutMs = 8_000) {}

  async #request(method: string, path: string, signal?: AbortSignal): Promise<{ status: number; body: string }> {
    try {
      return await new Promise((resolve, reject) => {
        const req = request({
          socketPath: this.socketPath, method, path, agent: false, signal: requestSignal(this.timeoutMs, signal),
        }, (res) => {
          const chunks: string[] = [];
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => chunks.push(chunk));
          res.once("error", reject);
          res.once("end", () => resolve({ status: res.statusCode ?? 0, body: chunks.join("") }));
        });
        req.once("error", reject);
        req.end();
      });
    } catch (error) {
      throw new AdminSocketError(error as NodeJS.ErrnoException);
    }
  }

  async #json<T>(method: string, path: string, signal?: AbortSignal): Promise<T> {
    const { status, body } = await this.#request(method, path, signal);
    return decodeJson(status, body);
  }

  pairInfo(signal?: AbortSignal): Promise<PairInfo> {
    return this.#json("GET", "/api/pair-info", signal);
  }

  async pairQr(): Promise<string> {
    const { status, body } = await this.#request("GET", "/api/pair-qr.svg");
    if (status < 200 || status >= 300) return decodeJson<never>(status, body);
    return body;
  }

  refreshChannels(): Promise<{ ok: boolean }> {
    return this.#json("POST", "/api/channels/refresh");
  }

  reloadRelay(signal?: AbortSignal): Promise<{ relays: RelayStatus[] }> {
    return this.#json("POST", "/api/relay/reload", signal);
  }

  tailscaleStatus(signal?: AbortSignal): Promise<TailscaleStatus> {
    return this.#json("GET", "/api/tailscale/status", signal);
  }

  /** 启用内置节点。授权期间 login 和 status 都可能返回本机授权链接。 */
  tailscaleLogin(signal?: AbortSignal): Promise<TailscaleStatus> {
    return this.#json("POST", "/api/tailscale/login", signal);
  }

  tailscaleOff(signal?: AbortSignal): Promise<TailscaleStatus> {
    return this.#json("POST", "/api/tailscale/off", signal);
  }
}

function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

export class Api {
  constructor(
    readonly baseUrl: string,
    readonly token: string,
    readonly timeoutMs = 8000,
  ) {}

  async #request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: requestSignal(this.timeoutMs, signal),
    });
    return decodeJson(res.status, await res.text());
  }

  health(signal?: AbortSignal): Promise<{ ok: boolean; version: string; claudeCliVersion: string; daemonId?: string }> {
    return this.#request("GET", "/api/health", undefined, signal);
  }

  connectInfo(signal?: AbortSignal): Promise<ConnectInfo> {
    return this.#request("GET", "/api/connect-info", undefined, signal);
  }

  async sessions(limit = 200, offset = 0, signal?: AbortSignal): Promise<{ sessions: SessionSummary[]; total: number }> {
    return this.#request("GET", `/api/sessions?limit=${limit}&offset=${offset}`, undefined, signal);
  }

  async search(q: string, full = false, limit = 50, signal?: AbortSignal): Promise<{ results: SearchResultItem[]; truncated: boolean }> {
    const params = new URLSearchParams({ q, limit: String(limit) });
    if (full) params.set("full", "1");
    return this.#request("GET", `/api/sessions/search?${params.toString()}`, undefined, signal);
  }

  async messages(sessionId: string, limit = 50, options?: { beforeSeq?: number; signal?: AbortSignal }): Promise<{ messages: RenderMessage[]; hasMore: boolean; firstSeq?: number | null }> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (options?.beforeSeq !== undefined) params.set("beforeSeq", String(options.beforeSeq));
    return this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/messages?${params}`, undefined, options?.signal);
  }

  send(sessionId: string, text: string, options?: { clientMessageId?: string; signal?: AbortSignal }): Promise<{ runId: string; clientMessageId?: string }> {
    return this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      { text, clientMessageId: options?.clientMessageId }, options?.signal);
  }

  async steer(sessionId: string, text: string, options?: { runId?: string; clientMessageId?: string; signal?: AbortSignal }): Promise<SteerReceipt & { sessionId: string }> {
    const path = `/api/sessions/${encodeURIComponent(sessionId)}`;
    const signal = options?.signal;
    const runId = options?.runId ?? (await this.#request<{ activeRunId: string | null }>("GET", `${path}/state`, undefined, signal)).activeRunId;
    signal?.throwIfAborted();
    if (!runId) throw new ApiError(409, "no_active_run");
    return this.#request("POST", `${path}/steer`, { runId, clientMessageId: options?.clientMessageId ?? randomUUID(), text }, signal);
  }

  abort(sessionId: string, options?: { runId?: string; signal?: AbortSignal }): Promise<unknown> {
    return this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/abort`, { runId: options?.runId }, options?.signal);
  }

  async pending(signal?: AbortSignal): Promise<ApprovalCard[]> {
    const body = await this.#request<{ interactions: ApprovalCard[] }>("GET", "/api/interactions/pending", undefined, signal);
    return body.interactions;
  }

  decide(interactionId: string, decision: Decision, signal?: AbortSignal): Promise<{ status: string }> {
    return this.#request("POST", `/api/interactions/${encodeURIComponent(interactionId)}/decision`, decision, signal);
  }
}

export interface EventStream {
  subscribe(sessionId: string): void;
  unsubscribe(sessionId: string): void;
  close(): void;
}

/** WS 事件流：断线指数退避重连，重连后自动重新订阅。 */
export function connectEvents(
  baseUrl: string,
  token: string,
  handlers: { onFrame: (frame: ServerFrame) => void; onConnection?: (up: boolean) => void },
  e2eeDesktopPublicKey?: string,
): EventStream {
  const subs = new Set<string>(["*"]);
  let ws: WebSocket | undefined;
  let closed = false;
  let backoff = 500;
  let timer: NodeJS.Timeout | undefined;
  let handshakeTimer: NodeJS.Timeout | undefined;
  let send: ((frame: unknown) => void) | undefined;
  const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`;

  const open = (): void => {
    if (closed) return;
    const socket = new WebSocket(wsUrl);
    ws = socket;
    const handshake = e2eeDesktopPublicKey === undefined ? undefined : createE2eeClientHandshake(e2eeDesktopPublicKey);
    let session: E2eeFrameSession | undefined;
    const sendFrame = (frame: unknown): void => {
      if (socket.readyState !== WebSocket.OPEN) return;
      try {
        const json = JSON.stringify(frame);
        socket.send(session ? session.sealFrame(Buffer.from(json), "binary") : json, (error) => {
          if (error) socket.terminate();
        });
      } catch {
        socket.terminate();
      }
    };
    const connected = (): void => {
      clearTimeout(handshakeTimer);
      backoff = 500;
      send = sendFrame;
      handlers.onConnection?.(true);
      for (const id of subs) sendFrame({ type: "subscribe", sessionId: id });
    };
    socket.on("open", () => {
      if (closed) return;
      if (!handshake) {
        connected();
        return;
      }
      handshakeTimer = setTimeout(() => socket.terminate(), 5000);
      sendFrame(handshake.hello);
    });
    socket.on("message", (data, isBinary) => {
      if (closed || socket.readyState !== WebSocket.OPEN) return;
      let frame: unknown;
      try {
        if (session) {
          const plaintext = isBinary && Buffer.isBuffer(data) ? session.openFrame(data, "binary") : null;
          if (plaintext === null) {
            socket.close(1008, "e2ee protocol error");
            return;
          }
          frame = JSON.parse(plaintext.toString("utf8"));
        } else {
          if (handshake && isBinary) {
            socket.close(1008, "e2ee protocol error");
            return;
          }
          frame = JSON.parse(data.toString());
        }
      } catch {
        if (handshake) socket.close(1008, "e2ee protocol error");
        return;
      }
      if (handshake && !session) {
        const accepted = handshake.acceptReady(frame);
        if (!accepted) {
          socket.close(1008, "e2ee protocol error");
          return;
        }
        session = accepted;
        // 首条认证过的帧证明对端持有已校验公钥对应的私钥。
        sendFrame({ type: "ping" });
        return;
      }
      if (!send) connected();
      if (session && (frame as { type?: unknown } | null)?.type === "pong") return;
      try { handlers.onFrame(frame as ServerFrame); } catch { /* 保留调用方异常隔离 */ }
    });
    socket.on("error", () => {
      // close 事件里统一重连
    });
    socket.on("close", () => {
      clearTimeout(handshakeTimer);
      session = undefined;
      send = undefined;
      if (closed) return;
      timer = setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 10_000);
      handlers.onConnection?.(false);
    });
  };
  open();

  return {
    subscribe(id) {
      if (closed || subs.has(id)) return;
      subs.add(id);
      send?.({ type: "subscribe", sessionId: id });
    },
    unsubscribe(id) {
      if (closed || id === "*" || !subs.delete(id)) return;
      send?.({ type: "unsubscribe", sessionId: id });
    },
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(handshakeTimer);
      send = undefined;
      subs.clear();
      ws?.terminate();
    },
  };
}
