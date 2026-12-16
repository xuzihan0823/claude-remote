// daemon 的业务 HTTP / WS 与本机管理 Socket 客户端。

import { randomUUID } from "node:crypto";
import { request } from "node:http";
import type { PairInfo } from "@claude-remote/daemon/pair";
import WebSocket from "ws";
import { createE2eeClientHandshake, type E2eeFrameSession } from "@claude-remote/daemon/e2ee-session";

export type SessionStatus = "idle" | "terminal-driving" | "daemon-driving";

export type PermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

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

export interface ProjectSummary {
  id: string;
  name: string;
  cwd: string;
  cwds: string[];
  sessionCount: number;
  lastActiveAt: number;
}

export interface ProjectsCatalog {
  projects: ProjectSummary[];
  totalSessions: number;
  unclassifiedCount: number;
  homeCwd: string;
}

export interface ModelOption {
  id: string;
  alias?: string;
  displayName: string;
}

export interface ModelCatalog {
  models: ModelOption[];
  defaultModel?: string;
}

export interface EffortCatalog {
  levels: EffortLevel[];
  verified: boolean;
}

export interface CommandItem {
  name: string;
  kind: "skill" | "command" | "unknown";
  availability: "available" | "unverified";
  description?: string;
  argumentHint?: string;
  aliases?: string[];
}

export type CommandsResponse =
  | { status: "available"; source: string; commands: CommandItem[] }
  | { status: "unavailable"; reason: string };

export interface SubagentRoleItem {
  roleId: string;
  name: string;
  source: "built-in" | "user" | "project" | "plugin" | "unknown";
  status: "loaded" | "disk-only" | "unverified";
  toolsSummary: "inherit" | "restricted" | "all";
  editable: boolean;
  description?: string;
  declaredModel?: string;
  readOnlyReason?: string;
  revision?: string;
}

export interface SubagentRolesCatalog {
  cwd: string;
  cliVersion?: string;
  globalModelOverridesRoles: boolean;
  probeStatus: "live" | "cached" | "static-only";
  roles: SubagentRoleItem[];
}

export interface SearchMatch {
  field: "title" | "cwd" | "preview" | "content";
  snippet: string;
  seq?: number;
}

export interface SearchResultItem extends SessionSummary {
  match: SearchMatch;
}

export interface MediaDescriptor {
  category: "image" | "document" | "unsupported";
  status: "available" | "missing" | "too_large" | "unsupported";
  sourceType?: string;
  mediaType?: string;
  title?: string;
  byteLength?: number;
  partIndex?: number;
  url?: string;
}

export interface CommandOutputChunk {
  stream: "stdout" | "stderr" | "output";
  text: string;
}

export interface CompactMetadata {
  trigger?: "manual" | "auto" | string;
  pre_tokens?: number;
  post_tokens?: number;
  duration_ms?: number;
}

export interface RenderMessage {
  seq: number;
  blockIndex: number;
  uuid: string;
  parentUuid?: string | null;
  apiMessageId?: string;
  role: "user" | "assistant";
  kind: "text" | "tool_use" | "tool_result" | "thinking" | "meta" | "media" | "command_output" | "compact_boundary";
  text?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolUseId?: string;
  isError?: boolean;
  timestamp?: string;
  media?: MediaDescriptor[];
  output?: CommandOutputChunk[];
  compactMetadata?: CompactMetadata;
}

export interface QuestionItem {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

export interface ApprovalSuggestion {
  id: string;
  destination: "session" | "cliArg" | "localSettings" | "projectSettings" | "userSettings" | string;
  type: "addRules" | "replaceRules" | "removeRules" | "setMode" | "addDirectories" | "removeDirectories" | string;
  description: string;
}

export interface ExitPlanPayload {
  text?: string;
  filePath?: string;
  allowedPrompts?: Array<{ tool: string; prompt: string }>;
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
  decisionReason?: string;
  blockedPath?: string;
  agentId?: string;
  toolUseId?: string;
  plan?: ExitPlanPayload;
  suggestions?: ApprovalSuggestion[];
}

export interface ElicitationCard {
  kind: "elicitation";
  interactionId: string;
  sessionId: string;
  runId: string;
  expiresAt: number;
  mode: "form" | "url";
  serverName: string;
  message: string;
  url?: string;
  elicitationId?: string;
  requestedSchema?: {
    type?: string;
    properties?: Record<string, { type?: string; description?: string; enum?: string[]; default?: unknown }>;
    required?: string[];
  };
}

export type Decision =
  | { type: "allow_once"; applySuggestionIds?: string[] }
  | { decision: "allow_once"; applySuggestionIds?: string[] }
  | { type: "deny"; message?: string }
  | { decision: "deny"; message?: string }
  | { type: "answer"; answers: Record<string, string> }
  | { decision: "answer"; answers: Record<string, string> }
  | { decision: "elicitation"; action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };

export interface TaskSnapshot {
  runId: string;
  taskId: string;
  revision: number;
  status: "running" | "completed" | "failed" | "stopped";
  background?: boolean;
  taskType?: string;
  toolUseId?: string;
  description?: string;
  summary?: string;
  output?: string;
  outputTruncated?: boolean;
  subagentType?: string;
  lastToolName?: string;
  stopRequested?: boolean;
  endReason?: string;
  usage?: { totalTokens?: number; toolUses?: number; durationMs?: number };
}

export interface SteerReceipt {
  runId: string;
  clientMessageId: string;
  text: string;
  state: "queued" | "delivered" | "processed" | "cancelled" | "failed";
  revision: number;
  error?: string;
}

export interface CompactionReceipt {
  runId: string;
  clientMessageId?: string;
  state: "compacting" | "success" | "not_needed" | "failed" | "cancelled";
  error?: string;
  boundary?: { eventId?: string; metadata?: CompactMetadata };
}

export interface TurnUsageSnapshot {
  runId?: string;
  resultId?: string;
  turnIndex?: number;
  clientMessageId?: string;
  isError?: boolean;
  usage?: Record<string, number>;
  turnModelUsage?: Record<string, Record<string, number>>;
  sdkTotals?: {
    source?: string;
    scope?: string;
    total_cost_usd?: number;
    modelUsage?: Record<string, Record<string, number>>;
  };
}

export interface SubscriptionQuota {
  runId?: string;
  eventId?: string;
  rateLimitType: string;
  status: string;
  utilization?: number;
  resetsAt?: number | string;
  observedAt?: number;
}

export interface SessionStateSnapshot {
  type?: "session-state";
  sessionId: string;
  status: SessionStatus;
  activeRunId: string | null;
  requestedPermissionMode?: PermissionMode | string;
  effectivePermissionMode?: PermissionMode | string;
  tasks?: TaskSnapshot[];
  steering?: SteerReceipt[];
  compactions?: CompactionReceipt[];
  commands?: { source: string; commands: CommandItem[] };
  latestTurn?: TurnUsageSnapshot;
  quotas?: Record<string, SubscriptionQuota>;
}

export interface ContextCategory {
  name: string;
  tokens: number;
  color?: string;
  isDeferred?: boolean;
}

export interface ContextDetails {
  model?: string;
  totalTokens: number;
  maxTokens: number;
  rawMaxTokens?: number;
  percentage: number;
  categories?: ContextCategory[];
  autoCompactThreshold?: number;
  isAutoCompactEnabled?: boolean;
  memoryFiles?: unknown[];
  mcpTools?: unknown[];
}

export type ContextReport =
  | { status: "available"; source: "sdk" | "transcript"; context: ContextDetails }
  | { status: "unavailable"; reason: string };

export interface UsageReport {
  sessionId: string;
  mainAgent?: {
    source: string;
    apiResponses: number;
    usage?: Record<string, number>;
  };
  sdkSession?: {
    source?: string;
    scope?: string;
    total_cost_usd?: number;
    modelUsage?: Record<string, Record<string, number>>;
  };
  latestTurn?: TurnUsageSnapshot;
  quotas?: Record<string, SubscriptionQuota>;
  gatewayBilling?: { status: string };
}

export interface CheckpointItem {
  userMessageId: string;
  timestamp?: string;
  preview: string;
  trackedFiles: string[];
}

export interface RewindResult {
  canRewind: boolean;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
  skippedLinks?: number;
  error?: string;
}

export interface SideChatEntry {
  question: string;
  answer: string;
}

export interface SideChatReply {
  sessionId: string;
  question: string;
  answer: string;
  model?: string;
  usage?: Record<string, number>;
}

export interface WorkspaceGitFile {
  path: string;
  status: string;
  additions?: number;
  deletions?: number;
}

export interface WorkspaceReport {
  git:
    | { isGitRepo: false }
    | {
        isGitRepo: true;
        branch: string;
        dirty: boolean;
        files: WorkspaceGitFile[];
        diff?: string;
        truncated?: boolean;
      };
  mcp?: {
    status: "available" | "unavailable";
    servers?: Array<{ name: string; status: string }>;
  };
}

export type ExtensionsReport =
  | {
      status: "available" | "static";
      runId?: string;
      mcp: Array<{ name: string; status: string; source?: string }>;
      plugins: Array<{ name: string; source?: string; installed?: boolean; enabled?: boolean }>;
    }
  | { status: "unavailable"; reason: string };

export interface SubagentSummary {
  agentId: string;
  firstPrompt?: string;
  messageCount: number;
  toolUseCount: number;
  updatedAt: number;
  model?: string;
}

export interface TurnOptions {
  clientMessageId?: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  subagentModel?: string;
  subagentRoleModels?: Record<string, string | { model: string; revision?: string }>;
  signal?: AbortSignal;
}

export type StreamFrame =
  | { type: "stream"; sessionId: string; key: string; offset: number; text: string; done?: true }
  | { type: "stream"; sessionId: string; clear: true };

export type ServerFrame =
  | StreamFrame
  | ({ type: "session-state" } & SessionStateSnapshot)
  | ({ type: "task"; sessionId: string } & TaskSnapshot)
  | ({ type: "steer"; sessionId: string } & SteerReceipt)
  | { type: "channels" }
  | { type: "message"; sessionId: string; message: RenderMessage }
  | { type: "resync"; sessionId: string }
  | { type: "status"; sessionId: string; status: SessionStatus }
  | { type: "run"; sessionId: string; runId: string; state: "started" | "done" | "error"; error?: string; permissionMode?: PermissionMode | string }
  | { type: "permission-mode"; sessionId: string; runId: string; requestedMode: string; effectiveMode: string; source?: string }
  | { type: "permission-denied"; sessionId: string; runId: string; eventId: string; toolUseId?: string; toolName: string; agentId?: string; decisionReasonType?: string; decisionReason?: string; message: string }
  | { type: "agent-notice"; sessionId: string; runId: string; eventId: string; level: "info" | "warning" | string; message: string }
  | { type: "commands"; sessionId: string; runId: string; catalog: { source: string; commands: CommandItem[] } }
  | { type: "command-output"; sessionId: string; runId: string; eventId: string; command?: string; failed?: boolean; output: CommandOutputChunk[] }
  | { type: "command-lifecycle"; sessionId: string; runId: string; eventId: string; clientMessageId?: string; state: "queued" | "started" | "completed" }
  | ({ type: "compaction"; sessionId: string } & CompactionReceipt)
  | { type: "compact-status"; sessionId: string; runId: string; eventId: string; state: "compacting" | "success" | "failed"; error?: string }
  | { type: "compact-boundary"; sessionId: string; runId: string; eventId: string; metadata?: CompactMetadata }
  | { type: "run-usage"; sessionId: string; runId: string; turn: TurnUsageSnapshot }
  | { type: "subscription-quota"; sessionId: string; runId: string; quota: SubscriptionQuota }
  | { type: "approval"; interaction: ApprovalCard }
  | { type: "approval.resolved"; interactionId: string; status: string }
  | { type: "elicitation"; interaction: ElicitationCard }
  | { type: "elicitation.resolved"; sessionId: string; runId: string; interactionId: string; status: string; action: string }
  | { type: "workspace-invalidated"; sessionId: string };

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

  refreshChannels(signal?: AbortSignal): Promise<{ ok: boolean }> {
    return this.#json("POST", "/api/channels/refresh", signal);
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

function buildTurnBody(text: string, options?: TurnOptions): Record<string, unknown> {
  return {
    text,
    ...(options?.clientMessageId === undefined ? {} : { clientMessageId: options.clientMessageId }),
    ...(options?.model === undefined ? {} : { model: options.model }),
    ...(options?.effort === undefined ? {} : { effort: options.effort }),
    ...(options?.permissionMode === undefined ? {} : { permissionMode: options.permissionMode }),
    ...(options?.subagentModel === undefined ? {} : { subagentModel: options.subagentModel }),
    ...(options?.subagentRoleModels === undefined || Object.keys(options.subagentRoleModels).length === 0
      ? {}
      : { subagentRoleModels: options.subagentRoleModels }),
  };
}

export class Api {
  constructor(
    readonly baseUrl: string,
    readonly token: string,
    readonly timeoutMs = 8000,
  ) {}

  async #request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, customTimeoutMs?: number): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: requestSignal(customTimeoutMs ?? this.timeoutMs, signal),
    });
    return decodeJson(res.status, await res.text());
  }

  health(signal?: AbortSignal): Promise<{ ok: boolean; version: string; claudeCliVersion: string; daemonId?: string; hostname?: string }> {
    return this.#request("GET", "/api/health", undefined, signal);
  }

  connectInfo(signal?: AbortSignal): Promise<ConnectInfo> {
    return this.#request("GET", "/api/connect-info", undefined, signal);
  }

  projects(signal?: AbortSignal): Promise<ProjectsCatalog> {
    return this.#request("GET", "/api/projects", undefined, signal);
  }

  models(signal?: AbortSignal): Promise<ModelCatalog> {
    return this.#request("GET", "/api/models", undefined, signal);
  }

  effortLevels(scope: { sessionId?: string; cwd?: string; model?: string } = {}, signal?: AbortSignal): Promise<EffortCatalog> {
    const params = new URLSearchParams();
    if (scope.sessionId !== undefined) params.set("sessionId", scope.sessionId);
    else if (scope.cwd !== undefined) params.set("cwd", scope.cwd);
    if (scope.model !== undefined) params.set("model", scope.model);
    const qs = params.toString();
    return this.#request("GET", `/api/effort-levels${qs ? `?${qs}` : ""}`, undefined, signal);
  }

  commands(scope: { sessionId?: string; cwd?: string } = {}, signal?: AbortSignal): Promise<CommandsResponse> {
    const params = new URLSearchParams();
    if (scope.sessionId !== undefined) params.set("sessionId", scope.sessionId);
    else if (scope.cwd !== undefined) params.set("cwd", scope.cwd);
    const qs = params.toString();
    return this.#request("GET", `/api/commands${qs ? `?${qs}` : ""}`, undefined, signal, 15_000);
  }

  subagentRoles(scope: { sessionId?: string; cwd?: string; refresh?: boolean } = {}, signal?: AbortSignal): Promise<SubagentRolesCatalog> {
    const params = new URLSearchParams();
    if (scope.sessionId !== undefined) params.set("sessionId", scope.sessionId);
    else if (scope.cwd !== undefined) params.set("cwd", scope.cwd);
    if (scope.refresh) params.set("refresh", "1");
    const qs = params.toString();
    return this.#request("GET", `/api/subagent-roles${qs ? `?${qs}` : ""}`, undefined, signal);
  }

  async sessions(limit = 200, offset = 0, signal?: AbortSignal): Promise<{ sessions: SessionSummary[]; total: number }> {
    return this.#request("GET", `/api/sessions?limit=${limit}&offset=${offset}`, undefined, signal);
  }

  async search(q: string, full = false, limit = 50, signal?: AbortSignal): Promise<{ results: SearchResultItem[]; truncated: boolean }> {
    const params = new URLSearchParams({ q, limit: String(limit) });
    if (full) params.set("full", "1");
    return this.#request("GET", `/api/sessions/search?${params.toString()}`, undefined, signal);
  }

  createSession(cwd: string, text: string, options?: TurnOptions): Promise<{ sessionId: string; runId: string; clientMessageId?: string }> {
    return this.#request("POST", "/api/sessions", { cwd, ...buildTurnBody(text, options) }, options?.signal);
  }

  sessionState(sessionId: string, signal?: AbortSignal): Promise<SessionStateSnapshot> {
    return this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/state`, undefined, signal);
  }

  async messages(sessionId: string, limit = 50, options?: { beforeSeq?: number; signal?: AbortSignal }): Promise<{ messages: RenderMessage[]; hasMore: boolean; firstSeq?: number | null }> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (options?.beforeSeq !== undefined) params.set("beforeSeq", String(options.beforeSeq));
    return this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/messages?${params}`, undefined, options?.signal);
  }

  send(sessionId: string, text: string, options?: TurnOptions): Promise<{ runId: string; clientMessageId?: string }> {
    return this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      buildTurnBody(text, options), options?.signal);
  }

  renameSession(sessionId: string, title: string, signal?: AbortSignal): Promise<SessionSummary> {
    return this.#request("PATCH", `/api/sessions/${encodeURIComponent(sessionId)}`, { title }, signal, 20_000);
  }

  forkSession(sessionId: string, title?: string, signal?: AbortSignal): Promise<{ sessionId: string; parentSessionId: string; title?: string; cwd?: string }> {
    const trimmed = title?.trim();
    return this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
      trimmed ? { title: trimmed } : {}, signal, 20_000);
  }

  async steer(sessionId: string, text: string, options?: { runId?: string; clientMessageId?: string; signal?: AbortSignal }): Promise<SteerReceipt & { sessionId: string }> {
    const path = `/api/sessions/${encodeURIComponent(sessionId)}`;
    const signal = options?.signal;
    const runId = options?.runId ?? (await this.#request<{ activeRunId: string | null }>("GET", `${path}/state`, undefined, signal)).activeRunId;
    signal?.throwIfAborted();
    if (!runId) throw new ApiError(409, "no_active_run");
    return this.#request("POST", `${path}/steer`, { runId, clientMessageId: options?.clientMessageId ?? randomUUID(), text }, signal);
  }

  editSteer(sessionId: string, clientMessageId: string, runId: string, text: string, signal?: AbortSignal): Promise<SteerReceipt & { sessionId: string }> {
    return this.#request(
      "PATCH",
      `/api/sessions/${encodeURIComponent(sessionId)}/steer/${encodeURIComponent(clientMessageId)}`,
      { runId, text },
      signal,
    );
  }

  cancelSteer(sessionId: string, clientMessageId: string, runId?: string, signal?: AbortSignal): Promise<SteerReceipt & { sessionId: string }> {
    const qs = runId ? `?runId=${encodeURIComponent(runId)}` : "";
    return this.#request(
      "DELETE",
      `/api/sessions/${encodeURIComponent(sessionId)}/steer/${encodeURIComponent(clientMessageId)}${qs}`,
      undefined,
      signal,
    );
  }

  sendSteerNow(sessionId: string, clientMessageId: string, runId: string, signal?: AbortSignal): Promise<SteerReceipt & { sessionId: string }> {
    return this.#request(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/steer/${encodeURIComponent(clientMessageId)}/send-now`,
      { runId },
      signal,
    );
  }

  abort(sessionId: string, options?: { runId?: string; signal?: AbortSignal }): Promise<unknown> {
    return this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/abort`, { runId: options?.runId }, options?.signal);
  }

  release(sessionId: string, signal?: AbortSignal): Promise<{ runId: string | null; status: string; sessionStatus?: SessionStatus }> {
    return this.#request("POST", `/api/sessions/${encodeURIComponent(sessionId)}/abort`, { action: "release" }, signal);
  }

  context(sessionId: string, signal?: AbortSignal): Promise<ContextReport> {
    return this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/context`, undefined, signal, 12_000);
  }

  compact(sessionId: string, instructions?: string, options?: { clientMessageId?: string; signal?: AbortSignal }): Promise<{ sessionId: string; runId: string; clientMessageId: string; state: string }> {
    return this.#request(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/compact`,
      {
        clientMessageId: options?.clientMessageId ?? randomUUID(),
        ...(instructions?.trim() ? { instructions: instructions.trim() } : {}),
      },
      options?.signal,
    );
  }

  usage(sessionId: string, signal?: AbortSignal): Promise<UsageReport> {
    return this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/usage`, undefined, signal);
  }

  checkpoints(sessionId: string, signal?: AbortSignal): Promise<{ checkpoints: CheckpointItem[] }> {
    return this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/checkpoints`, undefined, signal);
  }

  rewind(sessionId: string, userMessageId: string, dryRun = true, signal?: AbortSignal): Promise<RewindResult> {
    return this.#request(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/rewind`,
      { userMessageId, dryRun },
      signal,
      25_000,
    );
  }

  btw(sessionId: string, question: string, history?: SideChatEntry[], signal?: AbortSignal): Promise<SideChatReply> {
    return this.#request(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/btw`,
      {
        question,
        clientMessageId: randomUUID(),
        ...(history && history.length > 0 ? { history } : {}),
      },
      signal,
      65_000,
    );
  }

  workspace(sessionId: string, signal?: AbortSignal): Promise<WorkspaceReport> {
    return this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/workspace`, undefined, signal, 10_000);
  }

  extensions(sessionId: string, signal?: AbortSignal): Promise<ExtensionsReport> {
    return this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/extensions`, undefined, signal, 10_000);
  }

  reconnectMcp(sessionId: string, name: string, runId?: string, signal?: AbortSignal): Promise<{ status: string; runId: string; server: { name: string; status: string } }> {
    return this.#request(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/mcp/${encodeURIComponent(name)}/reconnect`,
      runId ? { runId } : {},
      signal,
      15_000,
    );
  }

  reloadPlugins(sessionId: string, runId?: string, signal?: AbortSignal): Promise<{ status: string; runId: string; mcp: Array<{ name: string; status: string }>; plugins: Array<{ name: string }>; commands?: CommandItem[] }> {
    return this.#request(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/plugins/reload`,
      runId ? { runId } : {},
      signal,
      15_000,
    );
  }

  stopTask(sessionId: string, taskId: string, runId?: string, signal?: AbortSignal): Promise<TaskSnapshot & { sessionId: string }> {
    return this.#request(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/stop`,
      runId ? { runId } : {},
      signal,
    );
  }

  subagents(sessionId: string, signal?: AbortSignal): Promise<{ sessionId: string; subagents: SubagentSummary[] }> {
    return this.#request("GET", `/api/sessions/${encodeURIComponent(sessionId)}/subagents`, undefined, signal);
  }

  subagentMessages(
    sessionId: string,
    agentId: string,
    options?: { toolUseId?: string; limit?: number; before?: number; signal?: AbortSignal },
  ): Promise<{ sessionId: string; agentId: string; model?: string; messages: RenderMessage[]; total: number; hasMore: boolean }> {
    const params = new URLSearchParams();
    if (options?.toolUseId) params.set("toolUseId", options.toolUseId);
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    if (options?.before !== undefined) params.set("before", String(options.before));
    const qs = params.toString();
    return this.#request(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(agentId)}/messages${qs ? `?${qs}` : ""}`,
      undefined,
      options?.signal,
    );
  }

  async pending(signal?: AbortSignal): Promise<ApprovalCard[]> {
    const body = await this.#request<{ interactions: ApprovalCard[] }>("GET", "/api/interactions/pending", undefined, signal);
    return body.interactions;
  }

  decide(interactionId: string, decision: Decision, signal?: AbortSignal): Promise<{ status: string; action?: string }> {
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
