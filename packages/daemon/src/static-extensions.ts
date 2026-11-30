import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { openRequestedFile } from "./session-file-access.js";

const MAX_CONFIG_BYTES = 16 * 1024 * 1024;
const MCP_NAME = /^[a-z\d][a-z\d_-]{0,79}$/i;
const PLUGIN_ID = /^[a-z\d][a-z\d_-]{0,79}(?:@[a-z\d][a-z\d_-]{0,79})?$/i;
type Scope = "user" | "project" | "local";
type JsonRecord = Record<string, unknown>;

export interface StaticExtensionPaths {
  configDir?: string;
  globalConfigPath?: string;
}

export interface StaticExtensions {
  status: "static";
  mcp: Array<{ name: string; source: Scope; status: "configured" | "disabled" }>;
  plugins: Array<{ name: string; source: Scope; installed: boolean; enabled?: boolean }>;
}

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}

function entries(value: unknown): Array<[string, unknown]> {
  return Object.entries(record(value) ?? {});
}

async function readConfig(root: string | undefined, path: string): Promise<JsonRecord | undefined> {
  if (root === undefined) return undefined;
  try {
    const { handle } = await openRequestedFile(root, path, MAX_CONFIG_BYTES, true);
    try {
      const stream = handle.createReadStream({ start: 0, end: MAX_CONFIG_BYTES, autoClose: false, encoding: "utf8" });
      const chunks: string[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      if (stream.bytesRead > MAX_CONFIG_BYTES) return undefined;
      return record(JSON.parse(chunks.join("").replace(/^\uFEFF/, "")));
    } finally {
      await handle.close();
    }
  } catch {
    // Skip unreadable, linked, oversized or malformed files independently.
    return undefined;
  }
}

function addNames(target: Set<string>, value: unknown): void {
  if (Array.isArray(value)) {
    for (const name of value) if (typeof name === "string" && MCP_NAME.test(name)) target.add(name);
  }
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function isServerConfig(value: unknown): boolean {
  const config = record(value);
  if (!config) return false;
  const { type, command, url } = config;
  if (type === undefined || type === "stdio") return typeof command === "string" && command.trim() !== "";
  return (type === "http" || type === "sse") && typeof url === "string" && url.trim() !== "";
}

const SCOPE_ORDER: Record<Scope, number> = { user: 0, project: 1, local: 2 };

function installationScope(value: unknown, paths: Set<string>, legacy: boolean): Scope | undefined {
  const install = record(value);
  if (!install) return undefined;
  const { scope, projectPath } = install;
  if (scope === "user" || (legacy && scope === undefined)) return "user";
  if ((scope === "project" || scope === "local") && typeof projectPath === "string" && paths.has(projectPath)) return scope;
}

export async function readStaticExtensions(cwd: string, paths: StaticExtensionPaths = {}): Promise<StaticExtensions> {
  const configDir = paths.configDir ?? process.env.CLAUDE_CONFIG_DIR?.trim();
  const userPath = resolve(configDir || join(homedir(), ".claude"));
  const globalPath = resolve(paths.globalConfigPath ?? (configDir ? join(userPath, ".claude.json") : join(homedir(), ".claude.json")));
  const [root, userRoot, globalRoot] = await Promise.all([
    isAbsolute(cwd) ? realpath(cwd).catch(() => undefined) : undefined,
    realpath(userPath).catch(() => undefined),
    realpath(dirname(globalPath)).catch(() => undefined),
  ]);
  const [global, user, projectMcp, project, local, registry] = await Promise.all([
    readConfig(globalRoot, basename(globalPath)),
    readConfig(userRoot, "settings.json"),
    readConfig(root, ".mcp.json"),
    readConfig(root, ".claude/settings.json"),
    readConfig(root, ".claude/settings.local.json"),
    readConfig(userRoot, "plugins/installed_plugins.json"),
  ]);

  const projectPaths = new Set(root === undefined ? [] : [cwd, root]);
  const projects = record(global?.projects);
  const localState = record(projects?.[cwd]) ?? (root === undefined ? undefined : record(projects?.[root]));
  const mcp = new Map<string, Scope>();
  const projectDisabled = new Set<string>();
  const disabled = new Set<string>();
  const settings = [["user", user], ["project", project], ["local", local]] as const;
  for (const [, config] of settings) addNames(projectDisabled, config?.disabledMcpjsonServers);
  addNames(projectDisabled, localState?.disabledMcpjsonServers);
  addNames(disabled, localState?.disabledMcpServers);
  for (const [source, config] of [["user", global], ["project", projectMcp], ["local", localState]] as const) {
    for (const [name, value] of entries(config?.mcpServers)) {
      if (MCP_NAME.test(name) && isServerConfig(value)) mcp.set(name, source);
    }
  }

  const plugins = new Map<string, StaticExtensions["plugins"][number]>();
  for (const [name, value] of entries(registry?.plugins)) {
    if (!PLUGIN_ID.test(name)) continue;
    const installs = Array.isArray(value) ? value : registry?.version === 1 ? [value] : [];
    for (const install of installs) {
      const source = installationScope(install, projectPaths, registry?.version === 1);
      const previous = plugins.get(name);
      if (source !== undefined && (previous === undefined || SCOPE_ORDER[source] > SCOPE_ORDER[previous.source])) {
        plugins.set(name, { name, source, installed: true });
      }
    }
  }
  for (const [source, config] of settings) {
    for (const [name, enabled] of entries(config?.enabledPlugins)) {
      if (PLUGIN_ID.test(name) && typeof enabled === "boolean") {
        plugins.set(name, { name, source, enabled, installed: plugins.get(name)?.installed ?? false });
      }
    }
  }

  return {
    status: "static",
    mcp: [...mcp].map(([name, source]): StaticExtensions["mcp"][number] => ({
      name, source, status: disabled.has(name) || (source === "project" && projectDisabled.has(name)) ? "disabled" : "configured",
    })).sort(byName),
    plugins: [...plugins.values()].sort(byName),
  };
}
