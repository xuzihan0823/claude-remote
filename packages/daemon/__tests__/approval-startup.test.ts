import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { InteractionManager, InteractionStore } from "@claude-remote/interactions";
import { reserveInteractionDatabase } from "../src/instance-lock.js";

const token = "fixture-approval-startup";
const host = "127.0.0.1";

async function freePort(): Promise<number> {
  const listener = createServer().listen(0, host);
  await once(listener, "listening");
  const address = listener.address();
  await new Promise<void>((done) => listener.close(() => done()));
  assert.ok(address && typeof address !== "string");
  return address.port;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const exited = once(child, "close");
  child.kill("SIGKILL");
  await exited;
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cr-start-"));
  const db = join(root, "approvals.sqlite");
  const altSocket = process.platform === "win32" ? "\\\\.\\pipe\\cr-test-" + process.pid : join(root, ".data", "alt.sock");
  const children: ChildProcess[] = [];
  const stores: InteractionStore[] = [];
  const openStore = (): InteractionStore => {
    const store = new InteractionStore(db);
    stores.push(store);
    return store;
  };
  t.after(async () => {
    await Promise.all(children.map(stop));
    for (const store of stores) store.close();
    await rm(root, { recursive: true, force: true });
  });
  const port = await freePort();
  const start = async (extra: NodeJS.ProcessEnv = {}, seed = false): Promise<ChildProcess> => {
    const entry = new URL(seed ? "./fixtures/daemon-with-approvals.ts" : "../src/index.ts", import.meta.url);
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(entry)], {
      cwd: root, stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root,
        BRIDGE_HOST: host, BRIDGE_PORT: String(port), BRIDGE_TOKEN: token,
        CLAUDE_BIN: join(root, "absent"), CLAUDE_PROJECTS_DIR: join(root, "projects"),
        PUSH_GATEWAY_URL: "off", INTERACTIONS_DB_PATH: db, ...extra,
      },
    });
    children.push(child);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("daemon startup timed out")), 10_000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", () => { clearTimeout(timer); reject(new Error(stderr || "daemon exited")); });
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (chunk.includes(" listening on http://")) { clearTimeout(timer); resolve(); }
      });
    });
    return child;
  };
  const request = (path: string, body?: string) => fetch(`http://${host}:${port}/api/interactions/${path}`, {
    method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}` },
    ...(body ? { body } : {}), signal: AbortSignal.timeout(3000),
  });
  return { db, root, start, request, openStore, altSocket };
}

test("a failed duplicate launch preserves live decisions, a real restart denies abandoned approvals", { timeout: 40_000 }, async (t) => {
  const { start, request, openStore } = await fixture(t);
  const owner = await start({}, true);
  const { interactions } = await (await request("pending")).json() as { interactions: { interactionId: string }[] };
  assert.equal(interactions.length, 2);
  const first = interactions[0]!.interactionId;
  const leftover = interactions[1]!.interactionId;
  await assert.rejects(start(), /reserved by another daemon|EADDRINUSE/);
  const decide = () => request(first + "/decision", JSON.stringify({ type: "allow_once" }));
  const response = await decide();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "allowed" });
  assert.equal((await decide()).status, 409);
  const store = openStore();
  assert.equal(store.get(leftover)?.status, "pending");
  assert.deepEqual(store.listAudit(leftover).map((row) => row.action), ["created"]);
  await stop(owner);
  await start();
  assert.deepEqual(store.listAudit(first).map((row) => row.action), ["created", "allow_once"]);
  assert.equal(store.get(leftover)?.status, "denied");
  assert.deepEqual(store.listAudit(leftover).map((row) => row.action), ["created", "auto_deny_restart"]);
  assert.equal((await request(leftover + "/decision", JSON.stringify({ type: "allow_once" }))).status, 409);
});

test("independent listeners cannot take over the same approval database", { timeout: 40_000 }, async (t) => {
  const { start, db, root, altSocket } = await fixture(t);
  await start();
  const other = {
    BRIDGE_PORT: String(await freePort()),
    ADMIN_SOCKET_PATH: altSocket,
  };
  await assert.rejects(start(other), /Interaction database is reserved/);
  if (process.platform !== "win32") {
    const alias = join(root, "alias.sqlite");
    await symlink(db, alias);
    await assert.rejects(start({ ...other, INTERACTIONS_DB_PATH: alias }), /Interaction database is reserved/);
  }
  await start({ ...other, INTERACTIONS_DB_PATH: join(root, "separate.sqlite") });
});

test("listener failures do not run recovery and release database ownership", { timeout: 40_000 }, async (t) => {
  const { start, openStore, root, altSocket } = await fixture(t);
  const otherDb = join(root, "separate.sqlite");
  const store = openStore();
  const manager = new InteractionManager(store, { autoScheduleExpiry: false });
  const { interactionId } = manager.createApproval({
    sessionKey: "fixture", userId: "owner", payload: { toolName: "Read", input: {}, prompt: "Read?" },
  });
  manager.close();
  await start({ INTERACTIONS_DB_PATH: otherDb });
  await assert.rejects(start(), /Admin socket is reserved|EADDRINUSE/);
  await assert.rejects(start({ ADMIN_SOCKET_PATH: altSocket }), /EADDRINUSE/);
  assert.equal(store.get(interactionId)?.status, "pending");
  assert.deepEqual(store.listAudit(interactionId).map((row) => row.action), ["created"]);
  await start({ ADMIN_SOCKET_PATH: altSocket, BRIDGE_PORT: String(await freePort()) });
  assert.equal(store.get(interactionId)?.status, "denied");
});

test("failed restart recovery shuts both listeners and permits a clean retry", { timeout: 30_000 }, async (t) => {
  const { db, start, openStore } = await fixture(t);
  const store = openStore();
  const manager = new InteractionManager(store, { autoScheduleExpiry: false });
  const { interactionId } = manager.createApproval({
    sessionKey: "fixture", userId: "owner", payload: { toolName: "Read", input: {}, prompt: "Read?" },
  });
  manager.close();
  const fixtureDb = new DatabaseSync(db);
  try {
    fixtureDb.exec("CREATE TRIGGER fail_recovery BEFORE UPDATE ON interactions BEGIN SELECT RAISE(ABORT, 'recovery failed'); END");
    await assert.rejects(start(), /recovery failed/);
    assert.equal(store.get(interactionId)?.status, "pending");
    assert.deepEqual(store.listAudit(interactionId).map((row) => row.action), ["created"]);
    fixtureDb.exec("DROP TRIGGER fail_recovery");
  } finally {
    fixtureDb.close();
  }
  await start();
  assert.equal(store.get(interactionId)?.status, "denied");
  assert.deepEqual(store.listAudit(interactionId).map((row) => row.action), ["created", "auto_deny_restart"]);
});

test("database reservations ignore memory stores and refuse unsafe paths", { skip: process.platform === "win32" }, async (t) => {
  const { db, root } = await fixture(t);
  assert.equal(reserveInteractionDatabase(":memory:"), undefined);
  const sentinel = join(root, "sentinel");
  await writeFile(sentinel, "unchanged");
  await symlink(sentinel, db + ".lock");
  assert.throws(() => reserveInteractionDatabase(db), /empty regular file/);
  assert.equal(await readFile(sentinel, "utf8"), "unchanged");
  await link(sentinel, db);
  assert.throws(() => reserveInteractionDatabase(db), /multiple hard links/);
});
