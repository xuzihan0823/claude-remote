import { isIP } from "node:net";

import type { RelayStatus } from "../api.js";
import { runningBase } from "../tailscale-embedded.js";
import type { DaemonSnapshot } from "./deps.js";

export type ChannelKind = "tailscale" | "relay" | "tailscale-ip" | "lan" | "loopback" | "direct";

export interface ChannelEntry {
  url: string;
  kind: ChannelKind;
  badge: string;
  order: number;
}

function isTailscaleCgnat(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return first === 100 && second >= 64 && second <= 127;
}

function isPrivateLanIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const lower = ip.toLowerCase();
    return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:");
  }
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Classify a pairing/connect URL for clear display and priority sorting. */
export function classifyChannel(url: string, relayBases?: ReadonlySet<string>): ChannelEntry {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }

  if (relayBases?.has(url) || (parsed !== undefined && /\/d\/[a-z2-7]{10,}\b/i.test(parsed.pathname))) {
    return { url, kind: "relay", badge: "Relay 公网", order: 1 };
  }
  if (parsed !== undefined) {
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (parsed.protocol === "https:" && host.endsWith(".ts.net")) {
      return { url, kind: "tailscale", badge: "Tailscale 推荐", order: 0 };
    }
    if (isTailscaleCgnat(host)) {
      return { url, kind: "tailscale-ip", badge: "Tailscale IP", order: 2 };
    }
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
      return { url, kind: "loopback", badge: "仅本机", order: 5 };
    }
    if (host.endsWith(".local") || isPrivateLanIp(host)) {
      return { url, kind: "lan", badge: "局域网直连", order: 3 };
    }
  }
  return { url, kind: "direct", badge: "直连地址", order: 4 };
}

export function sortChannels(bases: readonly string[], relayBases?: ReadonlySet<string>, embeddedBase?: string): ChannelEntry[] {
  return bases
    .map((url) => classifyChannel(url, relayBases))
    .map((entry) => entry.kind === "tailscale-ip" && entry.url === embeddedBase
      ? { ...entry, badge: "内置 Tailscale", order: -1 } : entry)
    .sort((a, b) => a.order - b.order);
}

export interface ChannelScan {
  summary: string;
  hasMobileRoute: boolean;
  entries: ChannelEntry[];
  candidates: ChannelEntry[];
  relays: RelayStatus[];
  embeddedBase: string | undefined;
}

/** Classify and filter channels with the same rules used by pairing and diagnostics. */
export function scanChannels(snap: DaemonSnapshot | undefined, listenHost?: string, bases?: string[]): ChannelScan | undefined {
  if (snap === undefined || !snap.reachable || snap.unauthorized) return undefined;

  const relays = snap.connect?.relays ?? [];
  const relayBases = new Set(relays.flatMap((relay) => (relay.base ? [relay.base] : [])));
  const localOnly = listenHost === "localhost" || listenHost === "::1" || listenHost?.startsWith("127.");
  const embeddedBase = runningBase(snap.embedded);
  const entries = sortChannels(bases ?? snap.connect?.bases ?? [], relayBases, embeddedBase);
  const candidates = entries.filter((e) => {
    if (e.kind === "loopback") return false;
    if (e.kind === "relay") return relays.some((r) => r.base === e.url && r.state === "connected");
    if (e.url === embeddedBase || e.kind === "tailscale" || !listenHost) return true;
    if (localOnly) return false;
    if (listenHost === "0.0.0.0" || listenHost === "::") return true;
    try { return new URL(e.url).hostname.replace(/^\[|\]$/g, "") === listenHost; } catch { return false; }
  });
  const parts: string[] = [];

  if (candidates.some((e) => e.url === embeddedBase)) parts.push("内置 Tailscale 已就绪");
  else if (candidates.some((e) => e.kind === "tailscale" || e.kind === "tailscale-ip")) parts.push("Tailscale 已发现地址");
  else if (snap.embedded?.enabled) {
    const state = snap.embedded.state;
    parts.push(state === "needs-login" ? "内置 Tailscale 待授权" : state === "needs-approval" ? "内置 Tailscale 待批准"
      : state === "starting" ? "内置 Tailscale 启动中" : "内置 Tailscale 未就绪");
  }

  if (snap.relayConfigError) {
    parts.push(`Relay ${snap.relayConfigError}`);
  } else if (relays.length > 0) {
    const connected = relays.filter((r) => r.state === "connected").length;
    const errored = relays.filter((r) => r.state === "error").length;
    if (connected === relays.length) parts.push(`Relay ${connected}/${relays.length} 已连接`);
    else if (errored > 0) parts.push(`Relay ${connected}/${relays.length}（${errored} 个异常）`);
    else parts.push(`Relay ${connected}/${relays.length} 连接中`);
  } else if (snap.relayFile?.configured) {
    parts.push(snap.relayFile.enabled ? "Relay 待加载" : "Relay 已停用");
  }

  if (candidates.some((e) => e.kind === "lan")) parts.push("局域网已发现地址");
  if (candidates.some((e) => e.kind === "direct")) parts.push("已发现直连地址");

  const hasMobileRoute = candidates.length > 0 || relays.some((r) => r.state === "connected");
  if (parts.length === 0) {
    return {
      summary: snap.connect === undefined && !bases ? "通道状态未知" : "尚未设置",
      hasMobileRoute: false,
      entries,
      candidates,
      relays,
      embeddedBase,
    };
  }
  return { summary: parts.join(" · "), hasMobileRoute, entries, candidates, relays, embeddedBase };
}

/** pairBases also enumerates network interfaces on loopback-only hosts.
 * Neither those addresses nor a disconnected relay prove remote access. */
export function summarizeChannels(snap: DaemonSnapshot | undefined, listenHost?: string, bases?: string[]): {
  summary: string;
  hasMobileRoute: boolean;
  entries: ChannelEntry[];
} {
  if (snap === undefined) {
    return { summary: "连接中…", hasMobileRoute: false, entries: [] };
  }
  if (!snap.reachable) {
    return { summary: "daemon 未运行", hasMobileRoute: false, entries: [] };
  }
  if (snap.unauthorized) {
    return { summary: "token 不匹配，无法读取通道", hasMobileRoute: false, entries: [] };
  }
  const scan = scanChannels(snap, listenHost, bases);
  if (scan === undefined) return { summary: "连接中…", hasMobileRoute: false, entries: [] };
  return { summary: scan.summary, hasMobileRoute: scan.hasMobileRoute, entries: scan.entries };
}
