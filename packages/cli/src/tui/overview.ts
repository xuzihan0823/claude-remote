import { hostname } from "node:os";

import type { ApprovalCard, SessionStatus, SessionSummary } from "../api.js";
import { scanChannels, type ChannelScan } from "./channels.js";
import type { DaemonSnapshot } from "./deps.js";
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
  recent: OverviewRow[];
  setup: boolean;
};

export interface OverviewSource {
  snap: DaemonSnapshot | undefined;
  statuses?: ReadonlyMap<string, SessionStatus>;
  pending?: readonly ApprovalCard[];
  connected?: boolean;
  listenHost?: string | undefined;
  host?: string | undefined;
}

function clean(value: string | undefined): string {
  return plainText(value ?? "").replace(/\s+/g, " ").trim();
}

function countText(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "--";
  return String(Math.max(0, Math.trunc(value))).padStart(2, "0");
}

function daemonText(snap: DaemonSnapshot | undefined): string {
  if (snap === undefined) return "Connecting";
  if (snap.unauthorized) return "Token mismatch";
  if (!snap.reachable) return "Offline";
  return "Running";
}

function sessionTitle(session: SessionSummary): string {
  const title = clean(session.title);
  if (title !== "") return title;
  const cwd = clean(session.cwd).replace(/[\\/]+$/, "");
  const project = cwd.split(/[\\/]/).pop();
  if (project !== undefined && project !== "") return clean(project);
  const directory = clean(session.projectDirName);
  return directory !== "" ? directory : "Untitled session";
}

function sessionRow(session: SessionSummary, statuses: ReadonlyMap<string, SessionStatus> | undefined, pending: readonly ApprovalCard[]): OverviewRow {
  const label = sessionTitle(session);
  if (pending.some((card) => card.sessionId === session.sessionId)) {
    return { label, status: "Waiting", tone: "warning" };
  }
  const status = statuses?.get(session.sessionId) ?? session.status;
  if (status === "daemon-driving") return { label, status: "Working", tone: "online" };
  if (status === "terminal-driving") return { label, status: "Terminal", tone: "warning" };
  return { label, status: "Idle", tone: "muted" };
}

function channelRows(snap: DaemonSnapshot | undefined, scan: ChannelScan | undefined): OverviewRow[] {
  if (scan === undefined) return [];
  const rows: OverviewRow[] = [];
  const { candidates, relays, embeddedBase } = scan;

  if (candidates.some((entry) => entry.kind === "lan")) {
    rows.push({ label: "LAN", status: "Ready", tone: "online" });
  }
  if (candidates.some((entry) => entry.url === embeddedBase)) {
    rows.push({ label: "Tailscale", status: "Ready", tone: "online" });
  } else if (candidates.some((entry) => entry.kind === "tailscale" || entry.kind === "tailscale-ip")) {
    rows.push({ label: "Tailscale", status: "Detected", tone: "muted" });
  } else if (snap?.embedded?.enabled) {
    const state = snap.embedded.state;
    const status = state === "needs-login" ? "Needs login" : state === "needs-approval" ? "Needs approval"
      : state === "starting" ? "Starting" : state === "running" ? "Not ready" : "Off";
    rows.push({ label: "Tailscale", status, tone: status === "Off" ? "muted" : "warning" });
  }

  if (snap?.relayConfigError) {
    const detail = snap.relayConfigError === "配置无效" ? "Invalid config" : clean(snap.relayConfigError);
    rows.push({ label: "Relay", status: detail === "" ? "Error" : detail, tone: "error" });
  } else if (relays.length > 0) {
    const active = relays.filter((relay) => relay.state !== "disabled");
    const connected = active.filter((relay) => relay.state === "connected").length;
    const errored = active.filter((relay) => relay.state === "error").length;
    if (active.length === 0) rows.push({ label: "Relay", status: "Disabled", tone: "muted" });
    else if (errored > 0) rows.push({ label: "Relay", status: "Error", tone: "error" });
    else if (connected === active.length) rows.push({ label: "Relay", status: "Connected", tone: "online" });
    else rows.push({ label: "Relay", status: "Connecting", tone: "warning" });
  } else if (snap?.relayFile?.configured) {
    rows.push({
      label: "Relay",
      status: snap.relayFile.enabled ? "Pending" : "Disabled",
      tone: snap.relayFile.enabled ? "warning" : "muted",
    });
  }
  if (candidates.some((entry) => entry.kind === "direct")) {
    rows.push({ label: "Direct", status: "Detected", tone: "muted" });
  }
  return rows;
}

function noticeText(
  snap: DaemonSnapshot | undefined,
  online: boolean,
  setup: boolean,
  connected: boolean,
): string | undefined {
  const parts: string[] = [];
  if (snap?.hosting === "attached") parts.push("Quitting stops the daemon");
  if (snap?.unauthorized) {
    parts.push("Token mismatch — check the token in Settings");
  } else if (snap !== undefined && !snap.reachable) {
    parts.push("Daemon offline — open Connections to diagnose");
  } else if (online) {
    const relayFailed = !!snap?.relayConfigError || snap?.connect?.relays.some((relay) => relay.state === "error");
    if (relayFailed) parts.push("Relay error — open Connections to diagnose");
    else if (setup) parts.push("No phone route yet — open Pair device to set up");
    if (!connected) parts.push("Live updates disconnected — reconnecting");
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Build the English control center overview from live daemon/WS state. */
export function buildOverview(source: OverviewSource): OverviewData {
  const { snap, statuses, listenHost, host } = source;
  const pending = source.pending ?? snap?.pending ?? [];
  const connected = source.connected === true;
  const online = snap?.reachable === true && !snap.unauthorized;
  const scan = scanChannels(snap, listenHost);
  const setup = online && snap?.connect !== undefined && scan !== undefined && !scan.hasMobileRoute;
  const recent = online && snap !== undefined
    ? [...snap.sessions].sort((a, b) => b.lastActiveAt - a.lastActiveAt).slice(0, 3)
      .map((session) => sessionRow(session, statuses, pending))
    : [];
  const notice = noticeText(snap, online, setup, connected);
  return {
    host: clean(host ?? hostname()) || "local",
    daemon: daemonText(snap),
    online,
    sessionCount: online ? countText(snap?.totalSessions) : "--",
    approvalCount: online ? countText(snap?.pendingUnavailable === true ? undefined : pending.length) : "--",
    ...(notice === undefined ? {} : { notice }),
    channels: channelRows(snap, scan),
    recent,
    setup,
  };
}
