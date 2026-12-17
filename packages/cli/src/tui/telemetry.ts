import { isLoopbackAddress, isTailscaleAddress, normalizeTailscaleServeUrl } from "@claude-remote/daemon/pair";
import type {
  ApprovalCard,
  CommandItem,
  CompactionReceipt,
  ElicitationCard,
  PermissionMode,
  RelayStatus,
  RenderMessage,
  ServerFrame,
  SessionStateSnapshot,
  SessionStatus,
  SteerReceipt,
  SubscriptionQuota,
  TaskSnapshot,
  TurnUsageSnapshot,
} from "../api.js";
import { formatUptime, relativeTime } from "../format.js";
import {
  describeRelayError,
  relayUrlForBase,
  type RelayConfigEntryDetail,
  type RelayConfigInspection,
  type RelayFileState,
} from "../relay.js";
import { runningBase } from "../tailscale-embedded.js";
import type { DaemonSnapshot } from "./deps.js";
import { cleanSingleLine, type Tone } from "./tokens.js";

// -- 1. Daemon 运行健康态派生 -------------------------------------------------

export type DaemonRunState = "starting" | "running" | "unauthorized" | "offline";

export interface DaemonHealthView {
  state: DaemonRunState;
  badge: string;
  tone: Tone;
  hostingLabel: string;
  pidText: string;
  uptimeText: string;
  versionText: string;
  claudeVersionText: string;
  endpointText: string;
  wsText: string;
  wsTone: Tone;
  adminSocketText: string;
  adminSocketTone: Tone;
  alert?: string;
}

export function deriveDaemonHealth(opts: {
  snap: DaemonSnapshot | undefined;
  baseUrl: string;
  listenHost?: string;
  wsConnected: boolean;
  e2eeEnabled?: boolean;
  ownsDaemon?: boolean;
}): DaemonHealthView {
  const { snap, baseUrl, listenHost, wsConnected, e2eeEnabled, ownsDaemon } = opts;
  const hostDisplay = listenHost ? `${listenHost}:${new URL(baseUrl).port || "8787"}` : baseUrl.replace(/^https?:\/\//, "");

  if (snap === undefined) {
    return {
      state: "starting",
      badge: "◐ 正在探测 Daemon",
      tone: "warn",
      hostingLabel: ownsDaemon ? "随 cr 运行" : "探测中",
      pidText: "--",
      uptimeText: "--",
      versionText: "--",
      claudeVersionText: "--",
      endpointText: hostDisplay,
      wsText: "连接中",
      wsTone: "warn",
      adminSocketText: "探测中",
      adminSocketTone: "muted",
    };
  }

  const hostingLabel =
    snap.hosting === "launchd"
      ? "launchd 开机自启"
      : snap.hosting === "attached" || ownsDaemon
        ? "随 cr 启停"
        : "外部进程";
  const pid = snap.pid ?? snap.launchd.pid;
  const pidText = pid !== undefined ? `PID ${pid}` : "PID --";
  const uptimeText = snap.uptimeMs !== undefined ? formatUptime(snap.uptimeMs) : "--";
  const versionText = snap.version ? `v${snap.version}` : "--";
  const claudeVersionText = snap.claudeCliVersion && snap.claudeCliVersion !== "unknown" ? snap.claudeCliVersion : "未探测到";

  if (!snap.reachable) {
    return {
      state: "offline",
      badge: "● Daemon 未运行或不可达",
      tone: "err",
      hostingLabel,
      pidText,
      uptimeText: "--",
      versionText: "--",
      claudeVersionText: "--",
      endpointText: hostDisplay,
      wsText: "未连接",
      wsTone: "err",
      adminSocketText: "未就绪",
      adminSocketTone: "err",
      alert: snap.error ? `Daemon 离线：${snap.error}（按 3 进入守护进程页，按 u 立即启动或查看日志）` : "Daemon 当前未响应，按 3 打开守护进程页可一键启动并查看实时日志",
    };
  }

  if (snap.unauthorized) {
    return {
      state: "unauthorized",
      badge: "⚠ Token 不匹配",
      tone: "err",
      hostingLabel,
      pidText,
      uptimeText,
      versionText,
      claudeVersionText,
      endpointText: hostDisplay,
      wsText: "鉴权被拒 (401)",
      wsTone: "err",
      adminSocketText: snap.adminSocketOk ? "正常" : "待核实",
      adminSocketTone: snap.adminSocketOk ? "ok" : "warn",
      alert: "BRIDGE_TOKEN 与正在运行的 Daemon 不一致：请在 [3 守护进程] 页重启 Daemon 使当前配置生效",
    };
  }

  const wsText = wsConnected
    ? e2eeEnabled
      ? "WS 实时已连 (E2EE v1)"
      : "WS 实时已连 (明文)"
    : "WS 重连中…";
  const wsTone: Tone = wsConnected ? "ok" : "warn";

  const adminSocketText =
    snap.adminSocketOk === true ? "管理 Socket 正常" : snap.adminSocketOk === false ? "管理 Socket 不可用" : "管理 Socket 未知";
  const adminSocketTone: Tone = snap.adminSocketOk === true ? "ok" : "warn";

  return {
    state: "running",
    badge: "● Daemon 运行中",
    tone: "ok",
    hostingLabel,
    pidText,
    uptimeText,
    versionText,
    claudeVersionText,
    endpointText: hostDisplay,
    wsText,
    wsTone,
    adminSocketText,
    adminSocketTone,
    ...(snap.error ? { alert: `提示：${snap.error}` } : {}),
  };
}

// -- 2. 每一个 Relay 配置与实时状态的逐条合并 --------------------------------

export interface RelayDetailRow {
  index: number;
  urlKey: string;
  secretKey: string;
  url: string;
  mobileBase?: string;
  secretMasked: string;
  secretLength: number;
  secretRaw: string;
  configValid: boolean;
  validationError?: string;
  liveState: "connected" | "connecting" | "error" | "disabled" | "pending-reload" | "daemon-offline" | "unknown";
  liveLabel: string;
  liveTone: Tone;
  sinceText?: string;
  errorDetail?: string;
  fromRuntimeOnly?: boolean;
}

export interface RelayOverviewModel {
  configured: boolean;
  enabled: boolean;
  deviceId?: string;
  deviceKeyConfigured: boolean;
  deviceKeyValid: boolean;
  deviceKeyMasked?: string;
  deviceKeyRaw?: string;
  deviceIdMismatch: boolean;
  globalError?: string;
  connectedCount: number;
  totalCount: number;
  summaryText: string;
  summaryTone: Tone;
  rows: RelayDetailRow[];
}

function fallbackInspectionFromFile(file: RelayFileState | undefined, configError?: string): RelayConfigInspection {
  const entries: RelayConfigEntryDetail[] = (file?.relays ?? []).map((item, idx) => {
    const index = idx + 1;
    const suffix = index === 1 ? "" : `_${index}`;
    const deviceMatch = item.base ? /\/d\/([^/]+)$/.exec(item.base) : null;
    return {
      index,
      urlKey: `RELAY_URL${suffix}`,
      secretKey: `RELAY_SECRET${suffix}`,
      rawUrl: item.url,
      normalizedUrl: item.url,
      ...(item.base ? { mobileBase: item.base } : {}),
      secretMasked: "••••••••（已配置）",
      secretLength: 0,
      secretRaw: "",
      ...(deviceMatch ? {} : {}),
    };
  });
  const firstBase = file?.relays[0]?.base;
  const extractedId = firstBase ? /\/d\/([^/]+)$/.exec(firstBase)?.[1] : undefined;
  return {
    envFile: ".env",
    configured: Boolean(file?.configured),
    enabled: Boolean(file?.enabled),
    ...(extractedId ? { deviceId: extractedId } : {}),
    deviceKeyConfigured: Boolean(extractedId),
    deviceKeyValid: Boolean(extractedId),
    deviceIdMismatch: false,
    entries,
    ...(configError ? { globalError: configError } : {}),
  };
}

export function deriveRelayDetails(opts: {
  inspection?: RelayConfigInspection;
  snap: DaemonSnapshot | undefined;
  now?: number;
}): RelayOverviewModel {
  const now = opts.now ?? Date.now();
  const snap = opts.snap;
  const inspection = opts.inspection ?? fallbackInspectionFromFile(snap?.relayFile, snap?.relayConfigError);
  const daemonLive = Boolean(snap && snap.reachable && !snap.unauthorized);
  const liveRelays: RelayStatus[] = daemonLive ? (snap?.connect?.relays ?? []) : [];
  const unavailable = !snap ? "正在探测" : snap.unauthorized ? "鉴权失败" : !snap.reachable ? "Daemon 不可达"
    : !Array.isArray(snap.connect?.relays) ? "未获取连接状态" : undefined;

  const matchedBases = new Set<string>();
  const rows: RelayDetailRow[] = inspection.entries.map((entry) => {
    const url = entry.normalizedUrl || entry.rawUrl;
    const live = liveRelays.find(({ base }) => base && !matchedBases.has(base) &&
      (entry.mobileBase ? base === entry.mobileBase : relayUrlForBase(base) === entry.normalizedUrl));
    if (live?.base) matchedBases.add(live.base);

    const sinceText = live?.since !== undefined ? relativeTime(live.since, now) : undefined;
    let liveState: RelayDetailRow["liveState"];
    let liveLabel: string;
    let liveTone: Tone;
    let errorDetail: string | undefined;

    if (entry.validationError && !live) {
      liveState = "error";
      liveLabel = "配置校验失败";
      liveTone = "err";
      errorDetail = entry.validationError;
    } else if (unavailable) {
      liveState = snap && !snap.reachable ? "daemon-offline" : "unknown";
      liveLabel = unavailable;
      liveTone = "warn";
    } else if (!inspection.enabled && (!live || live.state === "disabled")) {
      liveState = "disabled";
      liveLabel = "已停用";
      liveTone = "muted";
    } else if (!live || live.state === "disabled") {
      liveState = "pending-reload";
      liveLabel = "尚未加载";
      liveTone = "warn";
    } else if (live.state === "connected") {
      liveState = "connected";
      liveLabel = `已连接${sinceText ? ` (${sinceText})` : ""}`;
      liveTone = "ok";
    } else if (live.state === "connecting") {
      liveState = "connecting";
      liveLabel = `正在连接…${sinceText ? ` (${sinceText})` : ""}`;
      liveTone = "warn";
    } else {
      liveState = "error";
      errorDetail = describeRelayError(live.error);
      liveLabel = `连接失败：${errorDetail}`;
      liveTone = "err";
    }
    if (live && !inspection.enabled && live.state !== "disabled") {
      liveLabel += " · 配置已停用";
      if (liveTone === "ok") liveTone = "warn";
    }
    if (entry.validationError && live) {
      liveLabel += " · 配置异常";
      liveTone = "err";
    }

    const mobileBase = entry.mobileBase ?? live?.base;
    return {
      index: entry.index,
      urlKey: entry.urlKey,
      secretKey: entry.secretKey,
      url,
      ...(mobileBase ? { mobileBase } : {}),
      secretMasked: entry.secretMasked,
      secretLength: entry.secretLength,
      secretRaw: entry.secretRaw,
      configValid: !entry.validationError,
      ...(entry.validationError ? { validationError: entry.validationError } : {}),
      liveState,
      liveLabel,
      liveTone,
      ...(sinceText ? { sinceText } : {}),
      ...(errorDetail ? { errorDetail } : {}),
    };
  });

  // 运行中但与当前文件不匹配的连接可能来自进程环境或上一次加载的配置。
  for (const live of liveRelays) {
    if (!live.base || matchedBases.has(live.base) || live.state === "disabled") continue;
    const url = relayUrlForBase(live.base);
    const sinceText = live.since !== undefined ? relativeTime(live.since, now) : undefined;
    const idx = (rows.at(-1)?.index ?? 0) + 1;
    rows.push({
      index: idx,
      urlKey: "仅运行时",
      secretKey: "未匹配当前配置",
      url,
      mobileBase: live.base,
      secretMasked: "不可读取",
      secretLength: 0,
      secretRaw: "",
      configValid: true,
      liveState: live.state === "connected" ? "connected" : live.state === "connecting" ? "connecting" : "error",
      liveLabel:
        live.state === "connected"
          ? `已连接${sinceText ? ` (${sinceText})` : ""}`
          : live.state === "connecting"
            ? "正在连接…"
            : `连接失败：${describeRelayError(live.error)}`,
      liveTone: live.state === "connected" ? "ok" : live.state === "connecting" ? "warn" : "err",
      ...(sinceText ? { sinceText } : {}),
      ...(live.state === "error" ? { errorDetail: describeRelayError(live.error) } : {}),
      fromRuntimeOnly: true,
    });
  }

  const totalCount = rows.length;
  const connectedCount = rows.filter((r) => r.liveState === "connected").length;
  const hasError = rows.some((r) => r.liveTone === "err");

  let summaryText: string;
  let summaryTone: Tone;
  if (inspection.globalError) {
    summaryText = `配置异常：${inspection.globalError}`;
    summaryTone = "err";
  } else if (unavailable) {
    summaryText = `${totalCount} 个配置 · ${unavailable}`;
    summaryTone = "warn";
  } else if (totalCount === 0) {
    summaryText = "未配置 Relay（按 2 进入网络页可一键添加）";
    summaryTone = "muted";
  } else if (rows.every((row) => row.liveState === "disabled")) {
    summaryText = `已临时停用（保留 ${totalCount} 个节点配置）`;
    summaryTone = "muted";
  } else if (hasError) {
    summaryText = `${connectedCount}/${totalCount} 已连接 · 存在异常节点`;
    summaryTone = "err";
  } else if (connectedCount === totalCount && rows.every((row) => row.liveTone === "ok")) {
    summaryText = `${connectedCount}/${totalCount} 全部在线`;
    summaryTone = "ok";
  } else {
    summaryText = `${connectedCount}/${totalCount} 已连接`;
    summaryTone = "warn";
  }

  const resolvedDeviceId = inspection.deviceId ?? inspection.derivedDeviceId;
  return {
    configured: inspection.configured || totalCount > 0,
    enabled: inspection.enabled,
    ...(resolvedDeviceId ? { deviceId: resolvedDeviceId } : {}),
    deviceKeyConfigured: inspection.deviceKeyConfigured,
    deviceKeyValid: inspection.deviceKeyValid,
    ...(inspection.deviceKeyMasked ? { deviceKeyMasked: inspection.deviceKeyMasked } : {}),
    ...(inspection.deviceKeyRaw ? { deviceKeyRaw: inspection.deviceKeyRaw } : {}),
    deviceIdMismatch: inspection.deviceIdMismatch,
    ...(inspection.globalError ? { globalError: inspection.globalError } : {}),
    connectedCount,
    totalCount,
    summaryText,
    summaryTone,
    rows,
  };
}

// -- 3. 内置 Tailscale 与直连通道诊断 -----------------------------------------

export interface ChannelEntry {
  kind: "embedded-tailscale" | "tailscale-serve" | "system-tailscale" | "lan" | "relay" | "loopback";
  label: string;
  url: string;
  status: string;
  tone: Tone;
}

export interface EmbeddedTailscaleView {
  supported: boolean;
  state: string;
  enabled: boolean;
  badge: string;
  tone: Tone;
  base?: string;
  canQuickConnect: boolean;
  helperMissing: boolean;
  guidance: string;
}

export function deriveEmbeddedTailscale(opts: {
  supported: boolean;
  snap: DaemonSnapshot | undefined;
  liveStatus?: {
    state: "disabled" | "starting" | "needs-login" | "needs-approval" | "running" | "stopped" | "unavailable";
    enabled: boolean;
    helperMissing?: boolean;
    base?: string;
    authURL?: string;
    error?: string;
  };
}): EmbeddedTailscaleView {
  if (!opts.supported) {
    return {
      supported: false,
      state: "unavailable",
      enabled: false,
      badge: "不支持当前系统",
      tone: "muted",
      canQuickConnect: false,
      helperMissing: false,
      guidance: "内置 Tailscale 节点目前仅支持 macOS；请使用系统 Tailscale 或自建 Relay。",
    };
  }
  const daemonLive = Boolean(opts.snap && opts.snap.reachable && !opts.snap.unauthorized);
  if (!daemonLive) {
    return {
      supported: true,
      state: "offline",
      enabled: false,
      badge: opts.snap?.unauthorized ? "鉴权失败" : opts.snap ? "Daemon 不可达" : "正在探测",
      tone: "warn",
      canQuickConnect: false,
      helperMissing: false,
      guidance: "先启动 Daemon 后即可一键启用内置 Tailscale 节点。",
    };
  }
  const node = opts.liveStatus ?? opts.snap?.embedded;
  if (!node) {
    return {
      supported: true,
      state: "unknown",
      enabled: false,
      badge: "状态未知",
      tone: "warn",
      canQuickConnect: true,
      helperMissing: false,
      guidance: "未获取内置节点状态，请检查管理 Socket 后刷新。",
    };
  }
  const activeBase = runningBase(node);
  if (node.helperMissing || node.state === "unavailable") {
    return {
      supported: true,
      state: "unavailable",
      enabled: node.enabled,
      badge: "✖ 助手未就绪",
      tone: "err",
      canQuickConnect: true,
      helperMissing: Boolean(node.helperMissing),
      guidance:
        opts.liveStatus?.error ??
        "未找到 cr-tailscale-helper 可执行文件（源码开发需运行 pnpm build:npm --with-tailscale 或设置 CR_TAILSCALE_HELPER）。",
    };
  }
  switch (node.state) {
    case "running":
      return activeBase
        ? {
            supported: true,
            state: "running",
            enabled: true,
            badge: "● 已连接就绪",
            tone: "ok",
            base: activeBase,
            canQuickConnect: false,
            helperMissing: false,
            guidance: `内置节点已接入 tailnet（${activeBase}），配对二维码已自动包含该直连地址。`,
          }
        : {
            supported: true,
            state: "running",
            enabled: true,
            badge: "◐ 正在分配 100.64/10 地址…",
            tone: "warn",
            canQuickConnect: false,
            helperMissing: false,
            guidance: "内置节点已启动，正在等待 tailnet 下发 IPv4 地址。",
          };
    case "needs-login":
      return {
        supported: true,
        state: "needs-login",
        enabled: true,
        badge: "⚠ 等待浏览器授权",
        tone: "warn",
        canQuickConnect: true,
        helperMissing: false,
        guidance: "请在浏览器打开下方官方 login.tailscale.com 链接完成设备登录，完成后将自动连上。",
      };
    case "needs-approval":
      return {
        supported: true,
        state: "needs-approval",
        enabled: true,
        badge: "⚠ 等待管理员批准",
        tone: "warn",
        canQuickConnect: false,
        helperMissing: false,
        guidance: "你的 tailnet 开启了设备审批，请在 Tailscale 管理后台批准该节点。",
      };
    case "starting":
      return {
        supported: true,
        state: "starting",
        enabled: true,
        badge: "◐ 正在启动内置节点…",
        tone: "warn",
        canQuickConnect: false,
        helperMissing: false,
        guidance: "正在拉起 cr-tailscale-helper 并连接控制面，请稍候…",
      };
    case "stopped":
    case "disabled":
    default:
      return {
        supported: true,
        state: node.state,
        enabled: node.enabled,
        badge: "○ 未启用（按 t 快速连接）",
        tone: "muted",
        canQuickConnect: true,
        helperMissing: false,
        guidance: "按 [t] 一键启用内置 Tailscale 节点并在浏览器完成授权，手机同处一个 tailnet 即可直连。",
      };
  }
}

export function classifyCandidateBases(opts: {
  bases: string[];
  embeddedBase?: string;
  listenHost?: string;
  relays: RelayDetailRow[];
}): { entries: ChannelEntry[]; loopbackBlocksLan: boolean } {
  const loopbackOnly =
    opts.listenHost !== undefined && (opts.listenHost === "localhost" || isLoopbackAddress(opts.listenHost));
  const entries: ChannelEntry[] = [];

  for (const base of opts.bases) {
    if (opts.embeddedBase && base === opts.embeddedBase) {
      entries.push({
        kind: "embedded-tailscale",
        label: "内置 Tailscale 节点",
        url: base,
        status: "直连就绪（穿透回环限制）",
        tone: "ok",
      });
      continue;
    }
    if (/\/d\/[^/]+$/.test(base)) {
      const relay = opts.relays.find((r) => r.mobileBase === base);
      entries.push({
        kind: "relay",
        label: `自建 Relay${relay ? ` #${relay.index}` : ""}`,
        url: base,
        status: relay ? relay.liveLabel : "已发布",
        tone: relay ? relay.liveTone : "info",
      });
      continue;
    }
    if (normalizeTailscaleServeUrl(base) !== undefined) {
      entries.push({
        kind: "tailscale-serve",
        label: "系统 Tailscale HTTPS Serve",
        url: base,
        status: "私有 HTTPS 转发就绪",
        tone: "ok",
      });
      continue;
    }
    try {
      const parsed = new URL(base);
      if (isLoopbackAddress(parsed.hostname) || parsed.hostname === "localhost") {
        entries.push({
          kind: "loopback",
          label: "本机回环 (Loopback)",
          url: base,
          status: "仅本机可达（手机无法访问）",
          tone: "warn",
        });
      } else if (isTailscaleAddress(parsed.hostname)) {
        entries.push({
          kind: "system-tailscale",
          label: "系统 Tailscale IPv4",
          url: base,
          status: loopbackOnly ? "受限于 BRIDGE_HOST=127.0.0.1（需配 Serve 或改 0.0.0.0）" : "直连可用",
          tone: loopbackOnly ? "warn" : "ok",
        });
      } else {
        entries.push({
          kind: "lan",
          label: "局域网直连 (LAN)",
          url: base,
          status: loopbackOnly ? "受限于 BRIDGE_HOST=127.0.0.1" : "同一 Wi-Fi 可直连",
          tone: loopbackOnly ? "warn" : "ok",
        });
      }
    } catch {
      entries.push({ kind: "lan", label: "自定义地址", url: base, status: "已发布", tone: "info" });
    }
  }

  return { entries, loopbackBlocksLan: loopbackOnly };
}

// -- 4. Claude SDK 会话工作台实时流与状态归并器 -------------------------------

export interface StreamBlockDraft {
  key: string;
  text: string;
  done: boolean;
}

export interface SessionNoticeItem {
  id: string;
  kind: "permission-denied" | "agent-notice" | "command-output" | "compaction" | "system";
  tone: Tone;
  title: string;
  detail: string;
  timestamp: number;
}

export interface SessionFeedState {
  sessionId: string;
  status: SessionStatus;
  activeRunId: string | null;
  requestedPermissionMode?: PermissionMode | string;
  effectivePermissionMode?: PermissionMode | string;
  messages: RenderMessage[];
  hasMoreHistory: boolean;
  firstSeq: number | null;
  streams: Record<string, StreamBlockDraft>;
  tasks: TaskSnapshot[];
  steering: SteerReceipt[];
  compactions: CompactionReceipt[];
  commands: CommandItem[];
  commandsSource?: string;
  latestTurn?: TurnUsageSnapshot;
  quotas: Record<string, SubscriptionQuota>;
  notices: SessionNoticeItem[];
  elicitations: ElicitationCard[];
  workspaceVersion: number;
}

export function createInitialFeedState(sessionId: string, initialStatus: SessionStatus = "idle"): SessionFeedState {
  return {
    sessionId,
    status: initialStatus,
    activeRunId: null,
    messages: [],
    hasMoreHistory: false,
    firstSeq: null,
    streams: {},
    tasks: [],
    steering: [],
    compactions: [],
    commands: [],
    quotas: {},
    notices: [],
    elicitations: [],
    workspaceVersion: 0,
  };
}

function compareMessages(a: RenderMessage, b: RenderMessage): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  return a.blockIndex - b.blockIndex;
}

export function mergeTranscriptMessages(existing: RenderMessage[], incoming: RenderMessage[]): RenderMessage[] {
  const byKey = new Map<string, RenderMessage>();
  for (const msg of existing) byKey.set(`${msg.seq}:${msg.blockIndex}`, msg);
  for (const msg of incoming) byKey.set(`${msg.seq}:${msg.blockIndex}`, msg);
  return [...byKey.values()].sort(compareMessages);
}

function mergeStreamOffset(previous: string, offset: number, chunk: string): string {
  if (offset <= 0) return chunk;
  if (offset >= previous.length) return previous + chunk;
  return previous.slice(0, offset) + chunk;
}

function upsertTask(tasks: TaskSnapshot[], incoming: TaskSnapshot): TaskSnapshot[] {
  const idx = tasks.findIndex((t) => t.runId === incoming.runId && t.taskId === incoming.taskId);
  if (idx < 0) return [...tasks, incoming];
  const current = tasks[idx];
  if (current && current.revision > incoming.revision) return tasks;
  const next = [...tasks];
  next[idx] = incoming;
  return next;
}

function upsertSteer(list: SteerReceipt[], incoming: SteerReceipt): SteerReceipt[] {
  const idx = list.findIndex((s) => s.runId === incoming.runId && s.clientMessageId === incoming.clientMessageId);
  if (idx < 0) return [...list, incoming];
  const current = list[idx];
  if (current && current.revision > incoming.revision) return list;
  const next = [...list];
  next[idx] = incoming;
  return next;
}

function pushNotice(notices: SessionNoticeItem[], item: SessionNoticeItem): SessionNoticeItem[] {
  if (notices.some((n) => n.id === item.id)) return notices;
  return [...notices.slice(-39), item];
}

export function applyStateSnapshot(state: SessionFeedState, snap: SessionStateSnapshot): SessionFeedState {
  if (snap.sessionId !== state.sessionId) return state;
  const clearStreams = snap.activeRunId === null;
  return {
    ...state,
    status: snap.status,
    activeRunId: snap.activeRunId,
    ...(snap.requestedPermissionMode !== undefined
      ? { requestedPermissionMode: snap.requestedPermissionMode }
      : clearStreams
        ? {}
        : {}),
    ...(snap.effectivePermissionMode !== undefined
      ? { effectivePermissionMode: snap.effectivePermissionMode }
      : {}),
    ...(clearStreams ? { streams: {} } : {}),
    tasks: snap.tasks ?? state.tasks,
    steering: snap.steering ?? state.steering,
    compactions: snap.compactions ?? state.compactions,
    ...(snap.commands ? { commands: snap.commands.commands, commandsSource: snap.commands.source } : {}),
    ...(snap.latestTurn ? { latestTurn: snap.latestTurn } : {}),
    ...(snap.quotas ? { quotas: snap.quotas } : {}),
  };
}

export function applySessionFrame(state: SessionFeedState, frame: ServerFrame, now = Date.now()): SessionFeedState {
  switch (frame.type) {
    case "session-state":
      return applyStateSnapshot(state, frame);
    case "status":
      if (frame.sessionId !== state.sessionId) return state;
      return {
        ...state,
        status: frame.status,
        ...(frame.status !== "daemon-driving" ? { activeRunId: null, streams: {} } : {}),
      };
    case "run":
      if (frame.sessionId !== state.sessionId) return state;
      if (frame.state === "started") {
        return {
          ...state,
          status: "daemon-driving",
          activeRunId: frame.runId,
          streams: {},
          ...(frame.permissionMode ? { requestedPermissionMode: frame.permissionMode } : {}),
        };
      }
      if (state.activeRunId !== null && state.activeRunId !== frame.runId) return state;
      return {
        ...state,
        activeRunId: null,
        streams: {},
        ...(frame.state === "error" && frame.error
          ? {
              notices: pushNotice(state.notices, {
                id: `run-err:${frame.runId}`,
                kind: "system",
                tone: frame.error === "aborted" ? "warn" : "err",
                title: frame.error === "aborted" ? "本轮运行已停止" : "本轮运行出错",
                detail: frame.error,
                timestamp: now,
              }),
            }
          : {}),
      };
    case "stream":
      if (frame.sessionId !== state.sessionId) return state;
      if ("clear" in frame && frame.clear) {
        return { ...state, streams: {} };
      }
      if ("key" in frame) {
        const prev = state.streams[frame.key];
        const merged = mergeStreamOffset(prev?.text ?? "", frame.offset, frame.text);
        return {
          ...state,
          streams: {
            ...state.streams,
            [frame.key]: { key: frame.key, text: merged, done: Boolean(frame.done || prev?.done) },
          },
        };
      }
      return state;
    case "message": {
      if (frame.sessionId !== state.sessionId) return state;
      const messages = mergeTranscriptMessages(state.messages, [frame.message]);
      // 如果对应 apiMessageId 的正式 assistant 文本已到达，清理同 apiMessageId 的流草稿防重影
      let streams = state.streams;
      if (frame.message.role === "assistant" && frame.message.apiMessageId) {
        const prefix = `${frame.message.apiMessageId}:`;
        const remaining = Object.entries(streams).filter(([k]) => !k.startsWith(prefix));
        if (remaining.length !== Object.keys(streams).length) {
          streams = Object.fromEntries(remaining);
        }
      }
      return { ...state, messages, streams };
    }
    case "task":
      if (frame.sessionId !== state.sessionId) return state;
      return { ...state, tasks: upsertTask(state.tasks, frame) };
    case "steer":
      if (frame.sessionId !== state.sessionId) return state;
      return { ...state, steering: upsertSteer(state.steering, frame) };
    case "permission-mode":
      if (frame.sessionId !== state.sessionId) return state;
      return {
        ...state,
        requestedPermissionMode: frame.requestedMode,
        effectivePermissionMode: frame.effectiveMode,
      };
    case "permission-denied":
      if (frame.sessionId !== state.sessionId) return state;
      return {
        ...state,
        notices: pushNotice(state.notices, {
          id: `perm-denied:${frame.eventId}`,
          kind: "permission-denied",
          tone: "warn",
          title: `权限拒绝：${frame.toolName}`,
          detail: [frame.decisionReason, frame.message].filter(Boolean).join(" — "),
          timestamp: now,
        }),
      };
    case "agent-notice":
      if (frame.sessionId !== state.sessionId) return state;
      return {
        ...state,
        notices: pushNotice(state.notices, {
          id: `notice:${frame.eventId}`,
          kind: "agent-notice",
          tone: frame.level === "warning" ? "warn" : "info",
          title: "SDK 提示",
          detail: frame.message,
          timestamp: now,
        }),
      };
    case "commands":
      if (frame.sessionId !== state.sessionId) return state;
      return {
        ...state,
        commands: frame.catalog.commands,
        commandsSource: frame.catalog.source,
      };
    case "command-output":
      if (frame.sessionId !== state.sessionId) return state;
      return {
        ...state,
        notices: pushNotice(state.notices, {
          id: `cmd-out:${frame.runId}:${frame.eventId}`,
          kind: "command-output",
          tone: frame.failed ? "err" : "info",
          title: frame.command ? `/${frame.command} 输出` : "命令输出",
          detail: frame.output.map((o) => o.text).join("\n").trim(),
          timestamp: now,
        }),
      };
    case "compaction":
      if (frame.sessionId !== state.sessionId) return state;
      return {
        ...state,
        compactions: [...state.compactions.filter((c) => c.runId !== frame.runId), frame],
        notices: pushNotice(state.notices, {
          id: `compact:${frame.runId}:${frame.state}`,
          kind: "compaction",
          tone: frame.state === "success" ? "ok" : frame.state === "failed" ? "err" : "info",
          title:
            frame.state === "compacting"
              ? "正在压缩上下文…"
              : frame.state === "success"
                ? "上下文压缩完成"
                : frame.state === "not_needed"
                  ? "上下文无需压缩"
                  : `压缩状态：${frame.state}`,
          detail:
            frame.boundary?.metadata?.pre_tokens !== undefined
              ? `${frame.boundary.metadata.pre_tokens} → ${frame.boundary.metadata.post_tokens ?? "?"} tokens`
              : frame.error ?? "",
          timestamp: now,
        }),
      };
    case "compact-status":
      if (frame.sessionId !== state.sessionId) return state;
      return {
        ...state,
        notices: pushNotice(state.notices, {
          id: `compact-status:${frame.eventId}`,
          kind: "compaction",
          tone: frame.state === "failed" ? "err" : frame.state === "success" ? "ok" : "warn",
          title: `压缩进度：${frame.state}`,
          detail: frame.error ?? "",
          timestamp: now,
        }),
      };
    case "run-usage":
      if (frame.sessionId !== state.sessionId) return state;
      return { ...state, latestTurn: frame.turn };
    case "subscription-quota":
      if (frame.sessionId !== state.sessionId) return state;
      return {
        ...state,
        quotas: { ...state.quotas, [frame.quota.rateLimitType]: frame.quota },
      };
    case "elicitation":
      if (frame.interaction.sessionId !== state.sessionId) return state;
      if (state.elicitations.some((e) => e.interactionId === frame.interaction.interactionId)) return state;
      return { ...state, elicitations: [...state.elicitations, frame.interaction] };
    case "elicitation.resolved":
      if (frame.sessionId !== state.sessionId) return state;
      return {
        ...state,
        elicitations: state.elicitations.filter((e) => e.interactionId !== frame.interactionId),
      };
    case "workspace-invalidated":
      if (frame.sessionId !== state.sessionId) return state;
      return { ...state, workspaceVersion: state.workspaceVersion + 1 };
    default:
      return state;
  }
}

export function sessionDisplayTitle(session: { title: string; cwd: string; projectDirName: string; sessionId: string }): string {
  const cleaned = cleanSingleLine(session.title);
  if (cleaned !== "") return cleaned;
  const parts = session.cwd.split("/").filter(Boolean);
  return parts[parts.length - 1] || session.projectDirName || session.sessionId.slice(0, 8);
}

export function sessionVisualBadge(
  status: SessionStatus,
  hasPendingApproval: boolean,
): { icon: string; label: string; tone: Tone } {
  if (hasPendingApproval) return { icon: "⚠", label: "待审批", tone: "warn" };
  switch (status) {
    case "daemon-driving":
      return { icon: "●", label: "运行中", tone: "ok" };
    case "terminal-driving":
      return { icon: "◐", label: "终端占用", tone: "warn" };
    case "idle":
      return { icon: "○", label: "空闲", tone: "muted" };
  }
}

export const PERMISSION_MODE_META: Array<{
  mode: PermissionMode;
  short: string;
  label: string;
  desc: string;
}> = [
  { mode: "default", short: "标准", label: "default (标准审批)", desc: "写文件与执行命令前按规则逐项请求批准" },
  { mode: "acceptEdits", short: "自动改码", label: "acceptEdits (自动接受文件编辑)", desc: "自动允许文件读写编辑，Bash 命令仍需审批" },
  { mode: "plan", short: "规划", label: "plan (只读规划模式)", desc: "先只读调研并输出方案卡，批准后才开始改动" },
  { mode: "auto", short: "自动审核", label: "auto (原生分类器自动审核)", desc: "由 Claude Code 原生安全分类器自动评估并放行常规操作" },
  { mode: "bypassPermissions", short: "全放行", label: "bypassPermissions (跳过权限拦截)", desc: "跳过工具审批（仅限受信任的隔离环境）" },
];

export function formatPermissionMode(mode: string | undefined): string {
  if (!mode) return "default (标准)";
  const found = PERMISSION_MODE_META.find((m) => m.mode === mode);
  return found ? `${found.mode} (${found.short})` : mode;
}

export function filterApprovalsForSession(pending: ApprovalCard[], sessionId: string): ApprovalCard[] {
  return pending.filter((c) => c.sessionId === sessionId);
}
