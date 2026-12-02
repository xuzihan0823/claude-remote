import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import { normalizeTailscaleServeUrl, TAILSCALE_SERVE_URL } from "@claude-remote/daemon/pair";

import { Api } from "./api.js";
import { editEnvFile, removeDotenvKey } from "./config.js";
import type { Context } from "./daemon-control.js";
import { upsertDotenv } from "./env.js";

const exec = promisify(execFile);
export interface TailscaleSetupResult {
  base: string;
  refreshed: boolean;
}

interface ServeConfig {
  TCP?: Record<string, { HTTPS?: boolean }>;
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
  AllowFunnel?: Record<string, boolean>;
  Foreground?: Record<string, ServeConfig>;
}

function findPrivateServeBase(config: ServeConfig, target: string): string | undefined {
  for (const [hostPort, site] of Object.entries(config.Web ?? {})) {
    const port = hostPort.split(":").at(-1) ?? "";
    if (!config.TCP?.[port]?.HTTPS || config.AllowFunnel?.[hostPort]) continue;
    const handlers = site.Handlers ?? {};
    const proxy = handlers["/"]?.Proxy;
    if (proxy === undefined || proxy.replace(/^http:\/\/localhost:/, "http://127.0.0.1:").replace(/\/$/, "") !== target) continue;
    // Reuse a root proxy only when another mount cannot intercept Claude Remote requests.
    if (Object.keys(handlers).length !== 1) continue;
    const base = normalizeTailscaleServeUrl(`https://${hostPort}`);
    if (base !== undefined) return base;
  }
  return undefined;
}

function availableServePort(config: ServeConfig): number | undefined {
  const configs = [config, ...Object.values(config.Foreground ?? {})];
  return [443, 8443].find((port) => configs.every((entry) => {
    const sites = [...Object.keys(entry.Web ?? {}), ...Object.keys(entry.AllowFunnel ?? {})];
    return !entry.TCP?.[port] && !sites.some((hostPort) => hostPort.endsWith(`:${port}`));
  }));
}

async function connectedCli(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  const appBin = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  const candidates = existsSync(appBin) ? ["tailscale", appBin] : ["tailscale"];
  for (const bin of candidates) {
    try {
      const { stdout } = await exec(bin, ["status", "--json", "--peers=false"], { env, signal, timeout: 5_000, killSignal: "SIGKILL" });
      if ((JSON.parse(stdout) as { BackendState?: string } | null)?.BackendState === "Running") return bin;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
    }
    throw new Error("Tailscale 尚未连接。请在 Mac 上连接 Tailscale 后重试。");
  }
  throw new Error("未找到 Tailscale。请先安装 Tailscale 并连接到 tailnet。");
}

async function serveStatus(bin: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<ServeConfig> {
  try {
    const { stdout } = await exec(bin, ["serve", "status", "--json"], { env, signal, timeout: 5_000, killSignal: "SIGKILL" });
    return (JSON.parse(stdout) as ServeConfig | null) ?? {};
  } catch {
    signal?.throwIfAborted();
    throw new Error("无法读取 Tailscale Serve 状态。请在 Mac 上打开 Tailscale、连接到 tailnet 后重试。");
  }
}

// Serve may wait for browser consent. The shell inherits its terminal, while Ink owns stdin
// and reads both output streams so it can display the authorization link immediately.
function enableServe(bin: string, args: string[], env: NodeJS.ProcessEnv, onLine?: (line: string) => void, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: onLine ? ["ignore", "pipe", "pipe"] : "inherit" });
    if (onLine) {
      for (const stream of [child.stdout, child.stderr]) {
        if (stream) createInterface({ input: stream, crlfDelay: Infinity }).on("line", onLine);
      }
    }
    const cancel = (): void => { child.kill("SIGKILL"); };
    signal?.addEventListener("abort", cancel, { once: true });
    let failure: Error | undefined;
    child.once("error", (error) => { failure = error; });
    child.once("close", (code) => {
      signal?.removeEventListener("abort", cancel);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code !== 0) reject(new Error("Tailscale Serve 配置未完成。请按提示处理后重试。"));
      else resolve();
    });
  });
}

export async function configureTailscaleServe(ctx: Context, onLine?: (line: string) => void, signal?: AbortSignal): Promise<TailscaleSetupResult> {
  signal?.throwIfAborted();
  const { port, token, envFile } = ctx.env;
  if (token === undefined) throw new Error("没有找到 BRIDGE_TOKEN，先运行 cr");
  const target = `http://127.0.0.1:${port}`;
  const api = new Api(target, token, 2_000);
  try {
    if (!(await api.health(signal)).ok) throw new Error("unexpected health response");
  } catch {
    signal?.throwIfAborted();
    throw new Error("Serve 连不到本机 daemon。请保持 cr 运行。如果此前绑定了 Tailscale IP，请用 cr config set host 127.0.0.1，生效后再试。");
  }

  const env = { ...process.env, TAILSCALE_BE_CLI: "1" };
  const bin = await connectedCli(env, signal);
  const current = await serveStatus(bin, env, signal);
  let base = findPrivateServeBase(current, target);
  if (base === undefined) {
    const httpsPort = availableServePort(current);
    if (httpsPort === undefined) throw new Error("Tailscale Serve 的 443 和 8443 端口已占用。请先为 daemon 配置一个独立的 HTTPS Serve 地址，再重试。");
    await enableServe(bin, ["serve", "--bg", `--https=${httpsPort}`, target], env, onLine, signal);
    base = findPrivateServeBase(await serveStatus(bin, env, signal), target);
    if (base === undefined) throw new Error("尚未找到指向 daemon 的私有 HTTPS Serve 地址。如有授权链接，请在浏览器完成授权后重试。");
  }

  signal?.throwIfAborted();
  const serveBase = base;
  editEnvFile(envFile, (config) => upsertDotenv(removeDotenvKey(config, TAILSCALE_SERVE_URL), TAILSCALE_SERVE_URL, serveBase));
  // The address is committed. Finish the bounded admin notification even if the user leaves the page.
  try {
    const { ok } = await ctx.admin.refreshChannels();
    return { base, refreshed: ok };
  } catch {
    return { base, refreshed: false };
  }
}
