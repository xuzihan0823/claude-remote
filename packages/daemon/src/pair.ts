import { readFileSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { hostname, networkInterfaces } from "node:os";
import { parseEnv } from "node:util";

export interface PairInfo {
  bases: string[];
  /** 本机管理端点标记地址来源；不写入配对 URI。 */
  embeddedTailscaleBase?: string;
  token: string;
  daemonId: string;
}

export function isLoopbackAddress(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/**
 * 管理 Socket 收到明显的代理流量时拒绝。TCP 监听与管理 Socket 的隔离独立于这些头。
 */
export function looksProxied(headers: IncomingHttpHeaders): boolean {
  const markers = [
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
    "forwarded",
    "cf-connecting-ip",
    "cf-ray",
    "cf-ipcountry",
    "cf-visitor",
    "ngrok-trace-id",
  ];
  return markers.some((name) => headers[name] !== undefined);
}

function isIpv4(address: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(address);
}

export function isTailscaleAddress(address: string): boolean {
  const [a, b] = address.split(".").map(Number);
  return a === 100 && b !== undefined && b >= 64 && b <= 127;
}

export const TAILSCALE_SERVE_URL = "TAILSCALE_SERVE_URL";

export function normalizeTailscaleServeUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.){2,}ts\.net$/.test(url.hostname)) return undefined;
    if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** CLI 与运行中的 daemon 读取同一份配置。Serve 地址变动无需重启。 */
export function readTailscaleServeUrl(envFile: string): string | undefined {
  try {
    return normalizeTailscaleServeUrl(parseEnv(readFileSync(envFile, "utf8"))[TAILSCALE_SERVE_URL] ?? "");
  } catch {
    return undefined;
  }
}

function interfaceIpv4(name: string): string | undefined {
  return networkInterfaces()[name]?.find((entry) => !entry.internal && entry.family === "IPv4" && isIpv4(entry.address))?.address;
}

export function enumeratePairBases(port: number): string[] {
  const tailscale: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!entry.internal && entry.family === "IPv4" && isTailscaleAddress(entry.address)) {
        tailscale.push(entry.address);
      }
    }
  }
  const lan = interfaceIpv4("en0");
  const localHostname = hostname().toLowerCase().endsWith(".local") ? hostname().toLowerCase() : `${hostname().toLowerCase()}.local`;
  const addresses = [...tailscale, ...(lan === undefined ? [] : [lan]), localHostname];
  return [...new Set(addresses)].map((address) => `http://${address}:${port}`);
}

/**
 * 配对和地址同步共用。Serve 已启用时，回环监听无需向手机发布无法直连的地址。
 * `embeddedBase` 是内置 Tailscale 节点在 running 时才存在的唯一地址，由 daemon 校验后传入。
 */
export function pairBases(port: number, relayBases: string[] = [], serve?: { base: string; loopbackOnly: boolean }, embeddedBase?: string): string[] {
  const direct = serve?.loopbackOnly ? [] : enumeratePairBases(port);
  return [...new Set([
    ...(serve === undefined ? [] : [serve.base]),
    ...(embeddedBase === undefined ? [] : [embeddedBase]),
    ...direct,
    ...relayBases,
  ])];
}

export function pairPayload(info: PairInfo): string {
  const bases = info.bases.map((base) => encodeURIComponent(base)).join(",");
  return `claude-remote://setup?v=1&token=${encodeURIComponent(info.token)}&bases=${bases}&daemonId=${encodeURIComponent(info.daemonId)}`;
}
