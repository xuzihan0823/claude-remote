// sessionId → JSONL 文件定位与 cwd 提取（HTTP 层胶水）。
//
import { constants, createReadStream, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";

export function isSafeSessionId(value: string): boolean {
  return value.length > 0 && value !== "." && !value.includes("..") && !/[\/\\\p{Cc}]/u.test(value);
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** 定位会话文件；拒绝符号链接和非普通文件。 */
export async function resolveSessionFile(projectsDir: string, sessionId: string): Promise<string> {
  if (isSafeSessionId(sessionId)) {
    const root = await realpath(projectsDir);
    const dirents = await readdir(root, { withFileTypes: true });
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      const candidate = join(root, dirent.name, `${sessionId}.jsonl`);
      try {
        if ((await lstat(candidate)).isFile() && await realpath(candidate) === candidate) return candidate;
      } catch (error) {
        if (!missingPath(error)) throw error;
      }
    }
  }
  throw Object.assign(new Error("session file not found"), { code: "ENOENT" });
}

function missingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function normalizeSubagentId(value: string): string | undefined {
  const agentId = value.replace(/^agent-/, "");
  return AGENT_ID_PATTERN.test(agentId) ? agentId : undefined;
}

async function canonicalEntry(path: string, kind: "directory" | "file"): Promise<Stats | undefined> {
  try {
    const stats = await lstat(path);
    const regular = kind === "directory" ? stats.isDirectory() : stats.isFile();
    if (regular && await realpath(path) === path) return stats;
  } catch (error) {
    if (!missingPath(error)) throw error;
  }
  return undefined;
}

/** sessionFile must be the canonical path returned by resolveSessionFile. */
export async function resolveSubagentDirectory(sessionFile: string): Promise<string | undefined> {
  const sessionDir = join(dirname(sessionFile), basename(sessionFile, ".jsonl"));
  if (!await canonicalEntry(sessionDir, "directory")) return undefined;
  const directory = join(sessionDir, "subagents");
  return await canonicalEntry(directory, "directory") ? directory : undefined;
}

interface SubagentFile {
  agentId: string;
  updatedAt: number;
}

export async function listSubagentFiles(directory: string): Promise<SubagentFile[]> {
  const files: SubagentFile[] = [];
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (missingPath(error)) return files;
    throw error;
  }
  for (const name of entries) {
    if (!name.startsWith("agent-") || !name.endsWith(".jsonl")) continue;
    const agentId = name.slice(6, -6);
    if (!AGENT_ID_PATTERN.test(agentId)) continue;
    const stats = await canonicalEntry(join(directory, name), "file");
    if (stats) files.push({ agentId, updatedAt: stats.mtimeMs });
  }
  return files.sort((a, b) => b.updatedAt - a.updatedAt || a.agentId.localeCompare(b.agentId));
}

export function openSubagentFile(directory: string, agentId: string): Promise<FileHandle | undefined> {
  if (!AGENT_ID_PATTERN.test(agentId)) return Promise.resolve(undefined);
  return openTranscriptFile(join(directory, `agent-${agentId}.jsonl`));
}

/** Keep the checked descriptor for the entire scan, including under path replacement. */
export async function openTranscriptFile(path: string): Promise<FileHandle | undefined> {
  const expected = await canonicalEntry(path, "file");
  if (!expected) return undefined;
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (missingPath(error)) return undefined;
    throw error;
  }
  let accepted = false;
  try {
    const actual = await handle.stat();
    const current = await canonicalEntry(path, "file");
    accepted = actual.isFile() && current !== undefined &&
      actual.dev === expected.dev && actual.ino === expected.ino &&
      actual.dev === current.dev && actual.ino === current.ino;
    return accepted ? handle : undefined;
  } finally {
    if (!accepted) await handle.close();
  }
}

const CWD_SCAN_MAX_LINES = 200;

/** 头部流式扫首个带 cwd 字段的行，拿到即断流。没有则 ""。 */
export async function readSessionCwd(file: string): Promise<string> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let seen = 0;
  try {
    for await (const line of lines) {
      seen += 1;
      if (seen > CWD_SCAN_MAX_LINES) break;
      const trimmed = line.trim();
      if (trimmed === "") continue;
      try {
        const o: unknown = JSON.parse(trimmed);
        if (typeof o === "object" && o !== null && !Array.isArray(o)) {
          const cwd = (o as Record<string, unknown>).cwd;
          if (typeof cwd === "string" && cwd !== "") return cwd;
        }
      } catch {
        // 坏行跳过
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return "";
}
