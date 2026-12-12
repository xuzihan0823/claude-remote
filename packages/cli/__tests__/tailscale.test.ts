import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { AdminApi, Api, ApiError } from "../src/api.js";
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
  const cliCallsFile = join(dir, "cli-calls");
  const directBases: string[] = [];
  const pidFile = join(dir, "serve.pid");
  const consent = "https://login.example.com/consent/fixture";
  await writeFile(join(dir, "tailscale"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliCallsFile)}, JSON.stringify(args) + "\\n");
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
      res.end(JSON.stringify({ token: "test-token", daemonId: "fixture-daemon", bases: [...(base ? [base] : []), ...directBases, relayBase] }));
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
  return { ctx, dir, envFile, configFile, callsFile, cliCallsFile, directBases, expectedBase, target, tcpPaths, refreshed, pidFile, consent, relayBase };
}

const posixOnly = { skip: process.platform === "win32" };

test("一键接入自动验证本机 Tailscale IP，不调用 CLI 或配置 Serve，重复接入保持配对凭据", posixOnly, async (t) => {
  const { ctx, envFile, configFile, cliCallsFile, directBases, refreshed, relayBase } = await serveFixture(t, "authorize");
  const direct = `http://100.64.0.1:${ctx.env.port}`;
  directBases.push(direct);
  const envBefore = await readFile(envFile, "utf8");
  const serveBefore = await readFile(configFile, "utf8");
  const probes: string[] = [];
  t.mock.method(Api.prototype, "health", async function (this: Api) {
    probes.push(this.baseUrl);
    assert.equal(this.token, "test-token");
    assert.equal(this.baseUrl, direct);
    return { ok: true, version: "fixture", claudeCliVersion: "fixture", daemonId: "fixture-daemon" };
  });
  const deps = realDeps(ctx);
  const before = await deps.pair();
  const result = { base: direct, refreshed: true };
  assert.deepEqual(await deps.configureTailscale(() => {}, new AbortController().signal), result);
  // A daemon bound only to its Tailscale address must not require loopback health.
  assert.deepEqual(await configureTailscaleServe({ ...ctx, env: { ...ctx.env, host: "100.64.0.1", baseUrl: direct } }), result);
  const after = await deps.pair();
  assert.deepEqual(after?.bases, [direct, relayBase]);
  assert.equal(after?.token, before?.token);
  assert.equal(after?.qr, before?.qr);
  assert.deepEqual(probes, [direct, direct]);
  assert.deepEqual(refreshed, [undefined, undefined]);
  assert.equal(await readFile(envFile, "utf8"), envBefore);
  assert.equal(await readFile(configFile, "utf8"), serveBefore);
  await assert.rejects(readFile(cliCallsFile), { code: "ENOENT" });
});

for (const failure of ["unreachable", "unauthorized", "unhealthy", "wrong-daemon", "missing-daemon"] as const) {
  test(`Tailscale IP ${failure} 时不会误报成功，回退到 Serve`, posixOnly, async (t) => {
    const { ctx, directBases, expectedBase, refreshed } = await serveFixture(t);
    const direct = `http://100.64.0.1:${ctx.env.port}`;
    directBases.push(direct);
    const health = Api.prototype.health;
    t.mock.method(Api.prototype, "health", async function (this: Api, signal?: AbortSignal) {
      if (this.baseUrl !== direct) return health.call(this, signal);
      if (failure === "unreachable") throw new Error("ECONNREFUSED");
      if (failure === "unauthorized") throw new ApiError(401, "unauthorized");
      return {
        ok: failure !== "unhealthy", version: "fixture", claudeCliVersion: "fixture",
        daemonId: failure === "missing-daemon" ? undefined : failure === "wrong-daemon" ? "another-daemon" : "fixture-daemon",
      };
    });
    assert.deepEqual(await configureTailscaleServe(ctx), { base: expectedBase, refreshed: true });
    assert.deepEqual(refreshed, [expectedBase]);
  });
}

test("直连检测会跳过不可用地址，并继续验证下一个本机 Tailscale 地址", posixOnly, async (t) => {
  const { ctx, directBases, cliCallsFile } = await serveFixture(t);
  const first = `http://100.64.0.1:${ctx.env.port}`;
  const second = `http://100.64.0.2:${ctx.env.port}`;
  directBases.push(first, second);
  const probes: string[] = [];
  t.mock.method(Api.prototype, "health", async function (this: Api) {
    probes.push(this.baseUrl);
    if (this.baseUrl === first) throw new Error("ECONNREFUSED");
    assert.equal(this.baseUrl, second);
    return { ok: true, version: "fixture", claudeCliVersion: "fixture", daemonId: "fixture-daemon" };
  });
  assert.deepEqual(await configureTailscaleServe(ctx), { base: second, refreshed: true });
  assert.deepEqual(probes, [first, second]);
  await assert.rejects(readFile(cliCallsFile), { code: "ENOENT" });
});

test("直连成功保留已有 HTTPS Serve、监听配置和令牌，通知失败时返回可重试地址", posixOnly, async (t) => {
  const { ctx, envFile, configFile, directBases, cliCallsFile } = await serveFixture(t);
  const direct = `http://100.64.0.1:${ctx.env.port}`;
  directBases.push(direct);
  await writeFile(envFile, `${await readFile(envFile, "utf8")}BRIDGE_HOST=0.0.0.0\nTAILSCALE_SERVE_URL=https://mac.example.ts.net\n`);
  const envBefore = await readFile(envFile, "utf8");
  const serveBefore = await readFile(configFile, "utf8");
  t.mock.method(Api.prototype, "health", async function (this: Api) {
    assert.equal(this.baseUrl, direct);
    return { ok: true, version: "fixture", claudeCliVersion: "fixture", daemonId: "fixture-daemon" };
  });
  const notify = t.mock.method(ctx.admin, "refreshChannels", async () => { throw new Error("offline"); });
  assert.deepEqual(await configureTailscaleServe(ctx), { base: direct, refreshed: false });
  notify.mock.restore();
  assert.deepEqual(await configureTailscaleServe(ctx), { base: direct, refreshed: true });
  assert.equal(await readFile(envFile, "utf8"), envBefore);
  assert.equal(await readFile(configFile, "utf8"), serveBefore);
  await assert.rejects(readFile(cliCallsFile), { code: "ENOENT" });
});

test("系统 Tailscale 直连探测跳过内置节点，避免向其他网络的同一 IP 发送凭据", posixOnly, async (t) => {
  const { ctx } = await serveFixture(t);
  const embeddedTailscaleBase = "http://100.64.1.2:8787";
  const system = "http://100.64.1.3:8787";
  t.mock.method(ctx.admin, "pairInfo", async () => ({
    bases: [embeddedTailscaleBase, system], embeddedTailscaleBase, token: "test-token", daemonId: "fixture-daemon",
  }));
  const probes: string[] = [];
  t.mock.method(Api.prototype, "health", async function (this: Api) {
    probes.push(this.baseUrl);
    return { ok: true, version: "fixture", claudeCliVersion: "fixture", daemonId: "fixture-daemon" };
  });
  assert.deepEqual(await configureTailscaleServe(ctx), { base: system, refreshed: true });
  assert.deepEqual(probes, [system]);
});

test("直连检测只探测 Tailscale IPv4 根地址，不向其他候选发送凭据", posixOnly, async (t) => {
  const { ctx, directBases } = await serveFixture(t);
  const direct = `http://100.127.255.254:${ctx.env.port}`;
  directBases.push(
    "invalid-url", "http://192.0.2.1:8787", "http://100.63.255.254:8787", "http://100.128.0.1:8787",
    "http://100.64.example.com:8787", "https://mac.example.ts.net", "http://user@100.64.0.1:8787",
    "http://100.64.0.1:8787/path", "http://100.64.0.1:8787/?query", "http://100.64.0.1:8787/#hash", direct,
  );
  const probes: string[] = [];
  t.mock.method(Api.prototype, "health", async function (this: Api) {
    probes.push(this.baseUrl);
    assert.equal(this.baseUrl, direct);
    return { ok: true, version: "fixture", claudeCliVersion: "fixture", daemonId: "fixture-daemon" };
  });
  assert.deepEqual(await configureTailscaleServe(ctx), { base: direct, refreshed: true });
  assert.deepEqual(probes, [direct]);
});

test("直连验证时取消接入，不刷新通道也不回退配置 Serve", posixOnly, async (t) => {
  const { ctx, directBases, cliCallsFile, refreshed } = await serveFixture(t);
  directBases.push(`http://100.64.0.1:${ctx.env.port}`);
  const controller = new AbortController();
  t.mock.method(Api.prototype, "health", async () => {
    controller.abort();
    return { ok: true, version: "fixture", claudeCliVersion: "fixture", daemonId: "fixture-daemon" };
  });
  await assert.rejects(configureTailscaleServe(ctx, () => {}, controller.signal), { name: "AbortError" });
  assert.deepEqual(refreshed, []);
  await assert.rejects(readFile(cliCallsFile), { code: "ENOENT" });
});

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
