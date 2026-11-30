// daemon 配置：环境变量 → 结构化配置（变量表见 docs/api-contract.md）。
//
// 缺 BRIDGE_TOKEN 抛 ConfigError 由入口拒绝启动；数值变量非法同样拒启
// （静默回退默认值会掩盖配置错误，宁可启动失败）。

import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";

import { deriveDeviceId, isDeviceId, isDeviceKey } from "@claude-remote/relay/protocol";
import type { PushLocale } from "@claude-remote/push-gateway/protocol";

// Replaced only by the npm release build; source builds have no author's address.
declare const __PUSH_GATEWAY_URL__: string;

export class ConfigError extends Error {}

/** relay 接入参数（RELAY_*，由 `cr relay` 管理）。 */
export interface RelaySettings {
  /** 规范化后的 relay 地址：无末尾斜杠、无 query/fragment。 */
  url: string;
  secret: string;
  deviceId: string;
  deviceKey: string;
}

export interface DaemonConfig {
  token: string;
  daemonId: string;
  host: string;
  port: number;
  dataDir: string;
  adminSocketPath: string;
  projectsDir: string;
  /** 手机端上传文件的落盘目录（daemon 按 sessionId 分子目录）。 */
  uploadsDir: string;
  cooldownMs: number;
  interactionsDbPath: string;
  permissionTimeoutMs: number;
  /** 守护进程 X25519 私钥（base64 32 字节）；未配置时关闭 E2EE。由 cr setup 写入 DAEMON_E2EE_PRIVATE_KEY。 */
  e2eePrivateKeyB64?: string;
  barkUrl?: string;
  ntfyUrl?: string;
  pushGatewayUrl?: string;
  notifyLocale?: PushLocale;
  /** 已启用的 relay；未配置或关闭时为空数组。 */
  relays: RelaySettings[];
}

function readString(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function readInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = readString(env, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(`${key} must be a positive integer, got: ${raw}`);
  }
  return value;
}

/** 与 relay 服务端 RELAY_SECRET 的最短长度一致（packages/relay/src/config.ts）。 */
export const MIN_RELAY_SECRET_LENGTH = 32;

/**
 * relay 地址规范化：必须 https；http 只允许 localhost / 127.0.0.1（本地测试）。
 * 不允许账号密码、query、fragment。非法返回 undefined。
 */
export function normalizeRelayUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return undefined;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return undefined;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * relay 密钥会进 Authorization 头：只接受可见 ASCII。
 * 它以不加引号的形式写进 .env，process.loadEnvFile 会把 # 之后当注释、并处理引号与反斜杠，故一并排除。
 */
export function isRelaySecret(value: string): boolean {
  return value.length >= MIN_RELAY_SECRET_LENGTH && /^[\x21-\x7e]+$/.test(value) && !/["'`#\\]/.test(value);
}

/** 手机经 relay 访问这台 Mac 的 base；配对二维码、connect-info、connector 状态共用。 */
export function relayBase(settings: Pick<RelaySettings, "url" | "deviceId">): string {
  return `${settings.url}/d/${settings.deviceId}`;
}

/** relay 编号从无后缀的第一项开始，后续必须连续。 */
export function relayConfigIndexes(env: NodeJS.ProcessEnv): number[] {
  const indexes = new Set<number>();
  for (const key of Object.keys(env)) {
    const match = /^RELAY_(?:URL|SECRET)(?:_(\d+))?$/.exec(key);
    if (match === null || env[key] === undefined) continue;
    const suffix = match[1];
    if (suffix === undefined && readString(env, key) === undefined) continue;
    const index = suffix === undefined ? 1 : Number(suffix);
    if (!Number.isSafeInteger(index) || index < 1 || (suffix !== undefined && (index < 2 || String(index) !== suffix))) {
      throw new ConfigError(`relay ${suffix}: invalid config key ${key} (use RELAY_URL, then RELAY_URL_2, ...)`);
    }
    indexes.add(index);
  }
  const sorted = [...indexes].sort((a, b) => a - b);
  for (const [offset, index] of sorted.entries()) {
    if (index !== offset + 1) throw new ConfigError(`relay ${offset + 1}: missing config (relay numbering must be consecutive)`);
  }
  return sorted;
}

/** 未启用时返回空数组；非法或不完整的 relay 配置拒绝启动。 */
export function loadRelaySettings(env: NodeJS.ProcessEnv = process.env): RelaySettings[] {
  const enabled = readString(env, "RELAY_ENABLED") ?? "on";
  if (enabled !== "on" && enabled !== "off") throw new ConfigError(`RELAY_ENABLED must be on or off, got: ${enabled}`);
  if (enabled === "off") return [];
  const indexes = relayConfigIndexes(env);
  const urls = new Set<string>();
  const entries = indexes.map((index) => {
    const suffix = index === 1 ? "" : `_${index}`;
    const rawUrl = readString(env, `RELAY_URL${suffix}`);
    const secret = readString(env, `RELAY_SECRET${suffix}`);
    if (rawUrl === undefined || secret === undefined) {
      throw new ConfigError(`relay ${index}: RELAY_URL${suffix} and RELAY_SECRET${suffix} are both required`);
    }
    const url = normalizeRelayUrl(rawUrl);
    if (url === undefined) {
      throw new ConfigError(`relay ${index}: RELAY_URL${suffix} must be an https:// URL (http:// only for localhost / 127.0.0.1), without query or credentials`);
    }
    if (!isRelaySecret(secret)) {
      throw new ConfigError(`relay ${index}: RELAY_SECRET${suffix} must be at least ${MIN_RELAY_SECRET_LENGTH} printable ASCII characters`);
    }
    if (urls.has(url)) throw new ConfigError(`relay ${index}: duplicate relay URL ${url}`);
    urls.add(url);
    return { url, secret };
  });
  if (entries.length === 0) return [];
  const deviceId = readString(env, "RELAY_DEVICE_ID");
  const deviceKey = readString(env, "RELAY_DEVICE_KEY");
  if (deviceId === undefined || deviceKey === undefined) return [];
  if (!isDeviceId(deviceId)) throw new ConfigError("RELAY_DEVICE_ID is malformed (managed by cr relay)");
  if (!isDeviceKey(deviceKey)) throw new ConfigError("RELAY_DEVICE_KEY is malformed (managed by cr relay)");
  if (deriveDeviceId(deviceKey) !== deviceId) {
    throw new ConfigError("RELAY_DEVICE_ID does not match RELAY_DEVICE_KEY (run cr relay add again)");
  }
  return entries.map((entry) => ({ ...entry, deviceId, deviceKey }));
}

function normalizeDaemonId(value: string): string {
  const id = value.trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    throw new ConfigError("DAEMON_ID must be a UUID");
  }
  return id;
}

function dataDirFor(envFile: string): string {
  return resolve(dirname(envFile), ".data");
}

/** daemon 和 cr 共用；相对覆盖路径以配置文件所在目录为基准。 */
export function resolveAdminSocketPath(
  envFile: string,
  override?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const configured = override?.trim() || undefined;
  if (platform === "win32") {
    const prefix = "\\\\.\\pipe\\";
    const id = createHash("sha256").update(dataDirFor(envFile).toLowerCase()).digest("hex").slice(0, 16);
    const path = configured ?? `${prefix}claude-remote-admin-${id}`;
    if (!path.toLowerCase().startsWith(prefix) || !/^[\w.-]+$/.test(path.slice(prefix.length))) {
      throw new ConfigError("ADMIN_SOCKET_PATH must name a local Windows Named Pipe (\\\\.\\pipe\\<name>)");
    }
    return path;
  }
  const path = configured === undefined ? join(dataDirFor(envFile), "admin.sock") : resolve(dirname(envFile), configured);
  // sun_path includes the terminating NUL. Reject paths that Node would silently truncate.
  const maxBytes = platform === "linux" ? 107 : 103;
  if (path.includes("\0") || Buffer.byteLength(path) > maxBytes) {
    throw new ConfigError(`admin socket path must fit in ${maxBytes} UTF-8 bytes without NUL; set ADMIN_SOCKET_PATH to a shorter filesystem path`);
  }
  return path;
}

export function ensureDaemonId(envFile: string, configured?: string): string {
  if (configured?.trim()) return normalizeDaemonId(configured);

  const dir = dataDirFor(envFile);
  const file = join(dir, "DAEMON_ID");
  try {
    return normalizeDaemonId(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const id = randomUUID();
  const temp = join(dir, `.daemon-id-${id}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(temp, `${id}\n`, { flag: "wx", mode: 0o600 });
  try {
    // An overlapping setup or daemon start can publish its UUID first.
    linkSync(temp, file);
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return normalizeDaemonId(readFileSync(file, "utf8"));
  } finally {
    unlinkSync(temp);
  }
}

export function claudeProjectsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join((env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude")).normalize("NFC"), "projects");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const token = readString(env, "BRIDGE_TOKEN");
  if (token === undefined) {
    throw new ConfigError("BRIDGE_TOKEN is required (see .env.example); refusing to start");
  }
  const port = readInt(env, "BRIDGE_PORT", 8787);
  if (port > 65535) throw new ConfigError(`BRIDGE_PORT out of range: ${port}`);

  const dbPath = readString(env, "INTERACTIONS_DB_PATH") ?? join(".data", "interactions.sqlite");
  const barkUrl = readString(env, "BARK_URL");
  const ntfyUrl = readString(env, "NTFY_URL");
  const releasePushUrl = typeof __PUSH_GATEWAY_URL__ === "string" ? __PUSH_GATEWAY_URL__.trim() : "";
  const pushSetting = readString(env, "PUSH_GATEWAY_URL") ?? releasePushUrl;
  const pushGatewayUrl = pushSetting === "" || pushSetting === "off" ? undefined : normalizeRelayUrl(pushSetting);
  if (pushSetting && pushSetting !== "off" && (pushGatewayUrl === undefined || new URL(pushGatewayUrl).origin !== pushGatewayUrl)) {
    throw new ConfigError("PUSH_GATEWAY_URL must be an HTTPS origin (HTTP only on loopback), or off");
  }
  const notifyLocale = readString(env, "NOTIFY_LOCALE") ?? "zh";
  if (notifyLocale !== "zh" && notifyLocale !== "en") throw new ConfigError("NOTIFY_LOCALE must be zh or en");
  const relays = loadRelaySettings(env);
  const envFile = readString(env, "CLAUDE_REMOTE_ENV_FILE") ?? ".env";
  const adminSocketPath = resolveAdminSocketPath(envFile, env.ADMIN_SOCKET_PATH);
  const e2eePrivateKeyB64 = readString(env, "DAEMON_E2EE_PRIVATE_KEY");
  if (e2eePrivateKeyB64 !== undefined) {
    const raw = Buffer.from(e2eePrivateKeyB64, "base64");
    if (raw.length !== 32) throw new ConfigError(`DAEMON_E2EE_PRIVATE_KEY must be base64 of 32 bytes, got ${raw.length}`);
  }
  return {
    token,
    daemonId: ensureDaemonId(envFile, env.DAEMON_ID),
    host: readString(env, "BRIDGE_HOST") ?? "127.0.0.1",
    port,
    dataDir: dataDirFor(envFile),
    adminSocketPath,
    projectsDir: readString(env, "CLAUDE_PROJECTS_DIR") ?? claudeProjectsDir(env),
    uploadsDir: readString(env, "UPLOADS_DIR") ?? join(homedir(), ".claude-remote", "uploads"),
    cooldownMs: readInt(env, "ACTIVITY_COOLDOWN_MS", 120_000),
    interactionsDbPath: dbPath === ":memory:" || isAbsolute(dbPath) ? dbPath : join(process.cwd(), dbPath),
    permissionTimeoutMs: readInt(env, "PERMISSION_TIMEOUT_MS", 300_000),
    ...(e2eePrivateKeyB64 === undefined ? {} : { e2eePrivateKeyB64 }),
    ...(barkUrl === undefined ? {} : { barkUrl }),
    ...(ntfyUrl === undefined ? {} : { ntfyUrl }),
    ...(pushGatewayUrl === undefined ? {} : { pushGatewayUrl }),
    notifyLocale,
    relays,
  };
}
