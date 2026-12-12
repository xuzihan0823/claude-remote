import { lstatSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// An empty sidecar holds SQLite's OS lock without blocking reads or writes to
// the actual database. Never unlink it: waiters must always lock the same file.
export function reserveResource(path: string, resource: "Admin socket" | "Interaction database"): DatabaseSync {
  const lockPath = `${path}.lock`;
  try {
    writeFileSync(lockPath, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(lockPath);
  const uid = process.getuid?.();
  if (!stat.isFile() || (uid !== undefined && stat.uid !== uid) || stat.nlink !== 1 || stat.size !== 0) {
    throw new Error(`${resource} lock must be an empty regular file owned by the current user: ${lockPath}`);
  }
  const lock = new DatabaseSync(lockPath);
  try {
    lock.exec("BEGIN IMMEDIATE");
    return lock;
  } catch (error) {
    lock.close();
    if (typeof error === "object" && error !== null && "errcode" in error && error.errcode === 5) { // SQLITE_BUSY
      throw new Error(`${resource} is reserved by another daemon: ${path}`, { cause: error });
    }
    throw error;
  }
}

export function reserveInteractionDatabase(path: string): DatabaseSync | undefined {
  if (path === ":memory:") return;
  // Resolve aliases of existing files and of the parent on first creation.
  // Hard links have no single canonical WAL or lock path.
  const existing = lstatSync(path, { throwIfNoEntry: false });
  const canonical = existing ? realpathSync(path) : join(realpathSync(dirname(path)), basename(path));
  if (existing && statSync(canonical).nlink !== 1) {
    throw new Error("Interaction database must not have multiple hard links");
  }
  return reserveResource(canonical, "Interaction database");
}
