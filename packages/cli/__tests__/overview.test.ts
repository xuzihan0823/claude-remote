import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ApiError, type ApprovalCard, type SessionSummary } from "../src/api.js";
import { makeContext, snapshot } from "../src/daemon-control.js";
import { loadCliEnv } from "../src/env.js";
import type { DaemonSnapshot } from "../src/tui/deps.js";
import { buildOverview } from "../src/tui/overview.js";

const fixtures: string[] = [];
afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

const now = Date.now();
const card: ApprovalCard = {
  interactionId: "int-overview",
  sessionId: "session-wait",
  kind: "approval",
  toolName: "Bash",
  input: { command: "echo fixture" },
  prompt: "Run Bash?",
  expiresAt: now + 60_000,
};

function session(fields: Partial<SessionSummary> & { sessionId: string }): SessionSummary {
  return {
    cwd: "/projects/fixture",
    projectDirName: "fixture-project",
    title: "",
    lastPreview: "",
    lastActiveAt: now,
    sizeBytes: 1,
    status: "idle",
    ...fields,
  };
}

function snapshotFixture(overrides: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  return {
    launchd: { loaded: true, installed: true, pid: 1 },
    reachable: true,
    unauthorized: false,
    hosting: "launchd",
    sessions: [],
    totalSessions: 0,
    pending: [],
    connect: { bases: [], relays: [] },
    ...overrides,
  };
}

function contextFixture() {
  const root = mkdtempSync(join(tmpdir(), "cr-snapshot-"));
  fixtures.push(root);
  writeFileSync(join(root, ".env"), "BRIDGE_TOKEN=fixture-token\n");
  const ctx = makeContext(loadCliEnv({
    env: { BRIDGE_TOKEN: "fixture-token", CLAUDE_REMOTE_REPO: root },
    install: { mode: "repo", root },
    home: root,
  }));
  ctx.launchd.status = () => ({ loaded: false, installed: false });
  assert.ok(ctx.api);
  ctx.api.health = async () => ({ ok: true, version: "0.1.0", claudeCliVersion: "2.0.0" });
  return { ctx, api: ctx.api };
}

test("总览数据：英文状态、准确计数、最近三条会话、连接与脱敏", () => {
  const sessions = [
    session({ sessionId: "session-wait", title: "ignored because empty?", cwd: "/projects/fallback-project", lastActiveAt: now - 1_000 }),
    session({ sessionId: "session-terminal", title: "Terminal work", lastActiveAt: now - 2_000, status: "terminal-driving" }),
    session({ sessionId: "session-work", title: "\u001b[31mFix\u001b[0m\nWS\trace", lastActiveAt: now - 3_000, status: "idle" }),
    session({ sessionId: "session-old", title: "Ancient history", lastActiveAt: now - 90_000 }),
  ];
  // Empty title should fall back to the project directory name.
  sessions[0]!.title = "";
  const statuses = new Map([["session-work", "daemon-driving" as const]]);
  const snap = snapshotFixture({
    sessions,
    totalSessions: 4,
    pending: [card],
    connect: {
      bases: [
        "http://192.168.1.20:8787",
        "https://mac.example.ts.net",
        "https://relay.example.com/d/abcdefghij1234",
      ],
      relays: [{ state: "connected", base: "https://relay.example.com/d/abcdefghij1234" }],
    },
  });
  const overview = buildOverview({
    snap, statuses, pending: [card], connected: true, listenHost: "0.0.0.0", host: "fixture-host",
  });
  assert.equal(overview.host, "fixture-host");
  assert.equal(overview.daemon, "Running");
  assert.equal(overview.online, true);
  assert.equal(overview.sessionCount, "04");
  assert.equal(overview.approvalCount, "01");
  assert.equal(overview.setup, false);
  assert.equal(overview.notice, undefined);
  assert.deepEqual(overview.recent, [
    { sessionId: "session-wait", label: "fallback-project", status: "Waiting", tone: "warning" },
    { sessionId: "session-terminal", label: "Terminal work", status: "Terminal", tone: "warning" },
    { sessionId: "session-work", label: "Fix WS race", status: "Working", tone: "online" },
  ]);
  assert.deepEqual(overview.channels, [
    { label: "LAN", status: "Ready", tone: "online" },
    { label: "Tailscale", status: "Detected", tone: "muted" },
    { label: "Relay", status: "Connected", tone: "online" },
  ]);
  assert.ok(!/phone|iphone|connected device/i.test(JSON.stringify(overview.channels)));
});

test("总览数据：Tailscale 内置节点为 Ready，地址探测只显示 Detected，Relay 错误不丢失", () => {
  const nodeBase = "http://100.101.102.103:8787";
  const ready = buildOverview({
    snap: snapshotFixture({
      connect: { bases: [nodeBase], relays: [] },
      embedded: { state: "running", enabled: true, base: nodeBase },
    }),
    listenHost: "127.0.0.1", connected: true, host: "fixture-host",
  });
  assert.deepEqual(ready.channels, [{ label: "Tailscale", status: "Ready", tone: "online" }]);

  const detected = buildOverview({
    snap: snapshotFixture({ connect: { bases: ["https://mac.example.ts.net"], relays: [] } }),
    listenHost: "127.0.0.1", connected: true, host: "fixture-host",
  });
  assert.deepEqual(detected.channels, [{ label: "Tailscale", status: "Detected", tone: "muted" }]);

  const configError = buildOverview({
    snap: snapshotFixture({ relayConfigError: "配置无效", connect: { bases: [], relays: [] } }),
    listenHost: "0.0.0.0", connected: true, host: "fixture-host",
  });
  assert.deepEqual(configError.channels, [{ label: "Relay", status: "Invalid config", tone: "error" }]);
  assert.match(configError.notice ?? "", /Relay error.*Connections/);

  const relayError = buildOverview({
    snap: snapshotFixture({
      connect: { bases: [], relays: [{ state: "error", error: "offline", base: "https://relay.example.com/d/abcdefghij1234" }] },
    }),
    listenHost: "0.0.0.0", connected: true, host: "fixture-host",
  });
  assert.deepEqual(relayError.channels, [{ label: "Relay", status: "Error", tone: "error" }]);
  assert.match(relayError.notice ?? "", /Relay error/);

  const connecting = buildOverview({
    snap: snapshotFixture({
      connect: { bases: [], relays: [{ state: "connecting", base: "https://relay.example.com/d/abcdefghij1234" }] },
    }),
    listenHost: "0.0.0.0", connected: true, host: "fixture-host",
  });
  assert.deepEqual(connecting.channels, [{ label: "Relay", status: "Connecting", tone: "warning" }]);

  const disabled = buildOverview({
    snap: snapshotFixture({
      relayFile: { configured: true, enabled: false, relays: [{ url: "https://relay.example.com", base: "https://relay.example.com/d/abcdefghij1234" }] },
      connect: { bases: [], relays: [] },
    }),
    listenHost: "0.0.0.0", connected: true, host: "fixture-host",
  });
  assert.deepEqual(disabled.channels, [{ label: "Relay", status: "Disabled", tone: "muted" }]);

  const disabledRelayState = buildOverview({
    snap: snapshotFixture({
      connect: { bases: [], relays: [{ state: "disabled", base: "https://relay.example.com/d/abcdefghij1234" }] },
    }),
    listenHost: "0.0.0.0", connected: true, host: "fixture-host",
  });
  assert.deepEqual(disabledRelayState.channels, [{ label: "Relay", status: "Disabled", tone: "muted" }]);

  const direct = buildOverview({
    snap: snapshotFixture({ connect: { bases: ["https://direct.example.com:8787"], relays: [] } }),
    connected: true, host: "fixture-host",
  });
  assert.deepEqual(direct.channels, [{ label: "Direct", status: "Detected", tone: "muted" }]);
});

test("总览数据：仅回环地址时给出 setup 引导且不虚构手机连接", () => {
  const overview = buildOverview({
    snap: snapshotFixture({
      connect: { bases: ["http://127.0.0.1:8787"], relays: [] },
      sessions: [session({ sessionId: "session-idle", title: "Idle work", status: "idle" })],
      totalSessions: 1,
    }),
    listenHost: "127.0.0.1", connected: true, host: "fixture-host",
  });
  assert.equal(overview.setup, true);
  assert.deepEqual(overview.channels, []);
  assert.match(overview.notice ?? "", /No phone route yet.*Pair device/);
  assert.deepEqual(overview.recent, [{ sessionId: "session-idle", label: "Idle work", status: "Idle", tone: "muted" }]);
});

test("总览数据：离线、令牌不匹配、WS 断开、随 cr 运行与未知计数", () => {
  const empty = buildOverview({ snap: undefined, host: "fixture-host" });
  assert.equal(empty.daemon, "Connecting");
  assert.equal(empty.online, false);
  assert.equal(empty.sessionCount, "--");
  assert.equal(empty.approvalCount, "--");
  assert.equal(empty.notice, undefined);

  const offline = buildOverview({
    snap: snapshotFixture({
      reachable: false,
      sessions: [session({ sessionId: "session-offline", title: "Should not leak" })],
      totalSessions: 9,
      pending: [card],
    }),
    pending: [card], connected: true, host: "fixture-host",
  });
  assert.equal(offline.daemon, "Offline");
  assert.equal(offline.online, false);
  assert.equal(offline.sessionCount, "--");
  assert.equal(offline.approvalCount, "--");
  assert.deepEqual(offline.recent, []);
  assert.deepEqual(offline.channels, []);
  assert.match(offline.notice ?? "", /Daemon offline.*Connections/);

  const unauthorized = buildOverview({
    snap: snapshotFixture({
      unauthorized: true,
      sessions: [session({ sessionId: "session-secret", title: "Hidden" })],
      totalSessions: 9,
      pending: [card],
      connect: { bases: ["https://mac.example.ts.net"], relays: [] },
    }),
    pending: [card], connected: true, host: "fixture-host",
  });
  assert.equal(unauthorized.daemon, "Token mismatch");
  assert.equal(unauthorized.online, false);
  assert.equal(unauthorized.sessionCount, "--");
  assert.deepEqual(unauthorized.recent, []);
  assert.match(unauthorized.notice ?? "", /Token mismatch/);
  assert.doesNotMatch(JSON.stringify(unauthorized), /mac\.example|session-secret|fixture-token/);

  const disconnected = buildOverview({
    snap: snapshotFixture({ hosting: "attached", connect: { bases: ["https://mac.example.ts.net"], relays: [] } }),
    connected: false, host: "fixture-host",
  });
  assert.equal(disconnected.online, true);
  assert.match(disconnected.notice ?? "", /Live updates disconnected/);
  assert.match(disconnected.notice ?? "", /Quitting stops the daemon/);

  const withoutTotal = snapshotFixture({
    sessions: [session({ sessionId: "session-a" }), session({ sessionId: "session-b" })],
  });
  delete withoutTotal.totalSessions;
  const unknownTotal = buildOverview({ snap: withoutTotal, connected: true, host: "fixture-host" });
  assert.equal(unknownTotal.sessionCount, "--");

  const zero = buildOverview({
    snap: snapshotFixture({ totalSessions: 0, pending: [] }),
    connected: true, host: "fixture-host",
  });
  assert.equal(zero.sessionCount, "00");
  assert.equal(zero.approvalCount, "00");

  const pendingUnknown = buildOverview({
    snap: snapshotFixture({ totalSessions: 12, pendingUnavailable: true }),
    pending: [card], connected: true, host: "fixture-host",
  });
  assert.equal(pendingUnknown.sessionCount, "12");
  assert.equal(pendingUnknown.approvalCount, "--");
});

test("daemon 快照：sessions 失败仍保留 pending/connect，total 保持未知", async () => {
  const { ctx, api } = contextFixture();
  api.sessions = async () => { throw new Error("sessions unavailable"); };
  api.pending = async () => [card];
  api.connectInfo = async () => ({ bases: ["https://mac.example.ts.net"], relays: [] });
  const result = await snapshot(ctx);
  assert.equal(result.reachable, true);
  assert.equal(result.unauthorized, false);
  assert.equal(result.error, "sessions unavailable");
  assert.deepEqual(result.sessions, []);
  assert.equal(result.totalSessions, undefined);
  assert.deepEqual(result.pending, [card]);
  assert.deepEqual(result.connect, { bases: ["https://mac.example.ts.net"], relays: [] });
  const overview = buildOverview({ snap: result, listenHost: "127.0.0.1", connected: true, host: "fixture-host" });
  assert.equal(overview.daemon, "Running");
  assert.equal(overview.sessionCount, "--");
  assert.equal(overview.approvalCount, "01");
  assert.deepEqual(overview.channels, [{ label: "Tailscale", status: "Detected", tone: "muted" }]);
});

test("daemon 快照：401 标记令牌不匹配，abort 仍抛出 AbortError", async () => {
  const { ctx, api } = contextFixture();
  api.sessions = async () => { throw new ApiError(401, "unauthorized"); };
  api.pending = async () => [card];
  api.connectInfo = async () => ({ bases: [], relays: [] });
  const unauthorized = await snapshot(ctx);
  assert.equal(unauthorized.reachable, true);
  assert.equal(unauthorized.unauthorized, true);
  assert.match(unauthorized.error ?? "", /token/);
  assert.equal(unauthorized.totalSessions, undefined);
  assert.deepEqual(unauthorized.pending, []);

  const second = contextFixture();
  let seenSignal: AbortSignal | undefined;
  second.api.health = async () => ({ ok: true, version: "0.1.0", claudeCliVersion: "2.0.0" });
  second.api.sessions = (_limit, _offset, signal) => new Promise((_, reject) => {
    seenSignal = signal;
    signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  });
  second.api.pending = async () => [];
  second.api.connectInfo = async () => ({ bases: [], relays: [] });
  const controller = new AbortController();
  const pending = snapshot(second.ctx, { signal: controller.signal });
  await delay(20);
  controller.abort();
  await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError");
  assert.equal(seenSignal?.aborted, true);
});

test("daemon 快照：不扫描会话时 total 未知，pending 失败不清空其他数据", async () => {
  const { ctx, api } = contextFixture();
  let sessionCalls = 0;
  api.sessions = async () => { sessionCalls += 1; return { sessions: [], total: 99 }; };
  api.pending = async () => [card];
  api.connectInfo = async () => ({ bases: ["https://mac.example.ts.net"], relays: [] });
  const withoutSessions = await snapshot(ctx, { withSessions: false });
  assert.equal(sessionCalls, 0);
  assert.deepEqual(withoutSessions.sessions, []);
  assert.equal(withoutSessions.totalSessions, undefined);
  assert.deepEqual(withoutSessions.pending, [card]);
  assert.deepEqual(withoutSessions.connect, { bases: ["https://mac.example.ts.net"], relays: [] });

  const second = contextFixture();
  const list = [session({ sessionId: "session-known", title: "Known" })];
  second.api.sessions = async () => ({ sessions: list, total: 17 });
  second.api.pending = async () => { throw new ApiError(500, "pending_failed"); };
  second.api.connectInfo = async () => ({ bases: [], relays: [{ state: "connected", base: "https://relay.example.com/d/abcdefghij1234" }] });
  const failedPending = await snapshot(second.ctx);
  assert.equal(failedPending.pendingUnavailable, true);
  assert.equal(failedPending.error, undefined);
  assert.deepEqual(failedPending.sessions, list);
  assert.equal(failedPending.totalSessions, 17);
  assert.equal(failedPending.connect?.relays[0]?.state, "connected");
  const overview = buildOverview({ snap: failedPending, connected: true, host: "fixture-host" });
  assert.equal(overview.sessionCount, "17");
  assert.equal(overview.approvalCount, "--");
});
