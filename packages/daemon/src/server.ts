// HTTP + WebSocket 服务层。
//
// 职责：Bearer/token 鉴权、HTTP 端点映射（NotIdleError→409、already_resolved→409、
// ENOENT→404）、WS subscribe 管理与广播、watcher/activity/runner/
// approval 事件 → WS 帧、notifier 触发（审批创建、run 终态）。
//
// 广播语义：message/resync/run 只发给订阅了该会话的连接；status 另发给订阅 "*"
// 的连接；approval / approval.resolved 广播给全部已鉴权连接（前端按 interactionId
// 匹配，见 05 报告对表第 4 条）。

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, constants } from "node:fs";
import { access, lstat, mkdir, realpath, stat, writeFile, type FileHandle } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { ListenOptions } from "node:net";
import { homedir, hostname } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { WebSocket, WebSocketServer, type RawData } from "ws";

import { EFFORT_LEVELS, isTaskId, type EffortLevel, type ExternalPermissionMode, type NativeMediaInput, type WorkerEvent } from "@claude-remote/agent-bridge";
import { isUuid as isPushDeviceId } from "@claude-remote/push-gateway/protocol";
import { ADMIN_PATHS, prepareAdminSocket } from "./admin-socket.js";
import { readEffortOptions, type EffortOptions } from "./effort-levels.js";
import { readGitWorkspace } from "./git-workspace.js";
import type { DaemonConfig } from "./config.js";
import { loadNativeAttachments } from "./native-media.js";
import { isLoopbackAddress, looksProxied, pairBases, pairPayload, type PairInfo } from "./pair.js";
import { isKnownModel, isModelId, readModelCatalog, type ModelCatalog } from "./model-config.js";
import { listRuleMemory, readRuleMemoryDetail, RULE_MEMORY_ID } from "./rules-memory.js";
import { FileAccessError, IMAGE_FILE_LIMIT_BYTES, SESSION_FILE_LIMIT_BYTES, fileMeta, fileTypeOf, listWorkspaceFiles, openRequestedFile, parseRange, type SessionFile } from "./session-file-access.js";
import { sdkSessionOperations, type SessionOperations } from "./session-operations.js";
import {
  isSafeSessionId, isUuid, listSubagentFiles, normalizeSubagentId, openSubagentFile,
  openTranscriptFile, readSessionCwd, resolveSessionFile, resolveSubagentDirectory,
} from "./session-files.js";
import { readStaticExtensions, type StaticExtensionPaths } from "./static-extensions.js";
import { SubagentRoleError } from "./subagent-roles.js";
import type { EmbeddedTailscaleControl } from "./tailscale/embedded.js";
import { StreamBuffer } from "./run/stream-buffer.js";
import type { ContextReport, SideChatExchange } from "./run/p1.js";
import { validExtensionName, type ExtensionAction, type ExtensionRequest } from "./run/extensions.js";
import {
  approvalLink, isLiveActivityId, NotIdleError, parseLiveActivityRegistration, projectLiveActivity, RunRequestError, sessionLink,
  type ApprovalBridge, type ApprovalEvent, type ApprovalTiming, type LiveActivityPush, type LiveActivityTerminal,
  type Notifier, type TurnHandle, type TurnRunner,
} from "./run/index.js";
import { parseDeviceRegistration, type PushDevices } from "./run/push-devices.js";
import { listSessions, readSessionSummary } from "./transcript/indexer.js";
import { buildProjectIndex } from "./transcript/projects.js";
import {
  findSubagentIdByToolUse, readBefore, readSubagentMessages, readSubagentSummary, readTail,
  readTranscriptCheckpoints, readTranscriptContext, readTranscriptMedia, readTranscriptUsage,
} from "./transcript/reader.js";
import { searchSessions } from "./transcript/search.js";
import type { SessionSummary } from "./transcript/types.js";
import type { ActivityTracker } from "./watch/activity.js";
import type { SessionWatcher } from "./watch/watcher.js";
import { E2eeServerSession } from "./e2ee-session.js";


const BODY_LIMIT_BYTES = 1024 * 1024;
const PUSH_DEVICE_BODY_LIMIT_BYTES = 2 * 1024;
const UPLOAD_LIMIT_BYTES = IMAGE_FILE_LIMIT_BYTES;
const MAX_NATIVE_ATTACHMENTS = 16;
const NEW_SESSION_WATCH_TIMEOUT_MS = 60_000;
const IMAGE_TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
  webp: "image/webp", heic: "image/heic", heif: "image/heif",
};
const LEGACY_IMAGE_TYPES = { ...IMAGE_TYPES, bmp: "image/bmp", avif: "image/avif" };
const MESSAGES_LIMIT_DEFAULT = 100;
const MESSAGES_LIMIT_MAX = 500;
const SUBAGENTS_LIMIT = 100;
const WS_HEARTBEAT_MS = 30_000;
const MAX_SIDE_QUESTION_BYTES = 32 * 1024;
const MAX_SIDE_HISTORY_BYTES = 32 * 1024;
const MAX_SIDE_HISTORY_EXCHANGES = 20;
const MAX_COMPACT_INSTRUCTIONS_BYTES = 8 * 1024;
const MAX_SESSION_TITLE_CHARS = 200;

const VALID_PERMISSION_MODES = new Set(["default", "acceptEdits", "plan", "auto", "bypassPermissions"]);
type PermissionMode = ExternalPermissionMode;

export interface DaemonServerOptions {
  config: DaemonConfig;
  /** 两个监听均绑定后、接受首个请求前同步执行，抛错时关闭两个监听。 */
  beforeReady?: () => undefined;
  watcher: SessionWatcher;
  tracker: ActivityTracker;
  runner: TurnRunner;
  approvals: ApprovalBridge;
  notifier: Notifier;
  pushDevices?: PushDevices;
  liveActivityPush?: LiveActivityPush;
  version: string;
  /** 返回启动时探测的 claude CLI 版本（未就绪/失败时 "unknown"）。 */
  claudeCliVersion: () => string;
  isCliAlive: (sessionId: string) => Promise<boolean>;
  sessionOperations?: SessionOperations;
  /** 新建会话尚未落盘时，等待 watcher 可用的上限。 */
  newSessionWatchTimeoutMs?: number;
  /** 测试/嵌入方可注入；默认每次请求重新读取 Mac 设置，以反映即时切换。 */
  modelCatalog?: () => Promise<ModelCatalog>;
  effortOptions?: (cwd: string, model?: string) => Promise<EffortOptions>;
  staticExtensionPaths?: StaticExtensionPaths;
  tailscaleServeUrl?: () => string | undefined;
  /** relay connector 只读状态；缺省视为未启用。 */
  relayStatuses?: () => RelayStatus[];
  /** 仅本机：重读 RELAY_* 并按地址增删连接；缺省表示不支持热加载（旧版本或嵌入方）。 */
  reloadRelays?: () => Promise<RelayStatus[]>;
  /** 内置 Tailscale 节点（可选、默认关闭）；缺省表示该运行形态不提供。 */
  embeddedTailscale?: EmbeddedTailscaleControl;
}

export interface RelayStatus {
  state: "disabled" | "connecting" | "connected" | "error";
  error?: string;
  /** relay 启用时手机可用的 base（`${RELAY_URL}/d/<deviceId>`），追加在直连地址之后。 */
  base?: string;
  since?: number;
}

interface ClientState {
  subs: Set<string>;
  subscribing: Map<string, symbol>;
  alive: boolean;
  e2ee?: E2eeServerSession;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function decodePathSegment(value: string | undefined): string {
  try { return decodeURIComponent(value ?? ""); }
  catch { return ""; }
}

function parseMediaIndex(value: string, min: number): number | undefined {
  if (value === "" || /\D/.test(value)) return undefined;
  const index = Number(value);
  return Number.isSafeInteger(index) && index >= min ? index : undefined;
}

function imageType(path: string, types: Record<string, string>): string | undefined {
  const extension = extname(path).slice(1).toLowerCase();
  return Object.hasOwn(types, extension) ? types[extension] : undefined;
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function listenHttp(server: Server, options: ListenOptions): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const onError = (error: unknown): void => {
      server.off("listening", onListening);
      rejectPromise(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolvePromise();
    };
    server.once("error", onError);
    try {
      server.listen(options, onListening);
    } catch (error) {
      server.off("error", onError);
      onError(error);
    }
  });
}

function closeHttp(server: Server): Promise<void> {
  return new Promise((resolvePromise) => server.close(() => resolvePromise()));
}

export class DaemonServer {
  readonly #options: DaemonServerOptions;
  #pairPort: number;
  readonly #tokenHash: Buffer;
  readonly #http: Server;
  readonly #admin: Server;
  readonly #wss: WebSocketServer;
  readonly #clients = new Map<WebSocket, ClientState>();
  readonly #activeRuns = new Map<string, TurnHandle>();
  readonly #sessionControls = new Set<string>();
  readonly #newSessions = new Map<string, NodeJS.Timeout>();
  readonly #messageRequests = new Map<string, { sessionId: string; runId: string; clientMessageId: string; expiresAt: number }>();
  readonly #watchActivations = new Set<string>();
  readonly #watchRetryTimers = new Map<string, NodeJS.Timeout>();
  readonly #streams = new StreamBuffer({ emit: (frame) => this.#broadcastToSubscribers(frame.sessionId, frame) });
  #heartbeat: NodeJS.Timeout | undefined;
  #starting: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #releaseAdminSocket: (() => void) | undefined;
  #adminReady = false;
  #closed = false;

  constructor(options: DaemonServerOptions) {
    this.#options = options;
    this.#pairPort = options.config.port;
    this.#tokenHash = sha256(options.config.token);
    this.#http = this.#createHttpServer((req, res) => this.#handleRequest(req, res));
    this.#admin = this.#createHttpServer((req, res) => this.#handleAdminRequest(req, res));
    this.#wss = new WebSocketServer({ noServer: true });
    this.#http.on("upgrade", (req, socket, head) => this.#handleUpgrade(req, socket, head));
    this.#wireEvents();
  }

  #createHttpServer(handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Server {
    return createServer((req, res) => {
      void handle(req, res).catch((error) => {
        console.error("request handler failed:", error);
        if (!res.headersSent) this.#json(res, 500, { error: "internal" });
        else res.destroy();
      });
    });
  }

  /** 先准备本机管理 Socket，再启动业务 TCP 监听。 */
  listen(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("server is closed"));
    return this.#starting ??= this.#listen();
  }

  async #listen(): Promise<void> {
    const { adminSocketPath, dataDir, host, port } = this.#options.config;
    this.#releaseAdminSocket = await prepareAdminSocket(adminSocketPath, dataDir);
    try {
      if (this.#closed) throw new Error("server is closed");
      await listenHttp(this.#admin, { path: adminSocketPath, exclusive: true });
      if (process.platform !== "win32") chmodSync(adminSocketPath, 0o600);
      if (this.#closed) throw new Error("server is closed");
      await listenHttp(this.#http, { port, host });
      if (this.#closed) throw new Error("server is closed");
      this.#pairPort = this.address().port;
      this.#options.beforeReady?.();
      this.#adminReady = true;
      this.#heartbeat = setInterval(() => this.#pingClients(), WS_HEARTBEAT_MS);
      this.#heartbeat.unref();
    } catch (error) {
      await Promise.all([this.#closeAdmin(), closeHttp(this.#http)]);
      throw error;
    }
  }

  /** 配对信息（候选地址每次现查——Tailscale 可能在 daemon 启动后才拉起）；listen() 后用实际端口。 */
  get pairInfo(): PairInfo {
    const { token, daemonId } = this.#options.config;
    const embeddedTailscaleBase = this.#options.embeddedTailscale?.status().base;
    const bases = this.#connectionBases(this.#options.relayStatuses?.() ?? [], embeddedTailscaleBase);
    return { bases, token, daemonId, ...(embeddedTailscaleBase ? { embeddedTailscaleBase } : {}) };
  }

  #connectionBases(relays: RelayStatus[], embeddedBase: string | undefined): string[] {
    const relayBases = relays.flatMap((relay) => relay.base === undefined ? [] : [relay.base]);
    const base = this.#options.tailscaleServeUrl?.();
    const addr = this.#http.address();
    const host = addr !== null && typeof addr !== "string" ? addr.address : this.#options.config.host;
    const serve = base === undefined ? undefined : { base, loopbackOnly: isLoopbackAddress(host) };
    // 内置 Tailscale 只在 running 时给出地址；节点退出后这里立刻回到 undefined。
    return pairBases(this.#pairPort, relayBases, serve, embeddedBase);
  }

  /** 通道地址出现、变化或清除时通知在线手机重新拉取 connect-info。 */
  notifyChannelsChanged(): void {
    if (this.#closed) return;
    this.#broadcastAll({ type: "channels" });
  }

  /** 实际监听地址（测试用 port 0）。 */
  address(): { host: string; port: number } {
    const addr = this.#http.address();
    if (addr === null || typeof addr === "string") throw new Error("server not listening");
    return { host: addr.address, port: addr.port };
  }

  /** ApprovalBridge onEvent 接线入口：广播 + 审批创建通知。 */
  handleApprovalEvent(event: ApprovalEvent, timing?: ApprovalTiming): boolean | void {
    if (event.type === "elicitation") {
      if (this.#closed) return false;
      const { sessionId, interactionId } = event.interaction;
      const payload = JSON.stringify(event);
      let sent = false;
      for (const [ws, state] of this.#clients) {
        if (!state.subs.has(sessionId)) continue;
        if (this.#sendToClient(ws, state, payload, () => this.#options.approvals.cancelElicitation(interactionId))) sent = true;
      }
      return sent;
    }
    if (event.type === "elicitation.resolved") {
      this.#broadcastToSubscribers(event.sessionId, event);
      return;
    }
    this.#broadcastAll(event);
    if (event.type === "approval") {
      this.#publishLiveActivity();
      const card = event.interaction;
      const what = card.kind === "approval" ? `${card.toolName}: ${card.prompt}` : `提问：${card.questions?.[0]?.question ?? ""}`;
      void this.#options.notifier(card.kind === "approval" ? "Claude 待审批" : "Claude 有问题要问你", what.slice(0, 120), {
        url: approvalLink(card.interactionId, card.sessionId),
        group: "approval",
        urgent: true,
        kind: card.kind,
        sessionId: card.sessionId,
        interactionId: card.interactionId,
        expiresAt: card.expiresAt,
      });
    } else if (event.status === "expired" && timing) {
      const { sessionId, createdAt } = timing;
      this.#publishLiveActivity({
        sessionId, startedAt: this.#options.runner.activeRunForLiveActivity(sessionId)?.startedAt ?? createdAt,
        endedAt: Date.now(), state: "error", detail: "approval_expired",
      });
    } else {
      this.#publishLiveActivity();
    }
  }

  #publishLiveActivity(terminal?: LiveActivityTerminal, deviceId?: string): void {
    if (this.#closed) return;
    const { approvals, runner, liveActivityPush } = this.#options;
    liveActivityPush?.publish((now, locale) => projectLiveActivity(
      approvals.pendingForLiveActivity(now), sessionId => runner.activeRunForLiveActivity(sessionId), now, locale, terminal,
    ), deviceId);
  }

  #catchUpLiveActivity(deviceId: string): void {
    if (this.#options.liveActivityPush && this.#options.approvals.pending().length) this.#publishLiveActivity(undefined, deviceId);
  }

  /** 优雅退出：停收新连接、关 WS、abort 活跃 run 并等 settle。 */
  close(): Promise<void> {
    this.#closed = true;
    this.#options.liveActivityPush?.close();
    return this.#closing ??= this.#close();
  }

  async #closeAdmin(): Promise<void> {
    // Node first stops accepting connections and automatically unlinks its Unix socket.
    const closed = closeHttp(this.#admin);
    this.#admin.closeAllConnections();
    try {
      await closed;
    } finally {
      this.#releaseAdminSocket?.();
      this.#releaseAdminSocket = undefined;
    }
  }

  async #close(): Promise<void> {
    await this.#starting?.catch(() => {});
    const closingAdmin = this.#closeAdmin();
    this.#options.runner.closeMetadata();
    this.#options.approvals.cancelPending();
    if (this.#heartbeat !== undefined) clearInterval(this.#heartbeat);
    for (const timer of this.#watchRetryTimers.values()) clearTimeout(timer);
    this.#watchRetryTimers.clear();
    for (const sessionId of this.#newSessions.keys()) this.#forgetNewSession(sessionId);
    for (const socket of this.#clients.keys()) socket.close(1001, "server shutdown");
    const completions = [...this.#activeRuns.values()].map((handle) => handle.completion);
    for (const runId of this.#activeRuns.keys()) this.#options.runner.abort(runId);
    await Promise.allSettled(completions);
    this.#wss.close();
    await Promise.all([closingAdmin, closeHttp(this.#http)]);
  }

  // -- 鉴权 -------------------------------------------------------------------

  #tokenOk(candidate: string | undefined): boolean {
    if (candidate === undefined || candidate === "") return false;
    return timingSafeEqual(sha256(candidate), this.#tokenHash);
  }

  #bearerOk(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (header === undefined || !header.startsWith("Bearer ")) return false;
    return this.#tokenOk(header.slice("Bearer ".length).trim());
  }

  // -- HTTP -------------------------------------------------------------------

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.#rejectClosing(res)) return;
    const url = new URL(req.url ?? "/", "http://local");
    const path = url.pathname;

    if (ADMIN_PATHS.has(path)) {
      this.#json(res, 404, { error: "not_found" });
      return;
    }
    if (path.startsWith("/api/")) {
      // 保留 API 跨域兼容；鉴权使用 Bearer token。
      res.setHeader("Access-Control-Allow-Origin", "*");
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": path === "/api/push/devices" || path === "/api/push/live-activity"
            ? "POST,DELETE,OPTIONS" : "GET,POST,PATCH,DELETE,OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Max-Age": "86400",
        });
        res.end();
        return;
      }
      if (!this.#bearerOk(req)) {
        this.#json(res, 401, { error: "unauthorized" });
        return;
      }
      await this.#handleApi(req, res, url);
      return;
    }
    this.#json(res, 404, { error: "not_found" });
  }

  async #handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { method } = req;
    const path = url.pathname;

    if (method === "POST") {
      // Validate the raw segments before WHATWG URL normalization can collapse path traversal.
      const taskStop = /^\/api\/sessions\/(.*?)\/tasks\/(.*)\/stop$/.exec(req.url?.split("?", 1)[0] ?? "");
      if (taskStop) {
        await this.#handleTaskStop(req, res, decodePathSegment(taskStop[1]), decodePathSegment(taskStop[2]));
        return;
      }
    }

    if (method === "GET" && path === "/api/health") {
      this.#json(res, 200, {
        ok: true,
        version: this.#options.version,
        claudeCliVersion: this.#options.claudeCliVersion(),
        hostname: hostname(),
        daemonId: this.#options.config.daemonId,
      });
      return;
    }

    const pushDevices = this.#options.pushDevices;
    if (path === "/api/push/devices" && pushDevices && (method === "POST" || method === "DELETE")) {
      await this.#handlePushDevices(req, res, url, pushDevices);
      return;
    }
    const liveActivityPush = this.#options.liveActivityPush;
    if (path === "/api/push/live-activity" && pushDevices && liveActivityPush && (method === "POST" || method === "DELETE")) {
      await this.#handleLiveActivity(req, res, url, liveActivityPush);
      return;
    }

    if (method === "GET" && path === "/api/connect-info") {
      const relays = this.#options.relayStatuses?.() ?? [];
      const bases = this.#connectionBases(relays, this.#options.embeddedTailscale?.status().base);
      this.#json(res, 200, { bases, relays, daemonId: this.#options.config.daemonId });
      return;
    }

    if (method === "GET" && path === "/api/sessions") {
      await this.#handleListSessions(res, url);
      return;
    }

    if (method === "GET" && path === "/api/sessions/search") {
      await this.#handleSearch(res, url);
      return;
    }

    if (method === "GET" && path === "/api/interactions/pending") {
      this.#json(res, 200, { interactions: this.#options.approvals.pending() });
      return;
    }

    if (method === "GET" && path === "/api/projects") {
      const all = await listSessions(this.#options.config.projectsDir);
      this.#json(res, 200, { ...(await buildProjectIndex(all)).catalog, homeCwd: homedir() });
      return;
    }

    if (method === "GET" && path === "/api/models") {
      this.#json(res, 200, await this.#readModelCatalog());
      return;
    }

    if (method === "GET" && path === "/api/effort-levels") {
      await this.#handleEffortLevels(res, url);
      return;
    }

    if (method === "POST" && path === "/api/sessions") {
      await this.#handleCreateSession(req, res);
      return;
    }

    if (method === "GET" && path === "/api/commands") {
      await this.#handleCommands(res, url);
      return;
    }
    if (method === "GET" && path === "/api/subagent-roles") {
      await this.#handleSubagentRoles(res, url);
      return;
    }

    if (method === "GET" && (path === "/api/workspace" || path === "/api/files/list")) {
      const cwd = url.searchParams.get("cwd")?.trim();
      if (!cwd || !isAbsolute(cwd) || cwd.includes("\0")) { this.#json(res, 400, { error: "invalid_cwd" }); return; }
      if (!await this.#validateKnownCwd(res, cwd)) return;
      if (path === "/api/workspace") await this.#handleWorkspace(res, cwd);
      else await this.#handleListWorkspaceFiles(res, url, cwd);
      return;
    }

    // Match the raw path so URL dot-segment normalization cannot hide an unsafe ID.
    const rawPath = req.url?.split("?", 1)[0] ?? "";
    const rulesMemory = /^\/api\/rules-memory(?:\/([^/]*))?$/.exec(rawPath);
    if (method === "GET" && rulesMemory) {
      const id = rulesMemory[1] === undefined ? undefined : decodePathSegment(rulesMemory[1]);
      await this.#handleRulesMemory(res, url, id);
      return;
    }
    const subagents = /^\/api\/sessions\/([^/]*)\/subagents(?:\/([^/]*)\/messages)?$/.exec(rawPath);
    if (method === "GET" && subagents) {
      const sessionId = decodePathSegment(subagents[1]);
      if (!isSafeSessionId(sessionId)) { this.#json(res, 400, { error: "invalid_session_id" }); return; }
      if (subagents[2] === undefined) await this.#handleSubagentList(res, sessionId);
      else await this.#handleSubagentMessages(res, url, sessionId, decodePathSegment(subagents[2]));
      return;
    }

    const fileList = /^\/api\/sessions\/([^/]+)\/files\/list$/.exec(rawPath);
    if (method === "GET" && fileList) {
      const sessionId = decodePathSegment(fileList[1]).toLowerCase();
      if (!isUuid(sessionId)) { this.#json(res, 400, { error: "invalid_session_id" }); return; }
      const cwd = await this.#sessionCwd(res, sessionId, "");
      if (cwd !== undefined) await this.#handleListWorkspaceFiles(res, url, cwd);
      return;
    }

    const editMatch = method === "PATCH" ? /^\/api\/sessions\/([^/]+)$/.exec(rawPath)
      : method === "POST" ? /^\/api\/sessions\/([^/]+)\/fork$/.exec(rawPath) : null;
    if (editMatch !== null) {
      await this.#handleSessionEdit(req, res, decodePathSegment(editMatch[1]), method === "POST");
      return;
    }

    const fileControl = /^\/api\/sessions\/([^/]+)\/(checkpoints|rewind)$/.exec(rawPath);
    if (fileControl && ((method === "GET" && fileControl[2] === "checkpoints") ||
      (method === "POST" && fileControl[2] === "rewind"))) {
      const sessionId = decodePathSegment(fileControl[1]).toLowerCase();
      if (!isUuid(sessionId)) { this.#json(res, 400, { error: "invalid_session_id" }); return; }
      if (method === "GET") await this.#handleCheckpoints(res, sessionId);
      else await this.#handleRewind(req, res, sessionId);
      return;
    }

    const extension = /^\/api\/sessions\/([^/]+)\/(extensions|plugins\/reload|mcp\/([^/]*)\/(reconnect|toggle))$/.exec(rawPath);
    if (extension && (extension[2] === "extensions" ? method === "GET" : method === "POST")) {
      const sessionId = decodePathSegment(extension[1]).toLowerCase();
      if (!isUuid(sessionId)) { this.#json(res, 400, { error: "invalid_session_id" }); return; }
      const name = decodePathSegment(extension[3]);
      const operation = extension[4];
      if (operation === "reconnect" || operation === "toggle") {
        if (!validExtensionName(name)) { this.#json(res, 400, { error: "invalid_server_name" }); return; }
        await this.#handleExtensions(req, res, sessionId, { type: operation, name });
      } else {
        await this.#handleExtensions(req, res, sessionId, { type: method === "GET" ? "read" : "reload" });
      }
      return;
    }

    const p1Match = /^\/api\/sessions\/([^/]+)\/(state|context|usage|steer|compact|btw|workspace)(?:\/([^/]+)(\/send-now)?)?$/.exec(path);
    if (p1Match) {
      const [, encodedId, operation, messageId, sendNow] = p1Match;
      const sessionId = decodePathSegment(encodedId);
      if (!isUuid(sessionId)) { this.#json(res, 400, { error: "invalid_session_id" }); return; }
      if (operation === "steer" && messageId !== undefined &&
        ((sendNow === undefined && (method === "PATCH" || method === "DELETE")) || (sendNow !== undefined && method === "POST"))) {
        await this.#handleSteerUpdate(req, res, url, sessionId, messageId, method);
        return;
      }
      if (messageId !== undefined) { this.#json(res, 404, { error: "not_found" }); return; }
      if (method === "POST" && operation === "btw") {
        await this.#handleSideChat(req, res, sessionId);
        return;
      }
      if (method === "GET" && operation === "workspace") {
        const file = await this.#p1SessionFile(res, sessionId);
        if (file) await this.#handleWorkspace(res, await readSessionCwd(file), sessionId);
        return;
      }
      if (method === "GET" && (operation === "state" || operation === "context" || operation === "usage")) {
        await this.#handleP1Read(res, sessionId, operation);
        return;
      }
      if (method === "POST" && (operation === "steer" || operation === "compact")) {
        await this.#handleP1Mutation(req, res, sessionId, operation);
        return;
      }
    }

    const abortMatch = /^\/api\/sessions\/([^/]+)\/abort$/.exec(path);
    if (abortMatch !== null && method === "POST") {
      await this.#handleAbort(req, res, decodePathSegment(abortMatch[1]));
      return;
    }

    const mediaMatch = /^\/api\/sessions\/([^/]+)\/messages\/([^/]+)\/media\/([^/]+)$/.exec(path);
    if (method === "GET" && mediaMatch) {
      await this.#handleGetMessageMedia(res, url, mediaMatch);
      return;
    }

    const messagesMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(path);
    if (messagesMatch !== null) {
      const sessionId = decodePathSegment(messagesMatch[1]);
      if (!isSafeSessionId(sessionId)) { this.#json(res, 404, { error: "session_not_found" }); return; }
      if (method === "GET") {
        await this.#handleGetMessages(res, url, sessionId);
        return;
      }
      if (method === "POST") {
        await this.#handlePostMessage(req, res, sessionId);
        return;
      }
    }

    if (method === "POST" && path === "/api/upload") {
      // 会话尚未创建时的附件上传（新建会话先传附件、路径随首条消息一起发）
      await this.#saveUpload(req, res, url, "new");
      return;
    }
    const imageMatch = /^\/api\/sessions\/([^/]+)\/file$/.exec(path);
    if (imageMatch !== null && method === "GET") {
      await this.#serveSessionImage(res, url, decodePathSegment(imageMatch[1]));
      return;
    }

    const uploadMatch = /^\/api\/sessions\/([^/]+)\/upload$/.exec(path);
    if (uploadMatch !== null && method === "POST") {
      await this.#handleUpload(req, res, url, decodePathSegment(uploadMatch[1]));
      return;
    }

    const uploadFileMatch = /^\/api\/uploads\/([^/]+)\/([^/]+)$/.exec(path);
    if (uploadFileMatch !== null && method === "GET") {
      await this.#serveUpload(res, decodePathSegment(uploadFileMatch[1]), decodePathSegment(uploadFileMatch[2]));
      return;
    }

    const fileMatch = /^\/api\/sessions\/([^/]+)\/files\/(meta|content)$/.exec(path);
    if (fileMatch !== null && method === "GET") {
      await this.#handleSessionFile(req, res, url, decodePathSegment(fileMatch[1]), fileMatch[2] === "content");
      return;
    }

    const decisionMatch = /^\/api\/interactions\/([^/]+)\/decision$/.exec(path);
    if (decisionMatch !== null && method === "POST") {
      await this.#handleDecision(req, res, decodePathSegment(decisionMatch[1]));
      return;
    }

    this.#json(res, 404, { error: "not_found" });
  }

  /** Only bound to the private IPC listener. */
  async #handleAdminRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.#rejectClosing(res)) return;
    if (!this.#adminReady) {
      this.#json(res, 503, { error: "starting" });
      return;
    }
    const path = new URL(req.url ?? "/", "http://local").pathname;
    if (!ADMIN_PATHS.has(path)) {
      this.#json(res, 404, { error: "not_found" });
      return;
    }
    if (looksProxied(req.headers)) {
      this.#json(res, 403, { error: "admin_socket_only" });
      return;
    }
    if (req.method === "GET" && path === "/api/pair-info") {
      this.#json(res, 200, this.pairInfo);
      return;
    }
    if (req.method === "GET" && path === "/api/pair-qr.svg") {
      const svg = await QRCode.toString(pairPayload(this.pairInfo), { type: "svg" });
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
      res.end(svg);
      return;
    }
    if (req.method === "POST" && path === "/api/channels/refresh") {
      req.resume();
      this.#broadcastAll({ type: "channels" });
      this.#json(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && path === "/api/relay/reload") {
      await this.#handleRelayReload(req, res);
      return;
    }
    if (path.startsWith("/api/tailscale/") && (req.method === "GET" || req.method === "POST")) {
      await this.#handleEmbeddedTailscale(req, res, path);
      return;
    }
    this.#json(res, 404, { error: "not_found" });
  }

  /**
   * 仅本机：可选的内置 Tailscale 节点。
   * 授权地址只在本机管理端点返回，业务接口、配对信息和 relay 响应都不含它。
   */
  async #handleEmbeddedTailscale(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const control = this.#options.embeddedTailscale;
    if (control === undefined) {
      this.#json(res, 404, { error: "not_supported" });
      return;
    }
    if (path === "/api/tailscale/status" && req.method === "GET") {
      this.#json(res, 200, control.status());
      return;
    }
    if (path === "/api/tailscale/login" && req.method === "POST") {
      req.resume();
      try {
        this.#json(res, 200, control.login());
      } catch (error) {
        this.#json(res, 500, { error: "tailscale_unavailable", message: (error as Error).message });
      }
      return;
    }
    if (path === "/api/tailscale/off" && req.method === "POST") {
      req.resume();
      try {
        this.#json(res, 200, control.disable());
      } catch (error) {
        // 标记没删掉就不能声称已关闭：重启会重新启用，必须让 CLI 看到失败。
        this.#json(res, 500, { error: "tailscale_off_failed", message: (error as Error).message });
      }
      return;
    }
    this.#json(res, 404, { error: "not_found" });
  }

  /**
   * 仅本机：重读 RELAY_* 并按地址增删 connector，不重启进程。
   * 配置没变的连接原样保留，活跃轮次和手机连接都不受影响；成功后广播 channels，手机重新同步地址。
   */
  async #handleRelayReload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    req.resume();
    const reload = this.#options.reloadRelays;
    if (reload === undefined) {
      this.#json(res, 404, { error: "not_supported" });
      return;
    }
    let relays: RelayStatus[];
    try {
      relays = await reload();
    } catch (error) {
      this.#json(res, 400, { error: "invalid_relay_config", message: (error as Error).message });
      return;
    }
    this.#broadcastAll({ type: "channels" });
    this.#json(res, 200, { relays });
  }

  async #handleListSessions(res: ServerResponse, url: URL): Promise<void> {
    const limit = clampInt(url.searchParams.get("limit"), 50, 1, 500);
    const offset = clampInt(url.searchParams.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER);
    const all = await listSessions(this.#options.config.projectsDir);
    const projectId = url.searchParams.get("projectId");
    const cwd = url.searchParams.get("cwd");
    let filtered = cwd === null ? all : all.filter((summary) => summary.cwd === cwd);
    if (projectId === "") {
      filtered = filtered.filter((summary) => summary.cwd === "");
    } else if (projectId !== null) {
      const { projectIdByCwd } = await buildProjectIndex(all);
      filtered = filtered.filter((summary) => projectIdByCwd.get(summary.cwd) === projectId);
    }
    const sessions = filtered.slice(offset, offset + limit).map((summary) => ({
      ...summary,
      status: this.#options.tracker.getStatus(summary.sessionId),
    }));
    this.#json(res, 200, { sessions, total: filtered.length });
  }

  async #handleSessionEdit(req: IncomingMessage, res: ServerResponse, sessionId: string, fork: boolean): Promise<void> {
    if (!isSafeSessionId(sessionId) || !isUuid(sessionId)) {
      this.#json(res, 400, { error: "invalid_session_id" });
      return;
    }
    const body = await this.#readJsonBody(req, res, fork);
    if (body === undefined) return;
    if (Array.isArray(body)) {
      this.#json(res, 400, { error: "invalid_json" });
      return;
    }
    const rawTitle = (body as { title?: unknown }).title;
    const title = typeof rawTitle === "string" && !/\p{Cc}/u.test(rawTitle) ? rawTitle.trim() : "";
    if ((!fork || rawTitle !== undefined) && (title === "" || Array.from(title).length > MAX_SESSION_TITLE_CHARS)) {
      this.#json(res, 400, { error: "invalid_title" });
      return;
    }

    const file = await this.#p1SessionFile(res, sessionId);
    if (file === undefined) return;
    const summary = await readSessionSummary(file).catch((error: unknown) => {
      if (!isEnoent(error)) throw error;
      return undefined;
    });
    if (summary === undefined) {
      this.#json(res, 404, { error: "session_not_found" });
      return;
    }

    const { isCliAlive, sessionOperations = sdkSessionOperations, config, tracker } = this.#options;
    const cliAlive = await isCliAlive(sessionId);
    if (this.#rejectClosing(res) || this.#rejectSessionWrite(res, sessionId, cliAlive)) return;
    const lockId = sessionId.toLowerCase();
    this.#sessionControls.add(lockId);
    try {
      if (!fork) {
        await sessionOperations.rename(file, sessionId, title);
        const updated = await readSessionSummary(file);
        if (updated === undefined) throw new Error("Renamed session is unavailable");
        this.#json(res, 200, { ...updated, status: tracker.getStatus(sessionId) });
      } else {
        const { sessionId: newId } = await sessionOperations.fork(file, sessionId, title || undefined);
        if (!isUuid(newId) || newId.toLowerCase() === lockId) throw new Error("Invalid fork session ID");
        const forkFile = await resolveSessionFile(config.projectsDir, newId);
        const created = await readSessionSummary(forkFile);
        if (created === undefined) throw new Error("Forked session is unavailable");
        this.#json(res, 201, {
          sessionId: newId, parentSessionId: sessionId, title: created.title,
          ...(created.cwd === "" ? {} : { cwd: created.cwd }),
        });
      }
    } catch {
      this.#json(res, 503, { error: fork ? "session_fork_unavailable" : "session_rename_unavailable" });
    } finally {
      this.#sessionControls.delete(lockId);
    }
  }

  #rejectSessionWrite(res: ServerResponse, sessionId: string, cliAlive = false): boolean {
    const status = this.#sessionControls.has(sessionId.toLowerCase()) ? "daemon-driving" : this.#options.tracker.getStatus(sessionId);
    if (status === "idle" && !cliAlive) return false;
    this.#json(res, 409, { error: "not_idle", status: status === "idle" ? "terminal-driving" : status });
    return true;
  }

  async #handleSearch(res: ServerResponse, url: URL): Promise<void> {
    const q = url.searchParams.get("q") ?? "";
    if (q.trim() === "") {
      this.#json(res, 400, { error: "invalid_query" });
      return;
    }
    const full = url.searchParams.get("full") === "1" || url.searchParams.get("full") === "true";
    const limit = clampInt(url.searchParams.get("limit"), 50, 1, 200);
    const all = await listSessions(this.#options.config.projectsDir);
    const { hits, truncated } = await searchSessions(this.#options.config.projectsDir, all, q, { full, limit });
    this.#json(res, 200, {
      results: hits.map((hit) => ({
        ...hit.session,
        status: this.#options.tracker.getStatus(hit.session.sessionId),
        match: { field: hit.field, snippet: hit.snippet, ...(hit.seq === undefined ? {} : { seq: hit.seq }) },
      })),
      truncated,
    });
  }

  async #readModelCatalog(): Promise<ModelCatalog> {
    return this.#options.modelCatalog?.() ?? readModelCatalog();
  }

  async #validateKnownCwd(res: ServerResponse, cwd: string, indexed?: readonly SessionSummary[]): Promise<boolean> {
    const sessions = indexed ?? await listSessions(this.#options.config.projectsDir);
    if (cwd === homedir() || (cwd !== "" && sessions.some((session) => session.cwd === cwd))) return true;
    this.#json(res, 400, { error: "unknown_cwd" });
    return false;
  }

  async #validateModel(
    res: ServerResponse,
    value: unknown,
  ): Promise<string | undefined | false> {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim() === "") {
      this.#json(res, 400, { error: "invalid_model" });
      return false;
    }
    const model = value.trim();
    if (!isKnownModel(await this.#readModelCatalog(), model)) {
      this.#json(res, 400, { error: "unknown_model" });
      return false;
    }
    return model;
  }

  async #validateSubagentModel(res: ServerResponse, value: unknown): Promise<string | undefined | false> {
    if (value === undefined || value === "") return undefined;
    if (!isModelId(value) || !isKnownModel(await this.#readModelCatalog(), value)) {
      this.#json(res, 400, { error: "invalid_subagent_model" });
      return false;
    }
    return value;
  }

  async #prepareSubagentRoleModels(res: ServerResponse, cwd: string, value: unknown, globalModel: string | undefined) {
    try {
      return await this.#options.runner.prepareSubagentRoleModels(
        cwd, value, () => this.#readModelCatalog(), globalModel, () => this.#options.claudeCliVersion(),
      );
    } catch (error) {
      if (!(error instanceof SubagentRoleError)) throw error;
      this.#json(res, error.status, {
        error: error.code,
        ...(error.code === "subagent_model_conflict" ? { message: error.message } : {}),
      });
      return false;
    }
  }

  /** 校验 permissionMode 白名单；省略 -> undefined，非法 -> 400 false。 */
  #validatePermissionMode(res: ServerResponse, value: unknown): PermissionMode | undefined | false {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !VALID_PERMISSION_MODES.has(value)) {
      this.#json(res, 400, { error: "invalid_permission_mode" });
      return false;
    }
    return value as PermissionMode;
  }

  async #handleEffortLevels(res: ServerResponse, url: URL): Promise<void> {
    const sessionId = url.searchParams.get("sessionId");
    let cwd: string;
    if (sessionId !== null) {
      if (!isUuid(sessionId)) { this.#json(res, 400, { error: "invalid_session_id" }); return; }
      const sessionCwd = await this.#sessionCwd(res, sessionId);
      if (sessionCwd === undefined) return;
      cwd = sessionCwd;
    } else {
      cwd = url.searchParams.get("cwd")?.trim() || homedir();
      if (!await this.#validateKnownCwd(res, cwd)) return;
    }
    const model = await this.#validateModel(res, url.searchParams.get("model") ?? undefined);
    if (model === false) return;
    this.#json(res, 200, await (this.#options.effortOptions ?? readEffortOptions)(cwd, model));
  }

  async #p1SessionFile(res: ServerResponse, sessionId: string): Promise<string | undefined> {
    try {
      return await resolveSessionFile(this.#options.config.projectsDir, sessionId);
    } catch (error) {
      if (!isEnoent(error)) throw error;
      this.#json(res, 404, { error: "session_not_found" });
      return undefined;
    }
  }

  async #sessionCwd(res: ServerResponse, sessionId: string, fallback = homedir()): Promise<string | undefined> {
    const active = this.#options.runner.activeCwd(sessionId);
    if (active !== undefined) return active;
    const file = await this.#p1SessionFile(res, sessionId);
    if (file !== undefined) return (await readSessionCwd(file)) || fallback;
  }

  async #handleSubagentRoles(res: ServerResponse, url: URL): Promise<void> {
    const sessionId = url.searchParams.get("sessionId") ?? undefined;
    const cwdParam = url.searchParams.get("cwd");
    if (sessionId !== undefined && cwdParam !== null) { this.#json(res, 400, { error: "ambiguous_scope" }); return; }
    try {
      let cwd: string | undefined;
      if (sessionId === undefined) {
        cwd = cwdParam?.trim() || homedir();
        if (!await this.#validateKnownCwd(res, cwd)) return;
      } else {
        if (!isUuid(sessionId)) { this.#json(res, 400, { error: "invalid_session_id" }); return; }
        cwd = await this.#sessionCwd(res, sessionId);
        if (cwd === undefined) return;
      }
      const catalog = await this.#options.runner.subagentRoles(cwd, sessionId, url.searchParams.get("refresh") === "1",
        this.#options.claudeCliVersion());
      this.#json(res, 200, catalog);
    } catch {
      this.#json(res, 503, { error: "subagent_roles_scope_unavailable" });
    }
  }

  async #handleRulesMemory(res: ServerResponse, url: URL, id: string | undefined): Promise<void> {
    if (id !== undefined && !RULE_MEMORY_ID.test(id)) {
      this.#json(res, 400, { error: "invalid_rule_id" });
      return;
    }
    const requested = url.searchParams.get("cwd");
    const cwd = requested === null ? homedir() : requested.trim();
    if (!isAbsolute(cwd) || cwd.includes("\0")) {
      this.#json(res, 400, { error: "invalid_cwd" });
      return;
    }
    const { projectsDir } = this.#options.config;
    const sessions = await listSessions(projectsDir);
    if (res.destroyed) return;
    if (requested !== null && !await this.#validateKnownCwd(res, cwd, sessions)) return;
    const scope = { cwd, projectsDir, sessions };
    if (id === undefined) {
      const items = await listRuleMemory(scope);
      if (!res.destroyed) this.#json(res, 200, { cwd, items });
      return;
    }
    const rule = await readRuleMemoryDetail(id, scope);
    if (res.destroyed) return;
    if (rule === undefined) this.#json(res, 404, { error: "rule_not_found" });
    else this.#json(res, 200, rule);
  }

  async #handleCommands(res: ServerResponse, url: URL): Promise<void> {
    const sessionId = url.searchParams.get("sessionId");
    const cwdParam = url.searchParams.get("cwd");
    const { runner, tracker } = this.#options;
    if (sessionId !== null && cwdParam !== null) { this.#json(res, 400, { error: "ambiguous_scope" }); return; }
    let cwd: string;
    if (sessionId === null) {
      cwd = cwdParam?.trim() || homedir();
      if (!await this.#validateKnownCwd(res, cwd)) return;
    } else {
      if (!isUuid(sessionId)) { this.#json(res, 400, { error: "invalid_session_id" }); return; }
      const sessionCwd = await this.#sessionCwd(res, sessionId);
      if (sessionCwd === undefined) return;
      cwd = sessionCwd;
    }
    if (sessionId !== null && tracker.getStatus(sessionId) === "terminal-driving") {
      this.#json(res, 200, { status: "unavailable", reason: "terminal_driving" });
      return;
    }
    const runId = sessionId === null ? undefined : runner.activeRunId(sessionId);
    const catalog = await runner.commands(cwd, sessionId ?? undefined);
    if (sessionId !== null && (runner.activeRunId(sessionId) !== runId || tracker.getStatus(sessionId) === "terminal-driving")) {
      this.#json(res, 200, { status: "unavailable", reason: "session_changed" });
      return;
    }
    this.#json(res, 200, catalog
      ? { status: "available", ...catalog }
      : { status: "unavailable", reason: runId === undefined ? "sdk_unavailable" : "initializing" });
  }

  async #handleP1Read(res: ServerResponse, sessionId: string, operation: "state" | "context" | "usage"): Promise<void> {
    const { runner, tracker } = this.#options;
    if (operation === "state") {
      if (runner.activeRunId(sessionId) === undefined && !this.#newSessions.has(sessionId) && runner.tasks(sessionId).length === 0 &&
        await this.#p1SessionFile(res, sessionId) === undefined) return;
      this.#json(res, 200, this.#sessionState(sessionId));
      return;
    }
    const activeCwd = runner.activeCwd(sessionId);
    const file = activeCwd === undefined
      ? await this.#p1SessionFile(res, sessionId)
      : operation === "usage" ? await resolveSessionFile(this.#options.config.projectsDir, sessionId).catch((error: unknown) => {
        if (!isEnoent(error)) throw error;
        return undefined;
      }) : undefined;
    if (file === undefined && activeCwd === undefined) return;
    if (operation === "context") {
      let value: ContextReport = { status: "unavailable", reason: "no_active_sdk" };
      if (tracker.getStatus(sessionId) !== "terminal-driving" && runner.activeRunId(sessionId) !== undefined) {
        value = await runner.context(sessionId);
      }
      if (tracker.getStatus(sessionId) === "terminal-driving") {
        value = { status: "unavailable", reason: "terminal_driving" };
      }
      if (value.status === "unavailable") {
        const context = await this.#transcriptContext(sessionId, file);
        if (context) {
          this.#json(res, 200, { status: "available", source: "transcript", context });
          return;
        }
      }
      this.#json(res, 200, value);
      return;
    }
    let transcript = {};
    if (file !== undefined) {
      try { transcript = await readTranscriptUsage(file, sessionId); }
      catch (error) {
        if (!isEnoent(error)) throw error;
        if (runner.activeRunId(sessionId) === undefined) {
          this.#json(res, 404, { error: "session_not_found" });
          return;
        }
      }
    }
    const { latestTurn, quotas } = runner.p1State(sessionId);
    this.#json(res, 200, { sessionId, ...transcript, latestTurn, quotas, gatewayBilling: { status: "unavailable" } });
  }

  async #transcriptContext(sessionId: string, file: string | undefined) {
    const { config, runner } = this.#options;
    try {
      const path = file ?? await resolveSessionFile(config.projectsDir, sessionId);
      const modelWindows = runner.p1State(sessionId).latestTurn?.sdkTotals?.modelUsage;
      return await readTranscriptContext(path, sessionId, modelWindows);
    } catch (error) {
      if (!isEnoent(error)) throw error;
      return undefined;
    }
  }

  #validateSteerText(res: ServerResponse, text: unknown): text is string {
    if (typeof text !== "string" || !text.trim()) {
      this.#json(res, 400, { error: "invalid_text" });
      return false;
    }
    if (/^\s*\/(clear|reset|new)(?:\s|$)/i.test(text)) {
      this.#json(res, 400, { error: "command_unavailable" });
      return false;
    }
    return true;
  }

  async #handleSteerUpdate(
    req: IncomingMessage, res: ServerResponse, url: URL, sessionId: string, encodedMessageId: string,
    method: "PATCH" | "DELETE" | "POST",
  ): Promise<void> {
    let clientMessageId: string;
    try { clientMessageId = decodeURIComponent(encodedMessageId).toLowerCase(); } catch { clientMessageId = ""; }
    if (!isUuid(clientMessageId)) { this.#json(res, 400, { error: "invalid_client_message_id" }); return; }
    const body = await this.#readJsonBody(req, res, method === "DELETE");
    if (body === undefined) return;
    const { runId: bodyRunId, text } = body as Record<string, unknown>;
    const queryRunId = method === "DELETE" ? url.searchParams.get("runId") : null;
    const runId = queryRunId ?? bodyRunId;
    const invalidRunId = (runId !== undefined || method !== "DELETE") && (typeof runId !== "string" || !isUuid(runId));
    const disagree = queryRunId !== null && bodyRunId !== undefined &&
      (typeof bodyRunId !== "string" || bodyRunId.toLowerCase() !== queryRunId.toLowerCase());
    if (invalidRunId || disagree) {
      this.#json(res, 400, { error: "invalid_run_id" });
      return;
    }
    const { runner, tracker } = this.#options;
    try {
      const targetRun = typeof runId === "string" ? runId.toLowerCase() : undefined;
      let receipt;
      if (method === "PATCH") {
        if (!this.#validateSteerText(res, text)) return;
        receipt = runner.mutateSteer(sessionId, targetRun, clientMessageId, { type: "edit", text });
      } else {
        receipt = runner.mutateSteer(sessionId, targetRun, clientMessageId, { type: method === "DELETE" ? "cancel" : "send_now" });
      }
      this.#json(res, method === "POST" ? 202 : 200, { sessionId, ...receipt });
    } catch (error) {
      if (!(error instanceof RunRequestError)) throw error;
      if (error.code === "run_mismatch") {
        this.#json(res, 409, { error: error.code, activeRunId: runner.activeRunId(sessionId) ?? null, status: tracker.getStatus(sessionId) });
      } else {
        this.#json(res, error.code === "steer_not_found" ? 404 : 409, { error: error.code, state: error.state });
      }
    }
  }

  async #handleSideChat(req: IncomingMessage, res: ServerResponse, sessionId: string): Promise<void> {
    const body = await this.#readJsonBody(req, res);
    if (body === undefined) return;
    const { question, history: rawHistory } = body as Record<string, unknown>;
    if (typeof question !== "string" || !question.trim() || question.includes("\0") || Buffer.byteLength(question) > MAX_SIDE_QUESTION_BYTES) {
      this.#json(res, 400, { error: "invalid_question" });
      return;
    }
    const history = parseSideChatHistory(rawHistory);
    if (!history) {
      this.#json(res, 400, { error: "invalid_history" });
      return;
    }
    const clientMessageId = this.#clientMessageId(res, body);
    if (clientMessageId === false) return;
    let cwd: string | undefined;
    try {
      const file = await this.#p1SessionFile(res, sessionId);
      if (!file) return;
      const candidate = await readSessionCwd(file);
      if (isAbsolute(candidate) && !candidate.includes("\0") && (await stat(candidate)).isDirectory()) {
        await access(candidate, constants.X_OK);
        cwd = candidate;
      }
    } catch {
      // The transcript or workspace may have become inaccessible since discovery.
    }
    if (res.destroyed || this.#rejectClosing(res)) return;
    if (cwd === undefined) {
      this.#json(res, 503, { error: "btw_context_unavailable" });
      return;
    }
    const controller = new AbortController();
    const disconnect = (): void => controller.abort();
    res.once("close", disconnect);
    if (res.destroyed) disconnect();
    try {
      const outcome = await this.#options.runner.sideChat(cwd, sessionId, question, clientMessageId, controller.signal, history);
      if (res.destroyed || this.#rejectClosing(res)) return;
      if (outcome.reply) this.#json(res, 200, { sessionId, question, ...outcome.reply });
      else if (outcome.error === "timeout") this.#json(res, 504, { error: "btw_timeout" });
      else this.#json(res, 503, { error: outcome.error === "busy" ? "btw_busy" : "btw_unavailable" });
    } finally {
      res.off("close", disconnect);
    }
  }

  async #handleCheckpoints(res: ServerResponse, sessionId: string): Promise<void> {
    const file = await this.#p1SessionFile(res, sessionId);
    if (!file) return;
    try {
      this.#json(res, 200, { checkpoints: await readTranscriptCheckpoints(file, sessionId) });
    } catch (error) {
      if (!isEnoent(error)) throw error;
      this.#json(res, 404, { error: "session_not_found" });
    }
  }

  async #handleRewind(req: IncomingMessage, res: ServerResponse, sessionId: string): Promise<void> {
    const body = await this.#readJsonBody(req, res);
    if (body === undefined) return;
    const { userMessageId, dryRun = true } = body as Record<string, unknown>;
    if (typeof userMessageId !== "string" || !isUuid(userMessageId)) {
      this.#json(res, 400, { error: "invalid_user_message_id" });
      return;
    }
    if (typeof dryRun !== "boolean") {
      this.#json(res, 400, { error: "invalid_dry_run" });
      return;
    }

    const file = await this.#p1SessionFile(res, sessionId);
    if (!file) return;
    const { runner, isCliAlive } = this.#options;
    if (this.#rejectSessionWrite(res, sessionId)) return;
    const controller = new AbortController();
    const disconnect = (): void => controller.abort();
    res.once("close", disconnect);
    if (res.destroyed) disconnect();
    try {
      const checkpoints = await readTranscriptCheckpoints(file, sessionId);
      const checkpoint = checkpoints.find((item) => item.userMessageId.toLowerCase() === userMessageId.toLowerCase());
      const cwd = checkpoint ? await readSessionCwd(file) : "";
      const cliAlive = await isCliAlive(sessionId);
      if (res.destroyed || this.#rejectClosing(res) || this.#rejectSessionWrite(res, sessionId, cliAlive)) return;
      if (!checkpoint) {
        this.#json(res, 404, { canRewind: false, error: "checkpoint_not_found" });
        return;
      }
      if (!isAbsolute(cwd) || cwd.includes("\0")) {
        this.#json(res, 503, { canRewind: false, error: "invalid_session_cwd" });
        return;
      }
      if (!dryRun && !supportsSafeRewind(this.#options.claudeCliVersion())) {
        this.#json(res, 503, { canRewind: false, error: "unsafe_cli_version" });
        return;
      }

      this.#sessionControls.add(sessionId);
      const outcome = await runner.rewindFiles({
        cwd, file, sessionId, userMessageId: checkpoint.userMessageId, dryRun,
        isCliAlive: () => isCliAlive(sessionId), signal: controller.signal,
      }).finally(() => this.#sessionControls.delete(sessionId));
      if (!dryRun && (outcome.result?.canRewind || outcome.error === "rewind_failed" || outcome.error === "rewind_outcome_unknown")) {
        this.#broadcastToSubscribers(sessionId, { type: "workspace-invalidated", sessionId });
      }
      if (res.destroyed) return;
      if (outcome.error === "terminal_driving") {
        this.#json(res, 409, { error: "not_idle", status: "terminal-driving" });
      } else if (outcome.error) {
        this.#json(res, 503, { canRewind: false, error: outcome.error });
      } else {
        const { canRewind, filesChanged, insertions, deletions } = outcome.result;
        const skippedLinks = "skippedLinks" in outcome.result ? outcome.result.skippedLinks : undefined;
        this.#json(res, canRewind ? 200 : 409, { canRewind, filesChanged, insertions, deletions,
          ...(typeof skippedLinks === "number" ? { skippedLinks } : {}),
          ...(!canRewind ? { error: "rewind_refused" } : {}),
        });
      }
    } catch (error) {
      if (res.destroyed) return;
      if (isEnoent(error)) this.#json(res, 404, { error: "session_not_found" });
      else if (error instanceof NotIdleError) this.#respondNotIdle(res, sessionId);
      else throw error;
    } finally {
      res.off("close", disconnect);
    }
  }

  async #handleExtensions(req: IncomingMessage, res: ServerResponse, sessionId: string, request: ExtensionRequest): Promise<void> {
    const { runner, tracker } = this.#options;
    const current = runner.extensionTargetGuard(sessionId);
    const terminal = () => tracker.getStatus(sessionId) === "terminal-driving";
    let expectedRun: string | undefined;
    let action: ExtensionAction | undefined = request.type === "toggle" ? undefined : request;
    if (request.type !== "read") {
      const body = await this.#readJsonBody(req, res, request.type !== "toggle");
      if (body === undefined) return;
      if (Array.isArray(body)) { this.#json(res, 400, { error: "invalid_json" }); return; }
      const { runId, enabled } = body as Record<string, unknown>;
      if (runId !== undefined) {
        if (typeof runId !== "string" || !isUuid(runId)) { this.#json(res, 400, { error: "invalid_run_id" }); return; }
        expectedRun = runId.toLowerCase();
      }
      if (request.type === "toggle") {
        if (typeof enabled !== "boolean") { this.#json(res, 400, { error: "invalid_enabled" }); return; }
        action = { ...request, enabled };
      }
      if (this.#rejectClosing(res)) return;
    }
    if (!action || res.destroyed) return;
    if (action.type === "read" && runner.activeRunId(sessionId) === undefined) {
      const cwd = await this.#sessionCwd(res, sessionId);
      if (cwd === undefined || res.destroyed) return;
      const snapshot = current() ? await readStaticExtensions(cwd, this.#options.staticExtensionPaths) : undefined;
      if (res.destroyed) return;
      this.#json(res, 200, snapshot && current() ? snapshot : { status: "unavailable", reason: "session_changed" });
      return;
    }
    const changed = () => terminal() ? "terminal_driving" as const : current() ? undefined : "session_changed" as const;
    const before = changed();
    const result = before ? { status: "unavailable" as const, reason: before } : await runner.extensions(sessionId, action, expectedRun);
    const after = changed();
    if (!after && result.status === "available") { this.#json(res, 200, result); return; }
    const error = after ?? (result.status === "unavailable" ? result.reason : "session_changed");
    if (action.type === "read") { this.#json(res, 200, { status: "unavailable", reason: error }); return; }
    const status = error === "sdk_unavailable" ? 503 : error === "session_toggle_unsupported" ? 501 : error === "server_not_found" ? 404 : 409;
    this.#json(res, status, { error });
  }

  async #handleListWorkspaceFiles(res: ServerResponse, url: URL, cwd: string): Promise<void> {
    if (this.#rejectClosing(res)) return;
    try {
      const listing = await listWorkspaceFiles(cwd, url.searchParams.get("path"));
      if (!res.destroyed) this.#json(res, 200, listing);
    } catch (error) {
      if (!(error instanceof FileAccessError)) throw error;
      if (!res.destroyed) this.#json(res, error.status, { error: error.code });
    }
  }

  async #handleWorkspace(res: ServerResponse, cwd: string, sessionId?: string): Promise<void> {
    if (this.#rejectClosing(res)) return;
    if (!isAbsolute(cwd) || cwd.includes("\0")) { this.#json(res, 503, { error: "workspace_unavailable" }); return; }
    const controller = new AbortController();
    const disconnect = (): void => controller.abort();
    res.once("close", disconnect);
    if (res.destroyed) disconnect();
    try {
      const gitRequest = readGitWorkspace(cwd, controller.signal, sessionId !== undefined);
      const [git, extensions] = await Promise.all([gitRequest, sessionId === undefined
        ? readStaticExtensions(cwd, this.#options.staticExtensionPaths).then((extensions) => ({ extensions }))
        : this.#options.runner.mcpOverview(sessionId).then((mcp) => ({ mcp }))]);
      if (res.destroyed) return;
      if (!git) { this.#json(res, 503, { error: "workspace_unavailable" }); return; }
      if (sessionId === undefined && git.isGitRepo) {
        const { diff, ...summary } = git;
        this.#json(res, 200, { git: summary, ...extensions });
      } else {
        this.#json(res, 200, { git, ...extensions });
      }
    } finally {
      res.off("close", disconnect);
    }
  }

  async #handleP1Mutation(req: IncomingMessage, res: ServerResponse, sessionId: string, operation: "steer" | "compact"): Promise<void> {
    const body = await this.#readJsonBody(req, res);
    if (body === undefined) return;
    const clientMessageId = this.#clientMessageId(res, body);
    if (clientMessageId === false) return;
    if (clientMessageId === undefined) { this.#json(res, 400, { error: "invalid_client_message_id" }); return; }
    const { runner, tracker } = this.#options;
    if (operation === "steer") {
      const { runId, text } = body as Record<string, unknown>;
      if (typeof runId !== "string" || !isUuid(runId)) { this.#json(res, 400, { error: "invalid_run_id" }); return; }
      if (!this.#validateSteerText(res, text)) return;
      if (!runner.steerReceipt(sessionId, clientMessageId) && runner.activeRunId(sessionId) === undefined &&
        !await this.#p1SessionFile(res, sessionId)) return;
      if (this.#rejectClosing(res)) return;
      if (this.#hasMessageRequest(sessionId, clientMessageId) || runner.compactReceipt(sessionId, clientMessageId)) {
        this.#json(res, 409, { error: "message_id_conflict" });
        return;
      }
      try {
        const { receipt, replayed } = runner.steer(sessionId, runId.toLowerCase(), clientMessageId, text);
        this.#json(res, 202, { ...receipt, sessionId, ...(replayed ? { replayed: true } : {}) });
      } catch (error) {
        if (!(error instanceof RunRequestError)) throw error;
        this.#json(res, 409, { error: error.code, status: tracker.getStatus(sessionId), activeRunId: runner.activeRunId(sessionId) ?? null });
      }
      return;
    }

    const instructions = (body as Record<string, unknown>).instructions;
    if (instructions !== undefined && (typeof instructions !== "string" ||
      Buffer.byteLength(instructions) > MAX_COMPACT_INSTRUCTIONS_BYTES || instructions.includes("\0"))) {
      this.#json(res, 400, { error: "invalid_instructions" });
      return;
    }
    let previous = runner.compactReceipt(sessionId, clientMessageId);
    if (previous) { this.#json(res, 202, { ...previous, sessionId, replayed: true }); return; }
    if (this.#rejectSessionWrite(res, sessionId)) return;
    const file = await this.#p1SessionFile(res, sessionId);
    if (!file) return;
    const cwd = (await readSessionCwd(file)) || homedir();
    const cliAlive = await this.#options.isCliAlive(sessionId);
    previous = runner.compactReceipt(sessionId, clientMessageId);
    if (previous) { this.#json(res, 202, { ...previous, sessionId, replayed: true }); return; }
    if (this.#rejectClosing(res) || this.#rejectSessionWrite(res, sessionId, cliAlive)) return;
    if (this.#hasMessageRequest(sessionId, clientMessageId) || runner.steerReceipt(sessionId, clientMessageId)) {
      this.#json(res, 409, { error: "message_id_conflict" });
      return;
    }
    const focus = instructions?.trim();
    const text = focus ? `/compact ${focus}` : "/compact";
    let handle: TurnHandle;
    try {
      handle = runner.startTurn({ sessionId, cwd, text, compact: { clientMessageId } });
    } catch (error) {
      if (!(error instanceof NotIdleError || error instanceof RunRequestError)) throw error;
      if (error instanceof NotIdleError) this.#respondNotIdle(res, sessionId);
      else this.#json(res, 409, { error: error.code, status: tracker.getStatus(sessionId) });
      return;
    }
    this.#activeRuns.set(handle.runId, handle);
    void this.#pumpRun(sessionId, text, handle, false);
    this.#json(res, 202, { sessionId, runId: handle.runId, clientMessageId, state: "compacting" });
  }

  #validateEffort(res: ServerResponse, value: unknown): EffortLevel | undefined | false {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !EFFORT_LEVELS.includes(value as EffortLevel)) {
      this.#json(res, 400, { error: "invalid_effort" }); return false;
    }
    return value as EffortLevel;
  }

  #clientMessageId(res: ServerResponse, body: unknown): string | undefined | false {
    const id = (body as Record<string, unknown>).clientMessageId;
    if (id === undefined) return undefined;
    if (typeof id !== "string" || !isUuid(id)) {
      this.#json(res, 400, { error: "invalid_client_message_id" });
      return false;
    }
    return id.toLowerCase();
  }

  #hasMessageRequest(scope: string, id: string): boolean {
    const request = this.#messageRequests.get(`${scope}:${id}`);
    return request !== undefined && request.expiresAt > Date.now();
  }

  #repeatMessage(res: ServerResponse, scope: string, id: string | undefined): boolean {
    const now = Date.now();
    for (const [key, entry] of this.#messageRequests) {
      if (entry.expiresAt <= now) this.#messageRequests.delete(key);
    }
    if (id === undefined) return false;
    const previous = this.#messageRequests.get(`${scope}:${id}`);
    if (!previous) return false;
    this.#json(res, 202, { sessionId: previous.sessionId, runId: previous.runId, clientMessageId: id, replayed: true });
    return true;
  }

  #rememberMessage(scope: string, sessionId: string, runId: string, id: string | undefined): void {
    if (id !== undefined) this.#messageRequests.set(`${scope}:${id}`, {
      sessionId, runId, clientMessageId: id, expiresAt: Date.now() + 10 * 60_000,
    });
  }

  #messageDraft(res: ServerResponse, body: unknown): { text: string; paths: string[] } | undefined {
    const { text, attachments = [] } = body as Record<string, unknown>;
    if (!Array.isArray(attachments) || attachments.length > MAX_NATIVE_ATTACHMENTS ||
      !attachments.every((path: unknown) => typeof path === "string" && path !== "")) {
      this.#json(res, 400, { error: "invalid_attachments" });
      return undefined;
    }
    if ((text !== undefined && typeof text !== "string") ||
      (attachments.length === 0 && (typeof text !== "string" || text.trim() === ""))) {
      this.#json(res, 400, { error: "invalid_text" });
      return undefined;
    }
    return { text: text ?? "", paths: attachments };
  }

  async #messageAttachments(res: ServerResponse, paths: string[], scope: string, id: string | undefined): Promise<NativeMediaInput[] | false> {
    try {
      return await loadNativeAttachments(this.#options.config.uploadsDir, paths);
    } catch (error) {
      if (!this.#repeatMessage(res, scope, id)) this.#respondFileError(res, error);
      return false;
    }
  }

  async #handleCreateSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await this.#readJsonBody(req, res);
    if (body === undefined) return;
    const clientMessageId = this.#clientMessageId(res, body);
    if (clientMessageId === false || this.#repeatMessage(res, "new", clientMessageId)) return;
    const { cwd: cwdValue, model: modelValue, permissionMode: permModeValue } = body as Record<string, unknown>;
    if (typeof cwdValue !== "string" || cwdValue.trim() === "") {
      this.#json(res, 400, { error: "invalid_cwd" });
      return;
    }
    const draft = this.#messageDraft(res, body);
    if (!draft) return;
    const cwd = cwdValue.trim();
    if (!await this.#validateKnownCwd(res, cwd)) return;
    const model = await this.#validateModel(res, modelValue);
    if (model === false) return;
    const subagentModel = await this.#validateSubagentModel(res, (body as Record<string, unknown>).subagentModel);
    if (subagentModel === false) return;
    const permissionMode = this.#validatePermissionMode(res, permModeValue);
    if (permissionMode === false) return;

    const effort = this.#validateEffort(res, (body as Record<string, unknown>).effort);
    if (effort === false) return;
    const attachments = await this.#messageAttachments(res, draft.paths, "new", clientMessageId);
    if (attachments === false) return;
    const agents = await this.#prepareSubagentRoleModels(res, cwd, (body as Record<string, unknown>).subagentRoleModels, subagentModel);
    if (agents === false) return;
    if (this.#rejectClosing(res) || this.#repeatMessage(res, "new", clientMessageId)) return;

    const sessionId = randomUUID();
    let handle: TurnHandle;
    try {
      handle = this.#options.runner.startTurn({
        sessionId,
        cwd,
        text: draft.text,
        ...(attachments.length === 0 ? {} : { attachments }),
        newSession: true,
        ...(clientMessageId === undefined ? {} : { clientMessageId }),
        ...(model === undefined ? {} : { model }),
        ...(subagentModel === undefined ? {} : { subagentModel }),
        ...(agents === undefined ? {} : { agents }),
        ...(effort === undefined ? {} : { effort }),
        ...(permissionMode === undefined ? {} : { permissionMode }),
      });
    } catch (error) {
      if (error instanceof NotIdleError) {
        this.#json(res, 409, { error: "not_idle", status: this.#options.tracker.getStatus(sessionId) });
        return;
      }
      if (error instanceof TypeError) {
        this.#json(res, 400, { error: "invalid_text" });
        return;
      }
      throw error;
    }
    const deadline = setTimeout(() => this.#forgetNewSession(sessionId),
      this.#options.newSessionWatchTimeoutMs ?? NEW_SESSION_WATCH_TIMEOUT_MS);
    deadline.unref();
    this.#newSessions.set(sessionId, deadline);
    this.#activeRuns.set(handle.runId, handle);
    this.#rememberMessage("new", sessionId, handle.runId, clientMessageId);
    this.#rememberMessage(sessionId, sessionId, handle.runId, clientMessageId);
    void this.#pumpRun(sessionId, draft.text, handle);
    this.#json(res, 202, { sessionId, runId: handle.runId, ...(clientMessageId === undefined ? {} : { clientMessageId }) });
  }

  async #handleTaskStop(req: IncomingMessage, res: ServerResponse, sessionId: string, taskId: string): Promise<void> {
    if (!isUuid(sessionId)) { this.#json(res, 400, { error: "invalid_session_id" }); return; }
    if (!isTaskId(taskId)) { this.#json(res, 400, { error: "invalid_task_id" }); return; }
    const body = await this.#readJsonBody(req, res, true);
    if (body === undefined) return;
    if (Array.isArray(body)) { this.#json(res, 400, { error: "invalid_json" }); return; }
    const { runId } = body as Record<string, unknown>;
    if (runId !== undefined && (typeof runId !== "string" || !isUuid(runId))) {
      this.#json(res, 400, { error: "invalid_run_id" });
      return;
    }
    const { runner, tracker } = this.#options;
    const activeRunId = runner.activeRunId(sessionId);
    if (activeRunId === undefined && !this.#newSessions.has(sessionId) && runner.tasks(sessionId).length === 0 &&
      await this.#p1SessionFile(res, sessionId) === undefined) return;
    try {
      if (activeRunId === undefined && runner.activeRunId(sessionId) !== undefined && runId === undefined) {
        throw new RunRequestError("run_mismatch");
      }
      const task = await runner.stopTask(sessionId, taskId, typeof runId === "string" ? runId.toLowerCase() : undefined);
      this.#json(res, task.status === "running" ? 202 : 200, { sessionId, ...task });
    } catch (error) {
      if (!(error instanceof RunRequestError)) throw error;
      if (error.code === "run_mismatch" || error.code === "no_active_run" || error.code === "run_stopping") {
        this.#json(res, 409, { error: error.code, activeRunId: runner.activeRunId(sessionId) ?? null, status: tracker.getStatus(sessionId) });
      } else if (error.code === "task_not_found" || error.code === "task_stop_unavailable") {
        this.#json(res, error.code === "task_not_found" ? 404 : 503, { error: error.code });
      } else throw error;
    }
  }

  async #handleAbort(req: IncomingMessage, res: ServerResponse, sessionId: string): Promise<void> {
    if (!isUuid(sessionId)) {
      this.#json(res, 400, { error: "invalid_session_id" });
      return;
    }
    const body = await this.#readJsonBody(req, res, true);
    if (body === undefined) return;
    if (this.#rejectClosing(res)) return;
    const { runId: requestedRunId, action } = body as { runId?: unknown; action?: unknown };
    if (action !== undefined && (action !== "release" || requestedRunId !== undefined)) {
      this.#json(res, 400, { error: "invalid_action" });
      return;
    }
    if (requestedRunId !== undefined && (typeof requestedRunId !== "string" || !isUuid(requestedRunId))) {
      this.#json(res, 400, { error: "invalid_run_id" });
      return;
    }
    const activeRunId = this.#options.runner.activeRunId(sessionId);
    if (requestedRunId !== undefined && activeRunId === undefined) {
      this.#json(res, 200, {
        runId: null,
        status: "idle",
        sessionStatus: this.#options.tracker.getStatus(sessionId),
      });
      return;
    }
    if (activeRunId !== undefined && (action === "release" ||
      (requestedRunId !== undefined && requestedRunId !== activeRunId))) {
      this.#json(res, 409, { error: "run_mismatch", activeRunId, status: "daemon-driving" });
      return;
    }
    if (activeRunId === undefined) {
      // 未指定 runId 时保留旧客户端的手动解除占用入口；指定 runId 的幂等停止不得经过这里
      const cliAlive = await this.#options.isCliAlive(sessionId);
      if (this.#rejectClosing(res)) return;
      const currentRunId = this.#options.runner.activeRunId(sessionId);
      if (currentRunId !== undefined) {
        this.#json(res, 409, { error: "run_mismatch", activeRunId: currentRunId, status: "daemon-driving" });
        return;
      }
      if (cliAlive) {
        this.#json(res, 409, { error: "terminal_alive", status: "terminal-driving" });
        return;
      }
      const released = this.#options.tracker.release(sessionId);
      this.#json(res, 200, { runId: null, status: released ? "released" : "idle" });
      return;
    }
    this.#options.runner.abort(activeRunId);
    this.#json(res, 200, { runId: activeRunId, status: "aborted" });
  }

  async #handleGetMessages(res: ServerResponse, url: URL, sessionId: string): Promise<void> {
    let file: string;
    try {
      file = await resolveSessionFile(this.#options.config.projectsDir, sessionId);
    } catch (error) {
      if (isEnoent(error)) {
        this.#json(res, 404, { error: "session_not_found" });
        return;
      }
      throw error;
    }
    const limit = clampInt(url.searchParams.get("limit"), MESSAGES_LIMIT_DEFAULT, 1, MESSAGES_LIMIT_MAX);
    const beforeSeqRaw = url.searchParams.get("beforeSeq");
    const beforeSeq = beforeSeqRaw === null || beforeSeqRaw === "" ? undefined : Number(beforeSeqRaw);
    if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1)) {
      this.#json(res, 400, { error: "invalid_before_seq" });
      return;
    }
    try {
      const page = beforeSeq === undefined ? await readTail(file, limit) : await readBefore(file, beforeSeq, limit);
      this.#json(res, 200, { messages: page.messages, firstSeq: page.firstSeq, hasMore: page.hasMore });
    } catch (error) {
      if (isEnoent(error)) {
        this.#json(res, 404, { error: "session_not_found" });
        return;
      }
      throw error;
    }
  }

  async #handleSubagentList(res: ServerResponse, sessionId: string): Promise<void> {
    const sessionFile = await this.#p1SessionFile(res, sessionId);
    if (sessionFile === undefined) return;
    const directory = await resolveSubagentDirectory(sessionFile);
    const subagents = [];
    if (directory !== undefined) {
      for (const entry of await listSubagentFiles(directory)) {
        const handle = await openSubagentFile(directory, entry.agentId);
        if (!handle) continue;
        try {
          subagents.push({ ...entry, ...await readSubagentSummary(handle) });
        } finally {
          await handle.close();
        }
        if (subagents.length === SUBAGENTS_LIMIT) break;
      }
    }
    this.#json(res, 200, { sessionId, subagents });
  }

  async #handleSubagentMessages(res: ServerResponse, url: URL, sessionId: string, rawAgentId: string): Promise<void> {
    let agentId = normalizeSubagentId(rawAgentId);
    if (agentId === undefined) { this.#json(res, 400, { error: "invalid_agent_id" }); return; }
    const beforeRaw = url.searchParams.get("before");
    const before = beforeRaw === null || beforeRaw === "" ? undefined : Number(beforeRaw);
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
      this.#json(res, 400, { error: "invalid_before_seq" });
      return;
    }
    const sessionFile = await this.#p1SessionFile(res, sessionId);
    if (sessionFile === undefined) return;
    const directory = await resolveSubagentDirectory(sessionFile);
    let handle = directory === undefined ? undefined : await openSubagentFile(directory, agentId);
    const toolUseId = url.searchParams.get("toolUseId");
    if (directory !== undefined && handle === undefined && toolUseId) {
      const parent = await openTranscriptFile(sessionFile);
      if (parent) {
        let resolvedId: string | undefined;
        try {
          resolvedId = await findSubagentIdByToolUse(parent, toolUseId);
        } finally {
          await parent.close();
        }
        if (resolvedId !== undefined && resolvedId !== agentId) {
          agentId = resolvedId;
          handle = await openSubagentFile(directory, agentId);
        }
      }
    }
    if (!handle) { this.#json(res, 404, { error: "subagent_not_found" }); return; }
    const limit = clampInt(url.searchParams.get("limit"), MESSAGES_LIMIT_DEFAULT, 1, MESSAGES_LIMIT_MAX);
    try {
      this.#json(res, 200, { sessionId, agentId, ...await readSubagentMessages(handle, before, limit) });
    } finally {
      await handle.close();
    }
  }

  async #handleGetMessageMedia(res: ServerResponse, url: URL, match: RegExpExecArray): Promise<void> {
    const sessionId = decodePathSegment(match[1]);
    if (!isSafeSessionId(sessionId)) { this.#json(res, 400, { error: "invalid_session_id" }); return; }
    const seq = parseMediaIndex(decodePathSegment(match[2]), 1);
    const blockIndex = parseMediaIndex(decodePathSegment(match[3]), 0);
    const parts = url.searchParams.getAll("part");
    const partIndex = parts[0] === undefined ? undefined : parseMediaIndex(parts[0], 0);
    if (seq === undefined || blockIndex === undefined || parts.length > 1 || (parts.length === 1 && partIndex === undefined)) {
      this.#json(res, 400, { error: "invalid_media_index" });
      return;
    }
    const file = await this.#p1SessionFile(res, sessionId);
    if (file === undefined) return;
    try {
      const media = await readTranscriptMedia(file, seq, blockIndex, partIndex);
      switch (media.status) {
        case "missing": this.#json(res, 404, { error: "media_not_found" }); return;
        case "unsupported": this.#json(res, 415, { error: "unsupported_media_type" }); return;
        case "too_large": this.#json(res, 413, { error: "payload_too_large" }); return;
        case "available":
          res.writeHead(200, {
            "Content-Type": media.mediaType,
            "Content-Length": media.bytes.length,
            "Content-Disposition": "attachment",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
          });
          res.end(media.bytes);
      }
    } catch (error) {
      if (isEnoent(error)) { this.#json(res, 404, { error: "session_not_found" }); return; }
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM" && code !== "ELOOP" && code !== "ENOTDIR") throw error;
      this.#json(res, 404, { error: "media_not_found" });
    }
  }

  async #handlePostMessage(req: IncomingMessage, res: ServerResponse, sessionId: string): Promise<void> {
    const body = await this.#readJsonBody(req, res);
    if (body === undefined) return;
    const clientMessageId = this.#clientMessageId(res, body);
    if (clientMessageId === false || this.#repeatMessage(res, sessionId, clientMessageId)) return;
    const draft = this.#messageDraft(res, body);
    if (!draft) return;
    const { text } = draft;
    const model = await this.#validateModel(res, (body as { model?: unknown }).model);
    if (model === false) return;
    const subagentModel = await this.#validateSubagentModel(res, (body as Record<string, unknown>).subagentModel);
    if (subagentModel === false) return;
    const permissionMode = this.#validatePermissionMode(res, (body as { permissionMode?: unknown }).permissionMode);
    if (permissionMode === false) return;
    let file: string;
    try {
      file = await resolveSessionFile(this.#options.config.projectsDir, sessionId);
    } catch (error) {
      if (isEnoent(error)) {
        this.#json(res, 404, { error: "session_not_found" });
        return;
      }
      throw error;
    }
    const cwd = (await readSessionCwd(file)) || homedir();
    const effort = this.#validateEffort(res, (body as Record<string, unknown>).effort);
    if (effort === false) return;
    const attachments = await this.#messageAttachments(res, draft.paths, sessionId, clientMessageId);
    if (attachments === false) return;
    const agents = await this.#prepareSubagentRoleModels(res, cwd, (body as Record<string, unknown>).subagentRoleModels, subagentModel);
    if (agents === false) return;
    const cliAlive = await this.#options.isCliAlive(sessionId);
    if (this.#rejectClosing(res) || this.#repeatMessage(res, sessionId, clientMessageId) ||
      this.#rejectSessionWrite(res, sessionId, cliAlive)) return;
    if (clientMessageId !== undefined && (this.#options.runner.steerReceipt(sessionId, clientMessageId) ||
      this.#options.runner.compactReceipt(sessionId, clientMessageId))) {
      this.#json(res, 409, { error: "message_id_conflict" });
      return;
    }
    let handle: TurnHandle;
    try {
      handle = this.#options.runner.startTurn({
        sessionId,
        cwd,
        text,
        ...(attachments.length === 0 ? {} : { attachments }),
        ...(clientMessageId === undefined ? {} : { clientMessageId }),
        ...(model === undefined ? {} : { model }),
        ...(subagentModel === undefined ? {} : { subagentModel }),
        ...(agents === undefined ? {} : { agents }),
        ...(effort === undefined ? {} : { effort }),
        ...(permissionMode === undefined ? {} : { permissionMode }),
      });
    } catch (error) {
      if (error instanceof NotIdleError) {
        this.#respondNotIdle(res, sessionId);
        return;
      }
      if (error instanceof TypeError) {
        this.#json(res, 400, { error: "invalid_text" });
        return;
      }
      throw error;
    }
    this.#activeRuns.set(handle.runId, handle);
    this.#rememberMessage(sessionId, sessionId, handle.runId, clientMessageId);
    void this.#pumpRun(sessionId, text, handle);
    this.#json(res, 202, { runId: handle.runId, ...(clientMessageId === undefined ? {} : { clientMessageId }) });
  }

  /** 消费 run 事件流：run 帧 → 订阅者；终态 → notifier。message 帧走 watcher，不在此转发。 */
  async #pumpRun(sessionId: string, text: string, handle: TurnHandle, notify = true): Promise<void> {
    try {
      for await (const event of handle.events) {
        const currentRunId = this.#options.runner.activeRunId(sessionId);
        if (event.type === "steer" || event.type === "compaction") {
          this.#broadcastToSubscribers(sessionId, { type: event.type, sessionId, ...event.receipt });
          continue;
        }
        if (event.type === "usage" || event.type === "quota" || event.type === "commands") {
          const type = event.type === "usage" ? "run-usage" : event.type === "quota" ? "subscription-quota" : "commands";
          this.#broadcastToSubscribers(sessionId, { ...event, type });
          continue;
        }
        if (event.type === "task") {
          this.#broadcastToSubscribers(sessionId, { type: "task", sessionId, ...event.task });
          continue;
        }
        if (currentRunId !== undefined && currentRunId !== event.runId) continue;
        if (event.type === "stream_reset") {
          this.#streams.end(sessionId);
          continue;
        }
        if (event.type === "worker") {
          const worker = event.event;
          const diagnostic = this.#diagnosticFrame(sessionId, event.runId, worker);
          if (diagnostic) this.#broadcastToSubscribers(sessionId, diagnostic);
          if (this.#newSessions.has(sessionId) && worker.type === "session") {
            void this.#activateNewSessionWatch(sessionId);
          } else if (worker.type === "assistant_stream_start") {
            this.#streams.start(sessionId, worker.apiMessageId);
          } else if (worker.type === "assistant_delta") {
            this.#streams.delta(sessionId, worker.index ?? 0, worker.text);
          } else if (worker.type === "assistant_block_stop") {
            this.#streams.stop(sessionId, worker.index);
          }
          continue;
        }
        if (event.state !== "started") this.#streams.end(sessionId);
        const frame: Record<string, unknown> = {
          type: "run",
          sessionId,
          runId: event.runId,
          state: event.state,
        };
        if (event.error !== undefined) frame.error = event.error;
        if (event.permissionMode !== undefined) frame.permissionMode = event.permissionMode;
        this.#broadcastToSubscribers(sessionId, frame);
        if (event.state !== "started") {
          this.#publishLiveActivity({
            sessionId, startedAt: handle.startedAt, endedAt: Date.now(), state: event.state,
            detail: event.state === "done" ? "" : event.error === "aborted" ? "aborted" : "ended",
          });
        }
        if (!notify) continue;
        if (event.state === "done") {
          void this.#options.notifier("Claude 已完成", snippet(text), {
            url: sessionLink(sessionId), group: "run", kind: "run_done", sessionId,
          });
        } else if (event.state === "error") {
          void this.#options.notifier("Claude 运行出错", `${event.error ?? "unknown"} · ${snippet(text)}`, {
            url: sessionLink(sessionId), group: "run", kind: "run_error", sessionId,
          });
        }
      }
    } catch (error) {
      console.error(`run event pump failed (session ${sessionId}):`, error);
    } finally {
      this.#activeRuns.delete(handle.runId);
      if (!this.#options.runner.activeRunId(sessionId)) this.#streams.end(sessionId);
      if (this.#newSessions.has(sessionId)) void this.#activateNewSessionWatch(sessionId);
    }
  }

  async #serveSessionImage(res: ServerResponse, url: URL, sessionId: string): Promise<void> {
    let sessionFile: string;
    try {
      sessionFile = await resolveSessionFile(this.#options.config.projectsDir, sessionId);
    } catch (error) {
      if (!isEnoent(error)) throw error;
      this.#json(res, 404, { error: "session_not_found" });
      return;
    }
    const requested = url.searchParams.get("path");
    if (!requested || requested.includes("\0")) {
      this.#json(res, 400, { error: "invalid_path" });
      return;
    }
    let target = requested;
    if (target.startsWith("file:")) {
      try { target = fileURLToPath(target); }
      catch {
        this.#json(res, 400, { error: "invalid_path" });
        return;
      }
    } else if (target.startsWith("~/")) {
      target = join(homedir(), target.slice(2));
    } else if (!isAbsolute(target)) {
      target = resolve((await readSessionCwd(sessionFile)) || homedir(), target);
    }
    try {
      const file = await openRequestedFile("", target, IMAGE_FILE_LIMIT_BYTES);
      try {
        const type = imageType(file.path, LEGACY_IMAGE_TYPES);
        if (type === undefined) { this.#json(res, 415, { error: "unsupported_image" }); return; }
        await this.#sendOpenFile(res, file, 0, file.stats.size - 1, 200, {
          "Content-Type": type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
        });
      } finally {
        await file.handle.close();
      }
    } catch (error) {
      this.#respondFileError(res, error, "not_found");
    }
  }

  /** 上传附件：raw body + ?filename=，按 sessionId 分目录落盘，返回 Mac 上的绝对路径。 */
  async #handleUpload(req: IncomingMessage, res: ServerResponse, url: URL, sessionId: string): Promise<void> {
    try {
      await resolveSessionFile(this.#options.config.projectsDir, sessionId);
    } catch (error) {
      if (isEnoent(error)) {
        this.#json(res, 404, { error: "session_not_found" });
        return;
      }
      throw error;
    }
    await this.#saveUpload(req, res, url, sessionId);
  }

  /** 附件落盘公共逻辑：raw body + ?filename=，存入 uploadsDir/<subdir>/，返回绝对路径。 */
  async #saveUpload(req: IncomingMessage, res: ServerResponse, url: URL, subdir: string): Promise<void> {
    // 文件名只取 basename 并过滤路径分隔符/控制字符，防目录穿越
    const rawName = url.searchParams.get("filename") ?? "";
    const safeName = (basename(rawName).replace(/[\/\\]/g, "_").replace(/[^\P{C}]/gu, "").trim() || "file");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > UPLOAD_LIMIT_BYTES) {
        this.#json(res, 413, { error: "payload_too_large" });
        return;
      }
      chunks.push(chunk as Buffer);
    }
    if (size === 0) {
      this.#json(res, 400, { error: "empty_file" });
      return;
    }
    if (this.#rejectClosing(res)) return;
    const root = resolve(this.#options.config.uploadsDir);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const canonicalRoot = await realpath(root);
    const dir = join(canonicalRoot, subdir);
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) {
      this.#json(res, 403, { error: "invalid_upload_directory" });
      return;
    }
    if (this.#rejectClosing(res)) return;
    const file = join(dir, `${Date.now()}-${randomUUID()}-${safeName}`);
    await writeFile(file, Buffer.concat(chunks), { flag: "wx", mode: 0o600 });
    this.#json(res, 200, { path: join(root, subdir, basename(file)), name: safeName, sizeBytes: size });
  }

  async #handleSessionFile(req: IncomingMessage, res: ServerResponse, url: URL, sessionId: string, wantContent: boolean): Promise<void> {
    let sessionFile: string;
    try {
      sessionFile = await resolveSessionFile(this.#options.config.projectsDir, sessionId);
    } catch (error) {
      if (!isEnoent(error)) throw error;
      this.#json(res, 404, { error: "session_not_found" });
      return;
    }
    try {
      const file = await openRequestedFile(await readSessionCwd(sessionFile), url.searchParams.get("path"), SESSION_FILE_LIMIT_BYTES);
      try {
        if (wantContent) await this.#streamSessionFile(req, res, file);
        else this.#json(res, 200, fileMeta(file));
      } finally {
        await file.handle.close();
      }
    } catch (error) {
      this.#respondFileError(res, error);
    }
  }

  async #streamSessionFile(req: IncomingMessage, res: ServerResponse, file: SessionFile & { handle: FileHandle }): Promise<void> {
    const size = file.stats.size;
    const range = parseRange(req.headers.range, size);
    if (range === "unsatisfiable") {
      res.setHeader("Content-Range", `bytes */${size}`);
      this.#json(res, 416, { error: "range_not_satisfiable" });
      return;
    }
    await this.#sendOpenFile(res, file, range?.start ?? 0, range?.end ?? size - 1, range === null ? 200 : 206, {
      "Content-Type": fileTypeOf(file.path).mime,
      "Content-Disposition": "attachment",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "Accept-Ranges": "bytes",
      ...(range === null ? {} : { "Content-Range": `bytes ${range.start}-${range.end}/${size}` }),
    });
  }

  async #sendOpenFile(res: ServerResponse, file: SessionFile & { handle: FileHandle }, start: number,
    end: number, status: number, headers: Record<string, string>): Promise<void> {
    const length = end - start + 1;
    res.writeHead(status, { ...headers, "Content-Length": length });
    if (length === 0) { res.end(); return; }
    const stream = file.handle.createReadStream({ start, end, autoClose: false });
    try {
      await pipeline(stream, async function* (source) {
        yield* source;
        if (stream.bytesRead !== length) throw new Error("file truncated during download");
      }, res);
    } catch {
      // pipeline 销毁已开始响应的连接，客户端不会收到一份看似完整的文件。
    }
  }

  #respondFileError(res: ServerResponse, error: unknown, notFound = "file_not_found"): void {
    if (isEnoent(error)) { this.#json(res, 404, { error: notFound }); return; }
    if (!(error instanceof FileAccessError)) throw error;
    this.#json(res, error.status, { error: error.code === "file_not_found" ? notFound : error.code });
  }

  /** 回读已上传的图片，供手机在消息里显示。只认 uploadsDir/<subdir>/<name> 两级，且只给图片。 */
  async #serveUpload(res: ServerResponse, subdir: string, name: string): Promise<void> {
    const type = imageType(name, IMAGE_TYPES);
    if (!isSafeSessionId(subdir) || !name || /[\/\\\p{Cc}]/u.test(name) || type === undefined) {
      this.#json(res, 404, { error: "not_found" });
      return;
    }
    try {
      const root = await realpath(this.#options.config.uploadsDir);
      const file = await openRequestedFile(root, join(subdir, name), IMAGE_FILE_LIMIT_BYTES, true);
      try {
        await this.#sendOpenFile(res, file, 0, file.stats.size - 1, 200, {
          "Content-Type": type, "Cache-Control": "private, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
        });
      } finally {
        await file.handle.close();
      }
    } catch (error) {
      this.#respondFileError(res, error, "not_found");
    }
  }

  async #handlePushDevices(req: IncomingMessage, res: ServerResponse, url: URL, pushDevices: PushDevices): Promise<void> {
    if (req.method === "DELETE") {
      const deviceId = url.searchParams.get("deviceId");
      if (!isPushDeviceId(deviceId)) {
        this.#json(res, 400, { error: "invalid_device" });
        return;
      }
      req.resume();
      await pushDevices.remove(deviceId);
      this.#options.liveActivityPush?.remove(deviceId);
      this.#json(res, 200, { ok: true });
      return;
    }
    const body = await this.#readJsonBody(req, res, false, PUSH_DEVICE_BODY_LIMIT_BYTES);
    if (body === undefined || res.destroyed || req.aborted || this.#rejectClosing(res)) return;
    const registration = parseDeviceRegistration(body);
    if (!registration) {
      this.#json(res, 400, { error: "invalid_device" });
      return;
    }
    const { device, credential } = registration;
    if (credential === undefined) {
      this.#json(res, 200, { hostKey: pushDevices.hostKey, registered: pushDevices.matches(device) });
      return;
    }
    const outcome = await pushDevices.upsert(device, credential);
    if (outcome === "ok") {
      this.#json(res, 200, { ok: true });
      this.#catchUpLiveActivity(device.deviceId);
    } else if (outcome === "full") this.#json(res, 409, { error: "device_limit" });
    else this.#json(res, 400, { error: "invalid_credential" });
  }

  async #handleLiveActivity(req: IncomingMessage, res: ServerResponse, url: URL, push: LiveActivityPush): Promise<void> {
    if (req.method === "DELETE") {
      const deviceId = url.searchParams.get("deviceId");
      const activityId = url.searchParams.get("activityId") ?? undefined;
      if (!isPushDeviceId(deviceId) || (activityId !== undefined && !isLiveActivityId(activityId))) {
        this.#json(res, 400, { error: "invalid_live_activity" });
        return;
      }
      req.resume();
      push.remove(deviceId, activityId);
      this.#json(res, 200, { ok: true });
      return;
    }
    const body = await this.#readJsonBody(req, res, false, PUSH_DEVICE_BODY_LIMIT_BYTES, "invalid_live_activity");
    if (body === undefined || res.destroyed || req.aborted || this.#rejectClosing(res)) return;
    const registration = parseLiveActivityRegistration(body);
    if (!registration) {
      this.#json(res, 400, { error: "invalid_live_activity" });
    } else if (!push.register(registration)) {
      this.#json(res, 409, { error: "activity_limit" });
    } else {
      this.#json(res, 200, { ok: true, registered: true });
      this.#catchUpLiveActivity(registration.deviceId);
    }
  }

  async #handleDecision(req: IncomingMessage, res: ServerResponse, interactionId: string): Promise<void> {
    const cancelOnDisconnect = (): void => this.#options.approvals.cancelPending(interactionId);
    res.once("close", cancelOnDisconnect);
    try {
      const body = await this.#readJsonBody(req, res);
      if (res.destroyed || req.aborted) {
        cancelOnDisconnect();
        return;
      }
      if (body === undefined || this.#rejectClosing(res)) return;
      const outcome = this.#options.approvals.decide(interactionId, body);
      switch (outcome.status) {
        case "allowed":
        case "denied":
        case "answered":
          this.#json(res, 200, { status: outcome.status, ...("action" in outcome ? { action: outcome.action } : {}) });
          return;
        case "not_found":
          this.#json(res, 404, { error: "not_found" });
          return;
        case "already_resolved":
          this.#json(res, 409, { error: "already_resolved" });
          return;
        case "invalid":
          this.#json(res, 400, { error: "invalid", message: outcome.message });
          return;
      }
    } catch (error) {
      cancelOnDisconnect();
      if (!res.destroyed && !req.aborted) throw error;
    } finally {
      res.off("close", cancelOnDisconnect);
    }
  }

  async #readJsonBody(req: IncomingMessage, res: ServerResponse, allowEmpty = false, maxBytes = BODY_LIMIT_BYTES,
    invalidJson = "invalid_json"): Promise<unknown | undefined> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > maxBytes) {
        this.#json(res, 413, { error: "payload_too_large" });
        return undefined;
      }
      chunks.push(chunk as Buffer);
    }
    if (chunks.length === 0) {
      if (allowEmpty) return {};
      this.#json(res, 400, { error: invalidJson });
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (typeof parsed !== "object" || parsed === null) {
        this.#json(res, 400, { error: invalidJson });
        return undefined;
      }
      return parsed;
    } catch {
      this.#json(res, 400, { error: invalidJson });
      return undefined;
    }
  }

  #respondNotIdle(res: ServerResponse, sessionId: string): void {
    const status = this.#options.tracker.getStatus(sessionId);
    this.#json(res, 409, { error: "not_idle", status: status === "idle" ? "daemon-driving" : status });
  }

  #rejectClosing(res: ServerResponse): boolean {
    if (!this.#closed) return false;
    this.#json(res, 503, { error: "server_closing" });
    return true;
  }

  #json(res: ServerResponse, code: number, body: unknown): void {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }


  // -- WebSocket --------------------------------------------------------------

  #handleUpgrade(req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void {
    const url = new URL(req.url ?? "/", "http://local");
    if (this.#closed) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (ADMIN_PATHS.has(url.pathname)) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (url.pathname !== "/ws" || !this.#tokenOk(url.searchParams.get("token") ?? undefined)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n\r\n{"error":"unauthorized"}');
      socket.destroy();
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      this.#onConnection(ws);
    });
  }

  #onConnection(ws: WebSocket): void {
    const state: ClientState = { subs: new Set(), subscribing: new Map(), alive: true };
    this.#clients.set(ws, state);
    ws.on("pong", () => {
      state.alive = true;
    });
    ws.on("message", (data, isBinary) => {
      void this.#onClientFrame(ws, state, data, isBinary).catch(() => {
        ws.terminate();
        this.#removeClient(ws);
      });
    });
    ws.on("close", () => this.#removeClient(ws));
    ws.on("error", () => ws.terminate());
  }

  #removeClient(ws: WebSocket): void {
    const state = this.#clients.get(ws);
    if (!state) return;
    this.#clients.delete(ws);
    delete state.e2ee;
    state.subscribing.clear();
    const canReceiveApprovals = this.#options.config.e2eePrivateKeyB64 === undefined
      ? this.#clients.size > 0 : Array.from(this.#clients.values()).some((client) => client.e2ee !== undefined);
    if (!canReceiveApprovals) this.#options.approvals.cancelPending();
    for (const sessionId of state.subs) {
      this.#options.approvals.cancelElicitations(sessionId);
      this.#releaseWatch(sessionId);
    }
    state.subs.clear();
  }

  #rejectE2eeFrame(ws: WebSocket): void {
    ws.close(1008, "e2ee protocol error");
    this.#removeClient(ws);
  }

  async #onClientFrame(ws: WebSocket, state: ClientState, data: RawData, isBinary: boolean): Promise<void> {
    if (this.#closed || ws.readyState !== WebSocket.OPEN) return;
    const privateKeyB64 = this.#options.config.e2eePrivateKeyB64;
    const needsHandshake = privateKeyB64 !== undefined && state.e2ee === undefined;
    let raw: string;
    if (state.e2ee) {
      const plaintext = isBinary && Buffer.isBuffer(data) ? state.e2ee.openFrame(data, "binary") : null;
      if (plaintext === null) {
        this.#rejectE2eeFrame(ws);
        return;
      }
      raw = plaintext.toString("utf8");
    } else {
      if (needsHandshake && isBinary) {
        this.#rejectE2eeFrame(ws);
        return;
      }
      raw = data.toString();
    }

    let frame: unknown;
    try {
      frame = JSON.parse(raw);
    } catch {
      if (needsHandshake) this.#rejectE2eeFrame(ws);
      return;
    }
    if (needsHandshake) {
      const accepted = E2eeServerSession.acceptHello(frame, { privateKeyB64 });
      if (accepted === null) {
        this.#rejectE2eeFrame(ws);
        return;
      }
      // ready 是握手的最后一条明文帧。后续发送按同一 WS 的顺序排队。
      if (this.#writeClientFrame(ws, JSON.stringify(accepted.ready))) {
        state.e2ee = accepted.session;
      }
      return;
    }

    if (typeof frame !== "object" || frame === null) return;
    const { type, sessionId } = frame as { type?: unknown; sessionId?: unknown };
    if (type === "cr_e2ee_hello") {
      if (state.e2ee) this.#rejectE2eeFrame(ws);
      else this.#sendToClient(ws, state, JSON.stringify({ type: "cr_e2ee_not_supported" }));
      return;
    }

    // 应用层心跳：RN 的 WebSocket 看不到协议层 ping，客户端靠 pong 判断半开连接
    if (type === "ping") {
      this.#sendToClient(ws, state, JSON.stringify({ type: "pong" }));
      return;
    }
    if (typeof sessionId !== "string" || !isSafeSessionId(sessionId)) return;

    if (type === "subscribe") {
      if (state.subs.has(sessionId) || state.subscribing.has(sessionId)) return;
      if (sessionId !== "*") {
        const attempt = Symbol(sessionId);
        state.subscribing.set(sessionId, attempt);
        const isCurrent = (): boolean => !this.#closed && state.subscribing.get(sessionId) === attempt && ws.readyState === WebSocket.OPEN;
        try {
          await this.#options.watcher.watch(sessionId);
          this.#confirmNewSessionWatch(sessionId);
          if (!isCurrent()) { this.#releaseWatch(sessionId); return; }
          state.subs.add(sessionId);
        } catch (error) {
          if (!isCurrent()) return;
          if (isEnoent(error) && (this.#newSessions.has(sessionId) || this.#options.runner.activeRunId(sessionId) !== undefined ||
            this.#options.runner.tasks(sessionId).length > 0)) {
            state.subs.add(sessionId);
            this.#sendSessionState(ws, sessionId);
            if (this.#newSessions.has(sessionId)) void this.#activateNewSessionWatch(sessionId);
            return;
          }
          if (isEnoent(error)) return; // 未知会话：静默忽略（HTTP 侧已 404）
          console.warn(`watch(${sessionId}) failed:`, error);
          return;
        } finally {
          if (state.subscribing.get(sessionId) === attempt) state.subscribing.delete(sessionId);
          if (!state.subs.has(sessionId)) this.#releaseWatch(sessionId);
        }
      }
      state.subs.add(sessionId);
      if (sessionId !== "*") this.#sendSessionState(ws, sessionId);
      // 中途打开 / 断线重连：补发正在流式输出的草稿
      for (const f of this.#streams.snapshot(sessionId)) this.#sendToClient(ws, state, JSON.stringify(f));
      return;
    }
    if (type === "unsubscribe") {
      state.subscribing.delete(sessionId);
      if (state.subs.delete(sessionId) && sessionId !== "*") {
        this.#options.approvals.cancelElicitations(sessionId);
        this.#releaseWatch(sessionId);
      }
    }
  }

  #diagnosticFrame(sessionId: string, runId: string, event: WorkerEvent): Record<string, unknown> | undefined {
    if (event.type === "permission_mode") return {
      type: "permission-mode", sessionId, runId, requestedMode: event.requestedMode,
      effectiveMode: event.effectiveMode, source: "sdk",
    };
    if (event.type === "permission_denied" || event.type === "notice") {
      const { type, ...details } = event;
      return { ...details, type: type === "permission_denied" ? "permission-denied" : "agent-notice", sessionId, runId };
    }
    if (event.type === "command_output" || event.type === "command_lifecycle" ||
      event.type === "compact_status" || event.type === "compact_boundary") {
      const { type, ...details } = event;
      return { ...details, type: type.replaceAll("_", "-"), sessionId, runId };
    }
    return undefined;
  }

  #sessionState(sessionId: string) {
    const { runner, tracker } = this.#options;
    return {
      type: "session-state",
      sessionId,
      status: tracker.getStatus(sessionId),
      activeRunId: runner.activeRunId(sessionId) ?? null,
      ...runner.activeState(sessionId),
      ...runner.p1State(sessionId),
      tasks: runner.tasks(sessionId),
    };
  }

  /** 向单个客户端发送 JSON 帧；若 E2EE 已就绪则加密后以二进制发送。 */
  #sendToClient(ws: WebSocket, state: ClientState, json: string, onError?: () => void): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (!state.e2ee) {
      if (this.#options.config.e2eePrivateKeyB64 !== undefined) return false;
      return this.#writeClientFrame(ws, json, onError);
    }
    let frame: Uint8Array;
    try {
      frame = state.e2ee.sealFrame(Buffer.from(json, "utf8"), "binary");
    } catch {
      this.#rejectE2eeFrame(ws);
      onError?.();
      return false;
    }
    return this.#writeClientFrame(ws, frame, onError);
  }

  #writeClientFrame(ws: WebSocket, frame: string | Uint8Array, onError?: () => void): boolean {
    const fail = (): void => {
      ws.terminate();
      this.#removeClient(ws);
      onError?.();
    };
    try {
      ws.send(frame, { binary: typeof frame !== "string" }, (error) => { if (error) fail(); });
      return ws.readyState === WebSocket.OPEN;
    } catch {
      fail();
      return false;
    }
  }

  #sendSessionState(ws: WebSocket, sessionId: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const state = this.#clients.get(ws);
    if (!state) return;
    this.#sendToClient(ws, state, JSON.stringify(this.#sessionState(sessionId)));
    const { runner } = this.#options;
    for (const event of [...runner.activeDiagnostics(sessionId), ...runner.activeCommandReplay(sessionId)]) {
      if (event.type !== "worker") continue;
      const frame = this.#diagnosticFrame(sessionId, event.runId, event.event);
      if (frame) this.#sendToClient(ws, state, JSON.stringify(frame));
    }
  }

  #confirmNewSessionWatch(sessionId: string): void {
    if (!this.#newSessions.has(sessionId)) return;
    this.#forgetNewSession(sessionId);
    this.#broadcastToSubscribers(sessionId, { type: "resync", sessionId });
  }

  #forgetNewSession(sessionId: string): void {
    const deadline = this.#newSessions.get(sessionId);
    if (deadline !== undefined) clearTimeout(deadline);
    this.#newSessions.delete(sessionId);
    this.#clearWatchRetry(sessionId);
  }

  async #activateNewSessionWatch(sessionId: string): Promise<void> {
    if (this.#closed || !this.#hasWatchInterest(sessionId) || this.#watchActivations.has(sessionId)) return;
    this.#watchActivations.add(sessionId);
    try {
      await this.#options.watcher.watch(sessionId);
      if (!this.#closed) this.#confirmNewSessionWatch(sessionId);
      this.#releaseWatch(sessionId);
    } catch (error) {
      if (isEnoent(error)) this.#scheduleNewSessionWatchRetry(sessionId);
      else if (!this.#closed) console.warn(`watch(${sessionId}) failed:`, error);
    } finally {
      this.#watchActivations.delete(sessionId);
    }
  }

  #scheduleNewSessionWatchRetry(sessionId: string): void {
    if (this.#closed || !this.#newSessions.has(sessionId) ||
      this.#watchRetryTimers.has(sessionId) || !this.#hasWatchInterest(sessionId)) return;
    const timer = setTimeout(() => {
      this.#watchRetryTimers.delete(sessionId);
      void this.#activateNewSessionWatch(sessionId);
    }, 100);
    timer.unref();
    this.#watchRetryTimers.set(sessionId, timer);
  }

  #hasWatchInterest(sessionId: string): boolean {
    if (this.#closed) return false;
    for (const state of this.#clients.values()) {
      if (state.subs.has(sessionId) || state.subscribing.has(sessionId)) return true;
    }
    return false;
  }

  #clearWatchRetry(sessionId: string): void {
    const retry = this.#watchRetryTimers.get(sessionId);
    if (retry !== undefined) clearTimeout(retry);
    this.#watchRetryTimers.delete(sessionId);
  }

  #releaseWatch(sessionId: string): void {
    if (this.#hasWatchInterest(sessionId)) return;
    this.#options.watcher.unwatch(sessionId);
    this.#clearWatchRetry(sessionId);
  }

  #pingClients(): void {
    for (const [ws, state] of this.#clients) {
      if (!state.alive) {
        ws.terminate();
        continue;
      }
      state.alive = false;
      ws.ping();
    }
  }

  // -- 事件接线与广播 ---------------------------------------------------------

  #wireEvents(): void {
    const { watcher, tracker } = this.#options;
    watcher.on("message", (event) => {
      this.#broadcastToSubscribers(event.sessionId, {
        type: "message",
        sessionId: event.sessionId,
        message: event.message,
      });
    });
    watcher.on("resync", (event) => {
      this.#broadcastToSubscribers(event.sessionId, { type: "resync", sessionId: event.sessionId });
    });
    watcher.on("write", (event) => {
      tracker.noteWrite(event.sessionId, event.at);
    });
    watcher.on("error", (event) => {
      console.warn(`watcher error (session ${event.sessionId}):`, event.error);
    });
    tracker.on("change", (event) => {
      this.#broadcast(
        { type: "status", sessionId: event.sessionId, status: event.status },
        (subs) => subs.has(event.sessionId) || subs.has("*"),
      );
    });
  }

  #broadcastToSubscribers(sessionId: string, frame: unknown): void {
    this.#broadcast(frame, (subs) => subs.has(sessionId));
  }

  #broadcastAll(frame: unknown): void {
    this.#broadcast(frame, () => true);
  }

  #broadcast(frame: unknown, match: (subs: Set<string>) => boolean): void {
    const json = JSON.stringify(frame);
    for (const [ws, state] of this.#clients) {
      if (match(state.subs)) this.#sendToClient(ws, state, json);
    }
  }
}

function parseSideChatHistory(value: unknown): SideChatExchange[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SIDE_HISTORY_EXCHANGES) return undefined;
  const history: SideChatExchange[] = [];
  let bytes = 0;
  for (const exchange of value as unknown[]) {
    if (typeof exchange !== "object" || exchange === null || Array.isArray(exchange)) return undefined;
    const { question, answer } = exchange as Record<string, unknown>;
    if (typeof question !== "string" || !question || question.includes("\0") ||
      typeof answer !== "string" || !answer || answer.includes("\0")) return undefined;
    bytes += Buffer.byteLength(question) + Buffer.byteLength(answer);
    if (bytes > MAX_SIDE_HISTORY_BYTES) return undefined;
    history.push({ question, answer });
  }
  return history;
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function snippet(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > 60 ? `${collapsed.slice(0, 60)}…` : collapsed;
}

function supportsSafeRewind(version: string): boolean {
  // Claude Code before 2.1.216 can write or delete through links during rewind.
  const match = /^(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 216)));
}
