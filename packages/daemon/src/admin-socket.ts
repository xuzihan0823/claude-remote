import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { reserveResource } from "./instance-lock.js";

export const ADMIN_PATHS: ReadonlySet<string> = new Set([
  "/api/pair-info",
  "/api/pair-qr.svg",
  "/api/channels/refresh",
  "/api/relay/reload",
  "/api/tailscale/status",
  "/api/tailscale/login",
  "/api/tailscale/off",
]);

function ensurePrivateParent(path: string, dataDir: string): void {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid?.()) throw new Error(`Admin socket directory must belong to the current user: ${parent}`);
    if ((stat.mode & 0o7777) === 0o700) return;
    if (parent !== dataDir) throw new Error(`ADMIN_SOCKET_PATH needs a private directory with mode 0700: ${parent}`);
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

function probeSocket(path: string): Promise<"listening" | "refused" | "missing"> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path });
    socket.once("connect", () => {
      socket.destroy();
      resolve("listening");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") resolve("refused");
      else if (error.code === "ENOENT") resolve("missing");
      else reject(error);
    });
    socket.setTimeout(1_000, () => socket.destroy(new Error(`Admin socket probe timed out: ${path}`)));
  });
}

async function removeStaleSocket(path: string): Promise<void> {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing === undefined) return;
  if (!existing.isSocket() || existing.uid !== process.getuid?.()) {
    throw new Error(`Admin socket path is occupied by a file that cannot be removed: ${path}`);
  }
  const status = await probeSocket(path);
  if (status === "listening") throw new Error(`Admin socket already has a listener: ${path}`);
  if (status === "missing") return;

  // A simultaneous close/start can change the path while the connection probe is in flight.
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current === undefined) return;
  if (current.dev !== existing.dev || current.ino !== existing.ino || current.ctimeMs !== existing.ctimeMs) {
    throw new Error(`Admin socket changed during startup: ${path}`);
  }
  unlinkSync(path);
}

/** Windows removes the pipe when its last handle closes. */
export async function prepareAdminSocket(path: string, dataDir: string): Promise<(() => void) | undefined> {
  if (process.platform === "win32") return;
  ensurePrivateParent(path, dataDir);
  // On macOS a full listen queue can also return ECONNREFUSED. Own the lock before probing.
  const lock = reserveResource(path, "Admin socket");
  try {
    await removeStaleSocket(path);
    return () => lock.close();
  } catch (error) {
    lock.close();
    throw error;
  }
}
