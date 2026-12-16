// TUI 的外部依赖接口：真实实现由 main 装配，测试注入假实现。

import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { promisify } from "node:util";

import type { PairInfo } from "@claude-remote/daemon/pair";
import type { Api, EventStream, ServerFrame, SessionSummary, TailscaleStatus } from "../api.js";
import {
  autostartEnabled,
  claudeBin,
  makeContext,
  runContextRelay,
  snapshot,
  terminalQr,
  waitHealthy,
  type Context,
  type DaemonSnapshot as ServiceSnapshot,
} from "../daemon-control.js";
import { connectEvents } from "../api.js";
import { findField, readConfig, rotateToken, setConfig, type ConfigField, type ConfigKey, type ConfigValue } from "../config.js";
import { loadCliEnv, type InstallMode, type TokenSource } from "../env.js";
import { inspectRelayConfig, probeRelayHealth, type RelayConfigInspection } from "../relay.js";
import { configureTailscaleServe, type TailscaleSetupResult } from "../tailscale.js";
import { runningBase } from "../tailscale-embedded.js";

export type ApiLike = Pick<Api, "search" | "messages" | "send" | "abort" | "decide" | "pending">
  & Partial<
    Pick<
      Api,
      | "steer"
      | "editSteer"
      | "cancelSteer"
      | "sendSteerNow"
      | "sessions"
      | "projects"
      | "models"
      | "effortLevels"
      | "commands"
      | "subagentRoles"
      | "createSession"
      | "sessionState"
      | "renameSession"
      | "forkSession"
      | "release"
      | "context"
      | "compact"
      | "usage"
      | "checkpoints"
      | "rewind"
      | "btw"
      | "workspace"
      | "extensions"
      | "reconnectMcp"
      | "reloadPlugins"
      | "stopTask"
      | "subagents"
      | "subagentMessages"
    >
  >;

export type PairingDetails = Pick<PairInfo, "bases" | "token" | "embeddedTailscaleBase"> & { qr: string | undefined };

export type DaemonSnapshot = ServiceSnapshot & {
  embedded?: Pick<TailscaleStatus, "state" | "enabled" | "base" | "helperMissing">;
  adminSocketOk?: boolean;
};

export interface EmbeddedControls {
  status: (signal: AbortSignal) => Promise<TailscaleStatus>;
  login: (signal: AbortSignal) => Promise<TailscaleStatus>;
  off: (signal: AbortSignal) => Promise<TailscaleStatus>;
  openBrowser: (url: string, signal: AbortSignal) => Promise<void>;
}

export interface EnvMeta {
  mode: InstallMode;
  envFile: string;
  logFile: string;
  adminSocketPath: string;
  port: number;
  tokenSource: TokenSource;
  e2eePublicKey?: string;
}

export interface TuiDeps {
  baseUrl: string;
  listenHost?: string;
  ownsDaemon?: () => boolean;
  e2eeEnabled?: boolean;
  envMeta?: EnvMeta;
  copyToClipboard?: (text: string) => Promise<void>;
  api: ApiLike | undefined;
  snapshot: (signal?: AbortSignal, withSessions?: boolean) => Promise<DaemonSnapshot>;
  connect: ((handlers: { onFrame: (f: ServerFrame) => void; onConnection?: (up: boolean) => void }) => EventStream) | undefined;
  control: {
    available: boolean;
    up: (signal?: AbortSignal) => Promise<boolean>;
    down: (signal?: AbortSignal) => Promise<void>;
    restart: (signal?: AbortSignal) => Promise<boolean>;
    restartConfigured?: (signal?: AbortSignal) => Promise<boolean>;
    setAutostart?: (on: boolean, signal?: AbortSignal) => Promise<boolean>;
  };
  relay: (args: string[], out: (line: string) => void, signal: AbortSignal) => Promise<number>;
  inspectRelays?: () => RelayConfigInspection;
  probeRelayUrl?: (url: string, signal?: AbortSignal) => Promise<{ ok: boolean; latencyMs: number; detail: string }>;
  refreshChannels?: (signal?: AbortSignal) => Promise<boolean>;
  pair: (signal?: AbortSignal) => Promise<PairingDetails | undefined>;
  configureTailscale: (out: (line: string) => void, signal: AbortSignal) => Promise<TailscaleSetupResult>;
  embedded?: EmbeddedControls;
  localChannels?: (signal: AbortSignal) => Promise<string[]>;
  claudeVersion?: (signal: AbortSignal) => Promise<string>;
  readLogTail: (maxLines: number) => string[];
  config: {
    read: () => ConfigValue[];
    /** raw 为展示单位；空字符串恢复默认。校验失败抛错。 */
    set: (field: ConfigField, raw: string) => void;
    rotateToken: () => void;
  };
}

/** 读文件尾部若干行（只读最后 256KB，日志再大也不卡）。 */
export function readTailLines(file: string, maxLines: number): string[] {
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    const length = Math.min(size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    fd = openSync(file, "r");
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split(/\r?\n/);
    if (lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-maxLines);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function copyWithCommand(cmd: string, args: string[], text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `${cmd} 退出码 ${code ?? "unknown"}`));
    });
    child.stdin?.end(text, "utf8");
  });
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (process.platform === "darwin") {
    await copyWithCommand("pbcopy", [], text);
    return;
  }
  if (process.platform === "win32") {
    await copyWithCommand("clip", [], text);
    return;
  }
  try {
    await copyWithCommand("wl-copy", [], text);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      await copyWithCommand("xclip", ["-selection", "clipboard"], text);
    } else {
      throw error;
    }
  }
}

export function realDeps(ctx: Context): TuiDeps {
  const darwin = process.platform === "darwin";
  const token = ctx.env.token;
  const configured = (): Context => ({
    ...ctx,
    env: loadCliEnv({ install: { mode: ctx.env.mode, root: ctx.env.repoDir } }),
  });

  const setAutostart = async (on: boolean, signal?: AbortSignal): Promise<boolean> => {
    const field = findField("autostart");
    if (!field) throw new Error("未找到 autostart 配置项");
    setConfig(ctx.env.envFile, field, on ? "on" : "off");
    const next = makeContext(loadCliEnv({ install: { mode: ctx.env.mode, root: ctx.env.repoDir } }));
    if (on && darwin) {
      if (ctx.attached.ownedPid !== undefined) await ctx.attached.stop(signal);
      await next.launchd.up(signal);
      return waitHealthy(next, undefined, signal);
    }
    if (darwin && (next.launchd.isLoaded() || existsSync(next.launchd.plistPath))) {
      await next.launchd.uninstall();
    }
    const how = await ctx.attached.ensure(() => waitHealthy(next, undefined, signal), signal);
    return how === "started" ? true : waitHealthy(next, undefined, signal);
  };

  return {
    baseUrl: ctx.env.baseUrl,
    listenHost: ctx.env.host,
    ownsDaemon: () => ctx.attached.ownedPid !== undefined,
    e2eeEnabled: Boolean(ctx.env.e2eeDesktopPublicKey),
    envMeta: {
      mode: ctx.env.mode,
      envFile: ctx.env.envFile,
      logFile: ctx.env.logFile,
      adminSocketPath: ctx.env.adminSocketPath,
      port: ctx.env.port,
      tokenSource: ctx.env.tokenSource,
      ...(ctx.env.e2eeDesktopPublicKey ? { e2eePublicKey: ctx.env.e2eeDesktopPublicKey } : {}),
    },
    copyToClipboard: copyTextToClipboard,
    api: ctx.api,
    snapshot: async (signal, withSessions = true) => {
      const adminTimeout = AbortSignal.any([AbortSignal.timeout(1200), ...(signal ? [signal] : [])]);
      const [snap, node, adminOk] = await Promise.all([
        snapshot(ctx, { withSessions, ...(signal === undefined ? {} : { signal }) }),
        darwin ? ctx.admin.tailscaleStatus(adminTimeout).catch(() => undefined) : undefined,
        ctx.admin.pairInfo(adminTimeout).then(() => true, () => false),
      ]);
      signal?.throwIfAborted();
      if (!snap.reachable || snap.unauthorized) return snap;
      const result: DaemonSnapshot = { ...snap, ...(adminOk ? { adminSocketOk: true } : { adminSocketOk: false }) };
      if (!node) return result;
      // 快照绝不携带设备授权链接或助手错误详情。
      const base = runningBase(node);
      return {
        ...result,
        embedded: {
          state: node.state,
          enabled: node.enabled,
          ...(node.helperMissing ? { helperMissing: true } : {}),
          ...(base ? { base } : {}),
        },
      };
    },
    ...(darwin
      ? {
          embedded: {
            status: (signal) => ctx.admin.tailscaleStatus(signal),
            login: (signal) => ctx.admin.tailscaleLogin(signal),
            off: (signal) => ctx.admin.tailscaleOff(signal),
            openBrowser: async (url, signal) => {
              await promisify(execFile)("/usr/bin/open", [url], { signal, timeout: 5000 });
            },
          },
        }
      : {}),
    connect:
      token === undefined
        ? undefined
        : (handlers) => connectEvents(ctx.env.baseUrl, token, handlers, ctx.env.e2eeDesktopPublicKey),
    control: autostartEnabled(ctx.env)
      ? {
          available: darwin,
          up: async (signal) => {
            await ctx.launchd.up(signal);
            return waitHealthy(ctx, undefined, signal);
          },
          down: (signal) => ctx.launchd.down(signal),
          restart: async (signal) => {
            await ctx.launchd.restart(signal);
            return waitHealthy(ctx, undefined, signal);
          },
          restartConfigured: async (signal) => {
            const next = configured();
            await ctx.launchd.restart(signal);
            return waitHealthy(next, undefined, signal);
          },
          setAutostart,
        }
      : {
          // 随 cr 运行：启停的是 cr 拉起的子进程
          available: true,
          up: async (signal) => {
            if ((await ctx.attached.ensure(() => waitHealthy(ctx, undefined, signal), signal)) !== "started") {
              return waitHealthy(ctx, undefined, signal);
            }
            return true;
          },
          down: async (signal) => {
            await ctx.attached.stop(signal);
          },
          restart: (signal) => ctx.attached.restart(() => waitHealthy(ctx, undefined, signal), signal),
          restartConfigured: (signal) => {
            const next = configured();
            return ctx.attached.restart(() => waitHealthy(next, undefined, signal), signal);
          },
          setAutostart,
        },
    relay: (args, out, signal) => runContextRelay(ctx, args, out, signal),
    inspectRelays: () => inspectRelayConfig(ctx.env.envFile),
    probeRelayUrl: (url, signal) => probeRelayHealth(url, fetch, signal),
    refreshChannels: async (signal) => {
      const { ok } = await ctx.admin.refreshChannels(signal);
      return ok;
    },
    configureTailscale: (out, signal) => configureTailscaleServe(ctx, out, signal),
    localChannels: async (signal) => (await ctx.admin.pairInfo(signal)).bases,
    claudeVersion: async (signal) => {
      const { stdout } = await promisify(execFile)(claudeBin(ctx.env.envFile), ["--version"], {
        signal,
        timeout: 2500,
        encoding: "utf8",
        maxBuffer: 16 * 1024,
      });
      const version = stdout.trim().split("\n", 1)[0];
      if (!version) throw new Error("未返回版本");
      return version;
    },
    pair: async (signal) => {
      const info = await ctx.admin.pairInfo(signal);
      signal?.throwIfAborted();
      if (info.bases.length === 0) return undefined;
      // 候选地址太多时配对 URI 会超过二维码容量，仍可用同一组地址和令牌手动配对。
      const qr = await terminalQr(info).catch(() => undefined);
      signal?.throwIfAborted();
      return {
        qr,
        bases: info.bases,
        token: info.token,
        ...(info.embeddedTailscaleBase ? { embeddedTailscaleBase: info.embeddedTailscaleBase } : {}),
      };
    },
    readLogTail: (n) => readTailLines(ctx.env.logFile, n),
    config: {
      read: () => readConfig(ctx.env.envFile),
      set: (field, raw) => setConfig(ctx.env.envFile, field, raw),
      rotateToken: () => void rotateToken(ctx.env.envFile),
    },
  };
}

export type { ConfigField, ConfigKey, ConfigValue, SessionSummary };
