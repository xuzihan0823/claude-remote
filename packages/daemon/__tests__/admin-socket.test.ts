import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { prepareAdminSocket } from "../src/admin-socket.js";
import { resolveAdminSocketPath } from "../src/config.js";

test("admin path limits count UTF-8 bytes and reserve one byte for NUL", () => {
  const root = resolve("/");
  const macLimit = root + "甲".repeat(33) + "a".repeat(103 - 99 - Buffer.byteLength(root));
  assert.equal(Buffer.byteLength(macLimit), 103);
  assert.equal(resolveAdminSocketPath(".env", macLimit, "darwin"), macLimit);
  assert.throws(() => resolveAdminSocketPath(".env", macLimit + "a", "darwin"), /103 UTF-8 bytes/);
  assert.equal(resolveAdminSocketPath(".env", macLimit + "abcd", "linux"), macLimit + "abcd");
  assert.throws(() => resolveAdminSocketPath(".env", macLimit + "abcde", "linux"), /107 UTF-8 bytes/);
  assert.throws(() => resolveAdminSocketPath(".env", "\0admin", "linux"), /without NUL/);
});

test("the Windows default is a stable local Named Pipe scoped to the installation", () => {
  const first = resolveAdminSocketPath(join("instance1", ".env"), undefined, "win32");
  assert.match(first, /^\\\\\.\\pipe\\claude-remote-admin-[0-9a-f]{16}$/);
  assert.equal(first, resolveAdminSocketPath(join("instance1", "config.env"), undefined, "win32"));
  assert.notEqual(first, resolveAdminSocketPath(join("instance2", ".env"), undefined, "win32"));
  assert.equal(resolveAdminSocketPath(".env", "\\\\.\\pipe\\admin-test", "win32"), "\\\\.\\pipe\\admin-test");
  assert.throws(() => resolveAdminSocketPath(".env", "\\\\remote\\pipe\\admin-test", "win32"), /local Windows Named Pipe/);
});

test("admin startup refuses a live listener, regular files, symlinks, and public override directories",
  { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "cr-admin-"));
    const dataDir = join(root, ".data");
    const path = join(dataDir, "admin.sock");
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(dataDir, { mode: 0o755 });
    const release = await prepareAdminSocket(path, dataDir);
    try {
      assert.equal((await lstat(dataDir)).mode & 0o7777, 0o700);
      await assert.rejects(prepareAdminSocket(path, dataDir), /reserved by another daemon/);
    } finally {
      release?.();
    }

    const live = createServer((socket) => socket.destroy()).listen(path);
    try {
      await once(live, "listening");
      const { ino } = await lstat(path);
      await assert.rejects(prepareAdminSocket(path, dataDir), /already has a listener/);
      assert.equal((await lstat(path)).ino, ino);
    } finally {
      await new Promise<void>((done) => live.close(() => done()));
    }

    await writeFile(path, "sentinel");
    await assert.rejects(prepareAdminSocket(path, dataDir), /occupied/);
    assert.equal(await readFile(path, "utf8"), "sentinel");
    const link = join(dataDir, "link.sock");
    await symlink(path, link);
    await assert.rejects(prepareAdminSocket(link, dataDir), /occupied/);
    assert.equal((await lstat(link)).isSymbolicLink(), true);

    await chmod(root, 0o755);
    await assert.rejects(prepareAdminSocket(join(root, "override.sock"), dataDir), /mode 0700/);
    assert.equal((await lstat(root)).mode & 0o7777, 0o755);
  });
