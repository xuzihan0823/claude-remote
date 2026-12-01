import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { EFFORT_LEVELS, type AgentDefinition } from "@claude-remote/agent-bridge";
import { parseDocument } from "yaml";

import { isModelId } from "./model-config.js";

const MAX_FILE_BYTES = 128 * 1024;
const MAX_DIRECTORY_ENTRIES = 512;
const MAX_OVERRIDES = 20;
const SUPPORTED_FIELDS = new Set([
  "name", "description", "model", "effort", "tools", "disallowedTools", "skills", "permissionMode", "maxTurns", "background",
]);
const BUILT_INS = new Map([
  "Explore", "Plan", "general-purpose", "worker", "statusline-setup", "claude-code-guide", "claude", "web-fetch",
].map((name) => [name.toLowerCase(), name]));
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const ROLE_NAME = /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_.:-]{0,255}$/u;
const ROLE_ID = /^[a-f0-9]{32}$/;
const REVISION = /^[a-f0-9]{64}$/;
const ABSOLUTE_DRIVE_PATH = /^[a-z]:\//i;
const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;

type LocalSource = "user" | "project";
type RoleSource = LocalSource | "built-in" | "plugin" | "unknown";
type ToolsSummary = "inherit" | "restricted" | "all";

interface DiskRole {
  roleId: string;
  name: string;
  source: LocalSource;
  revision: string;
  description?: string;
  descriptionDigest?: string;
  declaredModel?: string;
  toolsSummary: ToolsSummary;
  definition?: AgentDefinition;
  readOnlyReason?: string;
}

export interface RoleScan {
  roles: DiskRole[];
  complete: boolean;
}

export interface ObservedRole {
  name: string;
  description?: string;
  descriptionDigest?: string;
  model?: string;
  source?: RoleSource;
  injected?: boolean;
}

interface CatalogRole {
  roleId: string;
  name: string;
  description?: string;
  source: RoleSource;
  status: "loaded" | "disk-only" | "unverified";
  declaredModel?: string;
  toolsSummary: ToolsSummary;
  editable: boolean;
  readOnlyReason?: string;
  revision?: string;
}

export interface SubagentRoleCatalog {
  cwd: string;
  cliVersion?: string;
  globalModelOverridesRoles: boolean;
  probeStatus: "live" | "cached" | "static-only";
  roles: CatalogRole[];
}

interface RoleOverride {
  roleId: string;
  model: string;
  revision?: string;
}

export class SubagentRoleError extends Error {
  constructor(
    readonly code: "invalid_subagent_role_models" | "subagent_role_not_editable" |
      "subagent_role_revision_mismatch" | "subagent_model_conflict",
    readonly status: 400 | 409,
    message?: string,
  ) { super(message ?? code); }
}

export function parseRoleOverrides(value: unknown): RoleOverride[] {
  if (value === undefined) return [];
  if (isRecord(value)) {
    const entries = Object.entries(value);
    if (entries.length <= MAX_OVERRIDES) {
      return entries.map(([roleId, field]) => {
        if (!ROLE_ID.test(roleId)) throw new SubagentRoleError("invalid_subagent_role_models", 400);
        const details = isRecord(field) ? field : undefined;
        const model = details ? details.model : field;
        const revision = details?.revision;
        if (!isModelId(model) || (details && Object.keys(details).some((key) => key !== "model" && key !== "revision")) ||
          (revision !== undefined && (typeof revision !== "string" || !REVISION.test(revision)))) {
          throw new SubagentRoleError("invalid_subagent_role_models", 400);
        }
        return { roleId, model, ...(revision === undefined ? {} : { revision }) };
      });
    }
  }
  throw new SubagentRoleError("invalid_subagent_role_models", 400);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keyOf(name: string): string {
  return name.normalize("NFKC").toLowerCase();
}

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function roleId(source: RoleSource, name: string, filename?: string): string {
  return digest(JSON.stringify([source, name, filename])).slice(0, 32);
}

function visibleModel(value: unknown): string | undefined {
  return isModelId(value) && !ABSOLUTE_DRIVE_PATH.test(value) ? value : undefined;
}

function visibleDescription(value: string): string | undefined {
  const redacted = value.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/\b[A-Z_][A-Z0-9_]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "[redacted]")
    .replace(/(?:[a-z]:[\\/]|\\\\|~?\/)[^\s"'`<>|)\]}]+/gi, "[path]")
    .trim();
  return redacted === "" ? undefined : Array.from(redacted).slice(0, 256).join("");
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every((entry: unknown): entry is string =>
    typeof entry === "string" && entry.trim() !== "" && !/[\p{Cc}\p{Cf}]/u.test(entry))) return undefined;
  return value;
}

/** Claude's comma-separated tool syntax can contain commas inside a tool specifier. */
function toolList(value: unknown): string[] | undefined {
  if (typeof value !== "string") return stringList(value);
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (char === "\\") { index++; continue; }
    if (char === "(") depth++;
    if (char === ")" && --depth < 0) return undefined;
    if (char === "," && depth === 0) {
      items.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  if (depth !== 0) return undefined;
  items.push(value.slice(start).trim());
  return stringList(items);
}

function parseDiskRole(contents: Buffer, filename: string, source: LocalSource, requested?: ReadonlySet<string>): DiskRole | undefined {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
  const frontmatter = FRONTMATTER.exec(text);
  if (!frontmatter || frontmatter.index !== 0) return undefined;
  const document = parseDocument(frontmatter[1] ?? "");
  if (document.errors.length || document.warnings.length) throw new Error("Invalid agent frontmatter");
  const fields: unknown = document.toJS({ maxAliasCount: 32 });
  if (!isRecord(fields) || typeof fields.name !== "string") return undefined;

  const { name, description, model, effort, permissionMode, maxTurns, background } = fields;
  if (!ROLE_NAME.test(name)) return undefined;
  const prompt = text.slice(frontmatter[0].length).trim();
  const tools = toolList(fields.tools);
  const disallowedTools = toolList(fields.disallowedTools);
  const skills = stringList(fields.skills);
  const declaredModel = visibleModel(model);
  const displayDescription = typeof description === "string" ? visibleDescription(description) : undefined;
  const allTools = tools?.length === 1 && tools[0] === "*";
  const deniesTools = Object.hasOwn(fields, "disallowedTools") && disallowedTools?.length !== 0;
  const role: DiskRole = {
    roleId: roleId(source, name, filename), name, source, revision: digest(contents),
    ...(displayDescription === undefined ? {} : { description: displayDescription }),
    ...(typeof description === "string" ? { descriptionDigest: digest(description.trim()) } : {}),
    ...(declaredModel === undefined ? {} : { declaredModel }),
    toolsSummary: deniesTools || (Object.hasOwn(fields, "tools") && !allTools)
      ? "restricted" : allTools ? "all" : "inherit",
  };

  if (Object.keys(fields).some((field) => !SUPPORTED_FIELDS.has(field))) {
    role.readOnlyReason = "unsupported_frontmatter";
  } else if (prompt === "") {
    role.readOnlyReason = "empty_prompt";
  } else if (typeof description !== "string" || description.trim() === "" || (model !== undefined && declaredModel === undefined) ||
    (fields.tools !== undefined && tools === undefined) || (fields.disallowedTools !== undefined && disallowedTools === undefined) ||
    (fields.skills !== undefined && skills === undefined) ||
    (effort !== undefined && !isEffort(effort)) ||
    (permissionMode !== undefined && !isAgentPermissionMode(permissionMode)) ||
    (maxTurns !== undefined && (typeof maxTurns !== "number" || !Number.isSafeInteger(maxTurns) || maxTurns <= 0)) ||
    (background !== undefined && typeof background !== "boolean")) {
    role.readOnlyReason = "invalid_frontmatter";
  } else if (requested?.has(role.roleId)) {
    role.definition = {
      description, prompt,
      ...(declaredModel === undefined ? {} : { model: declaredModel }),
      ...(tools === undefined ? {} : { tools }),
      ...(disallowedTools === undefined ? {} : { disallowedTools }),
      ...(skills === undefined ? {} : { skills }),
      ...(effort === undefined ? {} : { effort }),
      ...(permissionMode === undefined ? {} : { permissionMode: permissionMode === "manual" ? "default" : permissionMode }),
      ...(maxTurns === undefined ? {} : { maxTurns }),
      ...(background === undefined ? {} : { background }),
    };
  }
  return role;
}

function isEffort(value: unknown): value is NonNullable<AgentDefinition["effort"]> {
  return EFFORT_LEVELS.some((level) => level === value);
}

function isAgentPermissionMode(value: unknown): value is NonNullable<AgentDefinition["permissionMode"]> | "manual" {
  return value === "default" || value === "acceptEdits" || value === "bypassPermissions" || value === "plan" ||
    value === "dontAsk" || value === "auto" || value === "manual";
}

function sameInode(first: Stats, second: Stats): boolean {
  return first.ino === second.ino && first.dev === second.dev;
}

function sameFile(first: Stats, second: Stats): boolean {
  return sameInode(first, second) && first.size === second.size &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
}

async function plainDirectory(path: string): Promise<Stats> {
  const stats = await lstat(path);
  if (!stats.isDirectory() || await realpath(path) !== path) throw new Error("Unsafe agent directory");
  return stats;
}

async function readAgentFile(path: string): Promise<Buffer> {
  const before = await lstat(path);
  if (!before.isFile() || before.nlink !== 1 || before.size > MAX_FILE_BYTES || await realpath(path) !== path) {
    throw new Error("Unsafe agent file");
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || !sameFile(before, opened) || opened.nlink !== 1 || await realpath(path) !== path) {
      throw new Error("Agent file changed");
    }
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== opened.size || !sameFile(opened, await handle.stat()) ||
      !sameFile(opened, await lstat(path)) || await realpath(path) !== path) throw new Error("Agent file changed");
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

async function scanDirectory(root: string, source: LocalSource, requested?: ReadonlySet<string>): Promise<RoleScan> {
  const parent = join(root, ".claude");
  const directory = join(parent, "agents");
  let parentStat: Stats;
  let directoryStat: Stats;
  try {
    parentStat = await plainDirectory(parent);
    directoryStat = await plainDirectory(directory);
  } catch (error) {
    return { roles: [], complete: (error as NodeJS.ErrnoException).code === "ENOENT" };
  }
  const result: RoleScan = { roles: [], complete: true };
  try {
    let count = 0;
    for await (const entry of await opendir(directory)) {
      if (++count > MAX_DIRECTORY_ENTRIES) {
        result.complete = false;
        break;
      }
      // Claude may see nested definitions. Leave that scope read-only without reading them.
      if (entry.isDirectory() || entry.isSymbolicLink()) result.complete = false;
      if (!entry.name.endsWith(".md")) continue;
      if (!entry.isFile() || /[\\/\p{Cc}]/u.test(entry.name)) {
        result.complete = false;
        continue;
      }
      try {
        const role = parseDiskRole(await readAgentFile(join(directory, entry.name)), entry.name, source, requested);
        if (role) result.roles.push(role);
      } catch {
        result.complete = false;
      }
    }
    if (!sameInode(parentStat, await plainDirectory(parent)) || !sameFile(directoryStat, await plainDirectory(directory))) {
      return { roles: [], complete: false };
    }
    return result;
  } catch {
    return { roles: [], complete: false };
  }
}

/** Canonicalize the authorized root, but reject a symlink at the root itself. */
export async function canonicalRoleCwd(cwd: string): Promise<string | undefined> {
  if (!isAbsolute(cwd) || cwd.includes("\0") || cwd.split(/[\\/]/).includes("..")) return undefined;
  try {
    const before = await lstat(resolve(cwd));
    if (!before.isDirectory()) return undefined;
    const path = await realpath(cwd);
    return sameInode(before, await plainDirectory(path)) ? path : undefined;
  } catch {
    return undefined;
  }
}

async function pathMayExist(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

function managedSettingsDirectory(): string | undefined {
  switch (process.platform) {
    case "darwin": return "/Library/Application Support/ClaudeCode";
    case "linux": return "/etc/claude-code";
    case "win32": return join(process.env.ProgramFiles ?? "C:\\Program Files", "ClaudeCode");
  }
}

/** Check for potential shadowing without enumerating or reading definitions outside the two allowed roots. */
async function hasUnscannedRoleScope(root: string, home: string | undefined): Promise<boolean> {
  const managed = managedSettingsDirectory();
  if (managed !== undefined && await pathMayExist(join(managed, ".claude", "agents"))) return true;
  const config = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (config && resolve(config) !== join(home ?? homedir(), ".claude") && await pathMayExist(join(resolve(config), "agents"))) return true;
  let current = root;
  while (dirname(current) !== current && !await pathMayExist(join(current, ".git"))) {
    current = dirname(current);
    if (current !== home && await pathMayExist(join(current, ".claude", "agents"))) return true;
  }
  return false;
}

export async function scanSubagentRoles(cwd: string, home = homedir(), requested?: ReadonlySet<string>): Promise<RoleScan> {
  const [userRoot, projectRoot] = await Promise.all([canonicalRoleCwd(home), canonicalRoleCwd(cwd)]);
  const [user, project, unscanned] = await Promise.all([
    userRoot === undefined ? undefined : scanDirectory(userRoot, "user", requested),
    projectRoot === undefined || projectRoot === userRoot ? undefined : scanDirectory(projectRoot, "project", requested),
    projectRoot === undefined ? true : hasUnscannedRoleScope(projectRoot, userRoot),
  ]);
  return {
    roles: [...user?.roles ?? [], ...project?.roles ?? []],
    complete: user?.complete === true && !unscanned && (project?.complete ?? true),
  };
}

export function observeRoles(value: unknown, injected: Record<string, AgentDefinition> | undefined): ObservedRole[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const roles: ObservedRole[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.name !== "string" || !ROLE_NAME.test(item.name)) continue;
    const { name, description, model, source } = item;
    const displayDescription = typeof description === "string" ? visibleDescription(description) : undefined;
    const declaredModel = visibleModel(model);
    roles.push({
      name,
      ...(displayDescription === undefined ? {} : { description: displayDescription }),
      ...(typeof description === "string" ? { descriptionDigest: digest(description.trim()) } : {}),
      ...(declaredModel === undefined ? {} : { model: declaredModel }),
      ...(source === undefined ? {} : {
        source: source === "user" || source === "project" || source === "built-in" || source === "plugin" ? source : "unknown",
      }),
      ...(injected && Object.hasOwn(injected, name) ? { injected: true } : {}),
    });
  }
  return roles;
}

function groupByName<T extends { name: string }>(roles: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const role of roles) {
    const key = keyOf(role.name);
    const group = groups.get(key);
    if (group) group.push(role);
    else groups.set(key, [role]);
  }
  return groups;
}

function localMatch(disk: DiskRole, sdk: ObservedRole): boolean {
  return disk.name === sdk.name && (sdk.source === undefined || sdk.source === disk.source) &&
    sdk.descriptionDigest === disk.descriptionDigest &&
    (sdk.injected === true || disk.declaredModel === undefined || sdk.model === undefined || disk.declaredModel === sdk.model);
}

function buildRoleIndex(scan: RoleScan, observed: ObservedRole[] | undefined, excludedUserRoot: boolean) {
  const diskGroups = groupByName(scan.roles);
  const sdkGroups = groupByName(observed ?? []);
  const roles: CatalogRole[] = [];
  const local = new Map<string, DiskRole>();
  const editable = new Map<string, DiskRole>();
  const matched = new Set<ObservedRole>();
  for (const [key, definitions] of diskGroups) {
    const active = sdkGroups.get(key) ?? [];
    const candidate = active.length === 1 ? active[0] : undefined;
    for (const disk of definitions) {
      const match = candidate !== undefined && definitions.length === 1 && localMatch(disk, candidate);
      const reserved = BUILT_INS.has(key) || RESERVED_NAMES.has(key) || key.includes(":");
      if (match && !reserved) matched.add(candidate);
      const localReason = reserved ? "reserved_role"
        : definitions.length !== 1 ? "duplicate_role"
        : disk.readOnlyReason ?? (!scan.complete ? "incomplete_disk_scan"
        : excludedUserRoot && disk.source === "user" ? "different_cli_config_directory"
        : undefined);
      if (localReason === undefined) local.set(disk.roleId, disk);
      const reason = localReason ?? (active.length > 1 ? "duplicate_role" :
        active.length > 0 && !match ? "role_source_conflict" : undefined);
      if (reason === undefined) editable.set(disk.roleId, disk);
      roles.push({
        roleId: disk.roleId, name: disk.name, source: disk.source, revision: disk.revision,
        status: match && !reserved ? "loaded" : "disk-only", toolsSummary: disk.toolsSummary, editable: editable.has(disk.roleId),
        ...(reason === undefined ? {} : { readOnlyReason: reason }),
        ...(disk.description === undefined ? {} : { description: disk.description }),
        ...(disk.declaredModel === undefined ? {} : { declaredModel: disk.declaredModel }),
      });
    }
  }
  const sdkIds = new Set<string>();
  for (const [key, agents] of sdkGroups) {
    for (const sdk of agents) {
      if (matched.has(sdk)) continue;
      const source = sdk.name.includes(":") || sdk.source === "plugin" ? "plugin"
        : BUILT_INS.has(key) || sdk.source === "built-in" ? "built-in" : "unknown";
      const id = roleId(source, sdk.name);
      if (sdkIds.has(id)) continue;
      sdkIds.add(id);
      roles.push({
        roleId: id, name: sdk.name, source, status: "loaded", toolsSummary: "inherit", editable: false,
        readOnlyReason: source === "unknown" ? "unverified_source" : "reserved_role",
        ...(sdk.description === undefined ? {} : { description: sdk.description }),
        ...(sdk.model === undefined ? {} : { declaredModel: sdk.model }),
      });
    }
  }
  for (const [key, name] of BUILT_INS) {
    if (sdkGroups.has(key)) continue;
    roles.push({
      roleId: roleId("built-in", name), name, source: "built-in", status: "unverified",
      toolsSummary: "inherit", editable: false, readOnlyReason: "reserved_role",
    });
  }
  roles.sort((a, b) => a.name.localeCompare(b.name) || a.roleId.localeCompare(b.roleId));
  return { roles, local, editable };
}

export function projectRoles(scan: RoleScan, observed: ObservedRole[] | undefined, excludedUserRoot: boolean): CatalogRole[] {
  return buildRoleIndex(scan, observed, excludedUserRoot).roles;
}

export function rebuildRoleModels(
  requested: RoleOverride[], scan: RoleScan, observed: ObservedRole[] | undefined, excludedUserRoot: boolean,
): Record<string, AgentDefinition> {
  const { local, editable } = buildRoleIndex(scan, observed, excludedUserRoot);
  return Object.fromEntries(requested.map(({ roleId, model, revision }) => {
    const revisionOnDisk = local.get(roleId)?.revision;
    if (revision !== undefined && revisionOnDisk !== undefined && revision !== revisionOnDisk) {
      throw new SubagentRoleError("subagent_role_revision_mismatch", 409);
    }
    const disk = editable.get(roleId);
    if (!disk?.definition) throw new SubagentRoleError("subagent_role_not_editable", 400);
    return [disk.name, { ...disk.definition, model }];
  }));
}

export function parseCliVersion(value: string | undefined): string | undefined {
  return /^(\d+\.\d+\.\d+)(?:\s+\(Claude Code\))?$/.exec(value?.trim() ?? "")?.[1];
}

export function globalModelOverridesRoles(cliVersion: string | undefined): boolean {
  // Unknown executable versions are treated conservatively.
  if (cliVersion === undefined) return true;
  const [major, minor, patch] = cliVersion.split(".");
  return Number(major) < 2 || (Number(major) === 2 && (Number(minor) < 1 || (Number(minor) === 1 && Number(patch) < 257)));
}

export function assertNoGlobalRoleConflict(cliVersion: string | undefined, requested: string | undefined, settings: unknown): void {
  const env = isRecord(settings) ? settings : {};
  const effective = requested ?? process.env.CLAUDE_CODE_SUBAGENT_MODEL;
  const pinned = [effective, env.CLAUDE_CODE_SUBAGENT_MODEL].some((value) =>
    typeof value === "string" && value.trim() !== "" && value.trim().toLowerCase() !== "inherit");
  const forced = [process.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE].some((value) =>
    typeof value === "string" && /^(?:1|true|yes|on)$/i.test(value.trim()));
  const legacy = globalModelOverridesRoles(cliVersion);
  if ((legacy && pinned) || (forced && (!legacy || cliVersion === undefined))) {
    throw new SubagentRoleError("subagent_model_conflict", 409,
      "The Claude Code global subagent model configuration takes precedence over per-role models for this turn.");
  }
}
