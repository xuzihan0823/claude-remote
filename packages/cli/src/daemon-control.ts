// daemon 控制与状态探测：子命令和 TUI 共用。

import { execFileSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { loadRelaySettings, relayBase } from "@claude-remote/daemon/config";
import { isLoopbackAddress, pairBases, pairPayload, readTailscaleServeUrl, type PairInfo } from "@claude-remote/daemon/pair";

import { AdminApi, AdminSocketError, Api, ApiError, type ApprovalCard, type ConnectInfo, type SessionSummary } from "./api.js";
import { AttachedDaemon } from "./attached.js";
import { readDotenv, type CliEnv } from "./env.js";
import { Launchd, packageProgram, repoProgram, type LaunchdState, type LaunchProgram } from "./launchd.js";
import { readRelayFile, runRelay, type RelayFileState, type RestartResult } from "./relay.js";

export interface Context {
  env: CliEnv;
  launchd: Launchd;
  /** 开机自启关闭时：daemon 随 cr 运行。 */
  attached: AttachedDaemon;
  api: Api | undefined;
  admin: AdminApi;
}

/** 开机自启（launchd 托管）是否打开：.env 的 AUTOSTART=on；默认关，daemon 随 cr 启停。非 macOS 永远随 cr。 */
export function autostartEnabled(env: CliEnv): boolean {
  return process.platform === "darwin" && readDotenv(env.envFile).AUTOSTART === "on";
}

// 同一个 cr 进程里 ctx 会因 reload 重建，但子进程归属必须延续：按 pidFile 复用实例
const attachedByPidFile = new Map<string, { daemon: AttachedDaemon; target: { baseUrl: string; program: () => LaunchProgram } }>();

export function makeContext(env: CliEnv): Context {
  const program = (): LaunchProgram => {
    const launch = env.mode === "repo"
      ? repoProgram(env.repoDir)
      : packageProgram({
          nodePath: process.execPath,
          daemonEntry: env.daemonEntry,
          dataDir: env.dataDir,
          envFile: env.envFile,
          claudeBin: readDotenv(env.envFile).CLAUDE_BIN,
          home: homedir(),
        });
    // launchd does not inherit the cr process environment.
    if (process.env.ADMIN_SOCKET_PATH !== undefined) launch.env.ADMIN_SOCKET_PATH = env.adminSocketPath;
    return launch;
  };
  const pidFile = join(env.logDir, "daemon.pid");
  let entry = attachedByPidFile.get(pidFile);
  if (entry === undefined) {
    const target = { baseUrl: env.baseUrl, program };
    const daemon = new AttachedDaemon({
      program: () => target.program(),
      logFile: env.logFile,
      pidFile,
      healthy: (signal) => probeHealth(target.baseUrl, signal),
      waitHealthy: () => waitHealthyUrl(target.baseUrl),
    });
    entry = { daemon, target };
    attachedByPidFile.set(pidFile, entry);
  } else {
    entry.target.baseUrl = env.baseUrl;
    entry.target.program = program;
  }
  return {
    env,
    launchd: new Launchd({ logFile: env.logFile, program }),
    attached: entry.daemon,
    api: env.token === undefined ? undefined : new Api(env.baseUrl, env.token),
    admin: new AdminApi(env.adminSocketPath),
  };
}

/**
 * 进 TUI 前按开机自启开关把 daemon 摆到对的状态：
 *  - 开：交给 launchd（先停掉本进程拉起的子进程，避免抢端口）；
 *  - 关：launchd 若还装着就卸掉（不再开机自启），再由 cr 拉起子进程，cr 退出时一起停。
 * 返回一句给用户看的说明（无事发生时为 undefined）。
 */
export async function ensureDaemon(ctx: Context): Promise<string | undefined> {
  if (autostartEnabled(ctx.env)) {
    if (ctx.attached.ownedPid !== undefined) await ctx.attached.stop();
    const { alreadyRunning } = await ctx.launchd.up();
    if (!alreadyRunning) await waitHealthy(ctx);
    return alreadyRunning ? undefined : "daemon 已交给 launchd（开机自启）";
  }
  let note: string | undefined;
  if (process.platform === "darwin" && (ctx.launchd.isLoaded() || existsSync(ctx.launchd.plistPath))) {
    await ctx.launchd.uninstall();
    note = "已取消开机自启，daemon 改为随 cr 运行";
  }
  const how = await ctx.attached.ensure();
  if (how === "started") return note ?? "daemon 已随 cr 启动，退出 cr 时一起停止";
  return note;
}

async function probeHealth(baseUrl: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const timeout = AbortSignal.timeout(1000);
    const res = await fetch(`${baseUrl}/api/health`, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    return res.status === 200 || res.status === 401;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

async function waitHealthyUrl(baseUrl: string, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeHealth(baseUrl)) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

/** ps etime（[[dd-]hh:]mm:ss）→ 毫秒。 */
export function parseEtime(text: string): number | undefined {
  const match = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(text);
  if (match === null) return undefined;
  const [, d = "0", h = "0", m = "0", s = "0"] = match;
  return (((Number(d) * 24 + Number(h)) * 60 + Number(m)) * 60 + Number(s)) * 1000;
}

function processUptime(pid: number): number | undefined {
  try {
    return parseEtime(execFileSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8" }));
  } catch {
    return undefined;
  }
}

export interface DaemonSnapshot {
  launchd: LaunchdState;
  /** daemon HTTP 可达。 */
  reachable: boolean;
  /** 可达但 token 不对。 */
  unauthorized: boolean;
  version?: string;
  claudeCliVersion?: string;
  daemonId?: string;
  hostname?: string;
  pid?: number;
  uptimeMs?: number;
  hosting?: "launchd" | "attached" | "external";
  sessions: SessionSummary[];
  totalSessions?: number;
  pending: ApprovalCard[];
  /** pending 请求失败：列表已清空以拒绝陈旧决策，首页计数显示未知。 */
  pendingUnavailable?: boolean;
  /** daemon 报告的候选地址与 relay 状态（旧 daemon 没有该接口时缺省）。 */
  connect?: ConnectInfo;
  /** 配置文件里的 relay 设置（daemon 没在跑时也能展示）。 */
  relayFile?: RelayFileState;
  relayConfigError?: string;
  error?: string;
}

export async function snapshot(ctx: Context, opts: { withSessions?: boolean; signal?: AbortSignal } = {}): Promise<DaemonSnapshot> {
  const launchd = process.platform === "darwin" ? ctx.launchd.status() : { loaded: false, installed: false };
  const pid = launchd.pid ?? ctx.attached.ownedPid;
  const snap: DaemonSnapshot = {
    launchd,
    hosting: launchd.loaded ? "launchd" : ctx.attached.ownedPid !== undefined ? "attached" : "external",
    ...(pid === undefined ? {} : { pid }),
    reachable: false,
    unauthorized: false,
    sessions: [],
    pending: [],
  };
  try {
    snap.relayFile = readRelayFile(ctx.env.envFile);
  } catch {
    snap.relayConfigError = "配置无效";
  }
  if (pid !== undefined) {
    const up = processUptime(pid);
    if (up !== undefined) snap.uptimeMs = up;
  }
  if (ctx.api === undefined) {
    snap.error = "没有找到 BRIDGE_TOKEN（先运行 cr setup）";
    return snap;
  }
  try {
    const health = await ctx.api.health(opts.signal);
    opts.signal?.throwIfAborted();
    snap.reachable = true;
    snap.version = health.version;
    snap.claudeCliVersion = health.claudeCliVersion;
    if (health.daemonId) snap.daemonId = health.daemonId;
    if (health.hostname) snap.hostname = health.hostname;
    const [sessions, pending, connect] = await Promise.allSettled([
      opts.withSessions === false ? Promise.resolve(undefined) : ctx.api.sessions(200, 0, opts.signal),
      ctx.api.pending(opts.signal),
      ctx.api.connectInfo(opts.signal),
    ]);
    opts.signal?.throwIfAborted();
    for (const result of [sessions, pending, connect]) {
      if (result.status === "rejected" && result.reason instanceof ApiError && result.reason.status === 401) throw result.reason;
    }
    if (sessions.status === "fulfilled" && sessions.value !== undefined) {
      snap.sessions = sessions.value.sessions;
      snap.totalSessions = sessions.value.total;
    } else if (sessions.status === "rejected") {
      snap.error = sessions.reason instanceof Error ? sessions.reason.message : String(sessions.reason);
    }
    if (pending.status === "fulfilled") snap.pending = pending.value;
    else snap.pendingUnavailable = true;
    if (connect.status === "fulfilled") snap.connect = connect.value;
  } catch (error) {
    opts.signal?.throwIfAborted();
    if (error instanceof ApiError && error.status === 401) {
      snap.reachable = true;
      snap.unauthorized = true;
      snap.error = "token 与 daemon 不一致（检查 .env 的 BRIDGE_TOKEN）";
    } else {
      snap.error = error instanceof Error ? error.message : String(error);
    }
  }
  return snap;
}

export async function waitHealthy(ctx: Context, timeoutMs = 20_000, signal?: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (await probeHealth(ctx.env.baseUrl, signal)) return true;
    await delay(500, undefined, signal ? { signal } : {});
  }
  return false;
}

/** 配置文件里已启用的 relay 地址；非法配置由 daemon 拒启并报错。 */
export function configuredRelayBases(envFile: string): string[] {
  try {
    return loadRelaySettings(readDotenv(envFile)).map(relayBase);
  } catch {
    return [];
  }
}

/** Fallback for status diagnostics while the daemon is offline. */
export function configuredPairBases(env: CliEnv): string[] {
  const base = readTailscaleServeUrl(env.envFile);
  const loopbackOnly = env.host === "localhost" || isLoopbackAddress(env.host);
  const serve = base === undefined ? undefined : { base, loopbackOnly };
  return pairBases(env.port, configuredRelayBases(env.envFile), serve);
}

/**
 * 改了 RELAY_* 之后让 daemon 重新读配置。launchd 托管时直接重启；
 * 随 cr 运行的 daemon 归拉起它的那个 cr 进程，这里不能代为重启（新进程会随本命令退出而停止）。
 */
export async function restartForRelay(ctx: Context, signal?: AbortSignal): Promise<RestartResult> {
  signal?.throwIfAborted();
  if (process.platform === "darwin" && ctx.launchd.isLoaded()) {
    await ctx.launchd.restart(signal);
    return (await waitHealthy(ctx, undefined, signal)) ? { kind: "restarted" } : { kind: "unhealthy" };
  }
  if (!(await probeHealth(ctx.env.baseUrl, signal))) return { kind: "skipped", note: "已保存。daemon 没在运行：下次启动（打开 cr）时生效" };
  return { kind: "skipped", note: "已保存，重启 daemon 后生效。若 daemon 随 cr 运行，请在该控制台中按 / 搜索 restart 并确认重启。" };
}

export function runContextRelay(
  ctx: Context,
  args: string[],
  out: (line: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  const api = ctx.api;
  return runRelay(args, {
    envFile: ctx.env.envFile,
    out,
    fetch,
    ...(signal === undefined ? {} : { signal }),
    restart: () => restartForRelay(ctx, signal),
    reload: async () => {
      if (api === undefined) return { kind: "inactive", note: "已保存。没有找到 BRIDGE_TOKEN，启动 daemon 后生效" };
      try {
        await ctx.admin.reloadRelay(signal);
        return { kind: "reloaded" };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ApiError) {
          if (error.status === 404) return { kind: "unsupported" };
          if (error.status === 400) return { kind: "invalid", message: error.detail ?? error.code };
        }
        if (error instanceof AdminSocketError && error.unavailable && await probeHealth(ctx.env.baseUrl, signal)) {
          return { kind: "unsupported" };
        }
        const message = error instanceof Error ? error.message : String(error);
        return { kind: "inactive", note: `已保存。${message}` };
      }
    },
    connectInfo: () => {
      if (api === undefined) return Promise.reject(new Error("没有找到 BRIDGE_TOKEN，先运行 cr setup"));
      return api.connectInfo(signal);
    },
  });
}

export { pairPayload };

export async function terminalQr(info: PairInfo): Promise<string> {
  const QRCode = (await import("qrcode")).default;
  return QRCode.toString(pairPayload(info), { type: "terminal", small: true });
}


/** claude 可执行文件：环境变量 CLAUDE_BIN > .env 里的 CLAUDE_BIN（cr config set claude）> PATH。 */
export function claudeBin(envFile: string): string {
  return process.env.CLAUDE_BIN?.trim() || readDotenv(envFile).CLAUDE_BIN || "claude";
}

/**
 * 在当前终端接管会话（claude --resume），返回子进程退出码。
 * cwd 必须是会话原始目录：claude 按 cwd 编码目录查找会话文件。
 */
export async function resumeInTerminal(session: Pick<SessionSummary, "sessionId" | "cwd">, envFile: string): Promise<number> {
  const { cwd } = session;
  if (!isAbsolute(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`会话原目录不可用，无法续接（${cwd || "目录未知"}）`);
  }
  AttachedDaemon.foregroundChild = true;
  return new Promise<number>((resolvePromise) => {
    const child = spawn(claudeBin(envFile), ["--resume", session.sessionId], { cwd, stdio: "inherit" });
    child.on("error", (error) => {
      console.error(`无法启动 claude：${error.message}（可用 CLAUDE_BIN 指定路径）`);
      resolvePromise(127);
    });
    child.on("exit", (code) => resolvePromise(code ?? 0));
  }).finally(() => {
    AttachedDaemon.foregroundChild = false;
  });
}
