// 内置 Tailscale 助手（cr-tailscale-helper，Go）的契约：定位可执行文件、解析 stdout 快照、校验发布地址。
//
// IPC：daemon 用 `--state-dir/--hostname/--target/--port` 启动子进程，stdin EOF 表示干净退出；
// helper 只在 stdout 逐行输出 JSON 快照。daemon 不读取 helper 的任何凭据，也不把授权地址转给业务接口。

import { existsSync, statSync } from "node:fs";
import { isIPv4 } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { isTailscaleAddress } from "../pair.js";

export const HELPER_NAME = "cr-tailscale-helper";

/** 助手唯一允许在 stdout 输出的状态。 */
export type HelperState = "starting" | "needs-login" | "needs-approval" | "running" | "stopped" | "unavailable";

export interface HelperSnapshot {
  state: HelperState;
  /** 设备授权地址，只在 needs-login / needs-approval 且是官方地址时保留。 */
  authURL?: string;
  /** tailnet IPv4，只在 running 且合法时保留。 */
  ipv4?: string;
}

const HELPER_STATES: ReadonlySet<string> = new Set<HelperState>([
  "starting", "needs-login", "needs-approval", "running", "stopped", "unavailable",
]);
const AUTH_PREFIX = "https://login.tailscale.com/";
/** 单行快照上限：超出视为不可信输入，直接忽略。 */
export const MAX_SNAPSHOT_LINE_LENGTH = 8 * 1024;
const MAX_AUTH_URL_LENGTH = 2_048;

/** 只接受官方设备授权地址；业务和 relay 响应永远不返回它。 */
export function isOfficialAuthUrl(value: string): boolean {
  if (value.length > MAX_AUTH_URL_LENGTH || !value.startsWith(AUTH_PREFIX)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "login.tailscale.com"
      && url.username === "" && url.password === "" && url.hash === "" && url.pathname.length > 1;
  } catch {
    return false;
  }
}

/** 解析一行 stdout；格式、状态、授权地址或 IPv4 不合规时返回 undefined。 */
export function parseHelperSnapshot(line: string): HelperSnapshot | undefined {
  if (line.length === 0 || line.length > MAX_SNAPSHOT_LINE_LENGTH) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const state = record.state;
  if (typeof state !== "string" || !HELPER_STATES.has(state)) return undefined;
  const snapshot: HelperSnapshot = { state: state as HelperState };
  const authURL = record.authURL;
  if (typeof authURL === "string" && (state === "needs-login" || state === "needs-approval") && isOfficialAuthUrl(authURL)) {
    snapshot.authURL = authURL;
  }
  const ipv4 = record.ipv4;
  if (state === "running" && typeof ipv4 === "string" && isIPv4(ipv4) && isTailscaleAddress(ipv4)) snapshot.ipv4 = ipv4;
  return snapshot;
}

/** 发布的地址：唯一、校验过的 100.64/10 直连 base，端口沿用业务监听端口。 */
export function embeddedBase(ipv4: string | undefined, port: number): string | undefined {
  if (ipv4 === undefined || !isIPv4(ipv4) || !isTailscaleAddress(ipv4)) return undefined;
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65_535) return undefined;
  return `http://${ipv4}:${port}`;
}

/**
 * helper 转发的本机目标：业务监听地址 + 真实端口。
 * 助手只接受字面地址，所以通配地址和 `localhost` 都映射到回环，字面 IPv6 加方括号。
 */
export function localTargetAddress(host: string, port: number): string {
  let address = host.trim();
  if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
  if (address === "" || address === "0.0.0.0" || address === "::" || address === "::0" || address === "localhost") {
    address = "127.0.0.1";
  }
  return address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
}

export interface HelperLookupOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  /** daemon 入口模块所在目录；打包后是 `dist/`。缺省用当前模块目录（源码运行）。 */
  entryDir?: string;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * 助手可执行文件的固定候选位置（不逐级向上搜索）：
 *   1. `<入口目录>/bin/darwin-<arch>/cr-tailscale-helper`：打包后的 dist/daemon.js 与 dist/bin/ 同级；
 *   2. `<入口目录>/../bin/...`：入口被拆到 `dist/chunks/` 时的同级 dist/bin；
 *   3. `<入口目录>/../../../dist/npm/dist/bin/...`：源码运行（packages/daemon/src）的构建产物。
 * 另有 CR_TAILSCALE_HELPER（必须绝对路径）供开发与测试显式覆盖。只发布 macOS 助手。
 */
export function helperCandidates(entryDir: string, arch: string = process.arch): string[] {
  const dir = `darwin-${arch}`;
  return [
    join(entryDir, "bin", dir, HELPER_NAME),
    join(entryDir, "..", "bin", dir, HELPER_NAME),
    join(entryDir, "..", "..", "..", "dist", "npm", "dist", "bin", dir, HELPER_NAME),
  ];
}

export function resolveHelperExecutable(options: HelperLookupOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const override = env.CR_TAILSCALE_HELPER?.trim();
  if (override !== undefined && override !== "") return isAbsolute(override) ? override : undefined;
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  const entryDir = options.entryDir ?? dirname(fileURLToPath(import.meta.url));
  for (const candidate of helperCandidates(entryDir, options.arch ?? process.arch)) {
    if (existsSync(candidate) && isFile(candidate)) return candidate;
  }
  return undefined;
}
