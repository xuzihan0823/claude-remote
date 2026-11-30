// 手机读取会话文件的路径校验与类型判断。
//
// 手机本来就能让 Agent 读写这台电脑上的任意文件，所以这个接口不限目录，只拦敏感文件。
// 相对路径按会话工作目录解析，工作目录取不到时不回退到后台进程目录。

import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, readlink, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";

export const IMAGE_FILE_LIMIT_BYTES = 25 * 1024 * 1024;
export const SESSION_FILE_LIMIT_BYTES = 64 * 1024 * 1024;

export type PreviewKind = "html" | "image" | "text" | "markdown" | "pdf" | "none";
export type FileAccessErrorCode = "invalid_path" | "sensitive_file" | "path_outside_workspace" | "file_not_found" |
  "payload_too_large" | "unsupported_media_type";

const ERROR_STATUS: Record<FileAccessErrorCode, number> = {
  invalid_path: 400,
  sensitive_file: 403,
  path_outside_workspace: 403,
  file_not_found: 404,
  payload_too_large: 413,
  unsupported_media_type: 415,
};

export class FileAccessError extends Error {
  readonly code: FileAccessErrorCode;
  readonly status: number;

  constructor(code: FileAccessErrorCode) {
    super(code);
    this.code = code;
    this.status = ERROR_STATUS[code];
  }
}

// macOS 默认不区分大小写，.ENV 和 .env 是同一个文件
const SENSITIVE_SEGMENT = /^(?:\.env.*|\.git|\.ssh|.*\.pem|.*\.key|.*\.p8|push-devices\.json(?:\..*)?|id_rsa.*|\.npmrc|\.netrc)$/i;

export function isSensitivePath(path: string): boolean {
  return path.split(sep).some((segment) => SENSITIVE_SEGMENT.test(segment));
}

export interface SessionFile {
  path: string;
  stats: Stats;
}

/** 符号链接解析后再查一次敏感规则，防止用无害的名字指向敏感文件。 */
export async function resolveRequestedFile(cwd: string, requested: string | null): Promise<SessionFile> {
  if (!requested || requested.includes("\0")) throw new FileAccessError("invalid_path");
  if (cwd === "" && !isAbsolute(requested)) throw new FileAccessError("invalid_path");

  const target = resolve(cwd, requested);
  if (isSensitivePath(target)) throw new FileAccessError("sensitive_file");
  let real: string;
  try {
    real = await realpath(target);
  } catch {
    throw new FileAccessError("file_not_found");
  }
  if (isSensitivePath(real)) throw new FileAccessError("sensitive_file");

  let stats: Stats;
  try {
    stats = await stat(real);
  } catch {
    throw new FileAccessError("file_not_found");
  }
  if (!stats.isFile()) throw new FileAccessError("file_not_found");
  return { path: real, stats };
}

export async function openRequestedFile(
  cwd: string, requested: string | null, limit: number, confined = false,
): Promise<SessionFile & { handle: FileHandle }> {
  const file = await resolveRequestedFile(cwd, requested);
  // 上传回读只允许规范目录下的原始路径，不跟随链接。
  if (confined && file.path !== resolve(cwd, requested ?? "")) throw new FileAccessError("file_not_found");
  let handle: FileHandle | undefined;
  try {
    handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.dev !== file.stats.dev || stats.ino !== file.stats.ino ||
      await realpath(file.path) !== file.path) {
      throw new FileAccessError("file_not_found");
    }
    if (stats.size > limit) throw new FileAccessError("payload_too_large");
    return { path: file.path, stats, handle };
  } catch (error) {
    await handle?.close();
    if (error instanceof FileAccessError) throw error;
    throw new FileAccessError("file_not_found");
  }
}

const WORKSPACE_LIST_LIMIT = 500;
const INVALID_LIST_PATH = /[\\\p{Cc}]|^[a-z]:/iu;
const PRIVATE_CLAUDE_CONFIG = /(?:^|[\\/])(?:\.claude\.json|\.mcp\.json|\.credentials\.json|\.claude[\\/]settings(?:\.local)?\.json|\.claude[\\/]plugins[\\/]installed_plugins\.json)(?:[\\/]|$)/i;

function isSensitiveWorkspacePath(path: string): boolean {
  return isSensitivePath(path) || PRIVATE_CLAUDE_CONFIG.test(path);
}

function workspacePrefix(root: string): string {
  return root.endsWith(sep) ? root : root + sep;
}

function checkWorkspacePath(root: string, path: string): void {
  if (path !== root && !path.startsWith(workspacePrefix(root))) throw new FileAccessError("path_outside_workspace");
  if (isSensitiveWorkspacePath(path)) throw new FileAccessError("sensitive_file");
}

interface WorkspaceRoot {
  real: string;
  selected: string;
}

/** Check each link hop before following it, including links that eventually return into the root. */
async function resolveWorkspaceEntry(workspace: WorkspaceRoot, from: string, segments: string[]): Promise<SessionFile> {
  const root = workspace.real;
  let path = from;
  let links = 0;
  let stats: Stats | undefined;
  try {
    while (segments.length > 0) {
      const [segment, ...rest] = segments;
      segments = rest;
      if (!segment || segment === ".") continue;
      path = segment === ".." ? dirname(path) : join(path, segment);
      checkWorkspacePath(root, path);
      stats = await lstat(path);
      if (stats.isSymbolicLink()) {
        if (++links > 40) throw new FileAccessError("file_not_found");
        let target = await readlink(path);
        path = dirname(path);
        if (isAbsolute(target)) {
          const anchor = [root, workspace.selected].find((candidate) =>
            target === candidate || target.startsWith(workspacePrefix(candidate)));
          if (anchor === undefined) throw new FileAccessError("path_outside_workspace");
          target = target.slice(workspacePrefix(anchor).length);
          path = root;
        }
        const separator = sep === "\\" ? /[/\\]/ : "/";
        segments = [...target.split(separator), ...segments];
        stats = undefined;
      } else if (segments.length > 0 && !stats.isDirectory()) {
        throw new FileAccessError("file_not_found");
      }
    }
    stats ??= await lstat(path);
    const canonical = await realpath(path);
    checkWorkspacePath(root, canonical);
    if (canonical !== path || (!stats.isDirectory() && !stats.isFile())) throw new FileAccessError("file_not_found");
    return { path, stats };
  } catch (error) {
    if (error instanceof FileAccessError) throw error;
    throw new FileAccessError("file_not_found");
  }
}

export async function listWorkspaceFiles(cwd: string, requested: string | null) {
  const input = requested ?? "";
  const segments = input.split("/");
  if (!isAbsolute(cwd) || cwd.includes("\0") || input.startsWith("/") ||
    INVALID_LIST_PATH.test(input) || segments.includes("..")) {
    throw new FileAccessError("invalid_path");
  }
  const parts = segments.filter((segment) => segment !== "" && segment !== ".");
  if (isSensitiveWorkspacePath(cwd) || isSensitiveWorkspacePath(parts.join(sep))) throw new FileAccessError("sensitive_file");
  const root = await realpath(cwd).catch(() => { throw new FileAccessError("file_not_found"); });
  const workspace = { real: root, selected: cwd === resolve(cwd) ? cwd : root };
  checkWorkspacePath(root, root);
  const directory = await resolveWorkspaceEntry(workspace, root, parts);
  if (!directory.stats.isDirectory()) throw new FileAccessError("file_not_found");
  const names = await readdir(directory.path).catch(() => { throw new FileAccessError("file_not_found"); });
  const entries: Array<{ name: string; path: string; type: "directory" | "file" }> = [];
  for (const name of names) {
    if (INVALID_LIST_PATH.test(name) || isSensitiveWorkspacePath(join(directory.path, name))) continue;
    // Resolve from the checked directory so a changed link never supplies outside entries.
    const entry = await resolveWorkspaceEntry(workspace, directory.path, [name]).catch(() => undefined);
    if (entry) entries.push({
      name,
      path: [...parts, name].join("/"),
      type: entry.stats.isDirectory() ? "directory" : "file",
    });
  }
  const current = await resolveWorkspaceEntry(workspace, root, parts);
  const currentRoot = await realpath(cwd).catch(() => undefined);
  if (current.path !== directory.path || current.stats.dev !== directory.stats.dev ||
    current.stats.ino !== directory.stats.ino || currentRoot !== root) throw new FileAccessError("file_not_found");
  entries.sort((a, b) => a.type !== b.type ? (a.type === "directory" ? -1 : 1)
    : a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { path: parts.join("/"), entries: entries.slice(0, WORKSPACE_LIST_LIMIT), truncated: entries.length > WORKSPACE_LIST_LIMIT };
}

const TEXT_MIME = "text/plain; charset=utf-8";
const TEXT_EXTENSIONS = [
  "txt", "log", "json", "jsonc", "yaml", "yml", "toml", "xml", "csv", "tsv", "ini", "conf", "cfg",
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "py", "rb", "go", "rs", "java", "kt", "swift",
  "c", "h", "cc", "cpp", "hpp", "cs", "php", "sh", "bash", "zsh", "fish", "sql", "css", "scss", "less",
  "vue", "svelte", "graphql", "proto", "diff", "patch", "svg",
];

const FILE_TYPES: Record<string, { mime: string; previewKind: PreviewKind }> = {
  html: { mime: "text/html; charset=utf-8", previewKind: "html" },
  htm: { mime: "text/html; charset=utf-8", previewKind: "html" },
  md: { mime: "text/markdown; charset=utf-8", previewKind: "markdown" },
  markdown: { mime: "text/markdown; charset=utf-8", previewKind: "markdown" },
  pdf: { mime: "application/pdf", previewKind: "pdf" },
  jpg: { mime: "image/jpeg", previewKind: "image" },
  jpeg: { mime: "image/jpeg", previewKind: "image" },
  png: { mime: "image/png", previewKind: "image" },
  gif: { mime: "image/gif", previewKind: "image" },
  webp: { mime: "image/webp", previewKind: "image" },
  heic: { mime: "image/heic", previewKind: "image" },
  heif: { mime: "image/heif", previewKind: "image" },
  ...Object.fromEntries(TEXT_EXTENSIONS.map((ext) => [ext, { mime: TEXT_MIME, previewKind: "text" as const }])),
};

export function fileTypeOf(path: string): { mime: string; previewKind: PreviewKind } {
  const extension = extname(path).slice(1).toLowerCase();
  if (Object.hasOwn(FILE_TYPES, extension)) return FILE_TYPES[extension]!;
  return { mime: "application/octet-stream", previewKind: "none" };
}

export function fileMeta({ path, stats }: SessionFile) {
  return { name: basename(path), path, sizeBytes: stats.size, mtimeMs: stats.mtimeMs, ...fileTypeOf(path) };
}

export type ByteRange = { start: number; end: number };

/**
 * 解析单段 Range。返回 null 表示按整个文件响应（无 Range、格式不认识、多段），
 * "unsatisfiable" 对应 416。end 超出文件时按 RFC 9110 截到末尾。
 */
export function parseRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (match === null) return null;
  const [, first = "", last = ""] = match;
  if (first === "" && last === "") return null;
  if (first === "") {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(size - suffix, 0), end: size - 1 };
  }
  const start = Number(first);
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (last !== "" && Number(last) < start) return null;
  return start >= size ? "unsatisfiable" : { start, end };
}
