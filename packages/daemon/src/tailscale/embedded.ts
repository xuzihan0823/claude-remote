// 内置 Tailscale 节点（可选、默认关闭）：daemon 侧只管子进程生命周期与地址发布。
//
// 选择开关和节点身份都留在 daemon 数据目录（`TAILSCALE_EMBEDDED` 标记 + `tailscale/` 状态目录），
// 因此关闭可逆、重启复用同一身份。子进程只在业务监听器真正绑定后启动，退出时用 stdin EOF
// 触发干净关闭，超时再按 SIGTERM → SIGKILL 有界升级，避免拖住 daemon。

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";

import { embeddedBase, localTargetAddress, parseHelperSnapshot, resolveHelperExecutable, type HelperSnapshot } from "./helper.js";

export type EmbeddedTailscaleState =
  | "disabled" | "starting" | "needs-login" | "needs-approval" | "running" | "stopped" | "unavailable";

export interface EmbeddedTailscaleStatus {
  state: EmbeddedTailscaleState;
  /** 用户是否已选择启用（重启后从数据目录恢复）。 */
  enabled: boolean;
  /** 启用前就能提示安装包不含助手，避免写入无效开关。 */
  helperMissing?: boolean;
  /** 仅在 running 且拿到合法 100.64/10 地址时发布。 */
  base?: string;
  /** 官方设备授权地址，只出现在本机管理端点的响应里。 */
  authURL?: string;
  error?: string;
}

/** 服务端只依赖这三个动作；授权地址永远不进入业务或 relay 响应。 */
export interface EmbeddedTailscaleControl {
  status(): EmbeddedTailscaleStatus;
  login(): EmbeddedTailscaleStatus;
  disable(): EmbeddedTailscaleStatus;
}

export interface EmbeddedTailscaleOptions {
  /** daemon 数据目录（配置文件旁的 `.data`）。 */
  dataDir: string;
  daemonId: string;
  /** 业务监听器；调用方须在 TCP 端口真正绑定后才 start()。 */
  listener: () => { host: string; port: number };
  /** 发布地址出现、变化或清除时调用，用于通知在线手机重新同步通道。 */
  onBaseChange: (status: EmbeddedTailscaleStatus) => void;
  /** 测试注入：助手可执行文件与其前置参数（默认按 helper.ts 的规则查找）。 */
  helper?: () => { file: string; args: string[] } | undefined;
  /** daemon 入口模块所在目录；打包后是 `dist/`，助手就在 `dist/bin/...` 下。 */
  helperBaseDir?: string;
  /** 崩溃后的首次重试间隔，默认 1 秒，指数退避上限 30 秒。 */
  retryBaseMs?: number;
  log?: (message: string) => void;
}

const OPT_IN_FILE = "TAILSCALE_EMBEDDED";
const STATE_DIR_NAME = "tailscale";
const STOP_GRACE_MS = 5_000;
const KILL_GRACE_MS = 2_000;
const MAX_RETRY_DELAY_MS = 30_000;
/** 只想转发本机回环的 daemon 在没有原生扩展时用 PATH/TMPDIR 就够，不继承任何凭据。 */
const CHILD_ENV_KEYS = ["PATH", "TMPDIR", "TEMP", "TMP", "SystemRoot"] as const;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function optInPath(dataDir: string): string {
  return join(dataDir, OPT_IN_FILE);
}

export function embeddedStateDir(dataDir: string): string {
  return join(dataDir, STATE_DIR_NAME);
}

function readOptIn(dataDir: string): boolean {
  try {
    return readFileSync(optInPath(dataDir), "utf8").trim() === "on";
  } catch {
    return false;
  }
}

function writeOptIn(dataDir: string, enabled: boolean): void {
  const file = optInPath(dataDir);
  if (!enabled) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(file, "on\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** 节点身份目录：归当前用户、权限 0700，拒绝符号链接（helper 在里面写私钥和节点状态）。 */
function ensureStateDir(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dir = embeddedStateDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error(`内置 Tailscale 状态目录必须是普通目录：${dir}`);
  if (stat.uid !== process.getuid?.()) throw new Error(`内置 Tailscale 状态目录必须归当前用户所有：${dir}`);
  if ((stat.mode & 0o7777) !== 0o700) chmodSync(dir, 0o700);
  return dir;
}

function helperEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export class EmbeddedTailscale implements EmbeddedTailscaleControl {
  readonly #options: EmbeddedTailscaleOptions;
  #enabled: boolean;
  #state: EmbeddedTailscaleState;
  #child: ChildProcessWithoutNullStreams | undefined;
  #snapshot: HelperSnapshot | undefined;
  #error: string | undefined;
  #retry: NodeJS.Timeout | undefined;
  #attempt = 0;
  #stopping = false;
  #publishedBase: string | undefined;
  #closed = false;

  constructor(options: EmbeddedTailscaleOptions) {
    this.#options = options;
    this.#enabled = readOptIn(options.dataDir);
    this.#state = this.#enabled ? "stopped" : "disabled";
  }

  /** tailnet 里稳定的设备名；沿用 daemon 安装标识，不暴露主机名。 */
  get hostname(): string {
    return `claude-remote-${this.#options.daemonId.replace(/-/g, "").slice(0, 8)}`;
  }

  status(): EmbeddedTailscaleStatus {
    const base = this.#base();
    const authURL = this.#authURL();
    return {
      state: this.#state,
      enabled: this.#enabled,
      ...(!this.#enabled && !this.#helper() ? { helperMissing: true } : {}),
      ...(base === undefined ? {} : { base }),
      ...(authURL === undefined ? {} : { authURL }),
      ...(this.#error === undefined ? {} : { error: this.#error }),
    };
  }

  /** 业务监听器绑定后调用；未选择启用时什么都不做。 */
  start(): void {
    if (this.#closed || !this.#enabled || this.#child !== undefined) return;
    this.#attempt = 0;
    this.#launch();
  }

  /** 本机管理端点：持久化选择启用并（重新）启动节点。 */
  login(): EmbeddedTailscaleStatus {
    if (this.#closed) throw new Error("daemon 正在关闭");
    writeOptIn(this.#options.dataDir, true);
    this.#enabled = true;
    this.#error = undefined;
    this.#attempt = 0;
    this.#cancelRetry();
    if (this.#child === undefined) this.#launch();
    else if (this.#stopping) this.#state = "starting";
    return this.#publish();
  }

  /** 本机管理端点：关闭节点、立即清除发布地址，并删除选择标记（重启后保持关闭）。 */
  disable(): EmbeddedTailscaleStatus {
    // 先落盘再停机：写入失败时不能对外宣称已关闭，否则重启又会自动启用。
    writeOptIn(this.#options.dataDir, false);
    this.#enabled = false;
    this.#error = undefined;
    this.#cancelRetry();
    this.#snapshot = undefined;
    this.#state = "disabled";
    this.#stopChild();
    return this.#publish();
  }

  /** daemon 退出：先 EOF，再在 STOP_GRACE_MS / +KILL_GRACE_MS 后升级信号，等待子进程收尾。 */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#cancelRetry();
    const child = this.#child;
    this.#state = this.#enabled ? "stopped" : "disabled";
    this.#error = undefined;
    this.#stopChild();
    this.#publish();
    if (child === undefined) return;
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once("close", () => resolve());
    });
  }

  #authURL(): string | undefined {
    const state = this.#state;
    if (state !== "needs-login" && state !== "needs-approval") return undefined;
    return this.#snapshot?.authURL;
  }

  #base(): string | undefined {
    if (this.#state !== "running" || this.#child === undefined) return undefined;
    let port: number;
    try {
      ({ port } = this.#options.listener());
    } catch {
      return undefined;
    }
    return embeddedBase(this.#snapshot?.ipv4, port);
  }

  #publish(): EmbeddedTailscaleStatus {
    const status = this.status();
    if (status.base === this.#publishedBase) return status;
    this.#publishedBase = status.base;
    try {
      this.#options.onBaseChange(status);
    } catch (error) {
      this.#options.log?.(`内置 Tailscale 地址变更通知失败：${messageOf(error)}`);
    }
    return status;
  }

  #helper(): { file: string; args: string[] } | undefined {
    const injected = this.#options.helper;
    if (injected !== undefined) return injected();
    const base = this.#options.helperBaseDir;
    const file = resolveHelperExecutable(base === undefined ? {} : { entryDir: base });
    return file === undefined ? undefined : { file, args: [] };
  }

  #launch(): void {
    if (this.#closed || !this.#enabled || this.#child !== undefined) return;
    let port: number;
    let target: string;
    let stateDir: string;
    try {
      const listener = this.#options.listener();
      port = listener.port;
      if (!Number.isSafeInteger(port) || port <= 0) throw new Error("业务监听端口尚未就绪");
      target = localTargetAddress(listener.host, port);
      stateDir = ensureStateDir(this.#options.dataDir);
    } catch (error) {
      this.#fail(`内置 Tailscale 无法启动：${messageOf(error)}`);
      return;
    }
    const helper = this.#helper();
    if (helper === undefined) {
      this.#fail("未找到 cr-tailscale-helper（需要安装包自带助手，或用 CR_TAILSCALE_HELPER 指定可执行文件）");
      return;
    }
    const args = [
      ...helper.args,
      "--state-dir", stateDir,
      "--hostname", this.hostname,
      "--target", target,
      "--port", String(port),
    ];
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(helper.file, args, { stdio: ["pipe", "pipe", "pipe"], env: helperEnv(), windowsHide: true });
    } catch (error) {
      this.#fail(`内置 Tailscale 助手启动失败：${messageOf(error)}`);
      return;
    }
    this.#child = child;
    this.#snapshot = undefined;
    this.#error = undefined;
    this.#state = "starting";
    this.#publish();
    child.stdin.on("error", () => {});
    // helper 的诊断输出可能包含节点细节，不写入 daemon 日志；只消费以防管道阻塞。
    child.stderr.resume();
    createInterface({ input: child.stdout, crlfDelay: Infinity })
      .on("line", (line) => this.#onLine(child, line));
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined) {
        this.#settle(child, `内置 Tailscale 助手不可用：${error.message}`, error.code === "ENOENT");
      }
    });
    child.once("close", (code, signal) => {
      this.#settle(child, this.#error ?? `内置 Tailscale 助手已退出（${code ?? signal ?? "unknown"}）`, false);
    });
  }

  #onLine(child: ChildProcessWithoutNullStreams, line: string): void {
    if (this.#closed || this.#stopping || this.#child !== child) return;
    const snapshot = parseHelperSnapshot(line);
    if (snapshot === undefined) return;
    this.#snapshot = snapshot;
    this.#state = snapshot.state;
    this.#error = snapshot.state === "unavailable" ? "内置 Tailscale 节点不可用" : undefined;
    if (snapshot.state === "running") this.#attempt = 0;
    this.#publish();
  }

  #settle(child: ChildProcessWithoutNullStreams, message: string, permanent: boolean): void {
    if (this.#child !== child) return;
    this.#child = undefined;
    const wasStopping = this.#stopping;
    this.#stopping = false;
    this.#snapshot = undefined;
    if (this.#closed || !this.#enabled) {
      this.#state = this.#enabled ? "stopped" : "disabled";
      this.#error = undefined;
      this.#publish();
      return;
    }
    if (wasStopping) {
      this.#launch();
      return;
    }
    this.#state = "unavailable";
    this.#error = message;
    this.#publish();
    if (permanent) return;
    this.#scheduleRetry();
  }

  #fail(message: string): void {
    this.#child = undefined;
    this.#snapshot = undefined;
    this.#state = "unavailable";
    this.#error = message;
    this.#publish();
  }

  #scheduleRetry(): void {
    this.#cancelRetry();
    this.#attempt += 1;
    const base = this.#options.retryBaseMs ?? 1_000;
    const delay = Math.min(MAX_RETRY_DELAY_MS, base * 2 ** Math.min(this.#attempt - 1, 5));
    const timer = setTimeout(() => {
      this.#retry = undefined;
      this.#launch();
    }, delay);
    timer.unref();
    this.#retry = timer;
  }

  #cancelRetry(): void {
    if (this.#retry === undefined) return;
    clearTimeout(this.#retry);
    this.#retry = undefined;
  }

  #stopChild(): void {
    const child = this.#child;
    if (child === undefined || this.#stopping) return;
    this.#stopping = true;
    child.stdin.end();
    const terminate = setTimeout(() => child.kill("SIGTERM"), STOP_GRACE_MS);
    const kill = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS + KILL_GRACE_MS);
    terminate.unref();
    kill.unref();
    child.once("close", () => {
      clearTimeout(terminate);
      clearTimeout(kill);
    });
  }
}
