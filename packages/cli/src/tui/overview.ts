import { hostname } from "node:os";

import type { ApprovalCard, SessionStatus, SessionSummary } from "../api.js";
import { scanChannels, type ChannelScan } from "./channels.js";
import type { DaemonSnapshot } from "./deps.js";
import type { Language } from "./language.js";
import { plainText } from "./text.js";

export type OverviewRow = { label: string; status: string; tone: "online" | "warning" | "muted" | "error" };

export type OverviewData = {
  host: string;
  daemon: string;
  online: boolean;
  sessionCount: string;
  approvalCount: string;
  notice?: string;
  channels: OverviewRow[];
  recent: (OverviewRow & { sessionId: string })[];
  setup: boolean;
};

export interface OverviewSource {
  snap: DaemonSnapshot | undefined;
  statuses?: ReadonlyMap<string, SessionStatus>;
  pending?: readonly ApprovalCard[];
  connected?: boolean;
  listenHost?: string | undefined;
  host?: string | undefined;
  language?: Language;
}

function clean(value: string | undefined): string {
  return plainText(value ?? "").replace(/\s+/g, " ").trim();
}

function countText(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "--";
  return String(Math.max(0, Math.trunc(value))).padStart(2, "0");
}

function daemonText(snap: DaemonSnapshot | undefined, language: Language): string {
  const zh = language === "zh";
  if (snap === undefined) return zh ? "连接中" : "Connecting";
  if (snap.unauthorized) return zh ? "令牌不匹配" : "Token mismatch";
  if (!snap.reachable) return zh ? "离线" : "Offline";
  return zh ? "运行中" : "Running";
}

function sessionTitle(session: SessionSummary, language: Language): string {
  const title = clean(session.title);
  if (title !== "") return title;
  const cwd = clean(session.cwd).replace(/[\\/]+$/, "");
  const project = cwd.split(/[\\/]/).pop();
  if (project !== undefined && project !== "") return clean(project);
  const directory = clean(session.projectDirName);
  if (directory !== "") return directory;
  return language === "zh" ? "未命名会话" : "Untitled session";
}

export function sessionRow(
  session: SessionSummary,
  statuses: ReadonlyMap<string, SessionStatus> | undefined,
  pending: readonly ApprovalCard[],
  language: Language = "en",
): OverviewRow {
  const zh = language === "zh";
  const label = sessionTitle(session, language);
  if (pending.some((card) => card.sessionId === session.sessionId)) {
    return { label, status: zh ? "待审批" : "Waiting", tone: "warning" };
  }
  const status = statuses?.get(session.sessionId) ?? session.status;
  if (status === "daemon-driving") return { label, status: zh ? "运行中" : "Working", tone: "online" };
  if (status === "terminal-driving") return { label, status: zh ? "终端" : "Terminal", tone: "warning" };
  return { label, status: zh ? "空闲" : "Idle", tone: "muted" };
}

function channelRows(snap: DaemonSnapshot | undefined, scan: ChannelScan | undefined, language: Language): OverviewRow[] {
  if (scan === undefined) return [];
  const zh = language === "zh";
  const rows: OverviewRow[] = [];
  const { candidates, relays, embeddedBase } = scan;

  if (candidates.some((entry) => entry.kind === "lan")) {
    rows.push({ label: zh ? "局域网" : "LAN", status: zh ? "已就绪" : "Ready", tone: "online" });
  }
  if (candidates.some((entry) => entry.url === embeddedBase)) {
    rows.push({ label: "Tailscale", status: zh ? "已就绪" : "Ready", tone: "online" });
  } else if (candidates.some((entry) => entry.kind === "tailscale" || entry.kind === "tailscale-ip")) {
    rows.push({ label: "Tailscale", status: zh ? "已检测" : "Detected", tone: "muted" });
  } else if (snap?.embedded?.enabled) {
    const state = snap.embedded.state;
    const status = zh
      ? (state === "needs-login" ? "需要登录" : state === "needs-approval" ? "需要批准"
        : state === "starting" ? "启动中" : state === "running" ? "未就绪" : "已关闭")
      : (state === "needs-login" ? "Needs login" : state === "needs-approval" ? "Needs approval"
        : state === "starting" ? "Starting" : state === "running" ? "Not ready" : "Off");
    rows.push({ label: "Tailscale", status, tone: status === (zh ? "已关闭" : "Off") ? "muted" : "warning" });
  }

  if (snap?.relayConfigError) {
    const raw = clean(snap.relayConfigError);
    const detail = zh
      ? (raw === "" ? "错误" : raw)
      : (snap.relayConfigError === "配置无效" ? "Invalid config" : raw);
    rows.push({ label: "Relay", status: detail === "" ? (zh ? "错误" : "Error") : detail, tone: "error" });
  } else if (relays.length > 0) {
    const active = relays.filter((relay) => relay.state !== "disabled");
    const connected = active.filter((relay) => relay.state === "connected").length;
    const errored = active.filter((relay) => relay.state === "error").length;
    if (active.length === 0) rows.push({ label: "Relay", status: zh ? "已禁用" : "Disabled", tone: "muted" });
    else if (errored > 0) rows.push({ label: "Relay", status: zh ? "错误" : "Error", tone: "error" });
    else if (connected === active.length) rows.push({ label: "Relay", status: zh ? "已连接" : "Connected", tone: "online" });
    else rows.push({ label: "Relay", status: zh ? "连接中" : "Connecting", tone: "warning" });
  } else if (snap?.relayFile?.configured) {
    rows.push({
      label: "Relay",
      status: zh ? (snap.relayFile.enabled ? "待启用" : "已禁用") : (snap.relayFile.enabled ? "Pending" : "Disabled"),
      tone: snap.relayFile.enabled ? "warning" : "muted",
    });
  }
  if (candidates.some((entry) => entry.kind === "direct")) {
    rows.push({ label: zh ? "直连" : "Direct", status: zh ? "已发现" : "Detected", tone: "muted" });
  }
  return rows;
}

function noticeText(
  snap: DaemonSnapshot | undefined,
  online: boolean,
  setup: boolean,
  connected: boolean,
  language: Language,
): string | undefined {
  const zh = language === "zh";
  const parts: string[] = [];
  if (snap?.hosting === "attached") {
    parts.push(zh ? "退出控制台将停止本机服务" : "Quitting stops the daemon");
  }
  if (snap?.unauthorized) {
    parts.push(zh ? "令牌不匹配，请在设置中检查令牌" : "Token mismatch — check the token in Settings");
  } else if (snap !== undefined && !snap.reachable) {
    parts.push(zh ? "服务离线，请打开连接进行诊断" : "Daemon offline — open Connections to diagnose");
  } else if (online) {
    const relayFailed = !!snap?.relayConfigError || snap?.connect?.relays.some((relay) => relay.state === "error");
    if (relayFailed) {
      parts.push(zh ? "Relay 异常，请打开连接进行诊断" : "Relay error — open Connections to diagnose");
    } else if (setup) {
      parts.push(zh ? "尚未配置手机访问，请打开设备配对进行设置" : "No phone route yet — open Pair device to set up");
    }
    if (!connected) {
      parts.push(zh ? "实时更新已断开，正在重新连接" : "Live updates disconnected — reconnecting");
    }
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Build the control center overview from live daemon/WS state. Defaults to English. */
export function buildOverview(source: OverviewSource): OverviewData {
  const { snap, statuses, listenHost, host } = source;
  const language: Language = source.language ?? "en";
  const zh = language === "zh";
  const pending = source.pending ?? snap?.pending ?? [];
  const connected = source.connected === true;
  const online = snap?.reachable === true && !snap.unauthorized;
  const scan = scanChannels(snap, listenHost);
  const setup = online && snap?.connect !== undefined && scan !== undefined && !scan.hasMobileRoute;
  const recent = online && snap !== undefined
    ? [...snap.sessions].sort((a, b) => b.lastActiveAt - a.lastActiveAt).slice(0, 3)
      .map((session) => ({ ...sessionRow(session, statuses, pending, language), sessionId: session.sessionId }))
    : [];
  const notice = noticeText(snap, online, setup, connected, language);
  return {
    host: clean(host ?? hostname()) || (zh ? "本机" : "local"),
    daemon: daemonText(snap, language),
    online,
    sessionCount: online ? countText(snap?.totalSessions) : "--",
    approvalCount: online ? countText(snap?.pendingUnavailable === true ? undefined : pending.length) : "--",
    ...(notice === undefined ? {} : { notice }),
    channels: channelRows(snap, scan, language),
    recent,
    setup,
  };
}
