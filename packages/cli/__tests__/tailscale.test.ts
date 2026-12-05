import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { AdminApi } from "../src/api.js";
import { makeContext } from "../src/daemon-control.js";
import { loadCliEnv, readDotenv } from "../src/env.js";
import { configureTailscaleServe } from "../src/tailscale.js";
import { realDeps } from "../src/tui/deps.js";

async function serveFixture(t: TestContext, mode: "ready" | "wait" | "authorize" = "ready") {
  const dir = await mkdtemp(join(tmpdir(), "cr-tailscale-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const tcpPaths: string[] = [];
  const server = createServer((req, res) => {
    tcpPaths.push(`${req.method} ${req.url}`);
    res.writeHead(req.url === "/api/health" && req.headers.authorization === "Bearer test-token" ? 200 : 404);
    res.end(JSON.stringify({ ok: true }));
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const target = `http://127.0.0.1:${addr.port}`;

  const envFile = join(dir, ".env");
  await writeFile(envFile, `BRIDGE_PORT=${addr.port}\nBRIDGE_TOKEN=test-token\n`);
  const host = "mac.example.ts.net";
  const expectedBase = `https://${host}:8443`;
  const configFile = join(dir, "serve.json");
  await writeFile(configFile, JSON.stringify({
    TCP: { 443: { HTTPS: true } },
    Web: { [`${host}:443`]: { Handlers: { "/": { Proxy: target } } } },
    AllowFunnel: { [`${host}:443`]: true },
  }));
  const callsFile = join(dir, "serve-calls");
  const pidFile = join(dir, "serve.pid");
  const consent = "https://login.example.com/consent/fixture";
  await writeFile(join(dir, "tailscale"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "status") {
  console.log(JSON.stringify({ BackendState: "Running" }));
} else if (args[1] === "status") {
  console.log(fs.readFileSync(${JSON.stringify(configFile)}, "utf8"));
} else {
  fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
  if (${JSON.stringify(mode)} !== "ready") {
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    console.log("Open the link in your browser");
    process.stderr.write("https://login.example.com/");
    setTimeout(() => process.stderr.write("consent/fixture\\n"), 10);
    if (${JSON.stringify(mode)} === "wait") setTimeout(() => process.exit(1), 5000);
    return;
  }
  const config = JSON.parse(fs.readFileSync(${JSON.stringify(configFile)}, "utf8"));
  config.TCP[8443] = { HTTPS: true };
  config.Web[${JSON.stringify(`${host}:8443`)}] = { Handlers: { "/": { Proxy: args.at(-1) } } };
  fs.writeFileSync(${JSON.stringify(configFile)}, JSON.stringify(config));
}
`, { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });

  const socketPath = join(dir, "admin.sock");
  const relayBase = "https://relay.example.com/d/test";
  const ctx = makeContext(loadCliEnv({ env: { ADMIN_SOCKET_PATH: socketPath }, install: { mode: "repo", root: dir } }));
  const refreshed: Array<string | undefined> = [];
  const adminServer = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/pair-info" && req.headers.authorization === undefined) {
      const base = readDotenv(envFile).TAILSCALE_SERVE_URL;
      res.end(JSON.stringify({ token: "test-token", daemonId: "fixture-daemon", bases: base ? [base, relayBase] : [relayBase] }));
      return;
    }
    if (req.method !== "POST" || req.url !== "/api/channels/refresh" || req.headers.authorization !== undefined) {
      res.writeHead(404).end();
      return;
    }
    refreshed.push(readDotenv(envFile).TAILSCALE_SERVE_URL);
    res.end(JSON.stringify({ ok: true }));
  }).listen(socketPath);
  t.after(() => adminServer.close());
  await once(adminServer, "listening");
  return { ctx, dir, envFile, configFile, callsFile, expectedBase, target, tcpPaths, refreshed, pidFile, consent, relayBase };
}

const posixOnly = { skip: process.platform === "win32" };

test("首次配对跳过 Funnel 端口，通过管理 Socket 刷新地址；重复配对复用已有配置", posixOnly, async (t) => {
  const { ctx, envFile, callsFile, expectedBase, target, tcpPaths, refreshed, relayBase } = await serveFixture(t);
  const result = { base: expectedBase, refreshed: true };
  const deps = realDeps(ctx);
  const before = await deps.pair();
  assert.deepEqual(before?.bases, [relayBase]);
  assert.deepEqual(await deps.configureTailscale(() => {}, new AbortController().signal), result);
  const after = await deps.pair();
  assert.deepEqual(after?.bases, [expectedBase, relayBase]);
  assert.equal(after?.token, "test-token");
  assert.ok(after?.qr && before?.qr && after.qr !== before.qr);
  assert.deepEqual(await configureTailscaleServe(ctx), result);
  assert.equal(readDotenv(envFile).TAILSCALE_SERVE_URL, expectedBase);
  assert.deepEqual(JSON.parse((await readFile(callsFile, "utf8")).trim()), ["serve", "--bg", "--https=8443", target]);
  assert.deepEqual(tcpPaths, ["GET /api/health", "GET /api/health"]);
  assert.deepEqual(refreshed, [expectedBase, expectedBase]);
});

test("两个 Serve 端口均被占用时保留现有配置", posixOnly, async (t) => {
  const { ctx, envFile, configFile, callsFile, refreshed } = await serveFixture(t);
  const occupied = JSON.stringify({ TCP: { 443: { HTTPS: true } }, Foreground: { fixture: { TCP: { 8443: { HTTPS: true } } } } });
  await writeFile(configFile, occupied);
  await assert.rejects(configureTailscaleServe(ctx, () => {}), /端口已占用/);
  assert.equal(await readFile(configFile, "utf8"), occupied);
  await assert.rejects(readFile(callsFile), { code: "ENOENT" });
  assert.equal(readDotenv(envFile).TAILSCALE_SERVE_URL, undefined);
  assert.deepEqual(refreshed, []);
});

test("Tailscale 等候授权时实时转发两路输出，取消后子进程已退出，地址未写入或广播", posixOnly, async (t) => {
  const { ctx, envFile, consent, pidFile, refreshed } = await serveFixture(t, "wait");
  const controller = new AbortController();
  const lines: string[] = [];
  await assert.rejects(configureTailscaleServe(ctx, (line) => {
    lines.push(line);
    if (line === consent) controller.abort();
  }, controller.signal), { name: "AbortError" });
  assert.ok(lines.includes("Open the link in your browser"));
  assert.ok(lines.includes(consent));
  const pid = Number(await readFile(pidFile, "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(readDotenv(envFile).TAILSCALE_SERVE_URL, undefined);
  assert.deepEqual(refreshed, []);
});

test("Tailscale 提示授权后直接退出时保留链接，仅在确认私有 Serve 后才保存", posixOnly, async (t) => {
  const { ctx, consent, envFile, refreshed } = await serveFixture(t, "authorize");
  const lines: string[] = [];
  await assert.rejects(configureTailscaleServe(ctx, (line) => lines.push(line)), /完成授权后重试/);
  assert.ok(lines.includes(consent));
  assert.equal(readDotenv(envFile).TAILSCALE_SERVE_URL, undefined);
  assert.deepEqual(refreshed, []);
});

test("Tailscale 地址保存后管理 Socket 不可用时返回已保存的地址，可重试通知", posixOnly, async (t) => {
  const { ctx, dir, envFile, expectedBase, refreshed } = await serveFixture(t);
  const offline = { ...ctx, admin: new AdminApi(join(dir, "offline.sock")) };
  assert.deepEqual(await configureTailscaleServe(offline, () => {}), { base: expectedBase, refreshed: false });
  assert.equal(readDotenv(envFile).TAILSCALE_SERVE_URL, expectedBase);
  assert.deepEqual(await configureTailscaleServe(ctx), { base: expectedBase, refreshed: true });
  assert.deepEqual(refreshed, [expectedBase]);
});
