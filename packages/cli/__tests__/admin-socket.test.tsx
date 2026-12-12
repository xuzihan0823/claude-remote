import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startRelay } from "@claude-remote/relay";
import { render } from "ink-testing-library";
import { makeContext, terminalQr } from "../src/daemon-control.js";
import { loadCliEnv } from "../src/env.js";
import { App } from "../src/tui/App.js";
import { realDeps } from "../src/tui/deps.js";

const exec = promisify(execFile);
const daemonEntry = fileURLToPath(new URL("../../daemon/src/index.ts", import.meta.url));
const cliEntry = fileURLToPath(new URL("../bin/cr.mjs", import.meta.url));

async function stop(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill(signal);
  await exited;
}

test("cr pair, cr relay and TUI use the running daemon's local admin endpoint", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cr-admin-it-"));
  const children: ChildProcess[] = [];
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  t.after(async () => {
    for (const child of children) await stop(child, "SIGKILL");
    await relay?.close();
    await rm(root, { recursive: true, force: true });
  });

  const temporary = createServer().listen(0, "127.0.0.1");
  await once(temporary, "listening");
  const address = temporary.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((done) => temporary.close(() => done()));

  const envFile = join(root, ".env");
  const serveBase = "https://fixture.example.ts.net";
  const token = "integration-test-token";
  const initialConfig = `BRIDGE_TOKEN=${token}\nBRIDGE_PORT=${address.port}\nTAILSCALE_SERVE_URL=${serveBase}\n`;
  await writeFile(envFile, initialConfig);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CLAUDE_REMOTE_REPO: root };
  const ctx = makeContext(loadCliEnv({ env }));
  t.mock.method(ctx.launchd, "status", () => ({ loaded: false, installed: false }));
  const cr = (args: string[], override: NodeJS.ProcessEnv = {}) => exec(process.execPath, [cliEntry, ...args], {
    env: { ...env, ...override }, cwd: root, timeout: 12_000,
  });
  const daemonArgs = ["--import", import.meta.resolve("tsx"), daemonEntry];
  const daemonEnv = {
    ...env, CLAUDE_PROJECTS_DIR: join(root, "projects"),
    CLAUDE_BIN: join(root, "absent"), INTERACTIONS_DB_PATH: ":memory:", PUSH_GATEWAY_URL: "off",
    UPLOADS_DIR: join(root, "uploads"),
  };
  const boot = async (): Promise<ChildProcess> => {
    const child = spawn(process.execPath, daemonArgs, {
      cwd: root, env: daemonEnv, stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(child);
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    for (let attempt = 0; attempt < 160; attempt += 1) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      if (await ctx.admin.pairInfo().then(() => true, () => false)) return child;
      await delay(50);
    }
    assert.fail(`isolated daemon did not start: ${stderr}`);
  };

  const daemon = await boot();
  const info = await ctx.admin.pairInfo();
  assert.equal(info.token, token);
  assert.deepEqual(info.bases, [serveBase]);
  if (process.platform !== "win32") {
    const { ino } = await stat(ctx.env.adminSocketPath);
    await assert.rejects(exec(process.execPath, daemonArgs, {
      cwd: root, env: daemonEnv, timeout: 8_000,
    }), /Admin socket is reserved by another daemon/);
    assert.equal((await stat(ctx.env.adminSocketPath)).ino, ino);

    const otherPath = join(dirname(ctx.env.adminSocketPath), "other.sock");
    await assert.rejects(exec(process.execPath, daemonArgs, {
      cwd: root, env: { ...daemonEnv, ADMIN_SOCKET_PATH: otherPath }, timeout: 8_000,
    }), /EADDRINUSE/);
    await assert.rejects(stat(otherPath), { code: "ENOENT" });
    assert.deepEqual(await ctx.admin.pairInfo(), info);
  }
  assert.match(await ctx.admin.pairQr(), /^<svg\b/);
  assert.deepEqual(await ctx.admin.refreshChannels(), { ok: true });
  await writeFile(envFile, `${initialConfig}RELAY_ENABLED=invalid\n`);
  await assert.rejects(ctx.admin.reloadRelay(), { status: 400, code: "invalid_relay_config" });
  await writeFile(envFile, initialConfig);
  const { stdout } = await cr(["pair"], { BRIDGE_TOKEN: "different-local-config-token" });
  assert.ok(stdout.includes((await terminalQr(info)).trimEnd()));
  assert.ok(stdout.includes(serveBase));

  const deps = realDeps(ctx);
  if (process.platform === "darwin") {
    const pending = t.mock.method(ctx.admin, "tailscaleStatus", async () => ({
      state: "needs-login", enabled: true, authURL: "https://login.tailscale.com/a/test-device", error: "private",
    }));
    assert.deepEqual((await deps.snapshot(undefined, false)).embedded, { state: "needs-login", enabled: true });
    pending.mock.restore();
    const older = t.mock.method(ctx.admin, "tailscaleStatus", async () => { throw new Error("not supported"); });
    const fallback = await deps.snapshot(undefined, false);
    assert.equal(fallback.embedded, undefined);
    assert.ok(fallback.reachable);
    assert.deepEqual(fallback.connect?.bases, [serveBase]);
    older.mock.restore();
  }
  const staleLocalEnv = { ...ctx.env, token: "stale-local-test-token" };
  assert.equal((await realDeps({ ...ctx, env: staleLocalEnv }).pair())?.token, info.token);
  const copy = t.mock.fn(async (_text: string) => {});
  deps.copyToClipboard = copy;
  const screen = render(<App deps={deps} initialView="pair" onExit={() => {}} />);
  try {
    const waitFor = async (pattern: RegExp): Promise<void> => {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (pattern.test(screen.lastFrame() ?? "")) return;
        await delay(50);
      }
      assert.fail("配对页未显示预期操作 " + String(pattern));
    };
    await waitFor(/❯ (显示令牌|完成)/);
    assert.ok(!screen.lastFrame()?.includes(token));
    if (screen.lastFrame()?.includes("❯ 完成")) {
      screen.stdin.write("\x1b[C");
      await waitFor(/❯ 手动配对/);
      screen.stdin.write("\r");
    }
    await waitFor(/❯ 显示令牌/);
    assert.ok(screen.lastFrame()?.includes(serveBase));
    screen.stdin.write("\r");
    await waitFor(/❯ 隐藏令牌/);
    assert.ok(screen.lastFrame()?.includes(token));
    assert.equal(copy.mock.callCount(), 0);
  } finally {
    screen.unmount();
  }

  const secret = "local-fixture-relay-secret-0123456789";
  relay = await startRelay({ host: "127.0.0.1", port: 0, secret, maxStreams: 8, maxBodyBytes: 1024 * 1024, log: () => {} });
  const added = await cr(["relay", "add", `http://127.0.0.1:${relay.port}`, secret]);
  assert.match(added.stdout, /已连接 relay/);
  assert.equal((await ctx.api?.connectInfo())?.relays[0]?.state, "connected");
  const lines: string[] = [];
  assert.equal(await deps.relay(["off"], (line) => lines.push(line), AbortSignal.timeout(5_000)), 0);
  assert.ok(lines.some((line) => line.includes("daemon 已断开指定 relay")));
  assert.deepEqual((await ctx.api?.connectInfo())?.relays, []);

  let running = daemon;
  if (process.platform !== "win32") {
    await stop(daemon, "SIGKILL");
    assert.equal((await stat(ctx.env.adminSocketPath)).isSocket(), true);
    running = await boot();
    assert.deepEqual(await ctx.admin.pairInfo(), info);
    assert.equal((await stat(ctx.env.adminSocketPath)).mode & 0o7777, 0o600);
  }
  await stop(running, "SIGTERM");
  if (process.platform !== "win32") await assert.rejects(stat(ctx.env.adminSocketPath), { code: "ENOENT" });
  await assert.rejects(cr(["pair"]), /无法连接 daemon 的本机管理 Socket.*确认 daemon 已启动/);

  const bases = Array.from({ length: 100 }, (_, i) => `https://relay-${i}.example.com/d/test-device`);
  t.mock.method(ctx.admin, "pairInfo", async () => ({ ...info, bases }));
  assert.deepEqual(await deps.pair(), { bases, token, qr: undefined });
});
