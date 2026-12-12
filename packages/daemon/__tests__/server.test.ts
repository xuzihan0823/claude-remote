// DaemonServer 集成测试：真 HTTP/WS + 真 watcher/tracker/bridge（:memory:），
// SDK 侧走 fake QueryFactory（不触真 SDK/网络）。fixture 会话文件建在临时目录。

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, appendFile, readFile, writeFile, rm, stat, symlink, truncate, utimes } from "node:fs/promises";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, after, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { WebSocket } from "ws";

import { InteractionManager, InteractionStore } from "@claude-remote/interactions";
import { createPermissionAdapter, type QueryFactory } from "@claude-remote/agent-bridge";
import { NONCE_LENGTH, type E2eeReady } from "@claude-remote/relay/e2ee";
import { parseLiveActivityPushProof, type LiveActivityPushProof } from "@claude-remote/push-gateway/protocol";

import { issueCredential } from "../../push-gateway/src/auth.ts";
import { ConfigError, loadConfig, resolveAdminSocketPath, type DaemonConfig } from "../src/config.js";
import { generateE2eeKeyPair } from "../src/e2ee-session.js";
import { readModelCatalog } from "../src/model-config.js";
import { pairPayload } from "../src/pair.js";
import type { SessionOperations } from "../src/session-operations.js";
import { ApprovalBridge, LiveActivityPush, TurnRunner, type ActivityGate, type ApprovalCard, type Notifier } from "../src/run/index.js";
import { PushDevices } from "../src/run/push-devices.js";
import { DaemonServer, type RelayStatus } from "../src/server.js";
import { resolveSessionFile } from "../src/session-files.js";
import type { SubagentRoleCatalog } from "../src/subagent-roles.js";
import { ActivityTracker, type ActivityTrackerOptions } from "../src/watch/activity.js";
import type { EmbeddedTailscaleControl, EmbeddedTailscaleStatus } from "../src/tailscale/embedded.js";
import { CliExitReleaser, readLiveCliSessions } from "../src/watch/cli-presence.js";
import { SessionWatcher } from "../src/watch/watcher.js";
import type { ProjectCatalog } from "../src/transcript/projects.js";
import type { RenderMessage, SessionSummary } from "../src/transcript/types.js";
import { adminRequest } from "./fixtures/admin-request.js";
import { beginE2ee } from "./fixtures/e2ee-client.js";
import { projectWorkspaces } from "./fixtures/project-workspaces.js";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const SESSION_CWD = "/tmp/claude-remote-it";
const TOKEN = "it-token";
const DAEMON_ID = "aaaaaaaa-2222-4333-8444-555555555555";
const PICKER_MODELS = Array.from({ length: 25 }, (_, index) => ({
  model: `provider-${index}/shared-model`, label: `Configured model ${index}`,
}));

function jsonlLine(o: Record<string, unknown>): string {
  return `${JSON.stringify(o)}\n`;
}

function userLine(uuid: string, parentUuid: string | null, text: string, cwd = SESSION_CWD): string {
  return jsonlLine({
    type: "user", uuid, parentUuid, cwd, sessionId: SESSION_ID,
    message: { role: "user", content: text }, timestamp: "2026-07-18T10:00:00.000Z",
  });
}

function assistantLine(uuid: string, parentUuid: string, text: string): string {
  return jsonlLine({
    type: "assistant", uuid, parentUuid, cwd: SESSION_CWD, sessionId: SESSION_ID,
    message: { role: "assistant", content: [{ type: "text", text }] }, timestamp: "2026-07-18T10:00:01.000Z",
  });
}

// -- fake SDK factory：手动控制结束时机 ---------------------------------------

type QueryParams = Parameters<QueryFactory>[0];
type SdkQuery = ReturnType<QueryFactory>;

interface FakeSdk {
  factory: QueryFactory;
  params: QueryParams | undefined;
  calls?: number;
  /** resolve 后 SDK 消息流结束（run → done）。 */
  finish: () => void;
  interrupts: number;
  delayAbort: boolean;
  controls?: Partial<Pick<SdkQuery, "mcpServerStatus" | "reconnectMcpServer" | "reloadPlugins" | "toggleMcpServer" | "supportedAgents">>;
  systemMessages?: Array<Record<string, unknown>>;
  finalSystemMessages?: Array<Record<string, unknown>>;
  stopTask?: (taskId: string) => Promise<void>;
  rewindFiles?: SdkQuery["rewindFiles"];
  cliVersion?: string;
  roleSettingsEnv?: Record<string, string>;
}

function fakeSdk(): FakeSdk {
  const holder: FakeSdk = { factory: undefined as never, params: undefined, finish: () => {}, interrupts: 0, delayAbort: false };
  holder.factory = ((params: QueryParams): SdkQuery => {
    holder.params = params;
    holder.calls = (holder.calls ?? 0) + 1;
    let release: () => void = () => {};
    const gatePromise = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    holder.finish = release;
    const generator = (async function* () {
      const sessionId = (params.options as { sessionId?: string; resume?: string }).sessionId ?? params.options?.resume ?? SESSION_ID;
      for (const message of holder.systemMessages ?? []) yield { type: "system", session_id: sessionId, ...message } as never;
      const ev = (event: unknown) => ({ type: "stream_event", uuid: "e", session_id: sessionId, parent_tool_use_id: null, event }) as never;
      yield ev({ type: "message_start", message: { id: "msg_t" } });
      yield ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done " } });
      yield ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "text" } });
      yield ev({ type: "content_block_stop", index: 0 });
      yield {
        type: "assistant", uuid: "sdk-a1", session_id: sessionId,
        message: { content: [{ type: "text", text: "done text" }] },
      } as never;
      await gatePromise;
      for (const message of holder.finalSystemMessages ?? []) yield { type: "system", session_id: sessionId, ...message } as never;
      yield { type: "result", subtype: "success", is_error: false, result: "done text",
        uuid: "sdk-result", session_id: sessionId } as never;
    })();
    const augmented = generator as unknown as Record<string, unknown>;
    Object.assign(augmented, holder.controls);
    augmented.interrupt = async (): Promise<void> => {
      holder.interrupts += 1;
      if (!holder.delayAbort) release();
    };
    augmented.close = (): void => {};
    if (holder.stopTask) augmented.stopTask = holder.stopTask;
    augmented.rewindFiles = holder.rewindFiles;
    return generator as unknown as SdkQuery;
  }) as unknown as QueryFactory;
  return holder;
}

// -- 装配 ---------------------------------------------------------------------

interface Harness {
  server: DaemonServer;
  base: string;
  adminSocketPath: string;
  admin: (path: string, method?: string, headers?: Parameters<typeof adminRequest>[3]) => ReturnType<typeof adminRequest>;
  wsUrl: (token?: string) => string;
  watcher: SessionWatcher;
  tracker: ActivityTracker;
  bridge: ApprovalBridge;
  sdk: FakeSdk;
  notifications: Array<{ title: string; body: string }>;
  sessionFile: string;
  projectsDir: string;
  uploadsDir: string;
  dispose: () => Promise<void>;
}

async function startHarness(
  isCliAlive: (sessionId: string) => Promise<boolean> = async () => false,
  trackerOptions: ActivityTrackerOptions = {},
  reloadRelays?: () => Promise<RelayStatus[]>,
  tailscaleServeUrl?: () => string | undefined,
  sessionOperations?: SessionOperations,
  e2eePrivateKeyB64?: string,
  liveActivityFetch?: typeof fetch,
  embeddedTailscale?: EmbeddedTailscaleControl,
): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "claude-remote-it-"));
  const settingsPath = join(root, "settings.json");
  await writeFile(settingsPath, JSON.stringify({
    model: "fable",
    env: { ANTHROPIC_DEFAULT_FABLE_MODEL: PICKER_MODELS[0]?.model, ANTHROPIC_API_KEY: "private-api-key" },
    modelPicker: { options: PICKER_MODELS.map((option) => ({ ...option, description: "private-description" })) },
  }));
  const projectsDir = join(root, "projects");
  const projectDir = join(projectsDir, "-tmp-claude-remote-it");
  await mkdir(projectDir, { recursive: true });
  const sessionFile = join(projectDir, `${SESSION_ID}.jsonl`);
  await writeFile(sessionFile, userLine("u1", null, "hello daemon") + assistantLine("a1", "u1", "hi human"));


  const config: DaemonConfig = {
    token: TOKEN,
    daemonId: DAEMON_ID,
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
  const tracker = new ActivityTracker({ cooldownMs: 120_000, ...trackerOptions });
  const gate: ActivityGate = {
    isIdle: (id) => tracker.getStatus(id) === "idle",
    beginRun: (id) => tracker.beginRun(id),
    endRun: (id) => tracker.endRun(id),
  };
  let server: DaemonServer;
  const bridge = new ApprovalBridge({ manager, onEvent: (event, timing) => server.handleApprovalEvent(event, timing) });
  const sdk = fakeSdk();
  const runner = new TurnRunner({
    gate, permissions: bridge, elicitation: bridge, queryFactory: sdk.factory,
    subagentRolesHome: root, subagentSettingsEnv: async () => sdk.roleSettingsEnv,
  });
  const notifications: Array<{ title: string; body: string }> = [];
  const notifier: Notifier = async (title, body) => {
    notifications.push({ title, body });
  };

  const pushDevices = liveActivityFetch && await PushDevices.open(join(root, "push-devices.json"));
  server = new DaemonServer({
    config, watcher, tracker, runner, approvals: bridge, notifier,
    version: "0.1.0-test", claudeCliVersion: () => sdk.cliVersion ?? "9.9.9-test",
    isCliAlive,
    modelCatalog: () => readModelCatalog(settingsPath),
    effortOptions: async () => ({ levels: ["low", "high", "max"], verified: true }),
    staticExtensionPaths: { configDir: join(root, "claude-config"), globalConfigPath: join(root, "claude.json") },
    ...(reloadRelays === undefined ? {} : { reloadRelays }),
    ...(tailscaleServeUrl === undefined ? {} : { tailscaleServeUrl }),
    ...(sessionOperations === undefined ? {} : { sessionOperations }),
    ...(embeddedTailscale === undefined ? {} : { embeddedTailscale }),
    ...(pushDevices && liveActivityFetch ? {
      pushDevices, liveActivityPush: new LiveActivityPush(pushDevices, "https://push.example.com", liveActivityFetch),
    } : {}),
  });
  await server.listen();
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  return {
    server, base, adminSocketPath: config.adminSocketPath,
    admin: (path, method, headers) => adminRequest(config.adminSocketPath, path, method, headers),
    wsUrl: (token = TOKEN) => `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`,
    watcher, tracker, bridge, sdk, notifications, sessionFile, projectsDir, uploadsDir: config.uploadsDir,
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

function authed(init: RequestInit = {}): RequestInit {
  return { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${TOKEN}` } };
}

async function startPushHarness(t: TestContext) {
  const requests: LiveActivityPushProof[] = [];
  const h = await startHarness(undefined, {}, undefined, undefined, undefined, undefined, async (_url, init) => {
    const proof = parseLiveActivityPushProof(JSON.parse(String(init?.body)));
    assert(proof);
    requests.push(proof);
    return Response.json({ ok: true });
  });
  t.after(() => h.dispose());
  const post = (path: string, body: unknown) => fetch(`${h.base}${path}`, authed({
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
  }));
  const activityUrl = "/api/push/live-activity";
  const activity = { deviceId: randomUUID(), activityId: "island", token: "ab".repeat(160), environment: "sandbox" } as const;
  const device = { deviceId: activity.deviceId, token: "cd".repeat(32), environment: activity.environment } as const;
  const secret = randomBytes(32);
  const registerDevice = async (environment: "sandbox" | "production" = device.environment) => {
    const target = { ...device, environment };
    const status = await post("/api/push/devices", target);
    assert.equal(status.status, 200);
    const { hostKey } = await status.json() as { hostKey: string };
    const { credential } = issueCredential(secret, { ...target, hostKey }, Date.now());
    assert.equal((await post("/api/push/devices", { ...target, credential })).status, 200);
  };
  const waitForPush = async (index: number) => {
    for (let attempt = 0; !requests[index] && attempt < 200; attempt++) await delay(5);
    const proof = requests[index];
    assert(proof, `expected push ${index}, got ${requests.length}`);
    return proof;
  };
  const requestApproval = (requestId: string) => h.bridge.request({
    requestId, sessionKey: SESSION_ID, userId: "web", kind: "approval",
    toolName: "Bash", input: { command: "private command" }, prompt: "private prompt",
  }, new AbortController().signal);
  return { ...h, requests, post, activity, activityUrl, registerDevice, waitForPush, requestApproval };
}

/** 收集 WS 帧；waitFor 轮询等待谓词命中。 */
class FrameSink {
  readonly frames: Array<Record<string, unknown>> = [];
  readonly ws: WebSocket;
  #opened: Promise<void>;
  #e2ee: ReturnType<ReturnType<typeof beginE2ee>["complete"]> = null;
  #frameError: unknown;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data, isBinary) => {
      try {
        assert.equal(isBinary, this.#e2ee !== null, "unexpected WS frame kind");
        let json = data.toString();
        if (this.#e2ee) {
          assert.ok(Buffer.isBuffer(data));
          const opened = this.#e2ee.openFrame(data, "binary");
          assert.ok(opened, "WS frame must authenticate and decrypt in order");
          json = Buffer.from(opened).toString("utf8");
        }
        this.frames.push(JSON.parse(json) as Record<string, unknown>);
      } catch (error) {
        this.#frameError ??= error;
      }
    });
    this.#opened = new Promise((resolvePromise, rejectPromise) => {
      this.ws.once("open", resolvePromise);
      this.ws.once("error", rejectPromise);
    });
  }

  async open(): Promise<void> {
    await this.#opened;
  }

  send(frame: unknown): void {
    this.ws.send(this.#e2ee ? this.seal(frame) : JSON.stringify(frame));
  }

  async negotiate(expectedDesktopPublicKey: string) {
    const handshake = beginE2ee();
    this.send(handshake.hello);
    const ready = await this.waitFor((frame) => frame.type === "cr_e2ee_ready");
    assert.equal(ready.desktopPublicKeyB64, expectedDesktopPublicKey);
    assert.equal(ready.clientNonceB64, handshake.hello.clientNonceB64);
    assert.deepEqual(ready.context, handshake.hello.context);
    this.#e2ee = handshake.complete(ready as unknown as E2eeReady);
    assert.ok(this.#e2ee);
    return handshake.hello;
  }

  seal(frame: unknown): Buffer {
    assert.ok(this.#e2ee);
    return Buffer.from(this.#e2ee.sealFrame(Buffer.from(JSON.stringify(frame)), "binary"));
  }

  async waitFor(match: (frame: Record<string, unknown>) => boolean, timeoutMs = 3000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.#frameError !== undefined) throw this.#frameError;
      const hit = this.frames.find(match);
      if (hit !== undefined) return hit;
      if (Date.now() > deadline) throw new Error(`frame not received; got: ${JSON.stringify(this.frames)}`);
      await delay(20);
    }
  }

  close(): void {
    this.ws.close();
  }
}

// ---------------------------------------------------------------------------

const harness = await startHarness();
after(() => harness.dispose());

test("Live Activity POST and DELETE require Bearer auth and validate the registration contract", async t => {
  const h = await startPushHarness(t);
  const url = `${h.base}${h.activityUrl}`;
  const remove = `?deviceId=${h.activity.deviceId}&activityId=${h.activity.activityId}`;
  assert.equal((await fetch(url, { method: "POST", body: JSON.stringify(h.activity) })).status, 401);
  assert.equal((await fetch(`${url}${remove}`, { method: "DELETE" })).status, 401);
  assert.equal((await fetch(`${harness.base}${h.activityUrl}`, authed({ method: "POST", body: JSON.stringify(h.activity) }))).status, 404);
  const cors = await fetch(url, { method: "OPTIONS" });
  assert.equal(cors.status, 204);
  assert.equal(cors.headers.get("access-control-allow-methods"), "POST,DELETE,OPTIONS");
  const malformed = await fetch(url, authed({ method: "POST", body: "{" }));
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "invalid_live_activity" });
  for (const body of [{ ...h.activity, deviceId: "bad" }, { ...h.activity, activityId: "" },
    { ...h.activity, activityId: "x".repeat(129) }, { ...h.activity, token: "Ab".repeat(160) },
    { ...h.activity, environment: "dev" }, { ...h.activity, locale: "en-US" }, { ...h.activity, topic: "com.example.app" }]) {
    const res = await h.post(h.activityUrl, body);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "invalid_live_activity" });
  }
  for (const invalid of ["", "?deviceId=invalid", `?deviceId=${h.activity.deviceId}&activityId=`]) {
    const res = await fetch(`${url}${invalid}`, authed({ method: "DELETE" }));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "invalid_live_activity" });
  }
  for (let i = 0; i < 32; i++) {
    const res = await h.post(h.activityUrl, i === 0 ? h.activity : { ...h.activity, deviceId: randomUUID() });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, registered: true });
  }
  const full = await h.post(h.activityUrl, { ...h.activity, deviceId: randomUUID() });
  assert.equal(full.status, 409);
  assert.deepEqual(await full.json(), { error: "activity_limit" });
  const replacement = await h.post(h.activityUrl, { ...h.activity, activityId: "current" });
  assert.equal(replacement.status, 200);
  assert.equal((await fetch(`${url}${remove}`, authed({ method: "DELETE" }))).status, 200);
  assert.equal((await h.post(h.activityUrl, { ...h.activity, deviceId: randomUUID() })).status, 409);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await fetch(`${url}?deviceId=${h.activity.deviceId}`, authed({ method: "DELETE" }))).status, 200);
  }
  assert.equal((await h.post(h.activityUrl, { ...h.activity, deviceId: randomUUID() })).status, 200);
});

test("Live Activity remote transitions follow approval, running and end without sending stream chunks", async t => {
  const h = await startPushHarness(t);
  await h.registerDevice();
  assert.equal((await h.post(h.activityUrl, { ...h.activity, locale: "zh-Hant" })).status, 200);
  const started = await h.post(`/api/sessions/${SESSION_ID}/messages`, { text: "private run text" });
  assert.equal(started.status, 202);
  await delay(25);
  assert.equal(h.requests.length, 0);
  const pending = h.requestApproval("live-activity-waiting");
  const first = await h.waitForPush(0);
  assert("interactionId" in first.event);
  assert.equal(first.event.state, "waiting_approval");
  assert.equal(first.event.locale, "zh-Hant");
  assert.equal(first.event.pendingCount, 0);
  assert.equal(first.event.expiresAt - first.event.countdownFrom, 300_000);
  assert(first.event.startedAt <= first.event.countdownFrom);
  assert.doesNotMatch(JSON.stringify(first.event), /Bash|private|toolName|title|prompt/);
  assert.equal((await h.post(`/api/interactions/${first.event.interactionId}/decision`, { type: "allow_once" })).status, 200);
  assert.deepEqual(await pending, { type: "allow_once" });
  const second = await h.waitForPush(1);
  assert.equal(second.event.state, "running");
  assert.equal(second.event.startedAt, first.event.startedAt);
  h.sdk.finish();
  const third = await h.waitForPush(2);
  assert(third.event.event === "end");
  assert.equal(third.event.state, "done");
  assert.equal(third.event.detail, "");
  assert.equal(third.event.dismissAfterSeconds, 15);
  assert.equal(third.event.startedAt, first.event.startedAt);
  assert(second.timestamp > first.timestamp && third.timestamp > second.timestamp);
});

test("Live Activity catches up when a pending approval precedes either registration and forgets unregistered devices", async t => {
  const h = await startPushHarness(t);
  const first = h.requestApproval("live-activity-token-late");
  assert.equal((await h.post(h.activityUrl, h.activity)).status, 200);
  await h.registerDevice("production");
  assert.equal(h.requests.length, 0);
  await h.registerDevice();
  const initial = await h.waitForPush(0);
  assert("interactionId" in initial.event);
  assert.equal(initial.event.state, "waiting_approval");
  assert.equal(initial.event.locale, "zh");
  const second = h.requestApproval("live-activity-two-approvals");
  const multiple = await h.waitForPush(1);
  assert("interactionId" in multiple.event);
  assert.equal(multiple.event.interactionId, initial.event.interactionId);
  assert.equal(multiple.event.pendingCount, 1);
  assert.deepEqual(h.bridge.decide(initial.event.interactionId, { type: "deny" }), { status: "denied" });
  assert.equal((await first).type, "deny");
  const next = await h.waitForPush(2);
  assert("interactionId" in next.event);
  assert.notEqual(next.event.interactionId, initial.event.interactionId);
  assert.equal(next.event.pendingCount, 0);
  const id = h.activity.deviceId;
  assert.equal((await fetch(`${h.base}/api/push/devices?deviceId=${id}`, authed({ method: "DELETE" }))).status, 200);
  await h.registerDevice();
  assert.equal(h.requests.length, 3);
  assert.equal((await h.post(h.activityUrl, h.activity)).status, 200);
  const caughtUp = await h.waitForPush(3);
  assert("interactionId" in caughtUp.event);
  assert.equal(caughtUp.event.interactionId, next.event.interactionId);
  assert.deepEqual(h.bridge.decide(next.event.interactionId, { type: "deny" }), { status: "denied" });
  assert.equal((await second).type, "deny");
});

test("expired approval stays fail-closed and sends approval_expired when no run or interaction remains", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const h = await startPushHarness(t);
  await h.registerDevice();
  assert.equal((await h.post(h.activityUrl, h.activity)).status, 200);
  const pending = h.requestApproval("live-activity-expires");
  const waiting = (await h.waitForPush(0)).event;
  assert("interactionId" in waiting);
  now = waiting.expiresAt;
  assert.equal((await h.post(`/api/interactions/${waiting.interactionId}/decision`, { type: "allow_once" })).status, 409);
  assert.equal((await pending).type, "deny");
  const terminal = (await h.waitForPush(1)).event;
  assert(terminal.event === "end");
  assert.equal(terminal.state, "error");
  assert.equal(terminal.detail, "approval_expired");
  assert.equal(terminal.endedAt, waiting.expiresAt);
});

test("an aborted run ends the Live Activity with the fixed aborted detail", async t => {
  const h = await startPushHarness(t);
  await h.registerDevice();
  assert.equal((await h.post(h.activityUrl, h.activity)).status, 200);
  assert.equal((await h.post(`/api/sessions/${SESSION_ID}/messages`, { text: "private run text" })).status, 202);
  assert.equal((await h.post(`/api/sessions/${SESSION_ID}/abort`, {})).status, 200);
  const { event } = await h.waitForPush(0);
  assert(event.event === "end");
  assert.equal(event.state, "error");
  assert.equal(event.detail, "aborted");
});

test("WS E2EE: encrypts heartbeats, subscription state, approval, and elicitation", async (t) => {
  const keys = generateE2eeKeyPair();
  const h = await startHarness(undefined, {}, undefined, undefined, undefined, keys.privateKeyB64);
  const sink = new FrameSink(h.wsUrl());
  t.after(async () => { sink.close(); await h.dispose(); });
  await sink.open();
  await sink.negotiate(keys.publicKeyB64);
  sink.send({ type: "ping" });
  assert.deepEqual(await sink.waitFor((frame) => frame.type === "pong"), { type: "pong" });
  sink.send({ type: "subscribe", sessionId: SESSION_ID });
  const snapshot = await sink.waitFor((frame) => frame.type === "session-state");
  assert.equal(snapshot.sessionId, SESSION_ID);
  assert.deepEqual(snapshot.tasks, []);
  h.watcher.emit("resync", { sessionId: SESSION_ID });
  await sink.waitFor((frame) => frame.type === "resync");

  const lifetime = new AbortController();
  const approval = h.bridge.request({
    requestId: "fixture-approval", sessionKey: SESSION_ID, userId: "fixture", kind: "approval",
    toolName: "Bash", input: {}, prompt: "Fixture approval",
  }, lifetime.signal);
  const elicitation = h.bridge.requestElicitation({
    sessionKey: SESSION_ID, userId: "fixture", runId: "fixture-run",
    payload: { mode: "form", serverName: "fixture", message: "Choose a region", requestedSchema: { type: "object" } },
  }, lifetime.signal);
  try {
    const approve = await sink.waitFor((frame) => frame.type === "approval");
    assert.equal((approve.interaction as { prompt: string }).prompt, "Fixture approval");
    const elicit = await sink.waitFor((frame) => frame.type === "elicitation");
    assert.equal((elicit.interaction as { message: string }).message, "Choose a region");
  } finally {
    lifetime.abort();
    await Promise.all([approval, elicitation]);
  }
  await sink.waitFor((frame) => frame.type === "approval.resolved");
  await sink.waitFor((frame) => frame.type === "elicitation.resolved");
});

test("WS E2EE: unconfigured daemon returns not_supported and retains legacy heartbeats", async (t) => {
  const sink = new FrameSink(harness.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  sink.send(beginE2ee().hello);
  assert.deepEqual(await sink.waitFor((frame) => frame.type === "cr_e2ee_not_supported"), { type: "cr_e2ee_not_supported" });
  sink.send({ type: "ping" });
  assert.deepEqual(await sink.waitFor((frame) => frame.type === "pong"), { type: "pong" });
});

test("E2EE, workspace reads and admin socket broadcasts work on the same daemon", async (t) => {
  const keys = generateE2eeKeyPair();
  const h = await startHarness(undefined, {}, async () => [], undefined, undefined, keys.privateKeyB64);
  const sink = new FrameSink(h.wsUrl());
  t.after(async () => { sink.close(); await h.dispose(); });

  const cwd = join(dirname(h.projectsDir), "workspace");
  await mkdir(cwd);
  await writeFile(h.sessionFile, userLine("u1", null, "fixture", cwd));
  await writeFile(join(cwd, "visible.txt"), "fixture");
  await writeFile(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { fixture: { command: "fixture-command" } } }));

  await sink.open();
  assert.equal((await h.admin("/api/channels/refresh", "POST")).status, 200);
  await sink.negotiate(keys.publicKeyB64);
  assert.deepEqual(sink.frames.map((frame) => frame.type), ["cr_e2ee_ready"]);
  const query = new URLSearchParams({ cwd });
  const workspace = await fetch(`${h.base}/api/workspace?${query}`, authed());
  assert.equal(workspace.status, 200);
  assert.deepEqual((await workspace.json()).extensions, {
    status: "static", mcp: [{ name: "fixture", source: "project", status: "configured" }], plugins: [],
  });
  const files = await fetch(`${h.base}/api/files/list?${query}`, authed());
  assert.equal(files.status, 200);
  assert.deepEqual((await files.json()).entries, [{ name: "visible.txt", path: "visible.txt", type: "file" }]);
  assert.equal((await h.admin("/api/workspace?" + query)).status, 404);

  assert.equal((await fetch(`${h.base}/api/channels/refresh`, authed({ method: "POST" }))).status, 404);
  assert.equal((await h.admin("/api/channels/refresh", "POST")).status, 200);
  const refreshed = await sink.waitFor((frame) => frame.type === "channels");
  assert.equal((await h.admin("/api/relay/reload", "POST")).status, 200);
  await sink.waitFor((frame) => frame.type === "channels" && frame !== refreshed);
});

test("WS E2EE: configured daemon sends no app frames before the handshake and closes on a bad hello", async (t) => {
  const h = await startHarness(undefined, {}, undefined, undefined, undefined, generateE2eeKeyPair().privateKeyB64);
  t.after(() => h.dispose());
  for (const message of [{ type: "ping" }, { ...beginE2ee().hello, v: 2 }]) {
    const sink = new FrameSink(h.wsUrl());
    try {
      await sink.open();
      const closed = once(sink.ws, "close", { signal: AbortSignal.timeout(1500) });
      sink.send(message);
      assert.equal((await closed)[0], 1008);
      assert.deepEqual(sink.frames, []);
    } finally {
      sink.close();
    }
  }
});

test("WS E2EE: plaintext, a duplicate hello, invalid authentication, and replay close the connection", async (t) => {
  const keys = generateE2eeKeyPair();
  const h = await startHarness(undefined, {}, undefined, undefined, undefined, keys.privateKeyB64);
  t.after(() => h.dispose());
  for (const badFrame of ["plaintext", "hello", "encrypted-hello", "tampered", "replay"] as const) {
    await t.test(badFrame, async (subtest) => {
      const sink = new FrameSink(h.wsUrl());
      subtest.after(() => sink.close());
      await sink.open();
      const hello = await sink.negotiate(keys.publicKeyB64);
      sink.send({ type: "subscribe", sessionId: SESSION_ID });
      await sink.waitFor((frame) => frame.type === "session-state");
      assert.deepEqual(h.watcher.watched, [SESSION_ID]);
      const ping = { type: "ping" };
      const sealed = sink.seal(ping);
      if (badFrame === "replay") {
        sink.ws.send(sealed);
        await sink.waitFor((frame) => frame.type === "pong");
      }
      const frameCount = sink.frames.length;
      const closed = once(sink.ws, "close", { signal: AbortSignal.timeout(1500) });
      switch (badFrame) {
        case "plaintext": sink.ws.send(JSON.stringify(ping)); break;
        case "hello": sink.ws.send(JSON.stringify(hello)); break;
        case "encrypted-hello":
          // Use the next counter expected by the server for this connection.
          sink.ws.send(sealed);
          await sink.waitFor((frame) => frame.type === "pong");
          sink.send(hello);
          break;
        case "tampered":
          sealed[NONCE_LENGTH] = (sealed[NONCE_LENGTH] ?? 0) ^ 1;
          sink.ws.send(sealed);
          break;
        case "replay": sink.ws.send(sealed); break;
      }
      assert.equal((await closed)[0], 1008);
      assert.deepEqual(h.watcher.watched, []);
      assert.equal(sink.frames.length, frameCount + (badFrame === "encrypted-hello" ? 1 : 0));
    });
  }
});

test("loadConfig: 缺 BRIDGE_TOKEN 拒绝启动；默认值正确", () => {
  assert.throws(() => loadConfig({}), ConfigError);
  assert.throws(() => loadConfig({ BRIDGE_TOKEN: "  " }), ConfigError);
  const config = loadConfig({ BRIDGE_TOKEN: "t", DAEMON_ID });
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 8787);
  assert.equal(config.cooldownMs, 120_000);
  assert.equal(config.permissionTimeoutMs, 300_000);
  assert.ok(config.projectsDir.endsWith(join(".claude", "projects")));
  assert.throws(() => loadConfig({ BRIDGE_TOKEN: "t", BRIDGE_PORT: "abc" }), ConfigError);
});

test("鉴权：/api 无 token 401；错 token 401；对 token 放行", async () => {
  const anon = await fetch(`${harness.base}/api/health`);
  assert.equal(anon.status, 401);
  assert.deepEqual(await anon.json(), { error: "unauthorized" });
  const wrong = await fetch(`${harness.base}/api/health`, { headers: { Authorization: "Bearer nope" } });
  assert.equal(wrong.status, 401);
  const ok = await fetch(`${harness.base}/api/health`, authed());
  assert.equal(ok.status, 200);
  const health = await ok.json();
  assert.deepEqual({ ...health, hostname: undefined }, {
    ok: true, version: "0.1.0-test", claudeCliVersion: "9.9.9-test", hostname: undefined, daemonId: DAEMON_ID,
  });
  assert.equal(typeof health.hostname, "string");
});

test("浏览器界面已移除：页面与静态资源均返回 404", async () => {
  for (const path of ["/", "/index.html", "/app.js", "/style.css", "/manifest.webmanifest", "/..%2f..%2fetc%2fpasswd"]) {
    const res = await fetch(`${harness.base}${path}`);
    assert.equal(res.status, 404, path);
    assert.deepEqual(await res.json(), { error: "not_found" });
  }
});

test("CORS：/api 预检 204 无需鉴权；普通响应带 Allow-Origin", async () => {
  const preflight = await fetch(`${harness.base}/api/health`, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /Authorization/);
  const normal = await fetch(`${harness.base}/api/health`, authed());
  assert.equal(normal.headers.get("access-control-allow-origin"), "*");
});

test("TCP loopback: all admin paths return 404, regardless of Bearer or proxy headers", { timeout: 5_000 }, async (t) => {
  for (const [method, path] of [
    ["GET", "/api/pair-info"], ["GET", "/api/pair-qr.svg"],
    ["POST", "/api/channels/refresh"], ["POST", "/api/relay/reload"],
    ["GET", "/api/tailscale/status"], ["POST", "/api/tailscale/login"], ["POST", "/api/tailscale/off"],
  ] as const) {
    for (const init of [{ method }, authed({ method }), { method, headers: { "x-forwarded-for": "203.0.113.7" } }, { method: "OPTIONS" }]) {
      const res = await fetch(`${harness.base}${path}`, init);
      assert.equal(res.status, 404, `${init.method} ${path}`);
      assert.deepEqual(await res.json(), { error: "not_found" });
    }
  }
  const ws = new WebSocket(`${harness.base.replace("http:", "ws:")}/api/pair-info?token=${TOKEN}`);
  ws.on("error", () => {});
  t.after(() => ws.terminate());
  const [, res] = await once(ws, "unexpected-response");
  res.resume();
  assert.equal(res.statusCode, 404);
});

test("管理 Socket 无需 Bearer 提供配对信息和 SVG，仅处理管理接口", async () => {
  if (process.platform !== "win32") {
    const socket = await stat(harness.adminSocketPath);
    assert.equal(socket.isSocket(), true);
    assert.equal(socket.mode & 0o7777, 0o600);
    assert.equal((await stat(dirname(harness.adminSocketPath))).mode & 0o7777, 0o700);
  }
  const direct = await harness.admin("/api/pair-info");
  assert.equal(direct.status, 200);
  assert.equal(direct.headers["cache-control"], "no-store");
  assert.equal(direct.headers["access-control-allow-origin"], undefined);
  const info = JSON.parse(direct.body.toString());
  assert.equal(info.token, TOKEN);
  assert.equal(info.daemonId, DAEMON_ID);
  const payload = new URL(pairPayload(harness.server.pairInfo));
  assert.equal(payload.searchParams.get("v"), "1");
  assert.equal(payload.searchParams.get("token"), TOKEN);
  assert.equal(payload.searchParams.get("daemonId"), DAEMON_ID);
  assert.ok(Array.isArray(info.bases));

  const qr = await harness.admin("/api/pair-qr.svg");
  assert.equal(qr.status, 200);
  assert.equal(qr.headers["content-type"], "image/svg+xml");
  assert.equal(qr.headers["cache-control"], "no-store");
  assert.match(qr.body.toString(), /^<svg\b/);
  assert.equal((await harness.admin("/api/health", "GET", { Authorization: `Bearer ${TOKEN}` })).status, 404);
  assert.equal((await harness.admin("/api/pair-info", "POST")).status, 404);
  const viaProxy = await harness.admin("/api/pair-info", "GET", { "x-forwarded-for": "203.0.113.7" });
  assert.equal(viaProxy.status, 403);
  assert.deepEqual(JSON.parse(viaProxy.body.toString()), { error: "admin_socket_only" });
});

test("close() stops the admin listener and unlinks the Unix socket", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const closing = h.server.close();
  assert.equal(h.server.close(), closing);
  await closing;
  if (process.platform !== "win32") await assert.rejects(stat(h.adminSocketPath), { code: "ENOENT" });
  await assert.rejects(h.admin("/api/pair-info"), { code: "ENOENT" });
});

test("GET /api/connect-info：需鉴权；返回直连地址与 relay 状态，不含 token", async () => {
  const anon = await fetch(`${harness.base}/api/connect-info`);
  assert.equal(anon.status, 401);
  const res = await fetch(`${harness.base}/api/connect-info`, authed());
  assert.equal(res.status, 200);
  const info = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(info).sort(), ["bases", "daemonId", "relays"]);
  assert.equal(info.daemonId, DAEMON_ID);
  assert.deepEqual(info.bases, harness.server.pairInfo.bases);
  assert.deepEqual(info.relays, []);
  assert.equal(JSON.stringify(info).includes(TOKEN), false);
});

test("配置 Serve 后在线手机收到 channels，同步新地址，代理无法访问本机配对端点", async (t) => {
  let serve: string | undefined;
  const h = await startHarness(async () => false, {}, undefined, () => serve);
  t.after(() => h.dispose());
  const sink = new FrameSink(h.wsUrl());
  t.after(() => sink.close());
  await sink.open();

  serve = "https://mac.example.ts.net:8443";
  const headers = { "x-forwarded-host": "mac.example.ts.net", "x-forwarded-proto": "https" };
  assert.equal((await h.admin("/api/channels/refresh", "POST", headers)).status, 403);
  const refresh = await h.admin("/api/channels/refresh", "POST");
  assert.equal(refresh.status, 200);
  assert.deepEqual(JSON.parse(refresh.body.toString()), { ok: true });
  await sink.waitFor((frame) => frame.type === "channels");

  const res = await fetch(`${h.base}/api/connect-info`, authed({ headers }));
  assert.deepEqual(await res.json(), { bases: [serve], relays: [], daemonId: DAEMON_ID });
  const pair = await h.admin("/api/pair-info");
  assert.deepEqual(JSON.parse(pair.body.toString()), { bases: [serve], token: TOKEN, daemonId: DAEMON_ID });
});

test("内置 Tailscale：端点只在本机管理与 relay 拦截内，running 时同一地址进入配对码与 connect-info", async (t) => {
  let status: EmbeddedTailscaleStatus = { state: "disabled", enabled: false };
  // 真实的 EmbeddedTailscale 在地址变化时回调 server.notifyChannelsChanged()；这里用同样的接线。
  let notify = (): void => {};
  const control: EmbeddedTailscaleControl = {
    status: () => ({ ...status }),
    login: () => {
      status = { state: "running", enabled: true, base: "http://100.101.102.103:8787", authURL: "https://login.tailscale.com/a/abc123" };
      notify();
      return { ...status };
    },
    disable: () => {
      status = { state: "disabled", enabled: false };
      notify();
      return { ...status };
    },
  };
  const h = await startHarness(undefined, {}, undefined, undefined, undefined, undefined, undefined, control);
  t.after(() => h.dispose());
  notify = () => h.server.notifyChannelsChanged();

  // 未接线的 daemon 明确返回不支持；路径仍然只存在于本机管理 Socket。
  assert.deepEqual(JSON.parse((await harness.admin("/api/tailscale/status")).body.toString()), { error: "not_supported" });

  const initial = await h.admin("/api/tailscale/status");
  assert.equal(initial.status, 200);
  assert.deepEqual(JSON.parse(initial.body.toString()), { state: "disabled", enabled: false });
  assert.equal((await h.admin("/api/tailscale/status", "GET", { "x-forwarded-for": "203.0.113.7" })).status, 403);
  assert.equal((await h.admin("/api/tailscale/status", "POST")).status, 404);
  assert.equal((await h.admin("/api/tailscale/login", "GET")).status, 404);

  const sink = new FrameSink(h.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  const channelEvents = (): number => sink.frames.filter((frame) => frame.type === "channels").length;
  const waitChannels = async (expected: number): Promise<void> => {
    for (let attempt = 0; channelEvents() < expected && attempt < 300; attempt++) await delay(10);
    assert.equal(channelEvents(), expected);
  };

  const login = await h.admin("/api/tailscale/login", "POST");
  assert.equal(login.status, 200);
  const payload = JSON.parse(login.body.toString()) as EmbeddedTailscaleStatus;
  assert.equal(payload.base, "http://100.101.102.103:8787");
  assert.equal(payload.authURL, "https://login.tailscale.com/a/abc123");
  await waitChannels(1);

  const info = await (await fetch(`${h.base}/api/connect-info`, authed())).json() as { bases: string[]; relays: unknown[] };
  assert.equal(info.bases.includes("http://100.101.102.103:8787"), true);
  assert.equal(JSON.stringify(info).includes("login.tailscale.com"), false);
  assert.ok(!("embeddedTailscaleBase" in info));
  const pair = JSON.parse((await h.admin("/api/pair-info")).body.toString()) as { bases: string[]; embeddedTailscaleBase?: string };
  assert.equal(pair.bases.includes("http://100.101.102.103:8787"), true);
  assert.equal(pair.embeddedTailscaleBase, payload.base);
  assert.ok(!("authURL" in pair));
  const qr = (await h.admin("/api/pair-qr.svg")).body.toString();
  assert.match(qr, /^<svg\b/);
  assert.equal(qr.includes("login.tailscale.com"), false);

  const off = await h.admin("/api/tailscale/off", "POST");
  assert.deepEqual(JSON.parse(off.body.toString()), { state: "disabled", enabled: false });
  await waitChannels(2);
  const after = await (await fetch(`${h.base}/api/connect-info`, authed())).json() as { bases: string[] };
  assert.equal(after.bases.includes("http://100.101.102.103:8787"), false);
  assert.ok(!("embeddedTailscaleBase" in h.server.pairInfo));
});

test("session rename and fork use the official SDK and publish immediately readable summaries", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dirname(h.projectsDir);
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  });
  const source = `${h.base}/api/sessions/${SESSION_ID}`;
  const list = async () => (await (await fetch(`${h.base}/api/sessions`, authed())).json() as { sessions: SessionSummary[] }).sessions;
  const original = await readFile(h.sessionFile, "utf8");
  assert.equal((await list())[0]?.title, "hello daemon");
  for (const title of ["first rename", "最新标题 🎉"]) {
    const renamed = await fetch(source, authed({ method: "PATCH", body: JSON.stringify({ title: `  ${title}  ` }) }));
    assert.equal(renamed.status, 200);
    const summary = await renamed.json();
    assert.equal(summary.sessionId, SESSION_ID);
    assert.equal(summary.title, title);
    assert.equal(summary.lastPreview, "hi human");
    assert.equal(summary.status, "idle");
    assert.deepEqual((await list())[0], summary);
  }
  const renamedSource = await readFile(h.sessionFile, "utf8");
  assert.ok(renamedSource.startsWith(original));
  assert.match(renamedSource, /"type":"custom-title","customTitle":"最新标题 🎉"/);

  for (const [body, title] of [[JSON.stringify({ title: "  新分支  " }), "新分支"], [undefined, "最新标题 🎉 (fork)"]] as const) {
    const fork = await fetch(`${source}/fork`, authed({ method: "POST", ...(body === undefined ? {} : { body }) }));
    assert.equal(fork.status, 201);
    const forked = (await fork.json()) as { sessionId: string; parentSessionId: string; title: string; cwd: string };
    assert.notEqual(forked.sessionId, SESSION_ID);
    assert.deepEqual(forked, { sessionId: forked.sessionId, parentSessionId: SESSION_ID, title, cwd: SESSION_CWD });
    assert.equal((await list()).find((s) => s.sessionId === forked.sessionId)?.title, title);
    const messages = await fetch(`${h.base}/api/sessions/${forked.sessionId}/messages`, authed());
    assert.equal(messages.status, 200);
    const history = (await messages.json()) as { messages: Array<{ text?: string }> };
    assert.deepEqual(history.messages.map((message) => message.text), ["hello daemon", "hi human"]);
    assert.equal(await readFile(h.sessionFile, "utf8"), renamedSource);
  }
  const search = await fetch(`${h.base}/api/sessions/search?q=${encodeURIComponent("新分支")}`, authed());
  const results = (await search.json()) as { results: SessionSummary[] };
  assert.deepEqual(results.results.map((result) => result.title), ["新分支"]);
  const readFromDisk = `const { listSessions } = await import(process.argv[1]);
    process.stdout.write(JSON.stringify(await listSessions(process.argv[2])));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", readFromDisk,
    new URL("../src/transcript/indexer.ts", import.meta.url).href, h.projectsDir]);
  const reloaded = JSON.parse(stdout) as SessionSummary[];
  assert.equal(reloaded.find((session) => session.sessionId === SESSION_ID)?.title, "最新标题 🎉");
  assert.ok(reloaded.some((session) => session.title === "新分支"));
});

test("session edit routes reject unauthenticated, unsafe, invalid and unknown requests before invoking the SDK", async (t) => {
  const unexpected = () => assert.fail("SDK should not be called");
  const h = await startHarness(async () => false, {}, undefined, undefined, { rename: unexpected, fork: unexpected });
  t.after(() => h.dispose());
  const unknown = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const linked = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await symlink(h.sessionFile, join(dirname(h.sessionFile), `${linked}.jsonl`));
  for (const method of ["PATCH", "POST"]) {
    const url = (id: string) => `${h.base}/api/sessions/${id}${method === "POST" ? "/fork" : ""}`;
    const request = (id: string, body = '{"title":"title"}') => fetch(url(id), authed({ method, body }));
    assert.equal((await fetch(url(SESSION_ID), { method })).status, 401);
    for (const id of ["not-a-uuid", "foo..bar", "%2F", "%5c", "%00", "%E0%A4"]) {
      const invalid = await request(id);
      assert.equal(invalid.status, 400);
      assert.deepEqual(await invalid.json(), { error: "invalid_session_id" });
    }
    for (const body of ["[]", "null", "42", "{"]) {
      const invalid = await request(SESSION_ID, body);
      assert.equal(invalid.status, 400);
      assert.deepEqual(await invalid.json(), { error: "invalid_json" });
    }
    for (const title of ["   ", "\ttrimmed", "line\nbreak", "\u0000", "\u0085", "🎉".repeat(201), 17, null]) {
      const invalid = await request(SESSION_ID, JSON.stringify({ title }));
      assert.equal(invalid.status, 400);
      assert.deepEqual(await invalid.json(), { error: "invalid_title" });
    }
    for (const id of [unknown, linked]) {
      const missing = await request(id);
      assert.equal(missing.status, 404);
      assert.deepEqual(await missing.json(), { error: "session_not_found" });
    }
  }
  const missingTitle = await fetch(`${h.base}/api/sessions/${SESSION_ID}`, authed({ method: "PATCH", body: "{}" }));
  assert.equal(missingTitle.status, 400);
  assert.deepEqual(await missingTitle.json(), { error: "invalid_title" });
});

test("session edits reject daemon and terminal driving, including newly detected CLI presence", async (t) => {
  let cliAlive = false;
  const unexpected = () => assert.fail("SDK should not be called");
  const h = await startHarness(async () => cliAlive, {}, undefined, undefined, { rename: unexpected, fork: unexpected });
  t.after(() => h.dispose());
  const source = `${h.base}/api/sessions/${SESSION_ID}`;
  const check = async (status: string) => {
    for (const [path, method] of [["", "PATCH"], ["/fork", "POST"]] as const) {
      const response = await fetch(`${source}${path}`, authed({ method, body: '{"title":"blocked"}' }));
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { error: "not_idle", status });
    }
  };
  const accepted = await fetch(`${source}/messages`, authed({ method: "POST", body: '{"text":"run"}' }));
  assert.equal(accepted.status, 202);
  await check("daemon-driving");
  const settled = once(h.tracker, "change");
  h.sdk.finish();
  await settled;
  assert.equal(h.tracker.getStatus(SESSION_ID), "idle");
  cliAlive = true;
  await check("terminal-driving");
  cliAlive = false;
  h.tracker.noteCliAlive(SESSION_ID);
  await check("terminal-driving");
});

test("a pending SDK fork excludes concurrent session writes and releases the lock on failure", async (t) => {
  let markEntered: () => void = () => {};
  let release: () => void = () => {};
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const blockedSdk = new Promise<void>((resolve) => { release = resolve; });
  const fork: SessionOperations["fork"] = async (_file, id, title) => {
    assert.equal(id, SESSION_ID);
    assert.equal(title, undefined);
    markEntered();
    await blockedSdk;
    throw new Error("local SDK failure");
  };
  const h = await startHarness(async () => false, {}, undefined, undefined, {
    fork,
    rename: async (file, id, title) => appendFile(file, jsonlLine({ type: "custom-title", sessionId: id, customTitle: title })),
  });
  t.after(() => h.dispose());
  const source = `${h.base}/api/sessions/${SESSION_ID}`;
  const pending = fetch(`${source}/fork`, authed({ method: "POST", body: "{}" }));
  try {
    await Promise.race([entered, pending.then((res) => assert.fail(`fork returned early: ${res.status}`))]);
    for (const [path, method, body] of [
      ["/fork", "POST", "{}"], ["", "PATCH", '{"title":"queued"}'], ["/messages", "POST", '{"text":"queued"}'],
      ["/rewind", "POST", JSON.stringify({ userMessageId: CHECKPOINT_ID })],
      ["/compact", "POST", JSON.stringify({ clientMessageId: DAEMON_ID })],
    ] as const) {
      const blocked = await fetch(`${source}${path}`, authed({ method, body }));
      assert.equal(blocked.status, 409);
      assert.deepEqual(await blocked.json(), { error: "not_idle", status: "daemon-driving" });
    }
  } finally {
    release();
  }
  const failed = await pending;
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: "session_fork_unavailable" });
  const title = "🎉".repeat(200);
  const renamed = await fetch(source, authed({ method: "PATCH", body: JSON.stringify({ title }) }));
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).title, title);
});

test("WS 应用层心跳：ping 立即回 pong，且不影响后续订阅帧", async (t) => {
  const sink = new FrameSink(harness.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  sink.send({ type: "ping" });
  await sink.waitFor((frame) => frame.type === "pong", 1000);
  assert.deepEqual(sink.frames, [{ type: "pong" }]);
  sink.send({ type: "ping", sessionId: SESSION_ID });
  await sink.waitFor((frame) => frame.type === "pong" && sink.frames.length === 2, 1000);
});

test("POST upload：落盘到 uploadsDir/sessionId、文件名消毒；空体 400；未知会话 404", async () => {
  const res = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/upload?filename=${encodeURIComponent("../evil/no te.txt")}`, authed({
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "hello upload",
  }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { path: string; name: string; sizeBytes: number };
  assert.equal(body.name, "no te.txt");
  assert.equal(body.sizeBytes, 12);
  assert.ok(body.path.startsWith(join(harness.uploadsDir, SESSION_ID) + "/"));
  assert.equal(await readFile(body.path, "utf8"), "hello upload");

  const empty = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/upload?filename=a.txt`, authed({ method: "POST" }));
  assert.equal(empty.status, 400);
  const missing = await fetch(`${harness.base}/api/sessions/nope/upload?filename=a.txt`, authed({
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "x",
  }));
  assert.equal(missing.status, 404);
});

test("GET /api/uploads：回读已上传图片；穿越、非图片、缺失一律 404；需鉴权", async () => {
  const up = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/upload?filename=pic.png`, authed({
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "fake png",
  }));
  const { path } = (await up.json()) as { path: string };
  const name = encodeURIComponent(basename(path));
  const ok = await fetch(`${harness.base}/api/uploads/${SESSION_ID}/${name}`, authed());
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/png");
  assert.equal(await ok.text(), "fake png");

  const noAuth = await fetch(`${harness.base}/api/uploads/${SESSION_ID}/${name}`);
  assert.equal(noAuth.status, 401);
  for (const bad of [`..%2F${SESSION_ID}/${name}`, `${SESSION_ID}/..%2F..%2Fsecret.png`, `..%2F..%2F/x.png`, `${SESSION_ID}/missing.png`]) {
    assert.equal((await fetch(`${harness.base}/api/uploads/${bad}`, authed())).status, 404, bad);
  }
  const txt = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/upload?filename=a.txt`, authed({
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "secret",
  }));
  const txtName = encodeURIComponent(basename(((await txt.json()) as { path: string }).path));
  assert.equal((await fetch(`${harness.base}/api/uploads/${SESSION_ID}/${txtName}`, authed())).status, 404);
});

test("GET files：meta 与 content 的鉴权、错误码、响应头和 Range", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.dispose());
  const sessionId = "aaaaaaaa-0000-4000-8000-000000000001";
  const noCwdSession = "aaaaaaaa-0000-4000-8000-000000000002";
  const workspace = join(harness.uploadsDir, "..", "workspace");
  await mkdir(join(workspace, "sub"), { recursive: true });
  const body = Buffer.from("0123456789abcdef");
  await writeFile(join(workspace, "data.txt"), body);
  await writeFile(join(workspace, "empty.txt"), "");
  await writeFile(join(workspace, "archive.zip"), "PK");
  await writeFile(join(workspace, ".env"), "SECRET=1");
  await writeFile(join(harness.uploadsDir, "..", "outside.txt"), "x");
  const project = join(harness.projectsDir, "file-api");
  await mkdir(project);
  await writeFile(join(project, `${sessionId}.jsonl`), jsonlLine({ type: "user", cwd: workspace, sessionId }));
  await writeFile(join(project, `${noCwdSession}.jsonl`), jsonlLine({ type: "user", sessionId: noCwdSession }));

  const fileUrl = (kind: string, path: string, id = sessionId) =>
    `${harness.base}/api/sessions/${id}/files/${kind}?path=${encodeURIComponent(path)}`;
  const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

  const meta = await fetch(fileUrl("meta", "data.txt"), authed());
  assert.equal(meta.status, 200);
  const info = (await meta.json()) as Record<string, unknown>;
  assert.equal(info.name, "data.txt");
  assert.equal(info.sizeBytes, body.length);
  assert.equal(info.previewKind, "text");
  assert.equal(info.mime, "text/plain; charset=utf-8");
  assert.equal(typeof info.mtimeMs, "number");
  const zip = (await (await fetch(fileUrl("meta", "archive.zip"), authed())).json()) as { previewKind: string };
  assert.equal(zip.previewKind, "none");

  const full = await fetch(fileUrl("content", String(info.path)), authed());
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-disposition"), "attachment");
  assert.equal(full.headers.get("x-content-type-options"), "nosniff");
  assert.equal(full.headers.get("cache-control"), "private, no-store");
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("content-length"), String(body.length));
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), body);

  const partial = await fetch(fileUrl("content", "data.txt"), authed({ headers: { Range: "bytes=4-7" } }));
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), `bytes 4-7/${body.length}`);
  assert.equal(partial.headers.get("content-disposition"), "attachment");
  assert.equal(await partial.text(), "4567");
  const suffix = await fetch(fileUrl("content", "data.txt"), authed({ headers: { Range: "bytes=-3" } }));
  assert.equal(await suffix.text(), "def");

  const beyond = await fetch(fileUrl("content", "data.txt"), authed({ headers: { Range: "bytes=16-" } }));
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get("content-range"), `bytes */${body.length}`);
  assert.equal(await errorOf(beyond), "range_not_satisfiable");

  const empty = await fetch(fileUrl("content", "empty.txt"), authed());
  assert.equal(empty.status, 200);
  assert.equal((await empty.arrayBuffer()).byteLength, 0);

  assert.equal((await fetch(fileUrl("content", "data.txt"))).status, 401);
  assert.equal((await fetch(fileUrl("meta", "data.txt"))).status, 401);

  const cases: Array<[string, number, string, string?]> = [
    ["", 400, "invalid_path"],
    [".env", 403, "sensitive_file"],
    ["keys/sandbox.p8", 403, "sensitive_file"],
    [".data/push-devices.json", 403, "sensitive_file"],
    [".data/push-devices.json.example.tmp", 403, "sensitive_file"],
    ["missing.txt", 404, "file_not_found"],
    ["sub", 404, "file_not_found"],
    ["data.txt", 404, "session_not_found", "aaaaaaaa-0000-4000-8000-00000000dead"],
    ["data.txt", 400, "invalid_path", noCwdSession],
  ];
  for (const kind of ["meta", "content"]) {
    for (const [path, status, error, id] of cases) {
      const res = await fetch(fileUrl(kind, path, id), authed());
      assert.equal(res.status, status, `${kind} ${path}`);
      assert.equal(await errorOf(res), error, `${kind} ${path}`);
    }
  }
});

test("GET files：工作目录外的文件可读，先取信息再用返回路径取内容", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.dispose());
  const sessionId = "aaaaaaaa-0000-4000-8000-000000000003";
  const base = join(harness.uploadsDir, "..");
  const workspace = join(base, "workspace");
  const desktop = join(base, "desktop");
  await mkdir(workspace);
  await mkdir(desktop);
  await writeFile(join(desktop, "page.html"), "<h1>ok</h1>");
  await symlink(desktop, join(base, "desktop-link"));
  const project = join(harness.projectsDir, "file-api-outside");
  await mkdir(project);
  await writeFile(join(project, `${sessionId}.jsonl`), jsonlLine({ type: "user", cwd: workspace, sessionId }));
  const fileUrl = (kind: string, path: string) =>
    `${harness.base}/api/sessions/${sessionId}/files/${kind}?path=${encodeURIComponent(path)}`;

  const meta = await fetch(fileUrl("meta", join(base, "desktop-link", "page.html")), authed());
  assert.equal(meta.status, 200);
  const info = (await meta.json()) as { path: string; previewKind: string };
  assert.equal(info.previewKind, "html");
  const content = await fetch(fileUrl("content", info.path), authed());
  assert.equal(content.status, 200);
  assert.equal(await content.text(), "<h1>ok</h1>");
});

test("GET files：不能用含路径分隔符的会话 ID 指向上传目录里伪造的会话", async (t) => {
  const harness = await startHarness();
  t.after(() => harness.dispose());
  const secret = join(harness.uploadsDir, "..", "outside.txt");
  await writeFile(secret, "x");
  const upload = await fetch(`${harness.base}/api/upload?filename=forged.jsonl`, authed({
    method: "POST", body: jsonlLine({ type: "user", cwd: "/" }),
  }));
  const forged = ((await upload.json()) as { path: string }).path;
  assert.ok(forged.startsWith(harness.uploadsDir));
  const escaped = `../../uploads/new/${basename(forged).replace(/\.jsonl$/, "")}`;
  const res = await fetch(
    `${harness.base}/api/sessions/${encodeURIComponent(escaped)}/files/content?path=${encodeURIComponent(secret)}`,
    authed(),
  );
  assert.equal(res.status, 404);
  assert.equal(((await res.json()) as { error: string }).error, "session_not_found");
});

test("GET /api/sessions：fixture 会话 + 状态覆盖 + 分页 total", async () => {
  const res = await fetch(`${harness.base}/api/sessions?limit=10`, authed());
  assert.equal(res.status, 200);
  const body = (await res.json()) as { sessions: Array<Record<string, unknown>>; total: number };
  assert.equal(body.total, 1);
  const [session] = body.sessions;
  assert.ok(session);
  assert.equal(session.sessionId, SESSION_ID);
  assert.equal(session.cwd, SESSION_CWD);
  assert.equal(session.status, "idle");
  assert.equal(session.title, "hello daemon");
});

test("项目目录与会话过滤：完整索引、worktree 合并、分页前筛选、鉴权与原 cwd 创建", async (t) => {
  const isolated = await startHarness();
  t.after(() => isolated.dispose());
  const root = await mkdtemp(join(tmpdir(), "claude-project-http-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { repo, worktree, nested, plainA, plainB } = await projectWorkspaces(root);
  await rm(isolated.sessionFile);
  const dir = join(isolated.projectsDir, "project-fixtures");
  await mkdir(dir);
  const specs = [
    { cwd: worktree, at: 90 }, { cwd: plainA, at: 80 }, { cwd: repo, at: 70 },
    { cwd: plainB, at: 60 }, { cwd: nested, at: 50 }, { cwd: "", at: 40 },
  ];
  const ids = specs.map((_, index) => `aaaaaaaa-bbbb-4ccc-8ddd-${String(index).padStart(12, "0")}`);
  for (const [index, spec] of specs.entries()) {
    const file = join(dir, `${ids[index]}.jsonl`);
    await writeFile(file, jsonlLine({
      type: "user", uuid: `user-${index}`, parentUuid: null,
      ...(spec.cwd === "" ? {} : { cwd: spec.cwd }),
      message: { role: "user", content: `conversation ${index}` },
    }));
    await utimes(file, spec.at, spec.at);
  }

  for (const headers of [undefined, { Authorization: "Bearer wrong" }]) {
    const rejected = await fetch(`${isolated.base}/api/projects`, headers === undefined ? {} : { headers });
    assert.equal(rejected.status, 401);
    assert.deepEqual(await rejected.json(), { error: "unauthorized" });
  }
  const response = await fetch(`${isolated.base}/api/projects?limit=1`, authed());
  assert.equal(response.status, 200);
  const catalog = await response.json() as ProjectCatalog & { homeCwd: string };
  assert.deepEqual(catalog, {
    projects: [
      { id: repo, name: "repo with spaces", cwd: worktree, cwds: [worktree, repo, nested], sessionCount: 3, lastActiveAt: 90_000 },
      { id: plainA, name: "same-name", cwd: plainA, cwds: [plainA], sessionCount: 1, lastActiveAt: 80_000 },
      { id: plainB, name: "same-name", cwd: plainB, cwds: [plainB], sessionCount: 1, lastActiveAt: 60_000 },
    ],
    totalSessions: 6, unclassifiedCount: 1, homeCwd: homedir(),
  });

  const page = async (query: string) => {
    const result = await fetch(`${isolated.base}/api/sessions?${query}`, authed());
    assert.equal(result.status, 200);
    return await result.json() as { sessions: SessionSummary[]; total: number };
  };
  const all = await page("limit=2&offset=1");
  assert.equal(all.total, 6);
  assert.deepEqual(all.sessions.map((session) => session.sessionId), [ids[1], ids[2]]);
  isolated.tracker.beginRun(ids[2]!);
  const filtered = await page(new URLSearchParams({ projectId: repo, limit: "1", offset: "1" }).toString());
  assert.equal(filtered.total, 3);
  assert.deepEqual(filtered.sessions.map((session) => session.sessionId), [ids[2]]);
  assert.equal(filtered.sessions[0]?.status, "daemon-driving");
  isolated.tracker.endRun(ids[2]!);
  const older = await page(new URLSearchParams({ projectId: repo, limit: "1", offset: "2" }).toString());
  assert.equal(older.total, 3);
  assert.equal(older.sessions[0]?.cwd, nested);
  const exact = await page(new URLSearchParams({ cwd: worktree }).toString());
  assert.equal(exact.total, 1);
  assert.equal(exact.sessions[0]?.sessionId, ids[0]);
  const combined = await page(new URLSearchParams({ projectId: repo, cwd: nested }).toString());
  assert.equal(combined.total, 1);
  assert.equal(combined.sessions[0]?.sessionId, ids[4]);
  const unclassified = await page("projectId=");
  assert.equal(unclassified.total, 1);
  assert.equal(unclassified.sessions[0]?.sessionId, ids[5]);
  assert.deepEqual(await page("cwd="), unclassified);
  for (const query of [
    new URLSearchParams({ projectId: "/unknown" }).toString(),
    new URLSearchParams({ projectId: worktree }).toString(),
    new URLSearchParams({ projectId: repo, cwd: plainA }).toString(),
    new URLSearchParams({ cwd: "/unknown" }).toString(),
    "projectId=&offset=1",
  ]) {
    const empty = await page(query);
    assert.deepEqual(empty.sessions, []);
    assert.equal(empty.total, query === "projectId=&offset=1" ? 1 : 0);
  }

  const created = await fetch(`${isolated.base}/api/sessions`, authed({
    method: "POST", body: JSON.stringify({ cwd: worktree, text: "worktree target" }),
  }));
  assert.equal(created.status, 202);
  const { sessionId } = await created.json() as { sessionId: string };
  assert.equal((isolated.sdk.params?.options as { cwd?: string } | undefined)?.cwd, worktree);
  const stop = await fetch(`${isolated.base}/api/sessions/${sessionId}/abort`, authed({ method: "POST" }));
  assert.equal(stop.status, 200);

  await rm(join(dir, `${ids[0]}.jsonl`));
  await rm(join(dir, `${ids[2]}.jsonl`));
  const refreshed = await fetch(`${isolated.base}/api/projects`, authed());
  const current = await refreshed.json() as ProjectCatalog;
  assert.deepEqual(current.projects.find((project) => project.id === repo)?.cwds, [nested]);
  assert.equal(current.projects.find((project) => project.id === repo)?.cwd, nested);
  const rootNotKnown = await fetch(`${isolated.base}/api/sessions`, authed({
    method: "POST", body: JSON.stringify({ cwd: repo, text: "repository ID is not a runnable cwd" }),
  }));
  assert.equal(rootNotKnown.status, 400);
  assert.deepEqual(await rootNotKnown.json(), { error: "unknown_cwd" });
});

test("GET /api/models：返回 Mac 模型投影；未鉴权拒绝", async () => {
  const anon = await fetch(`${harness.base}/api/models`);
  assert.equal(anon.status, 401);
  const res = await fetch(`${harness.base}/api/models`, authed());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    defaultModel: PICKER_MODELS[0]?.model,
    models: PICKER_MODELS.map(({ model, label }) => ({ id: model, alias: model, displayName: label })),
  });
});

test("新会话/模型输入校验：未知 cwd、未知模型拒绝；abort 对无活跃 run 幂等", async () => {
  const unknownCwd = await fetch(`${harness.base}/api/sessions`, authed({
    method: "POST", body: JSON.stringify({ cwd: "/tmp/unknown", text: "hello" }),
  }));
  assert.equal(unknownCwd.status, 400);
  assert.deepEqual(await unknownCwd.json(), { error: "unknown_cwd" });

  const home = await fetch(`${harness.base}/api/sessions`, authed({
    method: "POST", body: JSON.stringify({ cwd: homedir(), text: "hello from home" }),
  }));
  assert.equal(home.status, 202);
  const homeSession = await home.json() as { sessionId: string };
  assert.equal((harness.sdk.params?.options as { cwd?: string } | undefined)?.cwd, homedir());
  const homeStop = await fetch(`${harness.base}/api/sessions/${homeSession.sessionId}/abort`, authed({ method: "POST" }));
  assert.equal(homeStop.status, 200);

  const unknownModel = await fetch(`${harness.base}/api/sessions`, authed({
    method: "POST", body: JSON.stringify({ cwd: SESSION_CWD, text: "hello", model: "wat" }),
  }));
  assert.equal(unknownModel.status, 400);
  assert.deepEqual(await unknownModel.json(), { error: "unknown_model" });

  const unknownResumeModel = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/messages`, authed({
    method: "POST", body: JSON.stringify({ text: "hello", model: "provider-25/shared-model" }),
  }));
  assert.equal(unknownResumeModel.status, 400);
  assert.deepEqual(await unknownResumeModel.json(), { error: "unknown_model" });

  const missing = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/abort`, authed({ method: "POST" }));
  assert.equal(missing.status, 200);
  assert.deepEqual(await missing.json(), { runId: null, status: "idle" });

  // 无 daemon run 但被判 terminal-driving（上一轮报错后的收尾写入等）：停止 = 解除占用
  harness.tracker.noteWrite(SESSION_ID);
  assert.equal(harness.tracker.getStatus(SESSION_ID), "terminal-driving");
  const release = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/abort`, authed({ method: "POST" }));
  assert.equal(release.status, 200);
  assert.deepEqual(await release.json(), { runId: null, status: "released" });
  assert.equal(harness.tracker.getStatus(SESSION_ID), "idle");

  const malformed = await fetch(`${harness.base}/api/sessions/not-a-uuid/abort`, authed({ method: "POST" }));
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "invalid_session_id" });
});

test("存活 CLI 超过冷却期仍拒绝发送和解除；退出后轮询释放并通过 WS 恢复 idle", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cli-release-it-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  await once(child, "spawn");
  await writeFile(join(dir, `${child.pid}.json`), JSON.stringify({ pid: child.pid, sessionId: SESSION_ID, status: "idle" }));
  const h = await startHarness(async (id) => (await readLiveCliSessions(dir)).has(id), {
    cooldownMs: 100, isCliAlive: (id) => releaser.isCliAlive(id),
  });
  t.after(() => h.dispose());
  const releaser = new CliExitReleaser({ tracker: h.tracker, readLive: () => readLiveCliSessions(dir) });
  t.after(() => releaser.stop());
  const sink = new FrameSink(h.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  sink.send({ type: "subscribe", sessionId: SESSION_ID });
  await sink.waitFor((frame) => frame.type === "session-state");
  await releaser.tick();
  h.tracker.noteWrite(SESSION_ID);
  await sink.waitFor((frame) => frame.type === "status" && frame.status === "terminal-driving");
  sink.frames.length = 0;
  await delay(200);
  assert.equal(h.tracker.getStatus(SESSION_ID), "terminal-driving");
  const blocked = await fetch(`${h.base}/api/sessions/${SESSION_ID}/messages`, authed({
    method: "POST", body: JSON.stringify({ text: "must wait for terminal exit" }),
  }));
  assert.equal(blocked.status, 409);
  assert.deepEqual(await blocked.json(), { error: "not_idle", status: "terminal-driving" });

  const abort = (body = "{}") => fetch(`${h.base}/api/sessions/${SESSION_ID}/abort`, authed({ method: "POST", body }));
  const rejected = await abort();
  assert.equal(rejected.status, 409);
  assert.deepEqual(await rejected.json(), { error: "terminal_alive", status: "terminal-driving" });
  assert.equal(h.tracker.getStatus(SESSION_ID), "terminal-driving");
  assert.equal(sink.frames.some((frame) => frame.type === "status" && frame.status === "idle"), false);

  const ended = await abort(JSON.stringify({ runId: SESSION_ID }));
  assert.equal(ended.status, 200);
  assert.deepEqual(await ended.json(), { runId: null, status: "idle", sessionStatus: "terminal-driving" });
  assert.equal(h.tracker.getStatus(SESSION_ID), "terminal-driving");

  const exited = once(child, "exit");
  child.kill();
  await exited;
  releaser.start();
  await sink.waitFor((frame) => frame.type === "status" && frame.status === "idle", 2500);
  assert.equal(h.tracker.getStatus(SESSION_ID), "idle");

  h.tracker.noteWrite(SESSION_ID, Date.now() + 5000);
  const released = await abort();
  assert.equal(released.status, 200);
  assert.deepEqual(await released.json(), { runId: null, status: "released" });
  assert.equal(h.tracker.getStatus(SESSION_ID), "idle");
});

test("带 runId 停止活跃运行不检查 CLI 存活", async (t) => {
  let checks = 0;
  const h = await startHarness(async () => { checks += 1; return false; });
  t.after(() => h.dispose());
  const accepted = await fetch(`${h.base}/api/sessions/${SESSION_ID}/messages`, authed({
    method: "POST", body: JSON.stringify({ text: "run" }),
  }));
  assert.equal(accepted.status, 202);
  const { runId } = await accepted.json() as { runId: string };
  const stopped = await fetch(`${h.base}/api/sessions/${SESSION_ID}/abort`, authed({
    method: "POST", body: JSON.stringify({ runId }),
  }));
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { runId, status: "aborted" });
  assert.equal(checks, 1, "only admission should check CLI presence");
});

test("解除检查期间开始的新运行不能被解除或停止", async (t) => {
  let resolvePresence!: (alive: boolean) => void;
  let checking!: () => void;
  const checked = new Promise<void>((resolve) => { checking = resolve; });
  let checks = 0;
  const h = await startHarness(async () => {
    if (checks++ > 0) return false;
    checking();
    return new Promise<boolean>((resolve) => { resolvePresence = resolve; });
  });
  t.after(() => h.dispose());
  const releasing = fetch(`${h.base}/api/sessions/${SESSION_ID}/abort`, authed({ method: "POST" }));
  await checked;
  const accepted = await fetch(`${h.base}/api/sessions/${SESSION_ID}/messages`, authed({
    method: "POST", body: JSON.stringify({ text: "new run" }),
  }));
  assert.equal(accepted.status, 202);
  const { runId } = await accepted.json() as { runId: string };
  resolvePresence(false);
  const rejected = await releasing;
  assert.equal(rejected.status, 409);
  assert.deepEqual(await rejected.json(), { error: "run_mismatch", activeRunId: runId, status: "daemon-driving" });
  assert.equal(h.tracker.getStatus(SESSION_ID), "daemon-driving");
  assert.equal(h.sdk.interrupts, 0);
  h.sdk.finish();
});

test("GET messages：升序主链；未知会话 404", async () => {
  const res = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/messages?limit=100`, authed());
  assert.equal(res.status, 200);
  const body = (await res.json()) as { messages: Array<Record<string, unknown>>; firstSeq: number; hasMore: boolean };
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0]?.text, "hello daemon");
  assert.equal(body.messages[1]?.text, "hi human");
  assert.equal(body.firstSeq, 1);
  assert.equal(body.hasMore, false);

  const missing = await fetch(`${harness.base}/api/sessions/does-not-exist/messages`, authed());
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "session_not_found" });
});

test("subagent list and messages return persisted transcript blocks and resolve a parent tool use", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const base = `${h.base}/api/sessions/${SESSION_ID}`;
  const list = `${base}/subagents`;
  const get = (path: string) => fetch(path, authed());
  assert.equal((await fetch(list)).status, 401);
  assert.equal((await fetch(`${list}/a1/messages`)).status, 401);
  assert.deepEqual(await (await get(list)).json(), { sessionId: SESSION_ID, subagents: [] });

  const subagents = join(dirname(h.sessionFile), SESSION_ID, "subagents");
  await mkdir(subagents, { recursive: true });
  const child = join(subagents, "agent-a1.jsonl");
  const timestamp = "2026-11-01T00:00:00Z";
  const usage = { input_tokens: 42, output_tokens: 3 };
  const model = "claude-haiku-fixture";
  const entry = (row: Record<string, unknown>) => jsonlLine({ isSidechain: true, timestamp, ...row });
  const prompt = entry({ uuid: "dispatch", type: "user", message: { content: "Read the fixture" } });
  const transcript = prompt
    + entry({ uuid: "step", parentUuid: "dispatch", type: "assistant", message: { id: "msg_child", model, usage, content: [
      { type: "thinking", thinking: "Check the fixture" }, { type: "text", text: "Looking now" },
      { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "fixture.txt" } },
    ] } })
    + entry({ uuid: "result", parentUuid: "step", type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "read-1", content: "Missing fixture", is_error: true },
    ] } });
  await writeFile(child, transcript);
  const other = join(subagents, "agent-a2.jsonl");
  await writeFile(other, prompt);
  await utimes(other, 100, 100);
  await writeFile(join(subagents, "agent-a1.meta.json"), "{}");

  const resolution = (uuid: string, toolUseId: string, agentId: string, isSidechain = false) => jsonlLine({
    uuid, parentUuid: "a1", type: "user", isSidechain,
    toolUseResult: { agentId },
    message: { content: [{ type: "tool_result", tool_use_id: toolUseId, content: "Agent completed" }] },
  });
  const main = await readFile(h.sessionFile, "utf8")
    + resolution("unrelated-result", "unrelated", "a2")
    + resolution("unsafe-result", "unsafe-result", "../a2")
    + resolution("side-result", "parent-tool", "a2", true)
    + resolution("parent-result", "parent-tool", "agent-a1")
    + entry({ uuid: "side", parentUuid: "parent-result", type: "assistant", message: { content: "Child-only output" } });
  await writeFile(h.sessionFile, main);

  const summary = await get(list);
  assert.equal(summary.status, 200);
  assert.deepEqual(await summary.json(), { sessionId: SESSION_ID, subagents: [
    { agentId: "a1", updatedAt: (await stat(child)).mtimeMs, firstPrompt: "Read the fixture", messageCount: 5, toolUseCount: 1, model },
    { agentId: "a2", updatedAt: 100_000, firstPrompt: "Read the fixture", messageCount: 1, toolUseCount: 0 },
  ] });

  const full = await get(`${list}/agent-a1/messages?toolUseId=unrelated`);
  assert.equal(full.status, 200);
  const body = await full.json() as { sessionId: string; agentId: string; model: string; messages: RenderMessage[]; total: number; hasMore: boolean };
  const { messages, ...metadata } = body;
  assert.deepEqual(metadata, { sessionId: SESSION_ID, agentId: "a1", model, total: 5, hasMore: false });
  assert.deepEqual(messages.map(({ seq, blockIndex, kind, text }) => [seq, blockIndex, kind, text]), [
    [1, 0, "text", "Read the fixture"], [2, 0, "thinking", "Check the fixture"], [2, 1, "text", "Looking now"],
    [2, 2, "tool_use", undefined], [3, 0, "tool_result", "Missing fixture"],
  ]);
  assert.deepEqual(messages[1]?.usage, usage);
  assert.equal(messages[1]?.timestamp, timestamp);
  assert.deepEqual(
    [messages[3]?.toolName, messages[3]?.toolUseId, messages[3]?.toolInput, messages[4]?.toolUseId, messages[4]?.isError],
    ["Read", "read-1", { file_path: "fixture.txt" }, "read-1", true],
  );

  const fallback = await get(`${list}/stale-id/messages?toolUseId=parent-tool&limit=1`);
  assert.equal(fallback.status, 200);
  assert.deepEqual(await fallback.json(), { ...metadata, messages: messages.slice(-1), hasMore: true });
  const previous = await get(`${list}/a1/messages?before=3&limit=2`);
  assert.equal(previous.status, 200);
  assert.deepEqual(await previous.json(), { ...metadata, messages: messages.slice(0, -1) });
  for (const [path, status, error] of [
    [`${list}/stale-id/messages?toolUseId=missing`, 404, "subagent_not_found"],
    [`${list}/stale-id/messages?toolUseId=unsafe-result`, 404, "subagent_not_found"],
    [`${list}/a1/messages?before=-1`, 400, "invalid_before_seq"],
    [`${h.base}/api/sessions/unknown/subagents`, 404, "session_not_found"],
    [`${h.base}/api/sessions/unknown/subagents/a1/messages`, 404, "session_not_found"],
  ] as const) {
    const response = await get(path);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  }
  const mainPage = await (await get(`${base}/messages`)).json() as { messages: RenderMessage[] };
  assert.deepEqual(mainPage.messages.map(({ uuid }) => uuid), ["u1", "a1", "parent-result"]);
  assert.equal(await readFile(h.sessionFile, "utf8"), main);
  assert.equal(await readFile(child, "utf8"), transcript);
});

test("subagent requests reject unsafe IDs and symlinks at each transcript path level", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const project = dirname(h.sessionFile);
  const outside = join(dirname(h.projectsDir), "outside");
  const realSessionDir = join(project, SESSION_ID);
  const subagents = join(realSessionDir, "subagents");
  await mkdir(join(subagents, "agent-directory.jsonl"), { recursive: true });
  await mkdir(join(outside, "subagents"), { recursive: true });
  await writeFile(join(outside, "subagents", "agent-hidden.jsonl"), userLine("u", null, "private fixture"));
  await symlink(join(outside, "subagents", "agent-hidden.jsonl"), join(subagents, "agent-file-link.jsonl"));
  await symlink(outside, join(project, "session-dir-link"), "dir");
  await mkdir(join(project, "subagents-dir-link"));
  await symlink(join(outside, "subagents"), join(project, "subagents-dir-link", "subagents"), "dir");
  await writeFile(join(project, "session-dir-link.jsonl"), "");
  await writeFile(join(project, "subagents-dir-link.jsonl"), "");
  await symlink(h.sessionFile, join(project, "session-file-link.jsonl"));

  const get = (session: string, suffix = "") => fetch(`${h.base}/api/sessions/${session}/subagents${suffix}`, authed());
  for (const session of [SESSION_ID, "session-dir-link", "subagents-dir-link"]) {
    const response = await get(session);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sessionId: session, subagents: [] });
  }
  for (const [session, agent] of [[SESSION_ID, "file-link"], [SESSION_ID, "directory"], ["session-dir-link", "hidden"], ["subagents-dir-link", "hidden"]] as const) {
    const response = await get(session, `/${agent}/messages`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "subagent_not_found" });
  }
  assert.deepEqual(await (await get("session-file-link")).json(), { error: "session_not_found" });
  for (const session of ["%2e%2e%2foutside", "session%5cname", "%00", "%FF"]) {
    const response = await get(session);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_session_id" });
  }
  for (const agent of ["%2e%2e%2fhidden", "%2fother", "a%5cb", "a%0A", "agent-", "a".repeat(129)]) {
    const response = await get(SESSION_ID, `/${agent}/messages?toolUseId=parent-tool`);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_agent_id" });
  }
});

test("subagent listing returns only the 100 most recently modified transcripts", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const subagents = join(dirname(h.sessionFile), SESSION_ID, "subagents");
  await mkdir(subagents, { recursive: true });
  await Promise.all(Array.from({ length: 103 }, async (_, index) => {
    const file = join(subagents, `agent-a${index}.jsonl`);
    await writeFile(file, "");
    await utimes(file, index, index);
  }));
  const response = await fetch(`${h.base}/api/sessions/${SESSION_ID}/subagents`, authed());
  assert.equal(response.status, 200);
  const { subagents: entries } = await response.json() as { subagents: Array<{ agentId: string }> };
  assert.deepEqual(entries.map(({ agentId }) => agentId), Array.from({ length: 100 }, (_, index) => `a${102 - index}`));
});

test("WS：错 token 拒绝；订阅后收到增量 message 与 status 帧；* 订阅收 status", async (t) => {
  await assert.rejects(async () => {
    const bad = new FrameSink(harness.wsUrl("wrong"));
    t.after(() => bad.close());
    await bad.open();
  });

  const sink = new FrameSink(harness.wsUrl());
  const star = new FrameSink(harness.wsUrl());
  t.after(() => {
    sink.close();
    star.close();
  });
  await sink.open();
  await star.open();
  sink.send({ type: "subscribe", sessionId: SESSION_ID });
  star.send({ type: "subscribe", sessionId: "*" });
  await delay(50); // subscribe 帧处理（含 watcher 初扫）

  await appendFile(harness.sessionFile, userLine("u2", "a1", "terminal turn"));
  await harness.watcher.pollNow(SESSION_ID);

  const message = await sink.waitFor((frame) => frame.type === "message");
  assert.equal((message.message as Record<string, unknown>).text, "terminal turn");
  const status = await sink.waitFor((frame) => frame.type === "status");
  assert.equal(status.status, "terminal-driving");
  await star.waitFor((frame) => frame.type === "status" && frame.sessionId === SESSION_ID);
  // "*" 不该收到 message 帧
  assert.equal(star.frames.some((frame) => frame.type === "message"), false);

  // 终端驾驶中发送 → 409 + 当前状态
  const rejected = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/messages`, authed({
    method: "POST", body: JSON.stringify({ text: "should fail" }),
  }));
  assert.equal(rejected.status, 409);
  assert.deepEqual(await rejected.json(), { error: "not_idle", status: "terminal-driving" });

  // 回 idle：直接结束终端驾驶（等价 cooldown 到期，不真等 120s）
  harness.tracker.beginRun(SESSION_ID);
  harness.tracker.endRun(SESSION_ID);
});

test("POST messages：202 起 run、cwd 来自 JSONL、run 帧广播、完成通知；空 text 400", async (t) => {
  const bad = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/messages`, authed({
    method: "POST", body: JSON.stringify({ text: "   " }),
  }));
  assert.equal(bad.status, 400);

  const sink = new FrameSink(harness.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  sink.send({ type: "subscribe", sessionId: SESSION_ID });
  await delay(50);

  const res = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/messages`, authed({
    method: "POST", body: JSON.stringify({ text: "web turn" }),
  }));
  assert.equal(res.status, 202);
  const { runId } = (await res.json()) as { runId: string };
  assert.ok(runId.length > 0);
  const sdkOptions = harness.sdk.params?.options as { cwd?: string; model?: string } | undefined;
  assert.equal(sdkOptions?.cwd, SESSION_CWD);
  assert.equal(Object.hasOwn(sdkOptions ?? {}, "model"), false, "未选择模型时必须跟随 Mac 默认");

  await sink.waitFor((frame) => frame.type === "run" && frame.state === "started" && frame.runId === runId);
  await sink.waitFor((frame) => frame.type === "status" && frame.status === "daemon-driving");
  // 流式草稿：增量合帧后推给订阅者，block 结束带 done
  await sink.waitFor((frame) => frame.type === "stream" && frame.done === true);
  const all = sink.frames.filter((f) => f.type === "stream" && f.key === "msg_t:0");
  assert.equal(all.map((f) => f.text).join(""), "done text");
  // 中途订阅的客户端拿到完整快照
  const late = new FrameSink(harness.wsUrl());
  t.after(() => late.close());
  await late.open();
  late.send({ type: "subscribe", sessionId: SESSION_ID });
  await late.waitFor((frame) => frame.type === "stream" && frame.offset === 0 && frame.text === "done text");

  // run 未结束时再次发送 → 409 daemon-driving
  const busy = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/messages`, authed({
    method: "POST", body: JSON.stringify({ text: "again" }),
  }));
  assert.equal(busy.status, 409);
  assert.deepEqual(await busy.json(), { error: "not_idle", status: "daemon-driving" });

  harness.sdk.finish();
  await sink.waitFor((frame) => frame.type === "run" && frame.state === "done" && frame.runId === runId);
  await sink.waitFor((frame) => frame.type === "stream" && frame.clear === true);
  await sink.waitFor((frame) => frame.type === "status" && frame.status === "idle");
  assert.ok(harness.notifications.some((n) => n.title === "Claude 已完成" && n.body === "web turn"));
});

test("POST messages：picker 末项和内置别名均传入 fake SDK", async (t) => {
  const sink = new FrameSink(harness.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  sink.send({ type: "subscribe", sessionId: SESSION_ID });
  await delay(30);

  for (const model of ["provider-24/shared-model", "sonnet"]) {
    const res = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/messages`, authed({
      method: "POST", body: JSON.stringify({ text: "selected model turn", model }),
    }));
    assert.equal(res.status, 202);
    const { runId } = (await res.json()) as { runId: string };
    const sdkOptions = harness.sdk.params?.options as Record<string, unknown> | undefined;
    assert.equal(sdkOptions?.model, model);
    assert.equal(sdkOptions?.resume, SESSION_ID);
    harness.sdk.finish();
    await sink.waitFor((frame) => frame.type === "run" && frame.state === "done" && frame.runId === runId);
    assert.equal(harness.tracker.getStatus(SESSION_ID), "idle");
  }
});

test("abort：旧 runId 不停新 run，重复停止幂等，坏请求无副作用", async (t) => {
  const sink = new FrameSink(harness.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  sink.send({ type: "subscribe", sessionId: SESSION_ID });
  await delay(30);

  const startRun = async (text: string): Promise<string> => {
    const res = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/messages`, authed({
      method: "POST", body: JSON.stringify({ text }),
    }));
    assert.equal(res.status, 202);
    return ((await res.json()) as { runId: string }).runId;
  };
  const abort = (body?: string) => fetch(`${harness.base}/api/sessions/${SESSION_ID}/abort`, authed({
    method: "POST", ...(body === undefined ? {} : { body }),
  }));

  const runA = await startRun("run A");
  harness.sdk.finish();
  await sink.waitFor((frame) => frame.type === "run" && frame.state === "done" && frame.runId === runA);
  const runB = await startRun("run B");
  const interruptsBeforeStaleAbort = harness.sdk.interrupts;

  const stale = await abort(JSON.stringify({ runId: runA }));
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "run_mismatch", activeRunId: runB, status: "daemon-driving" });
  assert.equal(harness.sdk.interrupts, interruptsBeforeStaleAbort);

  for (const runId of [null, "", 123, "not-a-uuid"]) {
    const invalid = await abort(JSON.stringify({ runId }));
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: "invalid_run_id" });
  }
  const malformed = await abort("{");
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "invalid_json" });
  assert.equal(harness.sdk.interrupts, interruptsBeforeStaleAbort);

  const late = new FrameSink(harness.wsUrl());
  t.after(() => late.close());
  await late.open();
  late.send({ type: "subscribe", sessionId: SESSION_ID });
  const snapshot = await late.waitFor((frame) => frame.type === "session-state");
  assert.equal(snapshot.activeRunId, runB);
  assert.equal(snapshot.status, "daemon-driving");

  harness.sdk.delayAbort = true;
  t.after(() => { harness.sdk.delayAbort = false; harness.sdk.finish(); });
  const stopped = await abort(JSON.stringify({ runId: runB }));
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { runId: runB, status: "aborted" });
  assert.equal(harness.sdk.interrupts, interruptsBeforeStaleAbort + 1);
  const stoppingAgain = await abort(JSON.stringify({ runId: runB }));
  assert.deepEqual(await stoppingAgain.json(), { runId: runB, status: "aborted" });
  assert.equal(harness.sdk.interrupts, interruptsBeforeStaleAbort + 1);
  const busy = await fetch(`${harness.base}/api/sessions/${SESSION_ID}/messages`, authed({
    method: "POST", body: JSON.stringify({ text: "must wait for termination" }),
  }));
  assert.equal(busy.status, 409);
  assert.equal(harness.tracker.getStatus(SESSION_ID), "daemon-driving");
  harness.sdk.delayAbort = false;
  harness.sdk.finish();
  await sink.waitFor((frame) => frame.type === "run" && frame.state === "error" && frame.runId === runB);
  const duplicate = await abort(JSON.stringify({ runId: runB }));
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { runId: null, status: "idle", sessionStatus: "idle" });
  assert.equal(harness.sdk.interrupts, interruptsBeforeStaleAbort + 1);

  // 指定 runId 的幂等停止只报告该轮已结束，不能顺带解除终端占用
  harness.tracker.noteWrite(SESSION_ID, Date.now() + 5000);
  assert.equal(harness.tracker.getStatus(SESSION_ID), "terminal-driving");
  const ended = await abort(JSON.stringify({ runId: runB }));
  assert.equal(ended.status, 200);
  assert.deepEqual(await ended.json(), { runId: null, status: "idle", sessionStatus: "terminal-driving" });
  assert.equal(harness.tracker.getStatus(SESSION_ID), "terminal-driving");

  const released = await abort();
  assert.equal(released.status, 200);
  assert.deepEqual(await released.json(), { runId: null, status: "released" });
  const emptyObject = await abort("{}");
  assert.equal(emptyObject.status, 200);
  assert.deepEqual(await emptyObject.json(), { runId: null, status: "idle" });
});

test("POST sessions：显式 UUID、模型覆盖、JSONL 延迟出现后 resync、abort 幂等", async (t) => {
  const res = await fetch(`${harness.base}/api/sessions`, authed({
    method: "POST",
    body: JSON.stringify({ cwd: SESSION_CWD, text: "new mobile chat", model: PICKER_MODELS[24]?.model }),
  }));
  assert.equal(res.status, 202);
  const created = (await res.json()) as { sessionId: string; runId: string };
  assert.match(created.sessionId, /^[0-9a-f-]{36}$/i);
  assert.ok(created.runId.length > 0);

  const sdkOptions = harness.sdk.params?.options as Record<string, unknown> | undefined;
  assert.equal(sdkOptions?.cwd, SESSION_CWD);
  assert.equal(sdkOptions?.sessionId, created.sessionId);
  assert.equal(sdkOptions?.model, PICKER_MODELS[24]?.model);
  assert.equal(Object.hasOwn(sdkOptions ?? {}, "resume"), false);

  const sink = new FrameSink(harness.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  sink.send({ type: "subscribe", sessionId: created.sessionId });
  const initialState = await sink.waitFor((frame) => frame.type === "session-state");
  assert.equal(initialState.activeRunId, created.runId);
  assert.equal(initialState.status, "daemon-driving");
  await delay(30);
  await writeFile(join(harness.projectsDir, "-tmp-claude-remote-it", `${created.sessionId}.jsonl`), jsonlLine({
    type: "user",
    uuid: "new-u1",
    parentUuid: null,
    cwd: SESSION_CWD,
    sessionId: created.sessionId,
    message: { role: "user", content: "new mobile chat" },
  }));
  await sink.waitFor((frame) => frame.type === "resync" && frame.sessionId === created.sessionId);

  const stopped = await fetch(`${harness.base}/api/sessions/${created.sessionId}/abort`, authed({ method: "POST" }));
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { runId: created.runId, status: "aborted" });

  for (let attempt = 0; attempt < 50 && harness.tracker.getStatus(created.sessionId) !== "idle"; attempt += 1) {
    await delay(10);
  }
  const duplicate = await fetch(`${harness.base}/api/sessions/${created.sessionId}/abort`, authed({ method: "POST" }));
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { runId: null, status: "idle" });
});

test("POST sessions：未选择模型时省略 SDK model 参数", async (t) => {
  const sink = new FrameSink(harness.wsUrl());
  t.after(() => sink.close());
  await sink.open();

  const res = await fetch(`${harness.base}/api/sessions`, authed({
    method: "POST", body: JSON.stringify({ cwd: SESSION_CWD, text: "follow Mac default" }),
  }));
  assert.equal(res.status, 202);
  const { sessionId, runId } = (await res.json()) as { sessionId: string; runId: string };
  const sdkOptions = harness.sdk.params?.options as Record<string, unknown> | undefined;
  assert.equal(sdkOptions?.sessionId, sessionId);
  assert.equal(Object.hasOwn(sdkOptions ?? {}, "model"), false);

  sink.send({ type: "subscribe", sessionId });
  await delay(30);
  harness.sdk.finish();
  await sink.waitFor((frame) => frame.type === "run" && frame.state === "done" && frame.runId === runId);
});

test("审批闭环：approval 帧广播 → HTTP 决议 200 → resolved 帧；重复决议 409；未知 404", async (t) => {
  const sink = new FrameSink(harness.wsUrl());
  t.after(() => sink.close());
  await sink.open(); // 不 subscribe：审批帧是广播语义

  const decisionPromise = harness.bridge.request({
    requestId: "req-1", sessionKey: SESSION_ID, userId: "web", kind: "approval",
    toolName: "Bash", input: { command: "ls" }, prompt: "Run Bash?",
  }, new AbortController().signal);

  const card = await sink.waitFor((frame) => frame.type === "approval");
  const interaction = card.interaction as Record<string, unknown>;
  assert.equal(interaction.toolName, "Bash");
  assert.equal(interaction.sessionId, SESSION_ID);
  assert.ok(harness.notifications.some((n) => n.title === "Claude 待审批" && n.body.includes("Bash")));

  const id = interaction.interactionId as string;
  const allow = await fetch(`${harness.base}/api/interactions/${id}/decision`, authed({
    method: "POST", body: JSON.stringify({ type: "allow_once" }),
  }));
  assert.equal(allow.status, 200);
  assert.deepEqual(await allow.json(), { status: "allowed" });
  assert.deepEqual(await decisionPromise, { type: "allow_once" });
  await sink.waitFor((frame) => frame.type === "approval.resolved" && frame.interactionId === id && frame.status === "allowed");

  const dup = await fetch(`${harness.base}/api/interactions/${id}/decision`, authed({
    method: "POST", body: JSON.stringify({ type: "deny" }),
  }));
  assert.equal(dup.status, 409);
  assert.deepEqual(await dup.json(), { error: "already_resolved" });

  const missing = await fetch(`${harness.base}/api/interactions/nope/decision`, authed({
    method: "POST", body: JSON.stringify({ type: "allow_once" }),
  }));
  assert.equal(missing.status, 404);

  const invalid = await fetch(`${harness.base}/api/interactions/${id}/decision`, authed({
    method: "POST", body: JSON.stringify({ type: "wat" }),
  }));
  assert.equal(invalid.status, 400);
});

test("plan approval exposes native suggestions over WS and HTTP, and applies only selected IDs", async (t) => {
  const sink = new FrameSink(harness.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  const canUseTool = createPermissionAdapter(harness.bridge, { sessionKey: SESSION_ID, userId: "web" });
  const input = { plan: "# Plan\n\nRun the project tests.\n", allowedPrompts: [{ tool: "Bash", prompt: "run tests" }] };
  const mode = { type: "setMode", destination: "session", mode: "acceptEdits" } as const;
  const rule = { type: "addRules", destination: "localSettings", behavior: "allow", rules: [{ toolName: "Read" }] } as const;
  const localRule = { ...rule, rules: [...rule.rules] };
  const pending = canUseTool("ExitPlanMode", input, {
    signal: new AbortController().signal, requestId: "plan", toolUseID: "plan-tool", agentID: "plan-agent",
    title: "Approve plan?", decisionReason: "Ready to implement", blockedPath: "/tmp/example",
    suggestions: [mode, localRule],
  });
  const frame = await sink.waitFor((frame) => frame.type === "approval");
  const card = frame.interaction as ApprovalCard;
  assert.deepEqual(card.plan, { text: input.plan, allowedPrompts: input.allowedPrompts });
  assert.deepEqual(card.input, input);
  assert.equal(card.prompt, "Approve plan?");
  assert.equal(card.toolUseId, "plan-tool");
  assert.equal(card.agentId, "plan-agent");
  assert.equal(card.decisionReason, "Ready to implement");
  assert.equal(card.blockedPath, "/tmp/example");
  assert.deepEqual(card.suggestions, [
    { id: "plan:0", destination: "session", type: "setMode", description: "Set permission mode to acceptEdits" },
    { id: "plan:1", destination: "localSettings", type: "addRules", description: "Add allow rules: Read" },
  ]);
  const url = `${harness.base}/api/interactions/${card.interactionId}/decision`;
  const decide = (body: unknown) => fetch(url, authed({ method: "POST", body: JSON.stringify(body) }));
  for (const body of [
    { decision: "allow_once", applySuggestionIds: "plan:0" },
    { decision: "allow_once", applySuggestionIds: null },
    { decision: "allow_once", applySuggestionIds: [0] },
    { decision: "allow_once", applySuggestionIds: [localRule] },
    { decision: "allow_once", applySuggestionIds: ["plan:0", "plan:0"] },
    { decision: "allow_once", applySuggestionIds: ["plan:0", "plan:2"] },
    { decision: "allow_once", applySuggestionIds: ["another-request:0"] },
    { decision: "allow_once", applySuggestionIds: ["plan:0"], updatedPermissions: [localRule] },
    { decision: "deny", applySuggestionIds: ["plan:0"] },
    { decision: "allow_once", type: "deny" },
  ]) {
    const response = await decide(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal((await response.json() as { error: string }).error, "invalid");
    const listed = await fetch(`${harness.base}/api/interactions/pending`, authed());
    assert.deepEqual(await listed.json(), { interactions: [card] });
  }
  assert.equal(sink.frames.some((frame) => frame.type === "approval.resolved"), false);
  const chosen = await decide({ decision: "allow_once", applySuggestionIds: ["plan:1"] });
  assert.equal(chosen.status, 200);
  assert.deepEqual(await chosen.json(), { status: "allowed" });
  assert.deepEqual(await pending, { behavior: "allow", updatedInput: input, updatedPermissions: [localRule] });
  await sink.waitFor((frame) => frame.type === "approval.resolved" && frame.interactionId === card.interactionId);
  assert.equal((await decide({ decision: "allow_once", applySuggestionIds: ["plan:0"] })).status, 409);
});

test("ordinary approvals and legacy deny and answer decisions keep their SDK behavior", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const canUseTool = createPermissionAdapter(h.bridge, { sessionKey: SESSION_ID, userId: "web" });
  const decide = async (body: unknown) => {
    const card = h.bridge.pending()[0];
    assert.ok(card);
    const res = await fetch(`${h.base}/api/interactions/${card.interactionId}/decision`,
      authed({ method: "POST", body: JSON.stringify(body) }));
    assert.equal(res.status, 200);
    return res.json();
  };
  const sdkOptions = { signal: new AbortController().signal, requestId: "plain", toolUseID: "tool" };
  const update = { type: "addRules", destination: "userSettings", behavior: "allow", rules: [{ toolName: "Read" }] } as const;
  for (const [index, body] of [{ decision: "allow_once" }, { type: "allow_once", applySuggestionIds: [] }].entries()) {
    const pending = canUseTool("Read", {}, {
      ...sdkOptions, requestId: `plain-${index}`, suggestions: [{ ...update, rules: [...update.rules] }],
    });
    assert.deepEqual(await decide(body), { status: "allowed" });
    assert.deepEqual(await pending, { behavior: "allow", updatedInput: {} });
  }
  const denied = canUseTool("Read", {}, sdkOptions);
  assert.deepEqual(await decide({ decision: "deny", message: "Review first" }), { status: "denied" });
  assert.deepEqual(await denied, { behavior: "deny", message: "Review first" });
  const input = { questions: [{ question: "Continue?", header: "Confirm", multiSelect: false,
    options: [{ label: "Yes", description: "Continue" }, { label: "No", description: "Stop" }] }] };
  const answered = canUseTool("AskUserQuestion", input, sdkOptions);
  const answers = { "Continue?": "Yes" };
  assert.deepEqual(await decide({ decision: "answer", answers }), { status: "answered" });
  assert.deepEqual(await answered, { behavior: "allow", updatedInput: { ...input, answers } });
});

test("losing the last WebSocket denies a pending native suggestion", { timeout: 5_000 }, async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const sink = new FrameSink(h.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  const canUseTool = createPermissionAdapter(h.bridge, { sessionKey: SESSION_ID, userId: "web" });
  const pending = canUseTool("ExitPlanMode", { plan: "# Plan" }, {
    signal: new AbortController().signal, requestId: "disconnect", toolUseID: "tool",
    suggestions: [{ type: "setMode", destination: "session", mode: "acceptEdits" }],
  });
  const frame = await sink.waitFor((frame) => frame.type === "approval");
  const card = frame.interaction as ApprovalCard;
  sink.close();
  assert.equal((await pending)?.behavior, "deny");
  assert.deepEqual(h.bridge.pending(), []);
  const late = await fetch(`${h.base}/api/interactions/${card.interactionId}/decision`, authed({
    method: "POST", body: JSON.stringify({ decision: "allow_once", applySuggestionIds: ["disconnect:0"] }),
  }));
  assert.equal(late.status, 409);
});

test("disconnect during the decision body denies the pending approval", { timeout: 5_000 }, async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const canUseTool = createPermissionAdapter(h.bridge, { sessionKey: SESSION_ID, userId: "web" });
  const pending = canUseTool("Read", {}, {
    signal: new AbortController().signal, requestId: "http-disconnect", toolUseID: "tool",
    suggestions: [{ type: "setMode", destination: "session", mode: "acceptEdits" }],
  });
  const card = h.bridge.pending()[0];
  assert.ok(card);
  const url = `${h.base}/api/interactions/${card.interactionId}/decision`;
  const body = JSON.stringify({ decision: "allow_once", applySuggestionIds: ["http-disconnect:0"] });
  const interrupted = request(url, { method: "POST", headers: {
    Authorization: `Bearer ${TOKEN}`, Expect: "100-continue", "Content-Length": Buffer.byteLength(body),
  } });
  t.after(() => { interrupted.destroy(); });
  interrupted.on("error", () => {});
  const continued = once(interrupted, "continue");
  interrupted.flushHeaders();
  await continued;
  interrupted.write(body.slice(0, -1));
  interrupted.destroy();
  assert.equal((await pending)?.behavior, "deny");
  const late = await fetch(url, authed({ method: "POST", body }));
  assert.equal(late.status, 409);
});

test("GET /api/sessions/search：默认只搜标题/路径；full=1 搜全文并给片段；空 q 400", async () => {
  const empty = await fetch(`${harness.base}/api/sessions/search?q=`, authed());
  assert.equal(empty.status, 400);

  const byTitle = await fetch(`${harness.base}/api/sessions/search?q=HELLO`, authed());
  assert.equal(byTitle.status, 200);
  const titleBody = (await byTitle.json()) as { results: Array<Record<string, unknown>>; truncated: boolean };
  assert.equal(titleBody.results.length, 1);
  assert.equal(titleBody.results[0]?.sessionId, SESSION_ID);
  assert.deepEqual((titleBody.results[0]?.match as Record<string, unknown>).field, "title");

  const byCwd = (await (await fetch(`${harness.base}/api/sessions/search?q=claude-remote-it`, authed())).json()) as {
    results: Array<{ match: { field: string } }>;
  };
  assert.equal(byCwd.results[0]?.match.field, "cwd");

  // "human" 只出现在 assistant 回复正文：默认搜不到，full=1 搜到
  const metaOnly = (await (await fetch(`${harness.base}/api/sessions/search?q=nonexistent-zzz`, authed())).json()) as {
    results: unknown[];
  };
  assert.equal(metaOnly.results.length, 0);

  // 再追加一条，保证命中行不是 lastPreview（否则默认档也会从预览命中）
  await appendFile(harness.sessionFile,
    assistantLine("a-search", "a1", "这里提到 git filter-repo 重写历史") + assistantLine("a-search-2", "a-search", "收尾"));
  const noFull = (await (await fetch(`${harness.base}/api/sessions/search?q=filter-repo`, authed())).json()) as {
    results: unknown[];
  };
  assert.equal(noFull.results.length, 0);
  const full = (await (await fetch(`${harness.base}/api/sessions/search?q=FILTER-REPO&full=1`, authed())).json()) as {
    results: Array<{ sessionId: string; status: string; match: { field: string; snippet: string; seq: number } }>;
  };
  assert.equal(full.results.length, 1);
  assert.equal(full.results[0]?.match.field, "content");
  assert.match(full.results[0]?.match.snippet ?? "", /filter-repo/);
  assert.equal(typeof full.results[0]?.match.seq, "number");
  assert.equal(full.results[0]?.status, "idle");

  const unauthorized = await fetch(`${harness.base}/api/sessions/search?q=hello`);
  assert.equal(unauthorized.status, 401);
});

test("GET /api/interactions/pending：后连上的客户端能补到待决审批，决议后消失", async () => {
  const before = (await (await fetch(`${harness.base}/api/interactions/pending`, authed())).json()) as {
    interactions: unknown[];
  };
  assert.equal(before.interactions.length, 0);

  const decision = harness.bridge.request({
    requestId: "req-pending", sessionKey: SESSION_ID, userId: "web", kind: "approval",
    toolName: "Bash", input: { command: "rm -rf build" }, prompt: "Run Bash?",
  }, new AbortController().signal);

  let listed: Array<{ interactionId: string; toolName: string; sessionId: string }> = [];
  for (let i = 0; i < 50 && listed.length === 0; i += 1) {
    listed = ((await (await fetch(`${harness.base}/api/interactions/pending`, authed())).json()) as {
      interactions: typeof listed;
    }).interactions;
    if (listed.length === 0) await delay(20);
  }
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.toolName, "Bash");
  assert.equal(listed[0]?.sessionId, SESSION_ID);

  const id = listed[0]?.interactionId ?? "";
  const deny = await fetch(`${harness.base}/api/interactions/${id}/decision`, authed({
    method: "POST", body: JSON.stringify({ type: "deny", message: "no" }),
  }));
  assert.equal(deny.status, 200);
  assert.equal((await decision).type, "deny");

  const after = (await (await fetch(`${harness.base}/api/interactions/pending`, authed())).json()) as {
    interactions: unknown[];
  };
  assert.equal(after.interactions.length, 0);
});

test("WS 重连：运行中先发身份再发草稿，断线期间完成/中止后快照为空闲", async (t) => {
  const local = await startHarness();
  t.after(() => local.dispose());
  const observer = new FrameSink(local.wsUrl());
  t.after(() => observer.close());
  await observer.open();
  observer.send({ type: "subscribe", sessionId: SESSION_ID });
  await observer.waitFor((f) => f.type === "session-state");

  for (const abort of [false, true]) {
    const res = await fetch(`${local.base}/api/sessions/${SESSION_ID}/messages`, authed({
      method: "POST", body: JSON.stringify({ text: "reconnect", permissionMode: "plan" }),
    }));
    assert.equal(res.status, 202);
    const { runId } = await res.json() as { runId: string };
    const started = await observer.waitFor((f) => f.type === "run" && f.runId === runId && f.state === "started");
    assert.equal(started.permissionMode, "plan");
    await observer.waitFor((f) => f.type === "stream" && f.done === true);
    const active = new FrameSink(local.wsUrl());
    t.after(() => active.close());
    await active.open();
    active.send({ type: "subscribe", sessionId: SESSION_ID });
    await active.waitFor((f) => f.type === "stream");
    assert.deepEqual(active.frames[0], { type: "session-state", sessionId: SESSION_ID, status: "daemon-driving", activeRunId: runId, requestedPermissionMode: "plan", tasks: [] });
    assert.equal(active.frames.some((f) => f.type === "run" && f.state === "started"), false);
    active.close();
    if (abort) await fetch(`${local.base}/api/sessions/${SESSION_ID}/abort`, authed({ method: "POST", body: JSON.stringify({ runId }) }));
    else local.sdk.finish();
    await observer.waitFor((f) => f.type === "run" && f.runId === runId && f.state === (abort ? "error" : "done"));
    const reconnected = new FrameSink(local.wsUrl());
    t.after(() => reconnected.close());
    await reconnected.open();
    reconnected.send({ type: "subscribe", sessionId: SESSION_ID });
    assert.deepEqual(await reconnected.waitFor((f) => f.type === "session-state"), {
      type: "session-state", sessionId: SESSION_ID, status: "idle", activeRunId: null, tasks: [],
    });
    assert.equal(reconnected.frames.some((f) => f.type === "stream"), false);
    reconnected.close();
  }
});

test("effort levels enforce known cwd and session context without starting a turn", async () => {
  const h = await startHarness();
  try {
    assert.equal((await fetch(`${h.base}/api/effort-levels`)).status, 401);
    assert.equal((await fetch(`${h.base}/api/effort-levels?cwd=/unknown`, authed())).status, 400);
    const res = await fetch(`${h.base}/api/effort-levels?sessionId=${SESSION_ID}`, authed());
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { levels: ["low", "high", "max"], verified: true });
    assert.equal(h.sdk.params, undefined);
  } finally { await h.dispose(); }
});

test("new and resumed turns validate effort and forward the selected value to SDK", async () => {
  for (const path of ["/api/sessions", `/api/sessions/${SESSION_ID}/messages`]) {
    const h = await startHarness();
    try {
      const send = (effort: unknown) => fetch(`${h.base}${path}`, authed({ method: "POST", body: JSON.stringify({ cwd: SESSION_CWD, text: "effort test", effort }) }));
      for (const bad of [null, "", "ultra", 1]) {
        const res = await send(bad);
        assert.equal(res.status, 400);
        assert.equal((await res.json() as { error: string }).error, "invalid_effort");
      }
      assert.equal(h.sdk.params, undefined);
      const accepted = await send("max");
      assert.equal(accepted.status, 202);
      assert.equal((h.sdk.params as QueryParams | undefined)?.options?.effort, "max");
      h.sdk.finish();
    } finally { await h.dispose(); }
  }
});

test("new and resumed turns validate subagentModel and pass it to the SDK environment", async (t) => {
  const inherited = process.env.CLAUDE_CODE_SUBAGENT_MODEL;
  const clientMessageId = "abcdefab-1234-4567-8abc-123456789012";
  for (const [path, selected] of [
    ["/api/sessions", "haiku"],
    [`/api/sessions/${SESSION_ID}/messages`, "provider-24/shared-model"],
  ] as const) {
    const h = await startHarness();
    t.after(() => h.dispose());
    const send = (subagentModel: unknown) => fetch(`${h.base}${path}`, authed({
      method: "POST", body: JSON.stringify({
        cwd: SESSION_CWD, text: "model override test", subagentModel, model: "sonnet",
        permissionMode: "acceptEdits", effort: "high", clientMessageId,
      }),
    }));
    for (const bad of [null, 1, {}, ["haiku"], " ", " haiku", "haiku\n", "hai ku", "haiku\u0000", "haiku\u007f", "a".repeat(201), "unknown-model"]) {
      const response = await send(bad);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "invalid_subagent_model" });
    }
    assert.equal(h.sdk.calls ?? 0, 0);
    const accepted = await send(selected);
    assert.equal(accepted.status, 202);
    const { runId } = await accepted.json() as { runId: string };
    assert.equal(h.sdk.params?.options?.env?.CLAUDE_CODE_SUBAGENT_MODEL, selected);
    assert.equal(h.sdk.params?.options?.model, "sonnet");
    assert.equal(h.sdk.params?.options?.permissionMode, "acceptEdits");
    assert.equal(h.sdk.params?.options?.effort, "high");
    assert.equal(process.env.CLAUDE_CODE_SUBAGENT_MODEL, inherited);

    const retry = await send("opus");
    assert.equal(retry.status, 202);
    assert.equal((await retry.json() as { runId: string }).runId, runId);
    assert.equal(h.sdk.calls, 1);
    assert.equal(h.sdk.params?.options?.env?.CLAUDE_CODE_SUBAGENT_MODEL, selected);
    h.sdk.finish();
  }
});

test("an empty subagentModel follows the inherited SDK environment on both message routes", async (t) => {
  const inherited = process.env.CLAUDE_CODE_SUBAGENT_MODEL;
  const h = await startHarness();
  t.after(() => h.dispose());
  for (const path of ["/api/sessions", `/api/sessions/${SESSION_ID}/messages`]) {
    const response = await fetch(`${h.base}${path}`, authed({
      method: "POST", body: JSON.stringify({ cwd: SESSION_CWD, text: "default subagent model", subagentModel: "" }),
    }));
    assert.equal(response.status, 202);
    assert.equal(h.sdk.params?.options?.env?.CLAUDE_CODE_SUBAGENT_MODEL, inherited);
    h.sdk.finish();
  }
});

test("clientMessageId：新建与续聊的并发、完成后重试均只启动一次，UUID 进入 SDK 输入", async () => {
  for (const path of ["/api/sessions", `/api/sessions/${SESSION_ID}/messages`]) {
    const h = await startHarness();
    try {
      const id = "abcdefab-1234-4567-8abc-123456789012";
      const send = (clientMessageId: unknown) => fetch(`${h.base}${path}`, authed({
        method: "POST", body: JSON.stringify({ cwd: SESSION_CWD, text: "same text", clientMessageId }),
      }));
      for (const bad of [null, "", "not-a-uuid", 42, {}]) {
        const response = await send(bad);
        assert.equal(response.status, 400);
        assert.equal((await response.json() as { error: string }).error, "invalid_client_message_id");
      }
      assert.equal(h.sdk.calls ?? 0, 0);
      const responses = await Promise.all([send(id), send(id.toUpperCase())]);
      assert.deepEqual(responses.map((r) => r.status), [202, 202]);
      const results = await Promise.all(responses.map((r) => r.json())) as Array<{ runId: string; sessionId?: string; clientMessageId: string }>;
      assert.equal(results[0]?.runId, results[1]?.runId);
      assert.equal(results[0]?.clientMessageId, id);
      assert.equal(h.sdk.calls, 1);
      const prompt = h.sdk.params?.prompt;
      assert.ok(prompt && typeof prompt !== "string");
      const input = await prompt[Symbol.asyncIterator]().next();
      assert.equal(input.value.uuid, id);
      assert.equal(input.value.message.content, "same text");
      h.sdk.finish();
      await delay(30);
      const retry = await send(id);
      assert.equal(retry.status, 202);
      assert.equal((await retry.json() as { runId: string }).runId, results[0]?.runId);
      assert.equal(h.sdk.calls, 1);
      const next = await send("bbbbbbbb-1234-4567-8abc-123456789012");
      assert.equal(next.status, 202);
      assert.equal(h.sdk.calls, 2);
      h.sdk.finish();
    } finally { await h.dispose(); }
  }
});

test("GET session file：鉴权、真实路径类型、大小限制及缺失文件", async () => {
  const h = await startHarness();
  try {
    const dir = join(h.projectsDir, "images");
    await mkdir(dir);
    const png = join(dir, "chart.png");
    const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    await writeFile(png, bytes);
    const request = (path: string, auth = true, method = "GET", id = SESSION_ID) => fetch(
      `${h.base}/api/sessions/${id}/file?path=${encodeURIComponent(path)}`,
      { method, headers: auth ? { Authorization: `Bearer ${TOKEN}` } : {} },
    );
    assert.equal((await request(png, false)).status, 401);
    const ok = await request(png);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "image/png");
    assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), bytes);
    assert.equal((await request(`file://${png}`)).status, 200);
    const session = await readFile(h.sessionFile, "utf8");
    await writeFile(h.sessionFile, session.replaceAll(SESSION_CWD, dir));
    assert.equal((await request("./chart.png")).status, 200);
    const text = join(dir, "secret.txt");
    await writeFile(text, "private fixture");
    assert.equal((await request(text)).status, 415);
    const disguised = join(dir, "disguised.png");
    await symlink(text, disguised);
    assert.equal((await request(disguised)).status, 415);
    const allowed = join(dir, "alias.jpg");
    await symlink(png, allowed);
    const alias = await request(allowed);
    assert.equal(alias.status, 200);
    assert.equal(alias.headers.get("content-type"), "image/png");
    const svg = join(dir, "vector.svg");
    await writeFile(svg, "<svg/>");
    assert.equal((await request(svg)).status, 415);
    assert.equal((await request(join(dir, "absent.png"))).status, 404);
    assert.equal((await request("")).status, 400);
    assert.equal((await request("file://example.com/image.png")).status, 400);
    assert.equal((await request(png, true, "POST")).status, 404);
    assert.equal((await request(png, true, "GET", "00000000-0000-4000-8000-000000000000")).status, 404);
    const large = join(dir, "large.png");
    await writeFile(large, "");
    await truncate(large, 25 * 1024 * 1024 + 1);
    assert.equal((await request(large)).status, 413);
    assert.equal((await request(png)).status, 200, "拒绝请求后服务仍可读取图片");
  } finally {
    await h.dispose();
  }
});

test("auto passes new/resumed HTTP validation while dontAsk and invalid modes remain rejected", async (t) => {
  for (const path of ["/api/sessions", `/api/sessions/${SESSION_ID}/messages`]) {
    const h = await startHarness();
    t.after(() => h.dispose());
    const send = (permissionMode: unknown) => fetch(`${h.base}${path}`, authed({ method: "POST", body: JSON.stringify({ cwd: SESSION_CWD, text: "auto test", permissionMode }) }));
    for (const bad of [null, "dontAsk", "bad", 3]) {
      const res = await send(bad);
      assert.equal(res.status, 400);
      assert.equal((await res.json() as { error: string }).error, "invalid_permission_mode");
    }
    const accepted = await send("auto");
    assert.equal(accepted.status, 202);
    assert.equal(h.sdk.params?.options?.permissionMode, "auto");
    assert.equal((await (await fetch(`${h.base}/api/interactions/pending`, authed())).json() as { interactions: unknown[] }).interactions.length, 0);
    h.sdk.finish();
  }
});

test("auto downgrade and structured denial recover after snapshot without creating approval", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  h.sdk.systemMessages = [
    { subtype: "init", permissionMode: "auto", uuid: "init" },
    { subtype: "status", permissionMode: "default", uuid: "status" },
    { subtype: "permission_denied", uuid: "deny", tool_use_id: "tu", tool_name: "Bash", agent_id: "child", decision_reason_type: "classifier", decision_reason: "Needs authorization", message: "Denied" },
    { subtype: "permission_denied", uuid: "deny", tool_use_id: "tu", tool_name: "Bash", message: "Denied" },
    { subtype: "informational", uuid: "notice", content: "Review may incur usage", level: "warning" },
  ];
  const observer = new FrameSink(h.wsUrl());
  t.after(() => observer.close());
  await observer.open();
  observer.send({ type: "subscribe", sessionId: SESSION_ID });
  await observer.waitFor((f) => f.type === "session-state");
  const res = await fetch(`${h.base}/api/sessions/${SESSION_ID}/messages`, authed({ method: "POST", body: JSON.stringify({ text: "test", permissionMode: "auto" }) }));
  assert.equal(res.status, 202);
  const { runId } = await res.json() as { runId: string };
  assert.deepEqual(await observer.waitFor((f) => f.type === "permission-mode" && f.effectiveMode === "default"), { type: "permission-mode", sessionId: SESSION_ID, runId, requestedMode: "auto", effectiveMode: "default", source: "sdk" });
  await observer.waitFor((f) => f.type === "agent-notice");
  assert.equal(observer.frames.filter((f) => f.type === "permission-denied").length, 1);
  const recovered = new FrameSink(h.wsUrl());
  t.after(() => recovered.close());
  await recovered.open();
  recovered.send({ type: "subscribe", sessionId: SESSION_ID });
  const denial = await recovered.waitFor((f) => f.type === "permission-denied");
  assert.deepEqual(recovered.frames[0], { type: "session-state", sessionId: SESSION_ID, status: "daemon-driving", activeRunId: runId, requestedPermissionMode: "auto", effectivePermissionMode: "default", tasks: [] });
  assert.equal(denial.agentId, "child");
  assert.equal(denial.decisionReason, "Needs authorization");
  assert.equal(denial.runId, runId);
  assert.equal(observer.frames.some((f) => f.type === "approval"), false);
  h.sdk.finish();
  await observer.waitFor((f) => f.type === "run" && f.state === "done");
  const idle = new FrameSink(h.wsUrl());
  t.after(() => idle.close());
  await idle.open();
  idle.send({ type: "subscribe", sessionId: SESSION_ID });
  assert.deepEqual(await idle.waitFor((f) => f.type === "session-state"), { type: "session-state", sessionId: SESSION_ID, status: "idle", activeRunId: null, tasks: [] });
  assert.equal(idle.frames.some((f) => f.type === "permission-denied" || f.type === "agent-notice"), false);
});

test("relay 热加载：管理 Socket 返回 200 并广播 channels", async (t) => {
  let calls = 0;
  const statuses: RelayStatus[] = [{ state: "connected", base: "https://relay.example.com/d/abc", since: 1 }];
  const h = await startHarness(async () => false, {}, async () => {
    calls += 1;
    return statuses;
  });
  t.after(() => h.dispose());

  const sink = new FrameSink(h.wsUrl());
  t.after(() => sink.close());
  await sink.open();

  const res = await h.admin("/api/relay/reload", "POST");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body.toString()), { relays: statuses });
  assert.equal(calls, 1);
  await sink.waitFor((frame) => frame.type === "channels");
});

test("relay 热加载：代理转发的请求 403；未接线时 404", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());

  const proxied = await h.admin("/api/relay/reload", "POST", { "x-forwarded-for": "203.0.113.7" });
  assert.equal(proxied.status, 403);
  assert.deepEqual(JSON.parse(proxied.body.toString()), { error: "admin_socket_only" });

  const missing = await h.admin("/api/relay/reload", "POST");
  assert.equal(missing.status, 404);
  assert.deepEqual(JSON.parse(missing.body.toString()), { error: "not_supported" });
});

test("relay 热加载：配置非法返回 400 并带上原因", async (t) => {
  const h = await startHarness(async () => false, {}, async () => {
    throw new Error("RELAY_SECRET must be at least 32 printable ASCII characters");
  });
  t.after(() => h.dispose());

  const res = await h.admin("/api/relay/reload", "POST");
  assert.equal(res.status, 400);
  assert.deepEqual(JSON.parse(res.body.toString()), { error: "invalid_relay_config", message: "RELAY_SECRET must be at least 32 printable ASCII characters" });
});

test("task stop HTTP validates identity and WS snapshots recover current and recent tasks", { timeout: 10000 }, async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const calls: string[] = [];
  h.sdk.stopTask = async (id) => { calls.push(id); };
  h.sdk.systemMessages = [
    { subtype: "background_tasks_changed", uuid: "level", tasks: [{ task_id: "agent-1", task_type: "local_agent", description: "Review" }] },
    { subtype: "task_started", uuid: "start", task_id: "agent-1", tool_use_id: "tool-1", description: "Review" },
    { subtype: "task_progress", uuid: "progress", task_id: "agent-1", description: "Review", usage: { total_tokens: 12, tool_uses: 2, duration_ms: 300 } },
  ];
  const post = (path: string, body?: unknown) => fetch(`${h.base}${path}`, authed({
    method: "POST", headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await post("/api/sessions", { cwd: homedir(), text: "Review" });
  assert.equal(response.status, 202);
  const { sessionId, runId } = await response.json() as { sessionId: string; runId: string };
  const base = `/api/sessions/${sessionId}`;
  const stop = `${base}/tasks/agent-1/stop`;
  const state = () => fetch(`${h.base}${base}/state`, authed());
  const unknownUuid = "b72bde81-d42e-4898-a0d2-61825097b708";
  const subscribe = async () => {
    const sink = new FrameSink(h.wsUrl());
    t.after(() => sink.close());
    await sink.open();
    sink.send({ type: "subscribe", sessionId });
    return sink;
  };

  const current = await subscribe();
  const before = await current.waitFor((frame) => frame.type === "session-state");
  assert.equal(before.activeRunId, runId);
  assert.equal(current.frames[0], before);
  assert.ok(Array.isArray(before.tasks) && before.tasks.some((task: unknown) =>
    typeof task === "object" && task !== null && "taskId" in task && task.taskId === "agent-1"));
  assert.equal((await fetch(`${h.base}${stop}`, { method: "POST" })).status, 401);

  for (const [path, body, code, error] of [
    [`/api/sessions/${unknownUuid}/tasks/agent-1/stop`, undefined, 404, "session_not_found"],
    [`/api/sessions/${sessionId}%2fescape/tasks/agent-1/stop`, undefined, 400, "invalid_session_id"],
    [`${base}/tasks/%2fescape/stop`, undefined, 400, "invalid_task_id"],
    [`${base}/tasks/agent-1%5c/stop`, undefined, 400, "invalid_task_id"],
    [`${base}/tasks/agent-1%0a/stop`, undefined, 400, "invalid_task_id"],
    [`${base}/tasks/%zz/stop`, undefined, 400, "invalid_task_id"],
    [`${base}/tasks//stop`, undefined, 400, "invalid_task_id"],
    [stop, { runId: null }, 400, "invalid_run_id"],
    [stop, { runId: `${runId}\n` }, 400, "invalid_run_id"],
    [stop, [], 400, "invalid_json"],
    [stop, { runId: unknownUuid }, 409, "run_mismatch"],
    [`${base}/tasks/unknown/stop`, { runId }, 404, "task_not_found"],
  ] as const) {
    const invalid = await post(path, body);
    assert.equal(invalid.status, code, path);
    assert.equal((await invalid.json() as { error: string }).error, error, path);
  }
  const rawTraversal = await new Promise<number | undefined>((resolve, reject) => {
    const target = new URL(h.base);
    const req = request({ hostname: target.hostname, port: target.port, method: "POST",
      path: `${base}/tasks/extra/%2e%2e/agent-1/stop`, headers: { Authorization: `Bearer ${TOKEN}` },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.once("error", reject);
    req.end();
  });
  assert.equal(rawTraversal, 400);
  assert.deepEqual(calls, []);

  const accepted = await post(stop, { runId });
  assert.equal(accepted.status, 202);
  const receipt = await accepted.json() as { eventId: string; status: string; stopRequested: boolean };
  assert.equal(receipt.stopRequested, true);
  assert.equal(receipt.status, "running");
  const frame = await current.waitFor((event) => event.type === "task" && event.eventId === receipt.eventId);
  assert.deepEqual(frame, { type: "task", ...receipt });
  const duplicate = await post(stop);
  assert.equal(duplicate.status, 202);
  assert.deepEqual(await duplicate.json(), receipt);
  assert.deepEqual(calls, ["agent-1"]);
  assert.equal(h.sdk.interrupts, 0);

  current.close();
  const reconnected = await subscribe();
  const snapshot = await reconnected.waitFor((event) => event.type === "session-state");
  assert.deepEqual(snapshot, await (await state()).json());
  assert.ok(Array.isArray(snapshot.tasks));
  assert.equal(snapshot.tasks.length, 1);
  assert.equal((snapshot.tasks[0] as { eventId: string }).eventId, receipt.eventId);

  h.sdk.finalSystemMessages = [{ subtype: "task_notification", uuid: "stopped", task_id: "agent-1", status: "stopped", summary: "Stopped" }];
  h.sdk.finish();
  const terminalTask = await reconnected.waitFor((event) => event.type === "task" && event.eventId === "stopped");
  assert.equal(terminalTask.status, "stopped");
  assert.equal(terminalTask.runId, runId);
  await reconnected.waitFor((event) => event.type === "run" && event.state === "done");
  const replay = await post(stop, { runId });
  assert.equal(replay.status, 200);
  assert.deepEqual({ type: "task", ...await replay.json() }, terminalTask);
  const inactive = await post(`${base}/tasks/unknown/stop`, { runId });
  assert.equal(inactive.status, 409);
  assert.equal((await inactive.json() as { error: string }).error, "no_active_run");
  const idle = await subscribe();
  const idleSnapshot = await idle.waitFor((event) => event.type === "session-state");
  assert.equal(idleSnapshot.activeRunId, null);
  assert.deepEqual(idleSnapshot, await (await state()).json());
  assert.ok(Array.isArray(idleSnapshot.tasks) && idleSnapshot.tasks.length === 1);

  const sessionFile = join(h.projectsDir, "-tmp-claude-remote-it", `${sessionId}.jsonl`);
  await writeFile(sessionFile, jsonlLine({ type: "user", uuid: "u1", sessionId, cwd: SESSION_CWD, message: { content: "Review", role: "user" } }));
  delete h.sdk.stopTask;
  const restarted = await post(`${base}/messages`, { text: "Review again" });
  assert.equal(restarted.status, 202);
  const next = await restarted.json() as { runId: string };
  await idle.waitFor((event) => event.type === "task" && event.runId === next.runId && event.taskId === "agent-1");
  const stale = await post(stop, { runId });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "run_mismatch", activeRunId: next.runId, status: "daemon-driving" });
  const unsupported = await post(stop, { runId: next.runId });
  assert.equal(unsupported.status, 503);
  assert.deepEqual(await unsupported.json(), { error: "task_stop_unavailable" });
  assert.deepEqual(calls, ["agent-1"]);
  h.sdk.finish();
  await idle.waitFor((event) => event.type === "run" && event.runId === next.runId && event.state === "done");
});

const CHECKPOINT_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const UNKNOWN_ID = "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb";

async function seedCheckpoint(h: Harness): Promise<string> {
  const jsonl = userLine(CHECKPOINT_ID, null, "Update notes") + assistantLine("a1", CHECKPOINT_ID, "Done") + jsonlLine({
    type: "file-history-snapshot", messageId: CHECKPOINT_ID, isSnapshotUpdate: false,
    snapshot: { messageId: CHECKPOINT_ID, trackedFileBackups: { "notes.txt": { backupFileName: "opaque@v1" } } },
  });
  await writeFile(h.sessionFile, jsonl);
  return jsonl;
}

function requestRewind(h: Harness, body: unknown, id = SESSION_ID): Promise<Response> {
  return fetch(`${h.base}/api/sessions/${id}/rewind`, authed({ method: "POST", body: JSON.stringify(body) }));
}

const NATIVE_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=", "base64");
const NATIVE_PDF = Buffer.from("%PDF-1.4\n% media test\n%%EOF\n");

test("原生附件发送：真实上传路径、图文和 PDF、纯媒体、并发去重及重试", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const session = `/api/sessions/${SESSION_ID}`;
  async function upload(route: string, name: string, bytes: Buffer): Promise<string> {
    const res = await fetch(`${h.base}${route}?filename=${name}`, authed({ method: "POST", body: new Uint8Array(bytes) }));
    assert.equal(res.status, 200);
    return (await res.json() as { path: string }).path;
  }
  const png = await upload("/api/upload", "chart.png", NATIVE_PNG);
  const pdf = await upload(`${session}/upload`, "notes.pdf", NATIVE_PDF);
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: NATIVE_PNG.toString("base64") } };
  const document = { type: "document", title: basename(pdf), source: { type: "base64", media_type: "application/pdf", data: NATIVE_PDF.toString("base64") } };
  const variants = [
    { route: "/api/sessions", paths: [png, pdf], text: "对照图片和文档", expected: [{ type: "text", text: "对照图片和文档" }, image, document] },
    { route: `${session}/messages`, paths: [pdf], text: undefined, expected: [document] },
  ];
  for (const [index, { route, paths, text, expected }] of variants.entries()) {
    const id = `1234567${index}-1234-4567-8abc-123456789012`;
    const send = () => fetch(`${h.base}${route}`, authed({
      method: "POST", body: JSON.stringify({ cwd: SESSION_CWD, text, attachments: paths, clientMessageId: id }),
    }));
    const results = await Promise.all([send(), send()].map(async (request) => {
      const response = await request;
      assert.equal(response.status, 202);
      return await response.json() as { runId: string; clientMessageId: string; replayed?: boolean };
    }));
    assert.equal(results[0]?.runId, results[1]?.runId);
    assert.equal(results[0]?.clientMessageId, id);
    assert.equal(results.filter((item) => item.replayed).length, 1);
    assert.equal(h.sdk.calls, index + 1);
    const prompt = h.sdk.params?.prompt;
    assert.ok(prompt && typeof prompt !== "string");
    const first = await prompt[Symbol.asyncIterator]().next();
    assert.equal(first.value.uuid, id);
    assert.deepEqual(first.value.message.content, expected);
    h.sdk.finish();
    // 复用回执不重读已经消失的附件。
    await rm(paths[0]!);
    const retry = await send();
    assert.equal(retry.status, 202);
    assert.equal((await retry.json() as { runId: string }).runId, results[0]?.runId);
    assert.equal(h.sdk.calls, index + 1);
  }
});

test("原生附件发送：拦截越界、敏感文件、符号链接、伪装格式和超限", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const folder = join(h.uploadsDir, "new");
  const outside = join(h.projectsDir, "chart.png");
  const safe = join(folder, "chart.png");
  const secret = join(folder, ".env.png");
  const large = join(folder, "large.pdf");
  const link = join(folder, "link.png");
  const outsideLink = join(folder, "outside.png");
  const secretLink = join(folder, "secret.png");
  const dirLink = join(folder, "external");
  const svg = join(folder, "chart.svg");
  const disguised = join(folder, "disguised.png");
  const unknown = join(folder, "sample.bin");
  const limit = 25 * 1024 * 1024;
  await mkdir(folder, { recursive: true });
  await Promise.all([
    writeFile(outside, NATIVE_PNG), writeFile(safe, NATIVE_PNG), writeFile(secret, NATIVE_PNG),
    writeFile(large, NATIVE_PDF), writeFile(svg, "<svg/>"), writeFile(disguised, "<svg/>"), writeFile(unknown, NATIVE_PNG),
    symlink(safe, link), symlink(outside, outsideLink), symlink(secret, secretLink), symlink(h.projectsDir, dirLink),
  ]);
  await truncate(large, limit + 1);
  const cases = [
    [null, 400, "invalid_attachments"], [[123], 400, "invalid_attachments"], [Array(17).fill(safe), 400, "invalid_attachments"],
    [["chart.png"], 400, "invalid_path"], [[`${folder}/../new/chart.png`], 400, "invalid_path"],
    [[outside], 404, "file_not_found"], [[link], 404, "file_not_found"], [[outsideLink], 404, "file_not_found"],
    [[join(dirLink, "chart.png")], 404, "file_not_found"], [[secret], 403, "sensitive_file"], [[secretLink], 403, "sensitive_file"],
    [[svg], 415, "unsupported_media_type"], [[disguised], 415, "unsupported_media_type"], [[unknown], 415, "unsupported_media_type"],
    [[large], 413, "payload_too_large"],
  ] as const;
  for (const route of ["/api/sessions", `/api/sessions/${SESSION_ID}/messages`]) {
    const send = (attachments: unknown, text: unknown = "with file") => fetch(`${h.base}${route}`, authed({
      method: "POST", body: JSON.stringify({ cwd: SESSION_CWD, text, attachments }),
    }));
    for (const [attachments, status, error] of cases) {
      const res = await send(attachments);
      assert.equal(res.status, status, error);
      assert.deepEqual(await res.json(), { error });
    }
    const invalid = await send([], "    ");
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: "invalid_text" });
  }
  await truncate(large, limit - NATIVE_PNG.length + 1);
  const aggregate = await fetch(`${h.base}/api/sessions`, authed({
    method: "POST", body: JSON.stringify({ cwd: SESSION_CWD, attachments: [safe, large] }),
  }));
  assert.equal(aggregate.status, 413);
  assert.deepEqual(await aggregate.json(), { error: "payload_too_large" });
  assert.equal(h.sdk.calls ?? 0, 0);
});

test("checkpoints and rewind preview/execute a file restore with the transcript unchanged", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const list = () => fetch(`${h.base}/api/sessions/${SESSION_ID}/checkpoints`, authed());
  assert.deepEqual(await (await list()).json(), { checkpoints: [] });
  const transcript = await seedCheckpoint(h);
  const file = join(h.projectsDir, "..", "notes.txt");
  await writeFile(file, "changed\n");
  const checks = await list();
  assert.equal(checks.status, 200);
  assert.deepEqual(await checks.json(), { checkpoints: [{
    userMessageId: CHECKPOINT_ID, timestamp: "2026-07-18T10:00:00.000Z", preview: "Update notes", trackedFiles: ["notes.txt"],
  }] });

  const sink = new FrameSink(h.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  sink.send({ type: "subscribe", sessionId: SESSION_ID });
  await sink.waitFor((frame) => frame.type === "session-state");

  h.sdk.cliVersion = "2.1.330 (Claude Code)";
  const calls: Array<boolean | undefined> = [];
  h.sdk.rewindFiles = async (id, options) => {
    assert.equal(id, CHECKPOINT_ID);
    calls.push(options?.dryRun);
    if (options?.dryRun === true) return { canRewind: true, filesChanged: [file], insertions: 1, deletions: 1 };
    await writeFile(file, "original\n");
    return { canRewind: true, skippedLinks: 0 };
  };
  for (const body of [{ userMessageId: CHECKPOINT_ID.toUpperCase() }, { userMessageId: CHECKPOINT_ID, dryRun: true }]) {
    const preview = await requestRewind(h, body);
    assert.equal(preview.status, 200);
    assert.deepEqual(await preview.json(), { canRewind: true, filesChanged: [file], insertions: 1, deletions: 1 });
    assert.equal(await readFile(file, "utf8"), "changed\n");
    assert.equal(sink.frames.some((frame) => frame.type === "workspace-invalidated"), false);
  }
  const execution = await requestRewind(h, { userMessageId: CHECKPOINT_ID, dryRun: false });
  assert.equal(execution.status, 200);
  assert.deepEqual(await execution.json(), { canRewind: true, skippedLinks: 0 });
  assert.deepEqual(calls, [true, true, true, false]);
  assert.equal(await readFile(file, "utf8"), "original\n");
  assert.equal(await readFile(h.sessionFile, "utf8"), transcript);
  assert.equal(h.sdk.params?.options?.persistSession, false);
  assert.equal(h.sdk.params?.options?.resume, await resolveSessionFile(h.projectsDir, SESSION_ID));
  assert.equal(h.tracker.getStatus(SESSION_ID), "idle");
  assert.deepEqual(await sink.waitFor((frame) => frame.type === "workspace-invalidated"), {
    type: "workspace-invalidated", sessionId: SESSION_ID,
  });
});

test("checkpoint endpoints reject invalid input, unknown sessions, and unavailable checkpoints", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  await seedCheckpoint(h);
  const list = (id: string, auth = true) => fetch(`${h.base}/api/sessions/${id}/checkpoints`, auth ? authed() : {});
  assert.equal((await list(SESSION_ID, false)).status, 401);
  for (const [response, status, body] of [
    [await list("..%2Fbad"), 400, { error: "invalid_session_id" }],
    [await list(UNKNOWN_ID), 404, { error: "session_not_found" }],
    [await requestRewind(h, { userMessageId: CHECKPOINT_ID }, "invalid"), 400, { error: "invalid_session_id" }],
    [await requestRewind(h, { userMessageId: CHECKPOINT_ID }, UNKNOWN_ID), 404, { error: "session_not_found" }],
    [await requestRewind(h, {}), 400, { error: "invalid_user_message_id" }],
    [await requestRewind(h, { userMessageId: "bad" }), 400, { error: "invalid_user_message_id" }],
    [await requestRewind(h, { userMessageId: CHECKPOINT_ID, dryRun: null }), 400, { error: "invalid_dry_run" }],
    [await requestRewind(h, { userMessageId: UNKNOWN_ID }), 404, { canRewind: false, error: "checkpoint_not_found" }],
  ] as const) {
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), body);
  }
  await symlink(h.sessionFile, join(h.projectsDir, "-tmp-claude-remote-it", `${UNKNOWN_ID}.jsonl`));
  assert.equal((await list(UNKNOWN_ID)).status, 404);

  h.sdk.cliVersion = "2.1.212 (Claude Code)";
  const old = await requestRewind(h, { userMessageId: CHECKPOINT_ID, dryRun: false });
  assert.equal(old.status, 503);
  assert.deepEqual(await old.json(), { canRewind: false, error: "unsafe_cli_version" });
  assert.equal(h.sdk.calls, undefined);
  h.sdk.rewindFiles = async () => ({ canRewind: false, error: "native details" });
  const refused = await requestRewind(h, { userMessageId: CHECKPOINT_ID });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { canRewind: false, error: "rewind_refused" });
  h.sdk.rewindFiles = async () => { throw new Error("native details"); };
  const broken = await requestRewind(h, { userMessageId: CHECKPOINT_ID });
  assert.equal(broken.status, 503);
  assert.deepEqual(await broken.json(), { canRewind: false, error: "sdk_unavailable" });
  h.sdk.cliVersion = "2.1.330 (Claude Code)";
  h.sdk.rewindFiles = async (_id, options) => {
    if (options?.dryRun) return { canRewind: true };
    throw new Error("Failed to rewind: No files were restored");
  };
  const failed = await requestRewind(h, { userMessageId: CHECKPOINT_ID, dryRun: false });
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { canRewind: false, error: "rewind_failed" });
  assert.equal(h.tracker.getStatus(SESSION_ID), "idle");
});

test("rewind rejects both terminal and daemon driving and holds the lock against concurrent writes", async (t) => {
  let cliAlive = true;
  const h = await startHarness(async () => cliAlive);
  t.after(() => h.dispose());
  await seedCheckpoint(h);
  const rewind = () => requestRewind(h, { userMessageId: CHECKPOINT_ID });
  const terminal = await rewind();
  assert.equal(terminal.status, 409);
  assert.deepEqual(await terminal.json(), { error: "not_idle", status: "terminal-driving" });
  cliAlive = false;
  const send = () => fetch(`${h.base}/api/sessions/${SESSION_ID}/messages`, authed({
    method: "POST", body: JSON.stringify({ text: "continue" }),
  }));
  const turn = await send();
  assert.equal(turn.status, 202);
  const busy = await rewind();
  assert.equal(busy.status, 409);
  assert.deepEqual(await busy.json(), { error: "not_idle", status: "daemon-driving" });
  const idle = once(h.tracker, "change");
  h.sdk.finish();
  await idle;

  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  h.sdk.rewindFiles = async () => {
    enter();
    await released;
    return { canRewind: true };
  };
  const preview = rewind();
  await Promise.race([entered, preview.then(() => { throw new Error("rewind did not enter SDK"); })]);
  try {
    const session = `${h.base}/api/sessions/${SESSION_ID}`;
    const rename = fetch(session, authed({ method: "PATCH", body: '{"title":"busy"}' }));
    const fork = fetch(`${session}/fork`, authed({ method: "POST" }));
    for (const response of await Promise.all([rewind(), send(), rename, fork])) {
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { error: "not_idle", status: "daemon-driving" });
    }
  } finally {
    release();
  }
  assert.equal((await preview).status, 200);
  assert.equal(h.tracker.getStatus(SESSION_ID), "idle");
});

test("历史原生媒体：分页和 WS 只投影描述，按物理行和块索引下载", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const sink = new FrameSink(h.wsUrl());
  t.after(() => sink.close());
  await sink.open();
  sink.send({ type: "subscribe", sessionId: SESSION_ID });
  await sink.waitFor((frame) => frame.type === "session-state");

  const base64 = (media_type: string, bytes: Buffer) => ({ type: "base64", media_type, data: bytes.toString("base64") });
  const content = [
    { type: "text", text: "render media" },
    { type: "image", source: base64("image/png", NATIVE_PNG) },
    { type: "tool_result", tool_use_id: "tool", content: [
      { type: "text", text: "preserve " },
      { type: "document", title: "PDF", source: base64("application/pdf", NATIVE_PDF) },
      { type: "image", source: base64("image/svg+xml", Buffer.from("<svg/>")) },
      { type: "text", text: "text" },
      { type: "audio", source: { type: "base64", data: "aGlkZGVu" } },
    ] },
    { type: "document", title: "Markdown", source: { type: "text", media_type: "text/markdown", data: "# 文档" } },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "!bad!" } },
    { type: "image", source: { type: "url", url: "https://example.com/image.png" } },
  ];
  await appendFile(h.sessionFile, jsonlLine({ type: "user", uuid: "media-user", parentUuid: "a1", message: { role: "user", content } }));
  const live = await sink.waitFor((item) => item.type === "message" &&
    (item.message as { uuid?: string; blockIndex?: number }).uuid === "media-user" &&
    (item.message as { blockIndex?: number }).blockIndex === 2);
  const messages = `/api/sessions/${SESSION_ID}/messages`;
  const page = await fetch(`${h.base}${messages}?limit=1`, authed());
  assert.equal(page.status, 200);
  const data = await page.text();
  for (const secret of [NATIVE_PNG.toString("base64"), NATIVE_PDF.toString("base64"), "aGlkZGVu", "# 文档", "!bad!"]) {
    assert.ok(!data.includes(secret));
    assert.ok(!JSON.stringify(live).includes(secret));
  }
  const { messages: items } = JSON.parse(data) as { messages: RenderMessage[] };
  assert.equal(items[1]?.kind, "media");
  assert.equal(items[1]?.media?.[0]?.byteLength, NATIVE_PNG.length);
  assert.deepEqual(items[2], live.message);
  assert.equal(items[2]?.text, "preserve text");
  assert.deepEqual(items[2]?.media?.map(({ partIndex, category, status }) => [partIndex, category, status]), [
    [1, "document", "available"], [2, "image", "unsupported"], [4, "unsupported", "unsupported"],
  ]);
  assert.equal(items[5]?.media?.[0]?.sourceType, "url");
  assert.equal(items[5]?.media?.[0]?.status, "missing");
  sink.close();

  const media = (seq: number | string, block: number | string, query = "") => `${messages}/${seq}/media/${block}${query}`;
  assert.equal((await fetch(`${h.base}${media(3, 1)}`)).status, 401);
  for (const [route, mime, bytes] of [
    [media(3, 1), "image/png", NATIVE_PNG], [media(3, 2, "?part=1"), "application/pdf", NATIVE_PDF],
    [media(3, 3), "text/markdown", Buffer.from("# 文档")],
  ] as const) {
    const res = await fetch(`${h.base}${route}`, authed());
    assert.equal(res.status, 200, route);
    assert.equal(res.headers.get("content-type"), mime);
    assert.equal(res.headers.get("content-disposition"), "attachment");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  }
  for (const route of [media(0, 1), media("1e0", 1), media("9007199254740992", 1), media(3, -1), media(3, "1%0A"),
    media(3, 2, "?part="), media(3, 2, "?part=-1"), media(3, 2, "?part=1&part=2"), media(3, 2, "?part=1.2")]) {
    const res = await fetch(`${h.base}${route}`, authed());
    assert.equal(res.status, 400, route);
    assert.deepEqual(await res.json(), { error: "invalid_media_index" });
  }
  const unsafe = await fetch(`${h.base}/api/sessions/%2e%2e%2fother/messages/3/media/1`, authed());
  assert.equal(unsafe.status, 400);
  assert.deepEqual(await unsafe.json(), { error: "invalid_session_id" });
  const absent = await fetch(`${h.base}/api/sessions/unknown/messages/3/media/1`, authed());
  assert.equal(absent.status, 404);
  assert.deepEqual(await absent.json(), { error: "session_not_found" });
  for (const route of [media(99, 0), media(3, 0), media(3, 2), media(3, 2, "?part=3"), media(3, 5), media(3, 1, "?part=0")]) {
    const res = await fetch(`${h.base}${route}`, authed());
    assert.equal(res.status, 404, route);
    assert.deepEqual(await res.json(), { error: "media_not_found" });
  }
  for (const route of [media(3, 2, "?part=2"), media(3, 2, "?part=4"), media(3, 4)]) {
    const res = await fetch(`${h.base}${route}`, authed());
    assert.equal(res.status, 415, route);
    assert.deepEqual(await res.json(), { error: "unsupported_media_type" });
  }
  const dataTooLarge = "AAAA".repeat(Math.floor(25 * 1024 * 1024 / 3) + 1);
  await appendFile(h.sessionFile, jsonlLine({ type: "user", uuid: "large", parentUuid: "media-user", message: { content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data: dataTooLarge } },
  ] } }));
  const tooLarge = await fetch(`${h.base}${media(4, 0)}`, authed());
  assert.equal(tooLarge.status, 413);
  assert.deepEqual(await tooLarge.json(), { error: "payload_too_large" });
});

test("extensions HTTP contracts redact SDK fields and reject persistent or stale controls", async (t) => {
  const h = await startHarness();
  t.after(h.dispose);
  const globalConfig = join(h.uploadsDir, "..", "claude.json");
  await writeFile(globalConfig, JSON.stringify({ mcpServers: {
    "idle-tool": { command: "/private/launcher", args: ["fixture-secret"], env: { TOKEN: "fixture-token-value" } },
  } }));
  const idleSnapshot = { status: "static", mcp: [{ name: "idle-tool", source: "user", status: "configured" }], plugins: [] };
  const base = `${h.base}/api/sessions/${SESSION_ID}/`;
  const request = async (path: string, body?: object) => {
    const res = await fetch(base + path, authed(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }));
    return { code: res.status, json: await res.json() };
  };
  assert.deepEqual(await request("extensions"), { code: 200, json: idleSnapshot });
  assert.equal((await fetch(`${h.base}/api/sessions/${randomUUID()}/extensions`, authed())).status, 404);
  assert.equal((await request("plugins/reload", {})).code, 409);
  assert.equal((await request("mcp/%C2%80/reconnect", {})).code, 400);
  assert.equal((await request("mcp/%20/reconnect", {})).code, 400);
  assert.equal((await request("plugins/reload", { runId: "bad" })).code, 400);
  assert.equal((await request("mcp/example/toggle", { enabled: "true" })).code, 400);
  assert.equal((await fetch(`${h.base}/api/sessions/bad/extensions`, authed())).status, 400);
  let connected = false, failing = false, toggleCalls = 0;
  const servers = (): Awaited<ReturnType<SdkQuery["mcpServerStatus"]>> => [{ name: "example", status: connected ? "connected" : "failed",
    config: { type: "http", url: "https://example.com/private" }, error: "secret failure" }];
  h.sdk.systemMessages = [{ subtype: "init", plugins: [{ name: "initial", path: "/private" }] }];
  h.sdk.controls = {
    reconnectMcpServer: async (name) => { assert.equal(name, "example"); connected = true; },
    mcpServerStatus: async () => { if (failing) throw new Error("secret failure"); return servers(); },
    toggleMcpServer: async () => { toggleCalls++; },
    reloadPlugins: async () => ({ plugins: [{ name: "refreshed", path: "/private" }], commands: [], agents: [], mcpServers: servers(), error_count: 0 }),
  };
  const started = await request("messages", { text: "hello" });
  assert.equal(started.code, 202);
  const { runId } = started.json;
  const available = { status: "available", runId };
  assert.deepEqual(await request("extensions"), { code: 200, json: { ...available, mcp: [{ name: "example", status: "failed" }], plugins: [{ name: "initial" }] } });
  assert.equal((await request("mcp/example/reconnect", { runId: SESSION_ID })).code, 409);
  assert.equal(connected, false);
  assert.deepEqual(await request("mcp/example/toggle", { enabled: false }), { code: 501, json: { error: "session_toggle_unsupported" } });
  assert.equal(toggleCalls, 0);
  const server = { name: "example", status: "connected" };
  assert.deepEqual(await request("mcp/example/reconnect", { runId }), { code: 200, json: { ...available, server } });
  const snapshot = { ...available, mcp: [server], plugins: [{ name: "refreshed" }] };
  assert.deepEqual(await request("plugins/reload", {}), { code: 200, json: { ...snapshot, commands: { source: "sdk_update", commands: [] } } });
  assert.deepEqual(await request("extensions"), { code: 200, json: snapshot });
  failing = true;
  assert.deepEqual(await request("extensions"), { code: 200, json: { status: "unavailable", reason: "sdk_unavailable" } });
  h.sdk.finish();
  await delay(0);
  h.tracker.noteWrite(SESSION_ID, Date.now() + 5000);
  assert.deepEqual(await request("extensions"), { code: 200, json: idleSnapshot });
  assert.deepEqual(await request("plugins/reload", {}), { code: 409, json: { error: "terminal_driving" } });
});

test("SDK elicitation form and URL use the session WS and typed HTTP decisions", { timeout: 8_000 }, async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const sink = new FrameSink(h.wsUrl());
  const observer = new FrameSink(h.wsUrl());
  await Promise.all([sink.open(), observer.open()]);
  sink.send({ type: "subscribe", sessionId: SESSION_ID });
  await sink.waitFor((frame) => frame.type === "session-state");
  observer.send({ type: "subscribe", sessionId: "*" });
  const started = await fetch(`${h.base}/api/sessions/${SESSION_ID}/messages`, authed({ method: "POST", body: JSON.stringify({ text: "start elicitation" }) }));
  assert.equal(started.status, 202);
  const { runId } = await started.json() as { runId: string };
  const callback = h.sdk.params?.options?.onElicitation;
  assert.ok(callback);
  const signal = new AbortController().signal;
  const submit = (id: unknown, body: unknown) => fetch(`${h.base}/api/interactions/${id}/decision`, authed({ method: "POST", body: JSON.stringify(body) }));
  const interaction = async (mode: "form" | "url") => {
    const frame = await sink.waitFor((item) => item.type === "elicitation" && (item.interaction as Record<string, unknown>).mode === mode);
    const card = frame.interaction as Record<string, unknown>;
    assert.equal(card.kind, "elicitation");
    assert.equal(card.sessionId, SESSION_ID);
    assert.equal(card.runId, runId);
    assert.equal(card.serverName, "fixture");
    assert.ok(typeof card.expiresAt === "number" && card.expiresAt > Date.now());
    return card;
  };

  const requestedSchema = { type: "object", properties: { region: { type: "string" } } };
  const form = callback({ serverName: "fixture", message: "Choose a region", requestedSchema, title: "unprojected" }, { signal });
  const formCard = await interaction("form");
  assert.equal(formCard.message, "Choose a region");
  assert.deepEqual(formCard.requestedSchema, requestedSchema);
  assert.equal(Object.hasOwn(formCard, "title"), false);
  assert.equal((await submit(formCard.interactionId, { type: "allow_once" })).status, 400);
  for (const input of [{ action: "approve" }, { action: "accept", content: null }, { action: "accept", content: [] },
    { action: "accept", content: { nested: {} } }, { action: "accept", applySuggestionIds: ["other:0"] },
    { action: "accept", type: "allow_once" }]) {
    assert.equal((await submit(formCard.interactionId, { decision: "elicitation", ...input })).status, 400);
  }
  const content = { region: "fixture-selection", scopes: ["read"] };
  const accepted = await submit(formCard.interactionId, { decision: "elicitation", action: "accept", content });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { status: "allowed", action: "accept" });
  assert.deepEqual(await form, { action: "accept", content });
  const formEnd = await sink.waitFor((frame) => frame.type === "elicitation.resolved" && frame.interactionId === formCard.interactionId);
  assert.deepEqual(formEnd, { type: "elicitation.resolved", sessionId: SESSION_ID, runId, interactionId: formCard.interactionId, status: "allowed", action: "accept" });
  assert.equal((await submit(formCard.interactionId, { decision: "elicitation", action: "cancel" })).status, 409);

  const url = "https://example.com/authorize?state=fixture%2Fstate";
  const confirmation = callback({ mode: "url", serverName: "fixture", message: "Authorize", url, elicitationId: "fixture-id" }, { signal });
  const urlCard = await interaction("url");
  assert.equal(urlCard.url, url);
  assert.equal(urlCard.elicitationId, "fixture-id");
  assert.equal(Object.hasOwn(urlCard, "requestedSchema"), false);
  assert.equal((await submit(urlCard.interactionId, { decision: "elicitation", action: "accept", content: {} })).status, 400);
  const confirmed = await submit(urlCard.interactionId, { decision: "elicitation", action: "accept" });
  assert.equal(confirmed.status, 200);
  assert.deepEqual(await confirmation, { action: "accept" });
  await sink.waitFor((frame) => frame.type === "elicitation.resolved" && frame.interactionId === urlCard.interactionId);
  assert.equal(observer.frames.some((frame) => String(frame.type).startsWith("elicitation")), false);
  assert.deepEqual(await (await fetch(`${h.base}/api/interactions/pending`, authed())).json(), { interactions: [] });
  assert.deepEqual(h.notifications, []);
});

test("SDK elicitation cancels with no subscriber, on disconnect and on run abort", { timeout: 8_000 }, async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const start = await fetch(`${h.base}/api/sessions/${SESSION_ID}/messages`, authed({ method: "POST", body: JSON.stringify({ text: "start elicitation" }) }));
  assert.equal(start.status, 202);
  const { runId } = await start.json() as { runId: string };
  const callback = h.sdk.params?.options?.onElicitation;
  assert.ok(callback);
  const elicit = (message: string) => callback({ serverName: "fixture", message, requestedSchema: { type: "object" } }, { signal: new AbortController().signal });
  assert.deepEqual(await elicit("No client"), { action: "cancel" });

  const sink = new FrameSink(h.wsUrl());
  await sink.open();
  sink.send({ type: "subscribe", sessionId: SESSION_ID });
  await sink.waitFor((frame) => frame.type === "session-state");
  const disconnected = elicit("Disconnect");
  const card = await sink.waitFor((frame) => frame.type === "elicitation");
  const { interactionId } = card.interaction as { interactionId: string };
  sink.close();
  assert.deepEqual(await disconnected, { action: "cancel" });
  const late = await fetch(`${h.base}/api/interactions/${interactionId}/decision`, authed({ method: "POST", body: JSON.stringify({ decision: "elicitation", action: "accept" }) }));
  assert.equal(late.status, 409);

  const next = new FrameSink(h.wsUrl());
  await next.open();
  next.send({ type: "subscribe", sessionId: SESSION_ID });
  await next.waitFor((frame) => frame.type === "session-state");
  const bodyDisconnected = elicit("HTTP disconnect");
  const bodyCard = await next.waitFor((frame) => frame.type === "elicitation");
  const bodyId = (bodyCard.interaction as { interactionId: string }).interactionId;
  const url = `${h.base}/api/interactions/${bodyId}/decision`;
  const body = JSON.stringify({ decision: "elicitation", action: "accept" });
  const partial = request(url, { method: "POST", headers: {
    Authorization: `Bearer ${TOKEN}`, Expect: "100-continue", "Content-Length": Buffer.byteLength(body),
  } });
  t.after(() => { partial.destroy(); });
  partial.on("error", () => {});
  const continued = once(partial, "continue");
  partial.flushHeaders();
  await continued;
  partial.write(body.slice(0, -1));
  partial.destroy();
  assert.deepEqual(await bodyDisconnected, { action: "cancel" });
  await next.waitFor((frame) => frame.type === "elicitation.resolved" && frame.interactionId === bodyId && frame.action === "cancel");
  assert.equal((await fetch(url, authed({ method: "POST", body }))).status, 409);

  const interrupted = elicit("Abort run");
  const runCard = await next.waitFor((frame) => frame.type === "elicitation" && (frame.interaction as { interactionId: string }).interactionId !== bodyId);
  const runInteractionId = (runCard.interaction as { interactionId: string }).interactionId;
  const stop = await fetch(`${h.base}/api/sessions/${SESSION_ID}/abort`, authed({ method: "POST", body: JSON.stringify({ runId }) }));
  assert.equal(stop.status, 200);
  assert.deepEqual(await interrupted, { action: "cancel" });
  await next.waitFor((frame) => frame.type === "elicitation.resolved" && frame.interactionId === runInteractionId && frame.action === "cancel");
});

async function installRoleFixture(h: Harness) {
  const cwd = join(dirname(h.projectsDir), "role-workspace");
  const agents = join(cwd, ".claude", "agents");
  await mkdir(agents, { recursive: true });
  await writeFile(h.sessionFile, userLine("u1", null, "hello daemon", cwd) + assistantLine("a1", "u1", "hi human"));
  const contents = [
    "---", "name: reviewer", "description: Reviews changes.", "model: haiku", "effort: high",
    "tools: Read, Grep", "disallowedTools: [Write]", "skills: [review]", "permissionMode: plan",
    "maxTurns: 3", "background: true", "---", "A private prompt.", "",
  ].join("\n");
  const file = join(agents, "review-role.md");
  await writeFile(file, contents);
  const directory = (params: string) => fetch(`${h.base}/api/subagent-roles${params}`, authed());
  const sessionQuery = `?sessionId=${SESSION_ID}`;
  const cwdQuery = `?cwd=${encodeURIComponent(cwd)}`;
  const send = (path: string, extra: Record<string, unknown>) => fetch(h.base + path, authed({
    method: "POST", body: JSON.stringify({ cwd, text: "use the reviewer", ...extra }),
  }));
  return { file, contents, directory, sessionQuery, cwdQuery, send };
}

test("subagent roles require Bearer and reuse cwd and session validation", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  h.sdk.cliVersion = "2.1.212 (Claude Code)";
  const { directory, sessionQuery, cwdQuery } = await installRoleFixture(h);
  assert.equal((await fetch(h.base + "/api/subagent-roles")).status, 401);
  for (const [suffix, status, error] of [
    ["?sessionId=bad-id", 400, "invalid_session_id"],
    ["?sessionId=11111111-1222-3333-4444-555555555555", 404, "session_not_found"],
    ["?cwd=%2Fprivate%2Fmissing", 400, "unknown_cwd"],
    [sessionQuery + "&cwd=%2Fprivate%2Fmissing", 400, "ambiguous_scope"],
  ] as const) {
    const response = await directory(suffix);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  }
  const byCwd = await directory(cwdQuery);
  const bySession = await directory(sessionQuery);
  assert.equal(byCwd.status, 200);
  assert.equal(byCwd.headers.get("cache-control"), "no-store");
  const catalog = await byCwd.json() as SubagentRoleCatalog;
  assert.deepEqual(await bySession.json(), catalog);
  assert.equal(catalog.probeStatus, "static-only");
  assert.equal(catalog.cliVersion, "2.1.212");
  assert.equal(catalog.globalModelOverridesRoles, true);
  assert.ok(catalog.roles.some(({ name, editable }) => name === "reviewer" && editable));
  assert.doesNotMatch(JSON.stringify(catalog), /A private prompt|review-role\.md/);
  assert.equal(h.sdk.calls ?? 0, 0);
});

test("subagent catalog merges concurrent active lookups, caches results by cwd, and refreshes disk", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const { file, contents, directory, sessionQuery, cwdQuery, send } = await installRoleFixture(h);
  let calls = 0;
  h.sdk.systemMessages = [{ subtype: "init", claude_code_version: "2.1.257", slash_commands: [] }];
  h.sdk.controls = {
    supportedAgents: async () => {
      calls++;
      await delay(40);
      return [{ name: "reviewer", description: "Reviews changes.", model: "haiku" },
        { name: "plugin:check", description: "Plugin role" }, { name: "Explore", description: "Built-in role" }];
    },
  };
  const resumed = `/api/sessions/${SESSION_ID}/messages`;
  assert.equal((await send(resumed, {})).status, 202);
  const responses = await Promise.all([directory(sessionQuery + "&refresh=1"), directory(cwdQuery + "&refresh=1")]);
  const catalogs = await Promise.all(responses.map((response) => response.json() as Promise<SubagentRoleCatalog>));
  assert.equal(calls, 1);
  for (const catalog of catalogs) {
    assert.equal(catalog.cliVersion, "2.1.257");
    assert.equal(catalog.globalModelOverridesRoles, false);
    assert.equal(catalog.probeStatus, "live");
    assert.equal(catalog.roles.find(({ name }) => name === "reviewer")?.status, "loaded");
    assert.equal(catalog.roles.find(({ name }) => name === "plugin:check")?.source, "plugin");
  }
  const original = catalogs[0]?.roles.find(({ name }) => name === "reviewer")?.revision;
  assert.ok(original);
  await writeFile(file, contents.replace("A private prompt.", "Changed instructions."));
  assert.equal(((await (await directory(cwdQuery)).json()) as SubagentRoleCatalog)
    .roles.find(({ name }) => name === "reviewer")?.revision, original);

  h.sdk.finish();
  for (let attempt = 0; attempt < 50 && h.tracker.getStatus(SESSION_ID) !== "idle"; attempt++) await delay(10);
  assert.equal(h.tracker.getStatus(SESSION_ID), "idle");
  const refreshed = await (await directory(cwdQuery + "&refresh=1")).json() as SubagentRoleCatalog;
  assert.equal(refreshed.probeStatus, "cached");
  assert.equal(refreshed.cliVersion, "2.1.257");
  const changedRevision = refreshed.roles.find(({ name }) => name === "reviewer")?.revision;
  assert.notEqual(changedRevision, original);
  assert.equal(h.sdk.calls, 1);

  const now = Date.now();
  t.mock.method(Date, "now", () => now + 60_001);
  await writeFile(file, contents);
  const expired = await (await directory(cwdQuery)).json() as SubagentRoleCatalog;
  assert.equal(expired.probeStatus, "static-only");
  assert.equal(expired.roles.find(({ name }) => name === "reviewer")?.revision, original);
});

test("subagent catalog falls back to static data when the active SDK lookup stalls", { timeout: 3000 }, async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const { send, directory, sessionQuery } = await installRoleFixture(h);
  h.sdk.controls = { supportedAgents: () => new Promise(() => {}) };
  assert.equal((await send(`/api/sessions/${SESSION_ID}/messages`, {})).status, 202);
  const response = await directory(sessionQuery);
  assert.equal(response.status, 200);
  const catalog = await response.json() as SubagentRoleCatalog;
  assert.equal(catalog.probeStatus, "static-only");
  assert.ok(catalog.roles.some(({ name, editable }) => name === "reviewer" && editable));
  assert.equal(h.sdk.calls, 1);
  h.sdk.finish();
});

test("both turn routes reject unsafe or stale role overrides before starting SDK and pass through only a fresh definition", async (t) => {
  const model = "CLAUDE_CODE_SUBAGENT_MODEL";
  const force = "CLAUDE_CODE_SUBAGENT_MODEL_FORCE";
  const originalEnv = { [model]: process.env[model], [force]: process.env[force] };
  t.after(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env[model];
  delete process.env[force];
  for (const path of ["/api/sessions", `/api/sessions/${SESSION_ID}/messages`]) {
    const h = await startHarness();
    try {
      h.sdk.cliVersion = "2.1.212";
      const { file, contents, directory, sessionQuery, send } = await installRoleFixture(h);
      const catalog = await (await directory(sessionQuery)).json() as SubagentRoleCatalog;
      const reviewer = catalog.roles.find(({ name }) => name === "reviewer");
      const builtin = catalog.roles.find(({ name }) => name === "Explore");
      assert.ok(reviewer?.revision && builtin);
      const { roleId, revision } = reviewer;
      const enabled = { [roleId]: "provider-24/shared-model" };
      const assertError = async (subagentRoleModels: unknown, status: number, error: string, other = {}) => {
        const response = await send(path, { subagentRoleModels, ...other });
        assert.equal(response.status, status);
        assert.equal((await response.json() as { error: string }).error, error);
        assert.equal(h.sdk.calls ?? 0, 0);
      };
      for (const extraField of ["prompt", "tools", "disallowedTools", "permissionMode", "path"]) {
        await assertError({ [roleId]: { model: "sonnet", [extraField]: "client-provided" } }, 400, "invalid_subagent_role_models");
      }
      await assertError({ [roleId]: "unknown-model" }, 400, "invalid_subagent_role_models");
      await assertError({ [builtin.roleId]: "sonnet" }, 400, "subagent_role_not_editable");
      await assertError({ ...enabled, ["a".repeat(32)]: "opus" }, 400, "subagent_role_not_editable");
      await assertError(enabled, 409, "subagent_model_conflict", { subagentModel: "sonnet" });
      process.env[model] = "opus";
      await assertError(enabled, 409, "subagent_model_conflict");
      delete process.env[model];
      h.sdk.roleSettingsEnv = { [model]: "opus" };
      await assertError(enabled, 409, "subagent_model_conflict");
      h.sdk.cliVersion = "2.1.257";
      h.sdk.roleSettingsEnv = { [force]: "1" };
      await assertError(enabled, 409, "subagent_model_conflict");
      h.sdk.roleSettingsEnv = {};
      const changed = contents.replace("A private prompt.", "Fresh private instructions.");
      await writeFile(file, changed);
      await assertError({ [roleId]: { model: "sonnet", revision } }, 409, "subagent_role_revision_mismatch");
      await writeFile(file, changed.replace("background: true", "background: true\nmemory: project"));
      await assertError(enabled, 400, "subagent_role_not_editable");
      await writeFile(file, changed);

      const response = await send(path, { subagentRoleModels: enabled, subagentModel: "sonnet" });
      assert.equal(response.status, 202);
      assert.deepEqual(h.sdk.params?.options?.agents, {
        reviewer: {
          description: "Reviews changes.", prompt: "Fresh private instructions.", model: "provider-24/shared-model",
          tools: ["Read", "Grep"], disallowedTools: ["Write"], skills: ["review"], effort: "high",
          permissionMode: "plan", maxTurns: 3, background: true,
        },
      });
      assert.equal(h.sdk.params?.options?.env?.[model], "sonnet");
      assert.equal(await readFile(file, "utf8"), changed);
      h.sdk.finish();
    } finally { await h.dispose(); }
  }
});

test("empty role overrides preserve the original turn behavior", async (t) => {
  const h = await startHarness();
  t.after(() => h.dispose());
  const { send } = await installRoleFixture(h);
  h.sdk.cliVersion = "2.1.212";
  h.sdk.roleSettingsEnv = { CLAUDE_CODE_SUBAGENT_MODEL: "opus" };
  const response = await send("/api/sessions", { subagentRoleModels: {}, subagentModel: "sonnet" });
  assert.equal(response.status, 202);
  assert.equal(h.sdk.params?.options?.agents, undefined);
  assert.equal(h.sdk.params?.options?.env?.CLAUDE_CODE_SUBAGENT_MODEL, "sonnet");
  h.sdk.finish();
});
