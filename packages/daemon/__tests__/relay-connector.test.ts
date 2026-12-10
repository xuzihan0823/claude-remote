// relay connector 集成测试：真实 relay（packages/relay）+ 真实 DaemonServer + connector，
// 手机侧用普通 HTTP / WS 客户端经 relay 访问 /d/<deviceId>/*。

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { InteractionManager, InteractionStore } from "@claude-remote/interactions";
import { startRelay, type RelayHandle } from "@claude-remote/relay";
import type { E2eeReady } from "@claude-remote/relay/e2ee";
import { deriveDeviceId, generateDeviceKey } from "@claude-remote/relay/protocol";
import { WebSocket, WebSocketServer } from "ws";

import { resolveAdminSocketPath, type DaemonConfig, type RelaySettings } from "../src/config.js";
import { generateE2eeKeyPair } from "../src/e2ee-session.js";
import { looksProxied, pairPayload } from "../src/pair.js";
import { RelayConnector, forwardHeaders, type ConnectorTimings } from "../src/relay/connector.js";
import type { ApnsMessage } from "../../push-gateway/src/apns.ts";
import { createGateway } from "../../push-gateway/src/server.ts";
import { createApnsNotifier } from "../src/run/apns-notifier.js";
import { ApprovalBridge, TurnRunner, createNotifier, type ActivityGate } from "../src/run/index.js";
import { PushDevices } from "../src/run/push-devices.js";
import { DaemonServer } from "../src/server.js";
import { ActivityTracker } from "../src/watch/activity.js";
import { SessionWatcher } from "../src/watch/watcher.js";
import { adminRequest } from "./fixtures/admin-request.js";
import { beginE2ee } from "./fixtures/e2ee-client.js";

const TOKEN = "relay-it-token";
const SECRET = "relay-it-secret-0123456789-abcdefghijkl";
const KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ID = deriveDeviceId(KEY);
const FAST: Partial<ConnectorTimings> = { backoffMinMs: 40, backoffMaxMs: 200, authBackoffMaxMs: 2_000 };

// -- 装配 ---------------------------------------------------------------------

interface Daemon {
  server: DaemonServer;
  port: number;
  adminSocketPath: string;
  projectsDir: string;
  uploadsDir: string;
  dispose(): Promise<void>;
}

async function startDaemon(
  relayStatuses?: () => ReturnType<RelayConnector["status"]>[], gatewayUrl?: string, e2eePrivateKeyB64?: string,
): Promise<Daemon> {
  const root = await mkdtemp(join(tmpdir(), "claude-remote-relay-it-"));
  const projectsDir = join(root, "projects");
  await mkdir(projectsDir, { recursive: true });
  const config: DaemonConfig = {
    token: TOKEN,
    daemonId: "aaaaaaaa-2222-4333-8444-555555555555",
    host: "127.0.0.1",
    port: 0,
    dataDir: join(root, ".data"),
    adminSocketPath: resolveAdminSocketPath(join(root, ".env")),
    projectsDir,
    uploadsDir: join(root, "uploads"),
    cooldownMs: 120_000,
    interactionsDbPath: ":memory:",
    permissionTimeoutMs: 300_000,
    relays: [],
    ...(e2eePrivateKeyB64 === undefined ? {} : { e2eePrivateKeyB64 }),
  };
  const store = new InteractionStore(":memory:");
  const manager = new InteractionManager(store, { defaultTtlMs: 300_000 });
  const watcher = new SessionWatcher({ projectsDir });
  const tracker = new ActivityTracker({ cooldownMs: 120_000 });
  const gate: ActivityGate = {
    isIdle: (id) => tracker.getStatus(id) === "idle",
    beginRun: (id) => tracker.beginRun(id),
    endRun: (id) => tracker.endRun(id),
  };
  let server: DaemonServer;
  const approvals = new ApprovalBridge({ manager, onEvent: (event) => server.handleApprovalEvent(event) });
  const runner = new TurnRunner({ gate, permissions: approvals });
  const pushDevices = gatewayUrl ? await PushDevices.open(join(root, ".data", "push-devices.json")) : undefined;
  server = new DaemonServer({
    config, watcher, tracker, runner, approvals,
    notifier: createNotifier(pushDevices && gatewayUrl ? { apns: createApnsNotifier(pushDevices, gatewayUrl) } : {}),
    ...(pushDevices === undefined ? {} : { pushDevices }),
    version: "0.1.0-test",
    claudeCliVersion: () => "test",
    isCliAlive: async () => false,
    modelCatalog: async () => ({ models: [] }),
    ...(relayStatuses === undefined ? {} : { relayStatuses }),
  });
  await server.listen();
  return {
    server,
    port: server.address().port,
    adminSocketPath: config.adminSocketPath,
    projectsDir,
    uploadsDir: config.uploadsDir,
    dispose: async () => {
      await server.close();
      watcher.close();
      tracker.dispose();
      manager.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function launchRelay(port = 0): Promise<RelayHandle> {
  return startRelay({
    secret: SECRET, host: "127.0.0.1", port, maxStreams: 64, maxBodyBytes: 25 * 1024 * 1024, log: () => {},
  });
}

function settingsFor(relayPort: number, overrides: Partial<RelaySettings> = {}): RelaySettings {
  return { url: `http://127.0.0.1:${relayPort}`, secret: SECRET, deviceId: ID, deviceKey: KEY, ...overrides };
}

async function until(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("until timed out");
    await delay(10);
  }
}

interface HttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

function request(url: string, opts: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: opts.method ?? "GET", headers: opts.headers ?? {}, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

const json = (r: HttpResult): Record<string, unknown> => JSON.parse(r.body.toString()) as Record<string, unknown>;
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const bearer = { Authorization: `Bearer ${TOKEN}` };

function wsConnect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      reject(Object.assign(new Error(`ws rejected ${res.statusCode}`), { status: res.statusCode }));
    });
    ws.once("error", reject);
  });
}

/** 统计 connector 发起的 relay 连接次数。 */
function countingWebSocket(): { Impl: typeof WebSocket; count: () => number } {
  let n = 0;
  class Counting extends WebSocket {
    constructor(address: string | URL, options?: WebSocket.ClientOptions) {
      super(address, options);
      if (String(address).endsWith("/agent")) n += 1;
    }
  }
  return { Impl: Counting as unknown as typeof WebSocket, count: () => n };
}

// -- 共享环境：relay + daemon + connector --------------------------------------

let relay: RelayHandle;
let daemon: Daemon;
let connector: RelayConnector;
let phoneBase: string;

before(async () => {
  relay = await launchRelay();
  connector = new RelayConnector({ settings: settingsFor(relay.port), timings: FAST, log: () => {} });
  daemon = await startDaemon(() => [connector.status()]);
  connector.start(daemon.server.address());
  phoneBase = `http://127.0.0.1:${relay.port}/d/${ID}`;
  await until(() => connector.status().state === "connected");
});

after(async () => {
  await connector.stop();
  await daemon.dispose();
  await relay.close();
});

test("经 relay：带 token 200、无 token 401；状态与 base 正确", async () => {
  const ok = await request(`${phoneBase}/api/health`, { headers: bearer });
  assert.equal(ok.status, 200);
  assert.equal(json(ok).ok, true);
  const anon = await request(`${phoneBase}/api/health`);
  assert.equal(anon.status, 401);
  assert.deepEqual(json(anon), { error: "unauthorized" });

  const status = connector.status();
  assert.equal(status.state, "connected");
  assert.equal(status.base, `http://127.0.0.1:${relay.port}/d/${ID}`);
  assert.equal(status.error, undefined);
});

test("APNs：经 Relay 鉴权登记、签名通知、清理失效与注销", async (t) => {
  const messages: ApnsMessage[] = [];
  let unregister = false;
  const gateway = createGateway({ credentialSecret: randomBytes(32), send: async (_device, message) => {
    messages.push(message);
    return unregister ? { status: 410, reason: "Unregistered" } : { status: 200 };
  } });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => { gateway.close(); gateway.closeAllConnections(); });
  const gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
  const ownRelay = await launchRelay();
  t.after(() => ownRelay.close());
  const ownDaemon = await startDaemon(undefined, gatewayUrl);
  t.after(() => ownDaemon.dispose());
  const ownConnector = new RelayConnector({ settings: settingsFor(ownRelay.port), timings: FAST, log: () => {} });
  ownConnector.start(ownDaemon.server.address());
  t.after(() => ownConnector.stop());
  await until(() => ownConnector.status().state === "connected");
  const endpoint = `http://127.0.0.1:${ownRelay.port}/d/${ID}/api/push/devices`;
  const directEndpoint = `http://127.0.0.1:${ownDaemon.port}/api/push/devices`;
  const device = { deviceId: "00000000-0000-4000-8000-000000000001", token: "ab".repeat(32), environment: "sandbox" };
  const post = (url: string, value: object, headers = {}) => fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(value),
  });
  assert.equal((await post(endpoint, device)).status, 401);
  assert.equal((await fetch(`${endpoint}?deviceId=${device.deviceId}`, { method: "DELETE" })).status, 401);
  const preflight = await fetch(directEndpoint, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Methods"), "POST,DELETE,OPTIONS");
  const otherPreflight = await fetch(`http://127.0.0.1:${ownDaemon.port}/api/sessions/${device.deviceId}`, { method: "OPTIONS" });
  assert.equal(otherPreflight.headers.get("Access-Control-Allow-Methods"), "GET,POST,PATCH,DELETE,OPTIONS");
  const invalid = await post(endpoint, { ...device, credential: "invalid" }, bearer);
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "invalid_credential" });
  const oversized = await post(endpoint, { ...device, padding: "x".repeat(2048) }, bearer);
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "payload_too_large" });
  const status = () => post(endpoint, device, bearer).then(r => r.json());
  const { hostKey, registered } = await status();
  assert.equal(registered, false);
  const request = await post(`${gatewayUrl}/v1/challenges`, { ...device, hostKey });
  assert.equal(request.status, 200);
  const { challengeId } = await request.json();
  const challenge = messages[0]?.payload as { pushProof: { challengeId: string; nonce: string } };
  assert.equal(challenge.pushProof.challengeId, challengeId);
  const result = await post(`${gatewayUrl}/v1/credentials`, challenge.pushProof);
  const { credential } = await result.json();
  assert.equal((await post(endpoint, { ...device, credential }, bearer)).status, 200);
  assert.equal((await status()).registered, true);

  const sessionId = "00000000-0000-4000-8000-000000000002";
  const expiresAt = Date.now() + 30_000;
  const approval = () => ownDaemon.server.handleApprovalEvent({ type: "approval", interaction: {
    kind: "approval", sessionId, interactionId: randomBytes(18).toString("base64url"), toolName: "ExitPlanMode",
    input: { command: "private-command" }, prompt: "private-prompt", expiresAt,
    plan: { text: "private-plan" },
    suggestions: [{ id: "suggestion:0", destination: "session", type: "setMode", description: "private-suggestion" }],
  } });
  approval();
  await until(() => messages.length === 2);
  assert.equal(messages[1]?.type, "alert");
  assert.equal(messages[1]?.expiration, Math.floor(expiresAt / 1000));
  assert.equal("sessionId" in messages[1]!.payload && messages[1]!.payload.sessionId, sessionId);
  assert.doesNotMatch(JSON.stringify(messages[1]?.payload), /private-|suggestion:0|ExitPlanMode/);
  unregister = true;
  approval();
  await until(() => messages.length === 3);
  for (let i = 0; i < 50 && (await status()).registered; i++) await delay(10);
  assert.equal((await status()).registered, false);
  assert.equal((await post(endpoint, { ...device, credential }, bearer)).status, 200);
  const remove = () => fetch(`${endpoint}?deviceId=${device.deviceId}`, { method: "DELETE", headers: bearer });
  assert.equal((await remove()).status, 200);
  assert.equal((await remove()).status, 200);
  assert.equal((await status()).registered, false);

  const lateBody = JSON.stringify({ ...device, credential });
  const late = httpRequest(directEndpoint, {
    method: "POST", agent: false, signal: AbortSignal.timeout(5_000),
    headers: { ...bearer, Expect: "100-continue", "Content-Length": Buffer.byteLength(lateBody) },
  });
  try {
    const receivingBody = once(late, "continue");
    late.flushHeaders();
    await receivingBody;
    const closing = ownDaemon.server.close();
    const response = once(late, "response") as Promise<[IncomingMessage]>;
    late.end(lateBody);
    const [reply] = await response;
    reply.resume();
    assert.equal(reply.statusCode, 503);
    await closing;
  } finally {
    late.destroy();
  }
});

test("connect-info 与 pairInfo：relay base 排在直连地址之后", async () => {
  const res = await request(`${phoneBase}/api/connect-info`, { headers: bearer });
  assert.equal(res.status, 200);
  const info = json(res) as { bases: string[]; relays: { state: string; base: string }[] };
  assert.equal(info.relays[0]?.state, "connected");
  assert.equal(info.bases.at(-1), phoneBase);
  assert.equal(info.bases.indexOf(phoneBase), info.bases.length - 1);
  assert.equal(daemon.server.pairInfo.bases.at(-1), phoneBase);
});

test("本机管理端点经 relay 一律 403（含 ./ 变体），管理 Socket 可配对", async () => {
  for (const [method, path] of [
    ["GET", "/api/pair-info"], ["GET", "/api/pair-qr.svg"], ["GET", "/api/pair-info?x=1"],
    ["GET", "/api/./pair-info"], ["GET", "/api/%2e/pair-qr.svg"],
    ["POST", "/api/channels/refresh"], ["POST", "/api/relay/reload"],
    ["GET", "/api/tailscale/status"], ["POST", "/api/tailscale/login"], ["POST", "/api/tailscale/off"],
  ] as const) {
    const res = await request(`${phoneBase}${path}`, { method, headers: bearer });
    assert.equal(res.status, 403, path);
    assert.deepEqual(json(res), { error: "loopback_only" }, path);
    // connector 自己回的 403 不带 daemon /api/* 的 CORS 头：证明请求没有进 daemon
    assert.equal(res.headers["access-control-allow-origin"], undefined, path);
    assert.equal(res.body.toString().includes(TOKEN), false);
  }
  const direct = await adminRequest(daemon.adminSocketPath, "/api/pair-info");
  assert.equal(direct.status, 200);
});

test("回放请求带转发头：Host 改本机，X-Forwarded-* 覆盖手机伪造值，触发 looksProxied", () => {
  const headers = forwardHeaders(
    {
      host: "relay.example.com",
      "x-forwarded-for": "6.6.6.6",
      authorization: "Bearer t",
      connection: "keep-alive, x-secret",
      "x-secret": "1",
      "sec-websocket-key": "abc",
    },
    "1.2.3.4",
    { host: "127.0.0.1", port: 8787 },
    { host: "relay.example.com:8443", proto: "https" },
  );
  assert.deepEqual(headers, {
    authorization: "Bearer t",
    host: "127.0.0.1:8787",
    "x-forwarded-for": "1.2.3.4",
    "x-forwarded-proto": "https",
    "x-forwarded-host": "relay.example.com:8443",
  });
  assert.equal(looksProxied(headers), true);
});

test("上传 1 MiB 附件：请求体经流控完整到达 daemon 并落盘", async () => {
  const body = randomBytes(1024 * 1024);
  const res = await request(`${phoneBase}/api/upload?filename=photo.bin`, {
    method: "POST",
    headers: { ...bearer, "Content-Type": "application/octet-stream" },
    body,
  });
  assert.equal(res.status, 200, res.body.toString());
  const saved = json(res) as { path: string; sizeBytes: number; name: string };
  assert.equal(saved.sizeBytes, body.length);
  assert.equal(saved.name, "photo.bin");
  assert.ok(saved.path.startsWith(daemon.uploadsDir));
  assert.equal(sha(await readFile(saved.path)), sha(body));
});

test("POST JSON：请求体决定 daemon 的响应（400 vs 404）", async () => {
  const bad = await request(`${phoneBase}/api/interactions/nope/decision`, {
    method: "POST", headers: { ...bearer, "Content-Type": "application/json" }, body: Buffer.from("not json"),
  });
  assert.equal(bad.status, 400);
  assert.deepEqual(json(bad), { error: "invalid_json" });
  const good = await request(`${phoneBase}/api/interactions/nope/decision`, {
    method: "POST", headers: { ...bearer, "Content-Type": "application/json" }, body: Buffer.from('{"type":"allow_once"}'),
  });
  assert.equal(good.status, 404);
});

test("大响应（1.5 MiB 会话正文）经流控完整到达", async () => {
  const sessionId = "11111111-2222-4333-8444-555555555555";
  const project = join(daemon.projectsDir, "large-response");
  const text = randomBytes(768 * 1024).toString("hex");
  await mkdir(project);
  await writeFile(join(project, `${sessionId}.jsonl`), `${JSON.stringify({
    type: "user", uuid: "large-u1", parentUuid: null, sessionId, cwd: "/tmp/large-response",
    message: { role: "user", content: text },
  })}\n`);
  try {
    const res = await request(`${phoneBase}/api/sessions/${sessionId}/messages`, { headers: bearer });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body.toString()) as { messages: Array<{ text: string }> };
    assert.equal(body.messages.length, 1);
    assert.equal(sha(Buffer.from(body.messages[0]!.text)), sha(Buffer.from(text)));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("文件内容：超过上传上限的响应经 relay 完整到达，Range 透传", async () => {
  const sessionId = "11111111-2222-4333-8444-666666666666";
  const project = join(daemon.projectsDir, "large-file");
  const workspace = await mkdtemp(join(tmpdir(), "claude-remote-relay-file-"));
  const data = randomBytes(26 * 1024 * 1024);
  await mkdir(project);
  await writeFile(join(workspace, "big.bin"), data);
  await writeFile(join(project, `${sessionId}.jsonl`), `${JSON.stringify({ type: "user", sessionId, cwd: workspace })}\n`);
  const url = `${phoneBase}/api/sessions/${sessionId}/files/content?path=big.bin`;
  try {
    const whole = await request(url, { headers: bearer });
    assert.equal(whole.status, 200);
    assert.equal(whole.headers["content-disposition"], "attachment");
    assert.equal(sha(whole.body), sha(data));

    const partial = await request(url, { headers: { ...bearer, Range: "bytes=1048576-1048675" } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers["content-range"], `bytes 1048576-1048675/${data.length}`);
    assert.equal(sha(partial.body), sha(data.subarray(1048576, 1048676)));
  } finally {
    await rm(project, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test("WS：经 relay 收发 ping/pong；token 错误时 daemon 的 401 原样返回", async () => {
  const ws = await wsConnect(`ws://127.0.0.1:${relay.port}/d/${ID}/ws?token=${encodeURIComponent(TOKEN)}`);
  const reply = new Promise<string>((resolve) => ws.once("message", (data) => resolve(String(data))));
  ws.send(JSON.stringify({ type: "ping" }));
  assert.deepEqual(JSON.parse(await reply), { type: "pong" });
  const closed = new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));
  ws.close(1000);
  assert.equal(await closed, 1000);

  await assert.rejects(
    wsConnect(`ws://127.0.0.1:${relay.port}/d/${ID}/ws?token=wrong`),
    (error: Error & { status?: number }) => error.status === 401,
  );
});

test("WS E2EE: relay forwards the plaintext handshake, encrypted frames, and policy close", { timeout: 8000 }, async (t) => {
  const keys = generateE2eeKeyPair();
  const deviceKey = generateDeviceKey();
  const deviceId = deriveDeviceId(deviceKey);
  const ownConnector = new RelayConnector({
    settings: settingsFor(relay.port, { deviceId, deviceKey }), timings: FAST, log: () => {},
  });
  const encryptedDaemon = await startDaemon(undefined, undefined, keys.privateKeyB64);
  t.after(async () => {
    await ownConnector.stop();
    await encryptedDaemon.dispose();
  });
  ownConnector.start(encryptedDaemon.server.address());
  await until(() => ownConnector.status().state === "connected");
  const phone = await wsConnect(`ws://127.0.0.1:${relay.port}/d/${deviceId}/ws?token=${encodeURIComponent(TOKEN)}`);
  t.after(() => phone.close());
  const handshake = beginE2ee("relay", "relay.example.com");
  const nextFrame = () => new Promise<{ data: Buffer; isBinary: boolean }>((resolve, reject) => {
    phone.once("message", (data, isBinary) => {
      if (Buffer.isBuffer(data)) resolve({ data, isBinary });
      else reject(new Error("unexpected WS message representation"));
    });
  });
  const readyFrame = nextFrame();
  phone.send(JSON.stringify(handshake.hello));
  const ready = await readyFrame;
  assert.equal(ready.isBinary, false);
  const reply = JSON.parse(ready.data.toString()) as E2eeReady;
  assert.equal(reply.desktopPublicKeyB64, keys.publicKeyB64);
  assert.deepEqual(reply.context, handshake.hello.context);
  const client = handshake.complete(reply);
  assert.ok(client);
  const encryptedPong = nextFrame();
  phone.send(client.sealFrame(Buffer.from('{"type":"ping"}'), "binary"));
  const pong = await encryptedPong;
  assert.equal(pong.isBinary, true);
  assert.deepEqual(client.openFrame(pong.data, "binary"), Buffer.from('{"type":"pong"}'));
  const closed = once(phone, "close");
  phone.send('{"type":"ping"}');
  assert.equal((await closed)[0], 1008);
});

test("relay 重启后 connector 自动重连", async () => {
  const port = relay.port;
  await relay.close();
  await until(() => connector.status().state !== "connected");
  relay = await launchRelay(port);
  await until(() => connector.status().state === "connected");
  const res = await request(`${phoneBase}/api/health`, { headers: bearer });
  assert.equal(res.status, 200);
});

// -- 独立 connector：错误配置、替换、心跳、stop ---------------------------------

test("错误密钥：state=error/auth，按长退避重试而不是狂打", async (t) => {
  const counter = countingWebSocket();
  const bad = new RelayConnector({
    settings: settingsFor(relay.port, { secret: "x".repeat(40) }),
    timings: { backoffMinMs: 20, backoffMaxMs: 20, authBackoffMaxMs: 160 },
    WebSocket: counter.Impl,
    random: () => 1,
    log: () => {},
  });
  t.after(() => bad.stop());
  bad.start({ host: "127.0.0.1", port: daemon.port });
  await until(() => bad.status().state === "error");
  assert.equal(bad.status().error, "auth");
  await delay(1200);
  // 20/40/80/160/160… ms：1.2 秒内约 8~9 次；若退化为普通 20ms 上限会有 40 次以上
  assert.ok(counter.count() >= 4 && counter.count() <= 12, `attempts: ${counter.count()}`);
});

test("设备 ID 与私钥不匹配：state=error/device_key_mismatch", async (t) => {
  const bad = new RelayConnector({
    settings: settingsFor(relay.port, { deviceId: deriveDeviceId(generateDeviceKey()) }),
    timings: FAST,
    log: () => {},
  });
  t.after(() => bad.stop());
  bad.start({ host: "127.0.0.1", port: daemon.port });
  await until(() => bad.status().state === "error");
  assert.equal(bad.status().error, "device_key_mismatch");
});

test("relay 不可达：state=error/unreachable", async (t) => {
  const probe = await launchRelay();
  const deadPort = probe.port;
  await probe.close();
  const bad = new RelayConnector({ settings: settingsFor(deadPort), timings: FAST, log: () => {} });
  t.after(() => bad.stop());
  bad.start({ host: "127.0.0.1", port: daemon.port });
  await until(() => bad.status().state === "error");
  assert.equal(bad.status().error, "unreachable");
});

test("同一私钥的第二个 connector 顶替第一个：被顶替方 state=error/replaced", async () => {
  const key = generateDeviceKey();
  const settings = settingsFor(relay.port, { deviceKey: key, deviceId: deriveDeviceId(key) });
  const timings = { backoffMinMs: 2_000, backoffMaxMs: 2_000, authBackoffMaxMs: 2_000 };
  const first = new RelayConnector({ settings, timings, log: () => {} });
  const second = new RelayConnector({ settings, timings, log: () => {} });
  try {
    first.start({ host: "127.0.0.1", port: daemon.port });
    await until(() => first.status().state === "connected");
    second.start({ host: "127.0.0.1", port: daemon.port });
    await until(() => first.status().state === "error");
    assert.equal(first.status().error, "replaced");
    assert.equal(second.status().state, "connected");
  } finally {
    await first.stop();
    await second.stop();
  }
});

test("心跳：relay 不回 pong 时断开并重连", async (t) => {
  const fake = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
  await new Promise<void>((resolve) => fake.once("listening", () => resolve()));
  let connections = 0;
  fake.on("connection", () => {
    connections += 1;
  });
  t.after(() => new Promise<void>((resolve) => {
    for (const client of fake.clients) client.terminate();
    fake.close(() => resolve());
  }));
  const port = (fake.address() as AddressInfo).port;
  const hb = new RelayConnector({
    settings: settingsFor(port),
    timings: { ...FAST, heartbeatMs: 100 },
    log: () => {},
  });
  t.after(() => hb.stop());
  hb.start({ host: "127.0.0.1", port: daemon.port });
  await until(() => connections === 1);
  await until(() => connections >= 2, 2000);
});

test("stop()：进行中的 WS 被关闭、relay 侧设备离线、之后不再重连", async () => {
  const key = generateDeviceKey();
  const id = deriveDeviceId(key);
  const counter = countingWebSocket();
  const own = new RelayConnector({
    settings: settingsFor(relay.port, { deviceKey: key, deviceId: id }),
    timings: { backoffMinMs: 20, backoffMaxMs: 20, authBackoffMaxMs: 20 },
    WebSocket: counter.Impl,
    log: () => {},
  });
  own.start({ host: "127.0.0.1", port: daemon.port });
  await until(() => own.status().state === "connected");
  const phone = await wsConnect(`ws://127.0.0.1:${relay.port}/d/${id}/ws?token=${encodeURIComponent(TOKEN)}`);
  const phoneClosed = new Promise<void>((resolve) => phone.once("close", () => resolve()));

  await own.stop();
  await phoneClosed;
  assert.equal(own.status().state, "disabled");
  const offline = await request(`http://127.0.0.1:${relay.port}/d/${id}/api/health`, { headers: bearer });
  assert.equal(offline.status, 503);
  assert.deepEqual(json(offline), { error: "device_offline" });
  const attempts = counter.count();
  await delay(200);
  assert.equal(counter.count(), attempts);
});

test("多个 relay 同时转发，第二台故障不影响第一台；配对与同步均包含全部地址", async () => {
  const firstRelay = await launchRelay();
  let secondRelay = await launchRelay();
  const ports = [firstRelay.port, secondRelay.port];
  const connectors = ports.map((port) => new RelayConnector({ settings: settingsFor(port), timings: FAST, log: () => {} }));
  const ownDaemon = await startDaemon(() => connectors.map((item) => item.status()));
  const bases = ports.map((port) => `http://127.0.0.1:${port}/d/${ID}`);
  try {
    for (const item of connectors) item.start(ownDaemon.server.address());
    await until(() => connectors.every((item) => item.status().state === "connected"));
    for (const base of bases) {
      const res = await request(`${base}/api/connect-info`, { headers: bearer });
      assert.equal(res.status, 200);
      const info = json(res) as { bases: string[]; relays: { state: string; base: string }[] };
      assert.deepEqual(info.bases.slice(-2), bases);
      assert.deepEqual(info.relays.map((item) => item.base), bases);
      assert.ok(info.relays.every((item) => item.state === "connected"));
    }
    const pair = await adminRequest(ownDaemon.adminSocketPath, "/api/pair-info");
    assert.deepEqual((json(pair).bases as string[]).slice(-2), bases);
    const payload = pairPayload(ownDaemon.server.pairInfo);
    assert.ok(bases.every((base) => payload.includes(encodeURIComponent(base))));

    await secondRelay.close();
    await until(() => connectors[1]!.status().state === "error");
    assert.equal(connectors[0]!.status().state, "connected");
    const healthy = await request(`${bases[0]}/api/connect-info`, { headers: bearer });
    assert.equal(healthy.status, 200);
    assert.deepEqual((json(healthy).bases as string[]).slice(-2), bases);
    assert.deepEqual((json(healthy).relays as { state: string }[]).map((item) => item.state), ["connected", "error"]);
    secondRelay = await launchRelay(ports[1]!);
    await until(() => connectors[1]!.status().state === "connected");
    assert.equal((await request(`${bases[1]}/api/health`, { headers: bearer })).status, 200);
    await Promise.all(connectors.map((item) => item.stop()));
    for (const base of bases) assert.equal((await request(`${base}/api/health`, { headers: bearer })).status, 503);
  } finally {
    await Promise.all(connectors.map((item) => item.stop()));
    await ownDaemon.dispose();
    await Promise.all([firstRelay.close(), secondRelay.close()]);
  }
});

test("daemon 实际入口启动所有 relay，第二台启动失败仍可使用第一台，退出关闭全部连接", async () => {
  const first = await launchRelay();
  let second = await launchRelay();
  const secondPort = second.port;
  await second.close();
  const root = await mkdtemp(join(tmpdir(), "claude-remote-multi-entry-"));
  const portProbe = createServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const daemonPort = (portProbe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));
  const key = generateDeviceKey();
  const id = deriveDeviceId(key);
  const bases = [first.port, secondPort].map((port) => `http://127.0.0.1:${port}/d/${id}`);
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/index.ts", import.meta.url))], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("RELAY_"))),
      CLAUDE_REMOTE_ENV_FILE: join(root, "absent.env"),
      BRIDGE_TOKEN: TOKEN, BRIDGE_HOST: "127.0.0.1", BRIDGE_PORT: String(daemonPort),
      CLAUDE_PROJECTS_DIR: root, INTERACTIONS_DB_PATH: ":memory:",
      RELAY_URL: `http://127.0.0.1:${first.port}`, RELAY_SECRET: SECRET,
      RELAY_URL_2: `http://127.0.0.1:${secondPort}`, RELAY_SECRET_2: SECRET,
      RELAY_DEVICE_ID: id, RELAY_DEVICE_KEY: key, RELAY_ENABLED: "on",
    },
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  async function waitConnected(base: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`daemon exited: ${child.exitCode}`);
      const res = await request(`${base}/api/connect-info`, { headers: bearer });
      if (res.status === 200) {
        assert.deepEqual((json(res).bases as string[]).slice(-2), bases);
        return;
      }
      assert.ok(Date.now() < deadline, "daemon did not connect relay");
      await delay(50);
    }
  }
  try {
    await waitConnected(bases[0]!);
    const info = json(await request(`${bases[0]}/api/connect-info`, { headers: bearer }));
    assert.equal((info.relays as unknown[]).length, 2);
    second = await launchRelay(secondPort);
    await waitConnected(bases[1]!);
    child.kill("SIGTERM");
    const [code] = await exited;
    assert.equal(code, 0);
    for (const base of bases) assert.equal((await request(`${base}/api/health`, { headers: bearer })).status, 503);
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await exited;
    }
    await Promise.all([first.close(), second.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
