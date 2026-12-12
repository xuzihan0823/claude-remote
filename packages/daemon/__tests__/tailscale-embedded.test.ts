// 内置 Tailscale 管理器生命周期：用本机 Node 脚本冒充 cr-tailscale-helper（IPC 相同），
// 覆盖开关持久化、地址发布/清除、崩溃重试、EOF 有界退出与重启复用身份。
// 不用真实 tailscale、不读用户配置、不触网。

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  embeddedStateDir,
  EmbeddedTailscale,
  optInPath,
  type EmbeddedTailscaleStatus,
} from "../src/tailscale/embedded.js";

const DAEMON_ID = "aaaaaaaa-2222-4333-8444-555555555555";
const EXPECTED_BASE = "http://100.101.102.103:8787";

/** 冒充助手：按 mode 输出约定的 JSON 快照，stdin EOF 时干净退出。 */
const FIXTURE = `
import fs from "node:fs";
const [mode, logFile] = process.argv.slice(2);
const flags = process.argv.slice(4);
const seen = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\\n").filter(Boolean).length : 0;
const log = (value) => fs.appendFileSync(logFile, JSON.stringify(value) + "\\n");
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
log({ argv: flags });
const holdUntilEof = () => {
  process.stdin.resume();
  process.stdin.once("end", () => {
    emit({ state: "stopped" });
    log({ exit: 0 });
    process.exit(0);
  });
};
if (mode === "crash-once" && seen === 0) {
  emit({ state: "starting" });
  emit({ state: "running", ipv4: "100.101.102.103" });
  setTimeout(() => { log({ exit: 1 }); process.exit(1); }, 200);
} else if (mode === "auth") {
  emit({ state: "starting" });
  process.stdout.write("not a snapshot\\n");
  emit({ state: "needs-login", authURL: "https://example.com/a/not-official" });
  emit({ state: "needs-login", authURL: "https://login.tailscale.com/a/abc123" });
  holdUntilEof();
} else if (mode === "bad-ip") {
  emit({ state: "running", ipv4: "10.0.0.1" });
  holdUntilEof();
} else if (mode === "stale-after-eof") {
  emit({ state: "starting" });
  setTimeout(() => emit({ state: "running", ipv4: "100.101.102.103" }), 5);
  process.stdin.resume();
  process.stdin.once("end", () => {
    // off/退出之后才到达的旧快照：daemon 必须丢弃。
    emit({ state: "running", ipv4: "100.101.102.103" });
    setTimeout(() => { log({ exit: 0 }); process.exit(0); }, 150);
  });
} else {
  emit({ state: "starting" });
  setTimeout(() => emit({ state: "running", ipv4: "100.101.102.103" }), 5);
  holdUntilEof();
}
`;

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await delay(10);
  }
}

interface Fixture {
  root: string;
  manager: EmbeddedTailscale;
  changes: EmbeddedTailscaleStatus[];
  logFile: string;
  makeManager: () => EmbeddedTailscale;
}

async function setup(t: TestContext, mode: string): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "cr-ts-embedded-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logFile = join(root, "spawns.log");
  const script = join(root, "helper.mjs");
  await writeFile(script, FIXTURE);
  const changes: EmbeddedTailscaleStatus[] = [];
  const makeManager = (): EmbeddedTailscale => new EmbeddedTailscale({
    dataDir: join(root, ".data"),
    daemonId: DAEMON_ID,
    listener: () => ({ host: "0.0.0.0", port: 8787 }),
    onBaseChange: (status) => changes.push(status),
    helper: () => ({ file: process.execPath, args: [script, mode, logFile] }),
    retryBaseMs: 300,
  });
  const manager = makeManager();
  t.after(() => manager.close());
  return { root, manager, changes, logFile, makeManager };
}

async function spawnRecords(logFile: string): Promise<Array<{ argv?: string[]; exit?: number }>> {
  if (!existsSync(logFile)) return [];
  const text = await readFile(logFile, "utf8");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { argv?: string[]; exit?: number });
}

test("默认关闭：不启动子进程，也不发布地址", { timeout: 10_000 }, async (t) => {
  const { manager, changes, logFile } = await setup(t, "ready");
  manager.start();
  assert.deepEqual(manager.status(), { state: "disabled", enabled: false });
  await delay(20);
  assert.equal(existsSync(logFile), false);
  assert.deepEqual(changes, []);
});

test("login 持久化选择，只发布校验后的 100.64/10 地址与固定参数", { timeout: 10_000 }, async (t) => {
  const { root, manager, changes, logFile } = await setup(t, "ready");
  const initial = manager.login();
  assert.equal(initial.enabled, true);
  assert.equal(initial.base, undefined);

  const status = await waitFor(() => {
    const current = manager.status();
    return current.state === "running" && current.base !== undefined ? current : undefined;
  });
  assert.equal(status.base, EXPECTED_BASE);
  assert.equal(changes.at(-1)?.base, EXPECTED_BASE);

  if (process.platform !== "win32") {
    assert.equal((await stat(optInPath(join(root, ".data")))).mode & 0o777, 0o600);
    assert.equal((await stat(embeddedStateDir(join(root, ".data")))).mode & 0o777, 0o700);
  }

  const [record] = await spawnRecords(logFile);
  assert.deepEqual(record?.argv, [
    "--state-dir", join(root, ".data", "tailscale"),
    "--hostname", "claude-remote-aaaaaaaa",
    "--target", "127.0.0.1:8787",
    "--port", "8787",
  ]);
});

test("非官方授权链接与非法 IPv4 都不发布", { timeout: 10_000 }, async (t) => {
  const auth = await setup(t, "auth");
  auth.manager.login();
  const pending = await waitFor(() => (auth.manager.status().state === "needs-login" ? auth.manager.status() : undefined));
  assert.equal(pending.authURL, "https://login.tailscale.com/a/abc123");
  assert.equal(pending.base, undefined);
  assert.deepEqual(auth.changes, []);
  await auth.manager.close();

  const bad = await setup(t, "bad-ip");
  bad.manager.login();
  const running = await waitFor(() => (bad.manager.status().state === "running" ? bad.manager.status() : undefined));
  assert.equal(running.base, undefined);
  assert.deepEqual(bad.changes, []);
});

test("子进程崩溃时立即清除地址，并在退避后自动重启", { timeout: 15_000 }, async (t) => {
  const { manager, changes } = await setup(t, "crash-once");
  manager.login();
  await waitFor(() => (manager.status().base === EXPECTED_BASE ? true : undefined));
  // 崩溃后地址必须立刻消失，不能留下连不上的陈旧通道。
  await waitFor(() => (manager.status().base === undefined ? true : undefined));
  assert.equal(manager.status().state, "unavailable");
  assert.equal(changes.some((status) => status.base === undefined && status.state === "unavailable"), true);
  // 退避重试后地址恢复。
  await waitFor(() => (manager.status().base === EXPECTED_BASE ? true : undefined), 10_000);
  assert.equal(manager.status().state, "running");
});

test("off 立即清除地址与选择标记，重启后保持关闭", { timeout: 10_000 }, async (t) => {
  const { root, manager, changes, makeManager } = await setup(t, "ready");
  const dataDir = join(root, ".data");
  manager.login();
  await waitFor(() => (manager.status().base === EXPECTED_BASE ? true : undefined));

  const after = manager.disable();
  assert.equal(after.state, "disabled");
  assert.equal(after.enabled, false);
  assert.equal(after.base, undefined);
  assert.equal(changes.at(-1)?.base, undefined);
  assert.equal(existsSync(optInPath(dataDir)), false);
  await manager.close();

  const events = changes.length;
  const restarted = makeManager();
  t.after(() => restarted.close());
  restarted.start();
  assert.deepEqual(restarted.status(), { state: "disabled", enabled: false });
  await delay(20);
  assert.equal(changes.length, events);
});

test("重启复用同一状态目录与主机名，退出时以 stdin EOF 有界终止", { timeout: 15_000 }, async (t) => {
  const { manager, makeManager, logFile } = await setup(t, "ready");
  manager.login();
  await waitFor(() => (manager.status().base === EXPECTED_BASE ? true : undefined));

  const started = Date.now();
  await manager.close();
  assert.ok(Date.now() - started < 5_000, "close() must be bounded");

  const second = makeManager();
  t.after(() => second.close());
  second.start();
  await waitFor(() => (second.status().base === EXPECTED_BASE ? true : undefined));
  await second.close();

  const records = await spawnRecords(logFile);
  const spawns = records.filter((record) => record.argv !== undefined);
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns[1]?.argv, spawns[0]?.argv);
  assert.deepEqual(records.filter((record) => record.exit === 0).length, 2);
});

test("安装包缺少助手时可在启用前识别，检查本身不写入启用标记", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cr-ts-unbundled-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = new EmbeddedTailscale({
    dataDir: root, daemonId: DAEMON_ID, listener: () => ({ host: "127.0.0.1", port: 8787 }),
    onBaseChange: () => {}, helper: () => undefined,
  });
  t.after(() => manager.close());
  assert.deepEqual(manager.status(), { state: "disabled", enabled: false, helperMissing: true });
  assert.equal(existsSync(optInPath(root)), false);
});

test("助手可执行文件缺失时进入 unavailable，不抛异常也不发布地址", { timeout: 10_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cr-ts-missing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const changes: EmbeddedTailscaleStatus[] = [];
  const manager = new EmbeddedTailscale({
    dataDir: join(root, ".data"),
    daemonId: DAEMON_ID,
    listener: () => ({ host: "127.0.0.1", port: 8787 }),
    onBaseChange: (status) => changes.push(status),
    helper: () => ({ file: join(root, "missing-helper"), args: [] }),
  });
  t.after(() => manager.close());

  assert.doesNotThrow(() => manager.login());
  const status = await waitFor(() => (manager.status().state === "unavailable" ? manager.status() : undefined));
  assert.equal(status.base, undefined);
  assert.match(status.error ?? "", /ENOENT/);
  assert.deepEqual(changes, []);
});

test("未选择启用时 start() 不触碰助手，状态保持 disabled", { timeout: 10_000 }, async (t) => {
  const { manager, logFile } = await setup(t, "ready");
  for (let index = 0; index < 3; index++) manager.start();
  await delay(20);
  assert.equal(existsSync(logFile), false);
  assert.equal(manager.status().enabled, false);
});

test("off 之后迟到的 Running 快照不会复活地址（含 off→login 交错与退出）", { timeout: 15_000 }, async (t) => {
  const { manager, changes, logFile } = await setup(t, "stale-after-eof");
  manager.login();
  await waitFor(() => (manager.status().base === EXPECTED_BASE ? true : undefined));
  manager.disable();
  assert.equal(manager.status().base, undefined);
  assert.equal(manager.status().state, "disabled");
  // 立刻重新启用：旧子进程在 EOF 后补发的 Running 必须被丢弃。
  manager.login();
  await waitFor(() => (manager.status().base === EXPECTED_BASE ? true : undefined));
  const records = await spawnRecords(logFile);
  assert.deepEqual(records.map((record) => (record.argv === undefined ? "exit" : "start")), ["start", "exit", "start"]);
  assert.deepEqual(changes.map((status) => status.base), [EXPECTED_BASE, undefined, EXPECTED_BASE]);
  // daemon 退出后同样不能复活地址。
  await manager.close();
  assert.deepEqual(changes.map((status) => status.base), [EXPECTED_BASE, undefined, EXPECTED_BASE, undefined]);
});
