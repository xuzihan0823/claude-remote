// daemon 的业务 HTTP / WS 与本机管理 Socket 客户端。

import { request } from "node:http";
import type { PairInfo } from "@claude-remote/daemon/pair";
import WebSocket from "ws";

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
  role: "user" | "assistant";
  kind: "text" | "tool_use" | "tool_result" | "thinking" | "meta";
  text?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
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

export type ServerFrame =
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

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** 服务端附带的说明（如 invalid_relay_config 的原因）。 */
    readonly detail?: string,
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
    const error = parsed as { error?: unknown; message?: unknown } | null;
    throw new ApiError(status, typeof error?.error === "string" ? error.error : "http_error",
      typeof error?.message === "string" ? error.message : undefined);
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

  async #request(method: string, path: string): Promise<{ status: number; body: string }> {
    try {
      return await new Promise((resolve, reject) => {
        const req = request({
          socketPath: this.socketPath, method, path, agent: false, signal: AbortSignal.timeout(this.timeoutMs),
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

  async #json<T>(method: string, path: string): Promise<T> {
    const { status, body } = await this.#request(method, path);
    return decodeJson(status, body);
  }

  pairInfo(): Promise<PairInfo> {
    return this.#json("GET", "/api/pair-info");
  }

  async pairQr(): Promise<string> {
    const { status, body } = await this.#request("GET", "/api/pair-qr.svg");
    if (status < 200 || status >= 300) return decodeJson<never>(status, body);
    return body;
  }

  refreshChannels(): Promise<{ ok: boolean }> {
    return this.#json("POST", "/api/channels/refresh");
  }

  reloadRelay(): Promise<{ relays: RelayStatus[] }> {
    return this.#json("POST", "/api/relay/reload");
  }
}

export class Api {
  constructor(
    readonly baseUrl: string,
    readonly token: string,
    readonly timeoutMs = 8000,
  ) {}

  async #request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    return decodeJson(res.status, await res.text());
  }

  health(): Promise<{ ok: boolean; version: string; claudeCliVersion: string; daemonId?: string }> {
    return this.#request("GET", "/api/health");
  }

  connectInfo(): Promise<ConnectInfo> {
    return this.#request("GET", "/api/connect-info");
  }

  async sessions(limit = 200): Promise<{ sessions: SessionSummary[]; total: number }> {
    return this.#request("GET", `/api/sessions?limit=${limit}`);
  }

  async search(q: string, full = false, limit = 50): Promise<{ results: SearchResultItem[]; truncated: boolean }> {
    const params = new URLSearchParams({ q, limit: String(limit) });
    if (full) params.set("full", "1");
    return this.#request("GET", `/api/sessions/search?${params.toString()}`);
  }

  async messages(sessionId: string, limit = 50): Promise<{ messages: RenderMessage[]; hasMore: boolean }> {
    return this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}`);
  }

  send(sessionId: string, text: string): Promise<{ runId: string }> {
    return this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/messages`, { text });
  }

  abort(sessionId: string): Promise<unknown> {
    return this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/abort`, {});
  }

  async pending(): Promise<ApprovalCard[]> {
    const body = await this.#request<{ interactions: ApprovalCard[] }>("GET", "/api/interactions/pending");
    return body.interactions;
  }

  decide(interactionId: string, decision: Decision): Promise<{ status: string }> {
    return this.#request("POST", `/api/interactions/${encodeURIComponent(interactionId)}/decision`, decision);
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
): EventStream {
  const subs = new Set<string>(["*"]);
  let ws: WebSocket | undefined;
  let closed = false;
  let backoff = 500;
  let timer: NodeJS.Timeout | undefined;
  const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`;

  const send = (frame: unknown): void => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  };

  const open = (): void => {
    if (closed) return;
    const socket = new WebSocket(wsUrl);
    ws = socket;
    socket.on("open", () => {
      backoff = 500;
      handlers.onConnection?.(true);
      for (const id of subs) send({ type: "subscribe", sessionId: id });
    });
    socket.on("message", (data) => {
      try {
        handlers.onFrame(JSON.parse(data.toString()) as ServerFrame);
      } catch {
        // 忽略坏帧
      }
    });
    socket.on("error", () => {
      // close 事件里统一重连
    });
    socket.on("close", () => {
      handlers.onConnection?.(false);
      if (closed) return;
      timer = setTimeout(open, backoff);
      backoff = Math.min(backoff * 2, 10_000);
    });
  };
  open();

  return {
    subscribe(id) {
      subs.add(id);
      send({ type: "subscribe", sessionId: id });
    },
    unsubscribe(id) {
      if (id === "*") return;
      subs.delete(id);
      send({ type: "unsubscribe", sessionId: id });
    },
    close() {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      ws?.close();
    },
  };
}
