// cr tailscale login|status|off：只通过本机管理 Socket 与 daemon 交互。
// 夹具冒充管理端点，覆盖授权链接只打印一次、非法链接不外泄、关闭与状态输出。

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { TailscaleStatus } from "../src/api.js";
import { makeContext } from "../src/daemon-control.js";
import { loadCliEnv } from "../src/env.js";
import { cmdTailscale, describeTailscaleStatus } from "../src/tailscale-embedded.js";

const DEVICE_LINK = "https://login.tailscale.com/a/abc123";
const BASE = "http://100.101.102.103:8787";

async function adminFixture(t: TestContext, statuses: TailscaleStatus[]): Promise<{
  ctx: ReturnType<typeof makeContext>;
  calls: string[];
}> {
  const dir = await mkdtemp(join(tmpdir(), "cr-ts-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "admin.sock");
  const calls: string[] = [];
  let index = 0;
  const server: Server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const write = (body: unknown): void => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/tailscale/login" && req.method === "POST") {
      write(statuses[0] ?? { state: "disabled", enabled: false });
      return;
    }
    if (req.url === "/api/tailscale/status" && req.method === "GET") {
      write(statuses[Math.min(index, statuses.length - 1)] ?? { state: "disabled", enabled: false });
      index += 1;
      return;
    }
    if (req.url === "/api/tailscale/off" && req.method === "POST") {
      write({ state: "disabled", enabled: false });
      return;
    }
    res.writeHead(404).end();
  }).listen(socketPath);
  t.after(() => server.close());
  await once(server, "listening");
  const ctx = makeContext(loadCliEnv({ env: { ADMIN_SOCKET_PATH: socketPath }, install: { mode: "repo", root: dir } }));
  return { ctx, calls };
}

test("login 只打印一次官方授权链接，就绪后给出待配对地址", { timeout: 15_000 }, async (t) => {
  const { ctx, calls } = await adminFixture(t, [
    { state: "starting", enabled: true },
    { state: "needs-login", enabled: true, authURL: DEVICE_LINK },
    { state: "needs-login", enabled: true, authURL: DEVICE_LINK },
    { state: "running", enabled: true, base: BASE },
  ]);
  const lines: string[] = [];
  const opened: string[] = [];
  await cmdTailscale(ctx, ["login"], {
    out: (line) => lines.push(line),
    intervalMs: 1,
    openUrl: (url) => opened.push(url),
  });

  const printed = lines.filter((line) => line.includes(DEVICE_LINK));
  assert.equal(printed.length, 1);
  assert.match(lines.join("\n"), /cr pair/);
  assert.match(lines.at(-2) ?? "", new RegExp(BASE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  // 没有 --open 时不打开浏览器。
  assert.deepEqual(opened, []);
  assert.equal(calls[0], "POST /api/tailscale/login");
  assert.equal(calls.filter((call) => call === "GET /api/tailscale/status").length, 4);
});

test("login --open 在显式要求时打开同一个授权链接", { timeout: 15_000 }, async (t) => {
  const { ctx } = await adminFixture(t, [
    { state: "starting", enabled: true },
    { state: "needs-login", enabled: true, authURL: DEVICE_LINK },
    { state: "running", enabled: true, base: BASE },
  ]);
  const opened: string[] = [];
  await cmdTailscale(ctx, ["login", "--open"], {
    out: () => {},
    intervalMs: 1,
    openUrl: (url) => opened.push(url),
  });
  assert.deepEqual(opened, [DEVICE_LINK]);
});

test("非官方授权链接不会被打印或打开", { timeout: 15_000 }, async (t) => {
  const { ctx } = await adminFixture(t, [
    { state: "starting", enabled: true },
    { state: "needs-login", enabled: true, authURL: "https://example.com/a/not-official" },
    { state: "running", enabled: true, base: BASE },
  ]);
  const lines: string[] = [];
  const opened: string[] = [];
  await cmdTailscale(ctx, ["login", "--open"], {
    out: (line) => lines.push(line),
    intervalMs: 1,
    openUrl: (url) => opened.push(url),
  });
  assert.equal(lines.some((line) => line.includes("example.com")), false);
  assert.deepEqual(opened, []);
});

test("节点不可用时 login 直接失败并带上原因", { timeout: 15_000 }, async (t) => {
  const { ctx } = await adminFixture(t, [
    { state: "unavailable", enabled: true, error: "未找到 cr-tailscale-helper" },
  ]);
  await assert.rejects(cmdTailscale(ctx, ["login"], { out: () => {}, intervalMs: 1 }), /未找到 cr-tailscale-helper/);
});

test("status 与 off 输出当前状态，未知子命令给出用法", { timeout: 15_000 }, async (t) => {
  const running = await adminFixture(t, [{ state: "running", enabled: true, base: BASE }]);
  const lines: string[] = [];
  await cmdTailscale(running.ctx, ["status"], { out: (line) => lines.push(line) });
  assert.match(lines.join("\n"), new RegExp(BASE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  const off = await adminFixture(t, [{ state: "disabled", enabled: false }]);
  const offLines: string[] = [];
  await cmdTailscale(off.ctx, ["off"], { out: (line) => offLines.push(line) });
  assert.match(offLines.join("\n"), /已关闭内置 Tailscale/);
  assert.equal(off.calls.includes("POST /api/tailscale/off"), true);

  await assert.rejects(cmdTailscale(off.ctx, ["enable"], { out: () => {} }), /用法/);
  await assert.rejects(cmdTailscale(off.ctx, ["status", "--open"], { out: () => {} }), /用法/);
});

test("状态文案包含状态码、地址与错误原因", () => {
  const text = describeTailscaleStatus({ state: "unavailable", enabled: true, error: "helper 缺失" });
  assert.match(text, /unavailable/);
  assert.match(text, /helper 缺失/);
  assert.match(describeTailscaleStatus({ state: "running", enabled: true, base: BASE }), /100\.101\.102\.103/);
});
