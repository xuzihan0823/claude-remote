// `cr tailscale login|status|off`：可选的内置 Tailscale 节点，本机管理端点唯一入口。
//
// login 只会把官方设备授权链接打印到当前终端（或按 --open 在系统浏览器打开），从不写入
// 配置、日志、配对码或 relay。默认关闭；关闭后删除选择标记，重启后保持关闭。

import { spawn } from "node:child_process";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import { isTailscaleAddress } from "@claude-remote/daemon/pair";
import type { TailscaleStatus } from "./api.js";
import type { Context } from "./daemon-control.js";

const DEFAULT_INTERVAL_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 300_000;
const USAGE = "用法：cr tailscale login [--open] | status | off";
const DEVICE_AUTH_PREFIX = "https://login.tailscale.com/";

export function deviceAuthLink(status: TailscaleStatus): string | undefined {
  const value = status.authURL;
  if (!status.enabled || status.state !== "needs-login" || !value?.startsWith(DEVICE_AUTH_PREFIX)
    || value.length > 2048 || /[\s\\\x00-\x1f\x7f]/u.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.origin === "https://login.tailscale.com" && !url.hash && url.pathname.length > 1 ? value : undefined;
  } catch { return undefined; }
}

export function runningBase(status: Pick<TailscaleStatus, "state" | "enabled" | "base"> | undefined): string | undefined {
  if (!status?.enabled || status.state !== "running" || !status.base) return undefined;
  try {
    const url = new URL(status.base);
    return url.protocol === "http:" && isIPv4(url.hostname) && isTailscaleAddress(url.hostname)
      && url.port !== "0" && status.base === url.origin + (url.port ? "" : ":80") ? status.base : undefined;
  } catch { return undefined; }
}

const STATE_LABEL: Record<TailscaleStatus["state"], string> = {
  disabled: "未启用",
  starting: "正在启动",
  "needs-login": "等待在浏览器完成设备授权",
  "needs-approval": "等待 tailnet 管理员批准",
  running: "运行中",
  stopped: "已停止",
  unavailable: "不可用",
};

export interface TailscaleCommandDeps {
  out?: (line: string) => void;
  /** 测试覆盖：轮询间隔与总超时。 */
  intervalMs?: number;
  timeoutMs?: number;
  /** 测试覆盖：打开授权链接。 */
  openUrl?: (url: string) => void;
}

export function describeTailscaleStatus(status: TailscaleStatus): string {
  const lines = [`内置 Tailscale：${STATE_LABEL[status.state]}（${status.state}）`];
  if (status.base !== undefined) lines.push(`配对地址：${status.base}`);
  if (status.error !== undefined) lines.push(`原因：${status.error}`);
  return lines.join("\n");
}

function openInBrowser(url: string): void {
  if (process.platform !== "darwin") return;
  const child = spawn("open", [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

export async function cmdTailscale(ctx: Context, args: string[] = [], deps: TailscaleCommandDeps = {}): Promise<void> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const [action = "status", ...options] = args;
  for (const option of options) {
    if (option !== "--open") throw new Error(USAGE);
  }
  if (action === "status") {
    if (options.length > 0) throw new Error(USAGE);
    out(describeTailscaleStatus(await ctx.admin.tailscaleStatus()));
    return;
  }
  if (action === "off") {
    if (options.length > 0) throw new Error(USAGE);
    const status = await ctx.admin.tailscaleOff();
    out(status.enabled ? describeTailscaleStatus(status) : "已关闭内置 Tailscale，配对地址已清除；重启 daemon 后仍保持关闭。");
    out("在线手机会收到 channels 通知并重新同步地址。");
    return;
  }
  if (action !== "login") throw new Error(`未知子命令：${action}\n${USAGE}`);
  await login(ctx, options.includes("--open"), out, deps);
}

async function login(
  ctx: Context,
  open: boolean,
  out: (line: string) => void,
  deps: TailscaleCommandDeps,
): Promise<void> {
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS;
  const deadline = Date.now() + (deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const openUrl = deps.openUrl ?? openInBrowser;
  let status = await ctx.admin.tailscaleLogin();
  out(describeTailscaleStatus(status));
  let printed: string | undefined;
  // 只有 running 且拿到 100.64/10 地址才算可用，否则 cr pair 会发出连不上的二维码。
  while (!runningBase(status)) {
    if (status.state === "unavailable" || status.state === "disabled") {
      throw new Error(status.error ?? "内置 Tailscale 没有启动。确认安装包含 cr-tailscale-helper 后重试。");
    }
    const authURL = deviceAuthLink(status);
    if (authURL !== undefined && authURL !== printed) {
      printed = authURL;
      out(`\n在浏览器完成 Tailscale 设备授权（仅本机可见，勿截图外传）：\n  ${authURL}`);
      if (open) openUrl(authURL);
    }
    if (Date.now() >= deadline) {
      const detail = status.state === "running" ? "节点已运行，但还没拿到 100.64/10 地址" : "等待设备授权超时";
      throw new Error(`${detail}。稍后运行 cr tailscale status 查看状态，或重新运行 cr tailscale login。`);
    }
    await delay(intervalMs);
    status = await ctx.admin.tailscaleStatus();
  }
  out(`\n内置 Tailscale 已就绪：${status.base ?? "尚未拿到 100.64/10 地址"}`);
  out("运行 cr pair 打印包含该地址的配对二维码。");
}
