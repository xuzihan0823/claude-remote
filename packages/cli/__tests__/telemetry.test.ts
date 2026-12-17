import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { deriveDeviceId, generateDeviceKey } from "@claude-remote/relay/protocol";

import { inspectRelayConfig } from "../src/relay.js";
import type { DaemonSnapshot } from "../src/tui/deps.js";
import {
  applySessionFrame,
  classifyCandidateBases,
  createInitialFeedState,
  deriveDaemonHealth,
  deriveEmbeddedTailscale,
  deriveRelayDetails,
  mergeTranscriptMessages,
} from "../src/tui/telemetry.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSnap(overrides: Partial<DaemonSnapshot> = {}): DaemonSnapshot {
  return {
    launchd: { loaded: false, installed: false },
    hosting: "attached",
    pid: 4242,
    uptimeMs: 125_000,
    reachable: true,
    unauthorized: false,
    version: "0.1.0",
    claudeCliVersion: "2.1.257",
    daemonId: "11111111-2222-4333-8444-555555555555",
    adminSocketOk: true,
    sessions: [],
    totalSessions: 0,
    pending: [],
    connect: { bases: [], relays: [] },
    ...overrides,
  };
}

test("deriveDaemonHealth: 清晰区分探测中、运行中、离线与 Token 不匹配", () => {
  const starting = deriveDaemonHealth({
    snap: undefined,
    baseUrl: "http://127.0.0.1:8787",
    listenHost: "127.0.0.1",
    wsConnected: false,
    ownsDaemon: true,
  });
  assert.equal(starting.state, "starting");
  assert.match(starting.badge, /正在探测/);

  const running = deriveDaemonHealth({
    snap: makeSnap(),
    baseUrl: "http://127.0.0.1:8787",
    listenHost: "0.0.0.0",
    wsConnected: true,
    e2eeEnabled: true,
    ownsDaemon: true,
  });
  assert.equal(running.state, "running");
  assert.equal(running.tone, "ok");
  assert.equal(running.pidText, "PID 4242");
  assert.equal(running.endpointText, "0.0.0.0:8787");
  assert.match(running.wsText, /E2EE v1/);
  assert.equal(running.alert, undefined);

  const offline = deriveDaemonHealth({
    snap: makeSnap({ reachable: false, error: "connect ECONNREFUSED" }),
    baseUrl: "http://127.0.0.1:8787",
    wsConnected: false,
  });
  assert.equal(offline.state, "offline");
  assert.equal(offline.tone, "err");
  assert.match(offline.alert ?? "", /ECONNREFUSED/);

  const mismatch = deriveDaemonHealth({
    snap: makeSnap({ unauthorized: true }),
    baseUrl: "http://127.0.0.1:8787",
    wsConnected: false,
  });
  assert.equal(mismatch.state, "unauthorized");
  assert.equal(mismatch.tone, "err");
  assert.match(mismatch.alert ?? "", /BRIDGE_TOKEN/);
});

test("inspectRelayConfig + deriveRelayDetails: 完整解析每个 Relay 节点的槽位、掩码密钥、手机端点与异常", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-relay-inspect-"));
  tempDirs.push(root);
  const envFile = join(root, ".env");
  const deviceKey = generateDeviceKey();
  const deviceId = deriveDeviceId(deviceKey);
  const sec1 = "relay-one-secret-0123456789abcdef";
  const sec2 = "relay-two-secret-fedcba9876543210";

  writeFileSync(
    envFile,
    [
      "RELAY_ENABLED=on",
      `RELAY_DEVICE_ID=${deviceId}`,
      `RELAY_DEVICE_KEY=${deviceKey}`,
      "RELAY_URL=https://relay-a.example.com/",
      `RELAY_SECRET=${sec1}`,
      "RELAY_URL_2=https://relay-b.example.com",
      `RELAY_SECRET_2=${sec2}`,
    ].join("\n") + "\n",
  );

  const inspection = inspectRelayConfig(envFile);
  assert.equal(inspection.configured, true);
  assert.equal(inspection.enabled, true);
  assert.equal(inspection.deviceId, deviceId);
  assert.equal(inspection.deviceKeyValid, true);
  assert.equal(inspection.deviceIdMismatch, false);
  assert.equal(inspection.globalError, undefined);
  assert.equal(inspection.entries.length, 2);

  const first = inspection.entries[0]!;
  assert.equal(first.urlKey, "RELAY_URL");
  assert.equal(first.secretKey, "RELAY_SECRET");
  assert.equal(first.normalizedUrl, "https://relay-a.example.com");
  assert.equal(first.mobileBase, `https://relay-a.example.com/d/${deviceId}`);
  assert.ok(!first.secretMasked.includes(sec1));
  assert.equal(first.secretRaw, sec1);
  assert.equal(first.secretLength, sec1.length);

  const second = inspection.entries[1]!;
  assert.equal(second.urlKey, "RELAY_URL_2");
  assert.equal(second.secretKey, "RELAY_SECRET_2");
  assert.equal(second.mobileBase, `https://relay-b.example.com/d/${deviceId}`);

  const now = Date.now();
  const snap = makeSnap({
    connect: {
      bases: [first.mobileBase!, second.mobileBase!],
      relays: [
        { state: "connected", base: first.mobileBase!, since: now - 180_000 },
        { state: "error", base: second.mobileBase!, error: "auth", since: now - 30_000 },
      ],
    },
  });

  const model = deriveRelayDetails({ inspection, snap, now });
  assert.equal(model.connectedCount, 1);
  assert.equal(model.totalCount, 2);
  assert.equal(model.summaryTone, "err");
  assert.equal(model.rows[0]?.liveState, "connected");
  assert.equal(model.rows[1]?.liveState, "error");
  assert.match(model.rows[1]?.errorDetail ?? "", /密钥错误/);

  const unavailable = makeSnap();
  delete unavailable.connect;
  for (const partial of [undefined, unavailable, makeSnap({ unauthorized: true })]) {
    const result = deriveRelayDetails({ inspection, snap: partial });
    assert.equal(result.rows[0]?.liveState, "unknown");
    assert.doesNotMatch(result.summaryText, /热重载|已连接|未启动/);
  }
  const offline = deriveRelayDetails({ inspection, snap: makeSnap({ reachable: false }) });
  assert.equal(offline.rows[0]?.liveState, "daemon-offline");
  const pending = deriveRelayDetails({ inspection, snap: makeSnap() });
  assert.equal(pending.rows[0]?.liveState, "pending-reload");
  assert.doesNotMatch(pending.summaryText, /其余连接中/);

  // 本地身份刚改过时，旧连接不能冒充新设备的在线状态。
  const changed = deriveRelayDetails({
    inspection,
    snap: makeSnap({ connect: { bases: [], relays: [{ state: "connected", base: `${first.normalizedUrl}/d/old` }] } }),
  });
  assert.equal(changed.rows[0]?.liveState, "pending-reload");
  assert.equal(changed.rows[2]?.fromRuntimeOnly, true);
  assert.equal(changed.rows[2]?.liveState, "connected");
  const stopping = deriveRelayDetails({ inspection: { ...inspection, enabled: false }, snap });
  assert.equal(stopping.connectedCount, 1);
  assert.match(stopping.rows[0]?.liveLabel ?? "", /已连接.*停用/);
});

test("inspectRelayConfig: 能精确定位跳号、短密钥与设备 ID 不匹配而不崩溃", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-relay-broken-"));
  tempDirs.push(root);
  const envFile = join(root, ".env");
  const deviceKey = generateDeviceKey();

  writeFileSync(
    envFile,
    [
      "RELAY_ENABLED=weird",
      "RELAY_DEVICE_ID=wrongdeviceid0000000",
      `RELAY_DEVICE_KEY=${deviceKey}`,
      "RELAY_URL=http://not-local.example.com",
      "RELAY_SECRET=short",
      "RELAY_URL_3=https://relay-3.example.com",
      "RELAY_SECRET_3=valid-secret-value-1234567890",
    ].join("\n") + "\n",
  );

  const inspection = inspectRelayConfig(envFile);
  assert.equal(inspection.deviceIdMismatch, true);
  assert.match(inspection.globalError ?? "", /RELAY_ENABLED/);
  assert.match(inspection.globalError ?? "", /跳号/);
  assert.match(inspection.globalError ?? "", /不一致/);
  assert.match(inspection.entries[0]?.validationError ?? "", /地址不合法/);
  assert.match(inspection.entries[0]?.validationError ?? "", /密钥不合法/);
});

test("deriveEmbeddedTailscale + classifyCandidateBases: 区分内置节点穿透回环与局域网受限", () => {
  const embeddedBase = "http://100.88.10.20:8787";
  const snap = makeSnap({
    embedded: { state: "running", enabled: true, base: embeddedBase },
    connect: { bases: [embeddedBase, "http://192.168.1.9:8787", "https://mac.example.ts.net"], relays: [] },
  });

  const tsView = deriveEmbeddedTailscale({ supported: true, snap });
  assert.equal(tsView.state, "running");
  assert.equal(tsView.tone, "ok");
  assert.equal(tsView.base, embeddedBase);

  const classified = classifyCandidateBases({
    bases: snap.connect!.bases,
    embeddedBase,
    listenHost: "127.0.0.1",
    relays: [],
  });
  assert.equal(classified.loopbackBlocksLan, true);
  assert.equal(classified.entries[0]?.kind, "embedded-tailscale");
  assert.equal(classified.entries[0]?.tone, "ok");
  assert.equal(classified.entries[1]?.kind, "lan");
  assert.equal(classified.entries[1]?.tone, "warn");
  assert.equal(classified.entries[2]?.kind, "tailscale-serve");
  assert.equal(classified.entries[2]?.tone, "ok");
});

test("applySessionFrame: 正确处理流式增量、旧轮次隔离、任务与 Steer revision、权限与用量事件", () => {
  const sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  let state = createInitialFeedState(sid, "idle");

  // 启动 run-1 并流式推送
  state = applySessionFrame(state, { type: "run", sessionId: sid, runId: "run-1", state: "started", permissionMode: "auto" });
  assert.equal(state.status, "daemon-driving");
  assert.equal(state.activeRunId, "run-1");
  assert.equal(state.requestedPermissionMode, "auto");

  state = applySessionFrame(state, {
    type: "permission-mode",
    sessionId: sid,
    runId: "run-1",
    requestedMode: "auto",
    effectiveMode: "default",
  });
  assert.equal(state.effectivePermissionMode, "default");

  state = applySessionFrame(state, { type: "stream", sessionId: sid, key: "msg1:0", offset: 0, text: "你好" });
  state = applySessionFrame(state, { type: "stream", sessionId: sid, key: "msg1:0", offset: 2, text: "，世界", done: true });
  assert.equal(state.streams["msg1:0"]?.text, "你好，世界");

  // 正式 assistant 消息到达后自动清理同 apiMessageId 流草稿
  state = applySessionFrame(state, {
    type: "message",
    sessionId: sid,
    message: {
      seq: 2,
      blockIndex: 0,
      uuid: "u2",
      apiMessageId: "msg1",
      role: "assistant",
      kind: "text",
      text: "你好，世界",
    },
  });
  assert.equal(state.streams["msg1:0"], undefined);
  assert.equal(state.messages.length, 1);

  // 乱序补拉 seq=1 保持按 (seq, blockIndex) 升序且去重
  const merged = mergeTranscriptMessages(state.messages, [
    { seq: 1, blockIndex: 0, uuid: "u1", role: "user", kind: "text", text: "打个招呼" },
    { seq: 2, blockIndex: 0, uuid: "u2", apiMessageId: "msg1", role: "assistant", kind: "text", text: "你好，世界" },
  ]);
  assert.deepEqual(merged.map((m) => m.seq), [1, 2]);

  // 旧轮次 run-0 的迟到 done 绝不能清掉当前活跃的 run-1
  state = applySessionFrame(state, { type: "run", sessionId: sid, runId: "run-0", state: "done" });
  assert.equal(state.activeRunId, "run-1");

  // Steer 与 Task 按更高 revision 更新，忽略过期低 revision
  state = applySessionFrame(state, {
    type: "steer",
    sessionId: sid,
    runId: "run-1",
    clientMessageId: "c1",
    text: "新文案",
    state: "delivered",
    revision: 2,
  });
  state = applySessionFrame(state, {
    type: "steer",
    sessionId: sid,
    runId: "run-1",
    clientMessageId: "c1",
    text: "旧文案",
    state: "queued",
    revision: 1,
  });
  assert.equal(state.steering[0]?.text, "新文案");
  assert.equal(state.steering[0]?.state, "delivered");

  state = applySessionFrame(state, {
    type: "task",
    sessionId: sid,
    runId: "run-1",
    taskId: "t1",
    revision: 3,
    status: "running",
    description: "跑单测",
  });
  state = applySessionFrame(state, {
    type: "task",
    sessionId: sid,
    runId: "run-1",
    taskId: "t1",
    revision: 2,
    status: "running",
    description: "旧描述",
  });
  assert.equal(state.tasks[0]?.description, "跑单测");
});
