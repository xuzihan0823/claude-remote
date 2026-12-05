import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { isSensitivePath } from "./session-file-access.js";
import type { SessionSummary } from "./transcript/types.js";

const MAX_DEPTH = 2;
const MAX_FILES = 100;
const MAX_BYTES = 256 * 1024;
const MARKDOWN = /\.md$/i;
const PRIVATE_CONFIG = /(?:^|[\\/])(?:\.credentials\.json|\.claude\.json|\.mcp\.json|settings(?:\.local)?\.json|installed_plugins\.json)(?:[\\/]|$)/i;
const PRIORITY_NAMES = ["CLAUDE.MD", "AGENTS.MD", "MEMORY.MD"];
export const RULE_MEMORY_ID = /^[0-9a-f]{32}$/;

type Category = "user_rule" | "project_rule" | "project_memory";

interface RuleMemoryItem {
  id: string;
  name: string;
  category: Category;
  sizeBytes: number;
  mtimeMs: number;
}

interface RuleMemoryDetail extends RuleMemoryItem {
  content: string;
  truncated: boolean;
}

interface ScanOptions {
  cwd: string;
  projectsDir: string;
  sessions: readonly Pick<SessionSummary, "cwd" | "projectDirName">[];
}

interface DiskEntry {
  path: string;
  stats: Stats;
}

interface DiskRule extends DiskEntry {
  item: RuleMemoryItem;
}

function isBlocked(path: string): boolean {
  return isSensitivePath(path) || PRIVATE_CONFIG.test(path);
}

function isSingleSegment(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[\\/\p{Cc}]|^[a-z]:/iu.test(name);
}

function sameInode(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameFile(left: Stats, right: Stats): boolean {
  return sameInode(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function regularFile(stats: Stats): boolean {
  return stats.isFile() && stats.nlink === 1;
}

async function checkEntry(path: string, directory: boolean, anchor = false): Promise<DiskEntry | undefined> {
  if (isBlocked(path)) return;
  const validType = (stats: Stats) => directory ? stats.isDirectory() : regularFile(stats);
  try {
    const before = await lstat(path);
    if (before.isSymbolicLink() || !validType(before)) return;
    const real = await realpath(path);
    // Configured roots can have an OS-level alias above them. Below a root, every path must stay canonical.
    if ((!anchor && real !== path) || isBlocked(real)) return;
    const stats = await lstat(real);
    if (validType(stats) && sameInode(before, stats)) return { path: real, stats };
  } catch {
    // A missing, unreadable or concurrently replaced entry is outside the catalog.
  }
}

async function sameDirectory(entry: DiskEntry): Promise<boolean> {
  const current = await checkEntry(entry.path, true);
  return current !== undefined && sameInode(entry.stats, current.stats);
}

function namePriority(name: string): number {
  const rank = PRIORITY_NAMES.indexOf(name.toUpperCase());
  return rank < 0 ? PRIORITY_NAMES.length : rank;
}

function compareNames(a: string, b: string): number {
  return namePriority(a) - namePriority(b) || (a < b ? -1 : a > b ? 1 : 0);
}

async function listEntries(directory: DiskEntry) {
  const entries = await readdir(directory.path, { withFileTypes: true }).catch(() => []);
  if (!await sameDirectory(directory)) return [];
  return entries.sort((a, b) => compareNames(a.name, b.name));
}

async function markdownFile(directory: DiskEntry, name: string, category: Category): Promise<DiskRule | undefined> {
  const entry = await checkEntry(join(directory.path, name), false);
  if (entry === undefined) return;
  return { ...entry, item: {
    id: createHash("sha256").update(`${category}\0${entry.path}`).digest("hex").slice(0, 32),
    name, category, sizeBytes: entry.stats.size, mtimeMs: entry.stats.mtimeMs,
  } };
}

async function scanNamed(directory: DiskEntry, category: Category, stems: readonly string[]): Promise<DiskRule[]> {
  const files: DiskRule[] = [];
  for (const { name } of await listEntries(directory)) {
    if (!MARKDOWN.test(name) || !stems.includes(name.slice(0, -3))) continue;
    const rule = await markdownFile(directory, name, category);
    if (rule !== undefined) files.push(rule);
  }
  return await sameDirectory(directory) ? files : [];
}

async function scanTree(directory: DiskEntry, category: Category, limit: number, depth = 0): Promise<DiskRule[]> {
  const files: DiskRule[] = [];
  for (const entry of await listEntries(directory)) {
    if (files.length === limit) break;
    if (!isSingleSegment(entry.name)) continue;
    if (entry.isDirectory() && depth < MAX_DEPTH) {
      const child = await checkEntry(join(directory.path, entry.name), true);
      if (child !== undefined) files.push(...await scanTree(child, category, limit - files.length, depth + 1));
    } else if (entry.isFile() && MARKDOWN.test(entry.name)) {
      const rule = await markdownFile(directory, entry.name, category);
      if (rule !== undefined) files.push(rule);
    }
  }
  return await sameDirectory(directory) ? files : [];
}

async function scanRules(root: DiskEntry | undefined, category: "user_rule" | "project_rule"): Promise<DiskRule[]> {
  if (root === undefined) return [];
  const user = category === "user_rule";
  const files = await scanNamed(root, category, user ? ["CLAUDE"] : ["CLAUDE", "CLAUDE.local", "AGENTS"]);
  const config = user ? root : await checkEntry(join(root.path, ".claude"), true);
  if (config !== undefined) {
    if (!user) files.push(...await scanNamed(config, category, ["CLAUDE"]));
    const rules = await checkEntry(join(config.path, "rules"), true);
    if (rules !== undefined && await sameDirectory(config)) {
      const nested = await scanTree(rules, category, MAX_FILES);
      if (await sameDirectory(config)) files.push(...nested);
    }
  }
  return await sameDirectory(root) ? files : [];
}

async function scanMemory(projects: DiskEntry, names: Iterable<string>): Promise<DiskRule[] | undefined> {
  let files: DiskRule[] | undefined;
  for (const name of names) {
    if (files?.length === MAX_FILES) break;
    if (!isSingleSegment(name)) continue;
    const project = await checkEntry(join(projects.path, name), true);
    if (project === undefined) continue;
    const memory = await checkEntry(join(project.path, "memory"), true);
    if (memory === undefined) continue;
    const nested = await scanTree(memory, "project_memory", MAX_FILES - (files?.length ?? 0));
    if (await sameDirectory(project)) (files ??= []).push(...nested);
  }
  return await sameDirectory(projects) ? files : undefined;
}

async function scanProjectMemory(options: ScanOptions, canonicalCwd: string | undefined): Promise<DiskRule[]> {
  const { cwd, projectsDir, sessions } = options;
  if (!isAbsolute(cwd) || isBlocked(cwd) || (canonicalCwd !== undefined && isBlocked(canonicalCwd))) return [];
  const projects = await checkEntry(resolve(projectsDir), true, true);
  if (projects === undefined) return [];

  const matching = new Set<string>();
  const other = new Set<string>();
  for (const session of sessions) {
    if (session.cwd === "") continue;
    (session.cwd === cwd || session.cwd === canonicalCwd ? matching : other).add(session.projectDirName);
  }
  const indexed = await scanMemory(projects, [...matching].sort());
  if (indexed !== undefined) return indexed;

  const encoded = new Set([cwd, canonicalCwd ?? cwd].map((path) => path.replace(/[^a-zA-Z0-9]/g, "-")));
  // Different working directories can encode to the same segment. Respect an indexed owner.
  return await scanMemory(projects, [...encoded].filter((name) => !other.has(name))) ?? [];
}

async function scan(options: ScanOptions): Promise<DiskRule[]> {
  const { cwd } = options;
  const configDir = resolve(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"));
  const validCwd = isAbsolute(cwd) && !cwd.includes("\0") && !isBlocked(cwd);
  const [config, project] = await Promise.all([
    checkEntry(configDir, true, true),
    validCwd ? checkEntry(resolve(cwd), true, true) : undefined,
  ]);
  // Resolve cwd aliases for index matching without scanning project rules through a linked root.
  const canonicalCwd = project?.path ?? (validCwd ? await realpath(cwd).catch(() => undefined) : undefined);
  const groups = await Promise.all([
    scanRules(config, "user_rule"),
    scanRules(project, "project_rule"),
    scanProjectMemory(options, canonicalCwd),
  ]);
  return groups.flatMap((files) => files.sort((a, b) => compareNames(a.item.name, b.item.name)));
}

export async function listRuleMemory(options: ScanOptions): Promise<RuleMemoryItem[]> {
  return (await scan(options)).map((rule) => rule.item);
}

export async function readRuleMemoryDetail(id: string, options: ScanOptions): Promise<RuleMemoryDetail | undefined> {
  if (!RULE_MEMORY_ID.test(id)) return;
  const rule = (await scan(options)).find((candidate) => candidate.item.id === id);
  if (rule === undefined) return;
  try {
    const handle = await open(rule.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await handle.stat();
      if (!regularFile(stats) || !sameFile(rule.stats, stats) || await realpath(rule.path) !== rule.path) return;
      const buffer = Buffer.alloc(Math.min(stats.size, MAX_BYTES));
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) return;
        offset += bytesRead;
      }
      const current = await checkEntry(rule.path, false);
      const after = await handle.stat();
      if (current === undefined || !sameFile(stats, current.stats) || !regularFile(after) || !sameFile(stats, after)) return;
      const truncated = stats.size > MAX_BYTES;
      // A streaming decoder holds an incomplete trailing character without inserting a replacement.
      const content = truncated ? new StringDecoder("utf8").write(buffer) : buffer.toString("utf8");
      return { ...rule.item, content, truncated };
    } finally {
      await handle.close();
    }
  } catch {
    // Return a miss for unreadable files or paths changed after the scan.
    return undefined;
  }
}
