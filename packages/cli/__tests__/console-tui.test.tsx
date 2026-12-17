import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import React from "react";
import { render } from "ink-testing-library";

import type {
  ApprovalCard,
  Decision,
  ServerFrame,
  SessionSummary,
  TailscaleStatus,
  TurnOptions,
} from "../src/api.js";
import type { ConfigValue } from "../src/config.js";
import { CONFIG_FIELDS } from "../src/config.js";
import { resumeInTerminal } from "../src/daemon-control.js";
import type { RelayConfigInspection } from "../src/relay.js";
import { App, type TuiExit } from "../src/tui/App.js";
import type { DaemonSnapshot, TuiDeps } from "../src/tui/deps.js";

async function waitForText(getFrame: () => string | undefined, pattern: RegExp, label = String(pattern)): Promise<string> {
  for (let i = 0; i < 60; i += 1) {
    const frame = getFrame() ?? "";
    if (pattern.test(frame)) {
      // Ink 在绘制之后的 effect 中绑定 useInput，等焦点切换完成再发下一个按键。
      await nextTurn();
      return frame;
    }
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}.\nLast frame:\n${getFrame() ?? "(empty)"}`);
}

function makeFixtureDeps(overrides: Partial<TuiDeps> = {}) {
  const frameHandlers = new Set<(frame: ServerFrame) => void>();
  const sentCalls: Array<{ sessionId: string; text: string; options?: TurnOptions }> = [];
  const steerCalls: Array<{ sessionId: string; text: string; runId?: string }> = [];
  const sendNowCalls: Array<{ sessionId: string; clientMessageId: string; runId: string }> = [];
  const compactCalls: Array<{ sessionId: string; instructions?: string }> = [];
  const rewindCalls: Array<{ sessionId: string; userMessageId: string; dryRun: boolean }> = [];
  const stoppedTasks: Array<{ sessionId: string; taskId: string }> = [];
  const decisions: Array<{ id: string; decision: Decision }> = [];
  const relayCalls: string[][] = [];
  let upCalled = 0;
  let tsState: TailscaleStatus = { state: "disabled", enabled: false };
  const openedUrls: string[] = [];

  const sessionA: SessionSummary = {
    sessionId: "11111111-1111-4111-8111-111111111111",
    cwd: "/Users/dev/claude-remote",
    projectDirName: "claude-remote",
    title: "重构 cr 终端控制台",
    lastPreview: "检查 SDK 功能",
    lastActiveAt: Date.now() - 60_000,
    sizeBytes: 2048,
    status: "idle",
  };

  const relayInspection: RelayConfigInspection = {
    envFile: "/tmp/fixture/.env",
    configured: true,
    enabled: true,
    deviceId: "abcdefghijklmnopqrst",
    deviceKeyConfigured: true,
    deviceKeyValid: true,
    deviceKeyMasked: "dkey••••••••9999",
    deviceKeyRaw: "dkey_raw_private_key_value_9999",
    deviceIdMismatch: false,
    entries: [
      {
        index: 1,
        urlKey: "RELAY_URL",
        secretKey: "RELAY_SECRET",
        rawUrl: "https://relay-sh.example.com",
        normalizedUrl: "https://relay-sh.example.com",
        mobileBase: "https://relay-sh.example.com/d/abcdefghijklmnopqrst",
        secretMasked: "sec1••••••••abcd",
        secretLength: 28,
        secretRaw: "sec1_full_plain_secret_0abcd",
      },
      {
        index: 2,
        urlKey: "RELAY_URL_2",
        secretKey: "RELAY_SECRET_2",
        rawUrl: "https://relay-sg.example.com",
        normalizedUrl: "https://relay-sg.example.com",
        mobileBase: "https://relay-sg.example.com/d/abcdefghijklmnopqrst",
        secretMasked: "sec2••••••••ef01",
        secretLength: 30,
        secretRaw: "sec2_full_plain_secret_00ef01",
      },
    ],
  };

  const snap: DaemonSnapshot = {
    launchd: { loaded: false, installed: false },
    hosting: "attached",
    pid: 5150,
    uptimeMs: 300_000,
    reachable: true,
    unauthorized: false,
    version: "0.3.0",
    claudeCliVersion: "2.1.257",
    daemonId: "99999999-8888-4777-8666-555555555555",
    adminSocketOk: true,
    sessions: [sessionA],
    totalSessions: 1,
    pending: [],
    connect: {
      bases: [
        "https://relay-sh.example.com/d/abcdefghijklmnopqrst",
        "https://relay-sg.example.com/d/abcdefghijklmnopqrst",
      ],
      relays: [
        {
          state: "connected",
          base: "https://relay-sh.example.com/d/abcdefghijklmnopqrst",
          since: Date.now() - 120_000,
        },
        {
          state: "error",
          base: "https://relay-sg.example.com/d/abcdefghijklmnopqrst",
          error: "auth",
          since: Date.now() - 30_000,
        },
      ],
    },
  };

  const configValues: ConfigValue[] = CONFIG_FIELDS.map((field) => ({
    field,
    value: field.key === "BRIDGE_PORT" ? "8787" : undefined,
  }));

  const deps: TuiDeps = {
    baseUrl: "http://127.0.0.1:8787",
    listenHost: "127.0.0.1",
    ownsDaemon: () => true,
    e2eeEnabled: true,
    copyToClipboard: async () => {},
    api: {
      sessions: async () => ({ sessions: [sessionA], total: 1 }),
      search: async () => ({ results: [], truncated: false }),
      messages: async () => ({
        messages: [
          { seq: 1, blockIndex: 0, uuid: "m1", role: "user", kind: "text", text: "你好 Claude" },
          { seq: 2, blockIndex: 0, uuid: "m2", role: "assistant", kind: "text", text: "你好！已准备好。" },
        ],
        hasMore: false,
        firstSeq: 1,
      }),
      send: async (sessionId, text, options) => {
        sentCalls.push({ sessionId, text, ...(options ? { options } : {}) });
        return { runId: "22222222-2222-4222-8222-222222222222" };
      },
      steer: async (sessionId, text, opts) => {
        steerCalls.push({ sessionId, text, ...(opts?.runId ? { runId: opts.runId } : {}) });
        return {
          sessionId,
          runId: opts?.runId ?? "22222222-2222-4222-8222-222222222222",
          clientMessageId: "44444444-4444-4444-8444-444444444444",
          text,
          state: "queued",
          revision: 1,
        };
      },
      sendSteerNow: async (sessionId, clientMessageId, runId) => {
        sendNowCalls.push({ sessionId, clientMessageId, runId });
        return { sessionId, runId, clientMessageId, text: "优先补充", state: "queued", revision: 2 };
      },
      compact: async (sessionId, instructions) => {
        compactCalls.push({ sessionId, ...(instructions ? { instructions } : {}) });
        return {
          sessionId,
          runId: "55555555-5555-4555-8555-555555555555",
          clientMessageId: "66666666-6666-4666-8666-666666666666",
          state: "compacting",
        };
      },
      checkpoints: async () => ({
        checkpoints: [
          {
            userMessageId: "77777777-7777-4777-8777-777777777777",
            preview: "修改配置文件前",
            trackedFiles: ["src/index.ts"],
          },
        ],
      }),
      rewind: async (sessionId, userMessageId, dryRun = true) => {
        rewindCalls.push({ sessionId, userMessageId, dryRun });
        return { canRewind: true, filesChanged: ["src/index.ts"], insertions: 3, deletions: 8 };
      },
      subagentRoles: async () => ({
        cwd: "/Users/dev/claude-remote",
        cliVersion: "2.1.257",
        globalModelOverridesRoles: false,
        probeStatus: "static-only",
        roles: [
          {
            roleId: "role-reviewer-0001",
            name: "code-reviewer",
            source: "project",
            status: "loaded",
            toolsSummary: "restricted",
            editable: true,
            declaredModel: "sonnet",
            revision: "rev-sha-1",
          },
        ],
      }),
      stopTask: async (sessionId, taskId) => {
        stoppedTasks.push({ sessionId, taskId });
        return { sessionId, runId: "22222222-2222-4222-8222-222222222222", taskId, revision: 2, status: "running", stopRequested: true };
      },
      abort: async () => ({ status: "aborted" }),
      sessionState: async (sessionId) => ({ sessionId, status: "idle", activeRunId: null }),
      pending: async () => [],
      decide: async (id, decision) => {
        decisions.push({ id, decision });
        return { status: "allowed" };
      },
      models: async () => ({
        defaultModel: "sonnet",
        models: [
          { id: "claude-opus-4-6", alias: "opus", displayName: "Claude Opus 4.6" },
          { id: "claude-sonnet-4-6", alias: "sonnet", displayName: "Claude Sonnet 4.6" },
        ],
      }),
      effortLevels: async () => ({ levels: ["low", "medium", "high", "max"], verified: true }),
      commands: async () => ({
        status: "available",
        source: "sdk_discovery",
        commands: [
          { name: "review", kind: "skill", availability: "available", description: "代码审查 Skill", argumentHint: "[path]" },
        ],
      }),
      context: async () => ({
        status: "available",
        source: "transcript",
        context: { model: "claude-sonnet-4-6", totalTokens: 42_000, maxTokens: 200_000, percentage: 21 },
      }),
      usage: async () => ({
        sessionId: sessionA.sessionId,
        sdkSession: { total_cost_usd: 0.125 },
      }),
      btw: async (_sid, question) => ({
        sessionId: sessionA.sessionId,
        question,
        answer: "这是一个只读旁白回答。",
      }),
      forkSession: async (sid, title) => ({
        sessionId: "33333333-3333-4333-8333-333333333333",
        parentSessionId: sid,
        ...(title ? { title } : { title: "新分支会话" }),
      }),
    },
    snapshot: async () => snap,
    connect: (handlers) => {
      handlers.onConnection?.(true);
      frameHandlers.add(handlers.onFrame);
      return {
        subscribe: () => {},
        unsubscribe: () => {},
        close: () => {
          frameHandlers.delete(handlers.onFrame);
        },
      };
    },
    control: {
      available: true,
      up: async () => {
        upCalled += 1;
        snap.reachable = true;
        return true;
      },
      down: async () => {},
      restart: async () => true,
    },
    relay: async (args, out) => {
      relayCalls.push(args);
      out(`✓ 执行 relay ${args.join(" ")}`);
      return 0;
    },
    inspectRelays: () => relayInspection,
    probeRelayUrl: async () => ({ ok: true, latencyMs: 18, detail: "/healthz 正常响应" }),
    pair: async () => ({
      qr: "[MOCK-QR]",
      bases: ["https://relay-sh.example.com/d/abcdefghijklmnopqrst"],
      token: "secret-bridge-token-value-123456",
    }),
    configureTailscale: async () => ({ base: "https://mac.example.ts.net", refreshed: true }),
    embedded: {
      status: async () => tsState,
      login: async () => {
        tsState = {
          state: "needs-login",
          enabled: true,
          authURL: "https://login.tailscale.com/a/fixture123",
        };
        setTimeout(() => {
          tsState = {
            state: "running",
            enabled: true,
            base: "http://100.99.88.77:8787",
          };
        }, 60);
        return tsState;
      },
      off: async () => {
        tsState = { state: "disabled", enabled: false };
        return tsState;
      },
      openBrowser: async (url) => {
        openedUrls.push(url);
      },
    },
    readLogTail: () => ["[daemon] listening on 127.0.0.1:8787", "[relay] relay-sh connected"],
    config: {
      read: () => configValues,
      set: () => {},
      rotateToken: () => {},
    },
    ...overrides,
  };

  return {
    deps,
    snap,
    sentCalls,
    steerCalls,
    sendNowCalls,
    compactCalls,
    rewindCalls,
    stoppedTasks,
    decisions,
    relayCalls,
    openedUrls,
    getUpCalled: () => upCalled,
    emitFrame: (frame: ServerFrame) => {
      for (const fn of frameHandlers) fn(frame);
    },
  };
}

test("总览展示在线指标与每个 Relay，键盘导航可进入原生 Claude CLI", async () => {
  const ctx = makeFixtureDeps();
  ctx.snap.totalSessions = 300;
  const exits: TuiExit[] = [];
  const screen = render(<App deps={ctx.deps} onExit={(r) => exits.push(r)} />);
  try {
    const home = await waitForText(() => screen.lastFrame(), /最近会话[\s\S]*重构 cr 终端控制台/);
    assert.match(home, /运行中仅统计最近 1 条/);
    assert.match(home, /│ 300 +│ │ 0 +│ │ 0 +│/);
    assert.match(home, /PID 5150/);
    assert.match(home, /管理 Socket 正常/);
    assert.match(home, /relay-sh\.example\.com.*已连接/);
    assert.match(home, /relay-sg\.example\.com.*密钥错误/);
    assert.doesNotMatch(home, /full_plain_secret|secret-bridge-token/);
    assert.ok(home.split("\n").length <= 32, home);
    const session = ctx.snap.sessions[0];
    assert.ok(session);
    ctx.emitFrame({ type: "status", sessionId: session.sessionId, status: "terminal-driving" });
    await waitForText(() => screen.lastFrame(), /│ 300 +│ │ 1 +│ │ 0 +│[\s\S]*终端占用/);
    ctx.emitFrame({ type: "status", sessionId: session.sessionId, status: "idle" });
    screen.stdin.write("?");
    await waitForText(() => screen.lastFrame(), /快捷键帮助/);
    screen.stdin.write("/");
    await waitForText(() => screen.lastFrame(), /打开会话/);
    screen.stdin.write("\x1b[B");
    await waitForText(() => screen.lastFrame(), /❯ 打开会话/);
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /会话列表/);
    screen.stdin.write("\r");
    await delay(60);
    assert.deepEqual(exits, [{ kind: "open", session }]);
    assert.equal(ctx.sentCalls.length, 0);
  } finally {
    screen.unmount();
  }
});

test("侧栏连续切换立即显示栏目，浏览时不触发审批、配对或其他栏目操作", async () => {
  const ctx = makeFixtureDeps();
  ctx.snap.pending = [{ sessionId: "another", interactionId: "review", kind: "approval",
    toolName: "Read", prompt: "是否读取？", input: {}, expiresAt: Date.now() + 60_000 }];
  const pair = ctx.deps.pair;
  let pairReads = 0;
  ctx.deps.pair = (signal) => { pairReads++; return pair(signal); };
  const exits: TuiExit[] = [];
  const screen = render(<App deps={ctx.deps} onExit={(r) => exits.push(r)} />);
  try {
    await waitForText(screen.lastFrame, /PID 5150/);
    for (const [key, selected, content, action] of [
      ["\x1b[B", /▌ ◱ 会话/, /会话列表/, "o"], ["j", /▌ ◇ 审批/, /待处理队列/, "y"],
      ["j", /▌ ⌘ 连接/, /❯ Relay #1/, "v"], ["\x1b[B", /▌ ▯ 设备/, /配对二维码/, "v"],
      ["j", /▌ ▤ 日志/, /实时日志/], ["j", /▌ ⚙ 设置/, /Daemon 配置项/, "u"],
      ["j", /▌ ◫ 总览/, /最近会话/], ["\x1b[A", /▌ ⚙ 设置/, /Daemon 配置项/],
      ["\x1b[H", /▌ ◫ 总览/, /最近会话/], ["\x1b[F", /▌ ⚙ 设置/, /Daemon 配置项/],
      ["k", /▌ ▤ 日志/, /实时日志/], ["k", /▌ ▯ 设备/, /配对二维码/],
    ] as const) {
      screen.stdin.write(key);
      const frame = await waitForText(screen.lastFrame, selected);
      assert.match(frame, content);
      assert.doesNotMatch(frame, /MOCK-QR|secret-bridge-token|full_plain_secret/);
      if (action) {
        screen.stdin.write(action);
        await nextTurn();
      }
    }
    assert.equal(pairReads, 0);
    assert.equal(ctx.getUpCalled(), 0);
    assert.deepEqual(ctx.decisions, []);
    assert.deepEqual(exits, []);
    screen.stdin.write("\x1b[C");
    await waitForText(screen.lastFrame, /MOCK-QR/);
    assert.equal(pairReads, 1);
    screen.stdin.write("\x1b");
    const devices = await waitForText(screen.lastFrame, /▌ ▯ 设备/);
    assert.doesNotMatch(devices, /MOCK-QR/);
    screen.stdin.write("k");
    await waitForText(screen.lastFrame, /▌ ⌘ 连接/);
    screen.stdin.write("?");
    await waitForText(screen.lastFrame, /快捷键帮助/);
    screen.stdin.write("\x1b");
    await waitForText(screen.lastFrame, /❯ Relay #1/);
    screen.stdin.write("\r");
    await waitForText(screen.lastFrame, /Esc 侧栏/);
    screen.stdin.write("j");
    await waitForText(screen.lastFrame, /❯ Relay #2/);
  } finally { screen.unmount(); }
});

test("侧栏回车只移交焦点，下一次回车才续接会话", async () => {
  const ctx = makeFixtureDeps();
  const exits: TuiExit[] = [];
  const screen = render(<App deps={ctx.deps} onExit={(r) => exits.push(r)} />);
  try {
    await waitForText(screen.lastFrame, /PID 5150/);
    screen.stdin.write("j");
    await waitForText(screen.lastFrame, /会话列表/);
    screen.stdin.write("\r");
    await waitForText(screen.lastFrame, /Esc 侧栏/);
    assert.deepEqual(exits, []);
    screen.stdin.write("\r");
    await nextTurn();
    assert.deepEqual(exits, [{ kind: "open", session: ctx.snap.sessions[0] }]);
  } finally { screen.unmount(); }
});

test("命令搜索独占按键，无结果时回车不执行，Esc 恢复原来的菜单焦点", async () => {
  const ctx = makeFixtureDeps();
  const exits: TuiExit[] = [];
  let snapshots = 0;
  ctx.deps.snapshot = async () => { snapshots++; return ctx.snap; };
  const screen = render(<App deps={ctx.deps} onExit={(r) => exits.push(r)} />);
  try {
    await waitForText(screen.lastFrame, /PID 5150/);
    screen.stdin.write("j");
    await waitForText(screen.lastFrame, /▌ ◱ 会话/);
    screen.stdin.write("/");
    await waitForText(screen.lastFrame, /❯ 刷新总览/);
    for (const key of ["q", "1", "r", "?", "j", "k", "\t", "\r"]) {
      screen.stdin.write(key);
      await nextTurn();
    }
    const empty = await waitForText(screen.lastFrame, /q1r\?jk█/);
    assert.match(empty, /没有匹配的命令/);
    assert.deepEqual(exits, []);
    assert.equal(snapshots, 1);
    screen.stdin.write("\x1b");
    const restored = await waitForText(screen.lastFrame, /会话列表/);
    assert.match(restored, /▌ ◱ 会话/);
    screen.stdin.write("\r");
    await waitForText(screen.lastFrame, /Esc 侧栏/);
    screen.stdin.write("2");
    await waitForText(screen.lastFrame, /❯ Relay #1/);
  } finally { screen.unmount(); }
});

test("命令支持带空格的描述搜索、整字退格和中文筛选，重新打开时清空查询", async () => {
  const ctx = makeFixtureDeps();
  const screen = render(<App deps={ctx.deps} onExit={() => {}} />);
  try {
    await waitForText(screen.lastFrame, /PID 5150/);
    screen.stdin.write("/");
    await waitForText(screen.lastFrame, /输入命令名称/);
    for (const key of ["claude", " ", "cli", "e\u0301"]) {
      screen.stdin.write(key);
      await nextTurn();
    }
    await waitForText(screen.lastFrame, /没有匹配的命令/);
    screen.stdin.write("\x7f");
    await waitForText(screen.lastFrame, /claude cli█[\s\S]*❯ 打开会话/);
    screen.stdin.write("\x1b");
    await waitForText(screen.lastFrame, /最近会话/);
    screen.stdin.write("/");
    await waitForText(screen.lastFrame, /输入命令名称/);
    screen.stdin.write("连接");
    const match = await waitForText(screen.lastFrame, /❯ 打开连接/);
    assert.doesNotMatch(match, /打开会话|刷新总览/);
    screen.stdin.write("\r");
    await waitForText(screen.lastFrame, /❯ Relay #1/);
    assert.deepEqual(ctx.decisions, []);
  } finally { screen.unmount(); }
});

test("快照与实时审批按请求 ID 合并，不丢失其他会话的待审批，也不恢复已处理的请求", async () => {
  const ctx = makeFixtureDeps();
  const card: ApprovalCard = { sessionId: "another", interactionId: "keep", kind: "approval",
    toolName: "Read", prompt: "是否读取？", input: {}, expiresAt: Date.now() + 60_000 };
  ctx.snap.pending = [card, { ...card, interactionId: "resolved" }];
  let resolve: (snapshot: DaemonSnapshot) => void = () => assert.fail("快照尚未请求");
  const promise = new Promise<DaemonSnapshot>((done) => { resolve = done; });
  ctx.deps.snapshot = () => promise;
  const screen = render(<App deps={ctx.deps} onExit={() => {}} />);
  try {
    await waitForText(screen.lastFrame, /最近会话/);
    ctx.emitFrame({ type: "approval.resolved", interactionId: "resolved", status: "denied" });
    ctx.emitFrame({ type: "approval", interaction: { ...card, interactionId: "new" } });
    resolve(ctx.snap);
    const home = await waitForText(screen.lastFrame, /PID 5150/);
    assert.match(home, /│ 1 +│ │ 0 +│ │ 2 +│/);
    assert.match(home, /◇ 审批\(2\) +4/);
    assert.deepEqual(ctx.decisions, []);
  } finally { screen.unmount(); }
});

test("原生续接复查占用、待审批与请求失败，离开页面取消尚未完成的交接", async () => {
  const ctx = makeFixtureDeps();
  const api = ctx.deps.api;
  const session = ctx.snap.sessions[0];
  assert.ok(api && session);
  const exits: TuiExit[] = [];
  const screen = render(<App deps={ctx.deps} initialView="sessions" onExit={(r) => exits.push(r)} />);
  try {
    await waitForText(() => screen.lastFrame(), /重构 cr 终端控制台/);
    api.sessionState = async (sessionId) => ({ sessionId, status: "daemon-driving", activeRunId: "run" });
    screen.stdin.write("o");
    await waitForText(() => screen.lastFrame(), /会话正在运行或已被占用/);
    api.sessionState = async (sessionId) => ({ sessionId, status: "idle", activeRunId: null });
    api.pending = async () => [{ sessionId: session.sessionId, interactionId: "test", kind: "approval",
      toolName: "Read", prompt: "是否读取？", input: {}, expiresAt: Date.now() + 1000 }];
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /会话有待审批请求/);
    api.pending = async () => { throw new Error("offline"); };
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /已取消续接/);
    let release: () => void = () => assert.fail("未发起审批检查");
    api.pending = () => new Promise((resolve) => { release = () => resolve([]); });
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /正在确认会话是否空闲/);
    ctx.emitFrame({ type: "status", sessionId: session.sessionId, status: "terminal-driving" });
    await waitForText(() => screen.lastFrame(), /会话状态已变化/);
    release();
    ctx.emitFrame({ type: "status", sessionId: session.sessionId, status: "idle" });
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /正在确认会话是否空闲/);
    screen.stdin.write("\x1b");
    await waitForText(() => screen.lastFrame(), /最近会话/);
    release();
    await delay(50);
    assert.deepEqual(exits, []);
    assert.deepEqual(ctx.decisions, []);
  } finally {
    screen.unmount();
  }
});

test("原生 Claude 进程接收原目录与精确的 --resume 参数，目录丢失时不回退", { skip: process.platform === "win32" }, async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "cr resume-")));
  const originalBin = process.env.CLAUDE_BIN;
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const env = join(cwd, ".env");
  try {
    const bin = join(cwd, "fake claude");
    writeFileSync(bin, ["#!/usr/bin/env node",
      `const cwdMatches = process.cwd() === ${JSON.stringify(cwd)};`,
      `const argsMatch = JSON.stringify(process.argv.slice(2)) === '${JSON.stringify(["--resume", sessionId])}';`,
      "process.exit(cwdMatches && argsMatch ? 7 : 1);",
    ].join("\n"), { mode: 0o700 });
    process.env.CLAUDE_BIN = bin;
    assert.equal(await resumeInTerminal({ cwd, sessionId }, env), 7);
    for (const invalid of ["", ".", join(cwd, "missing"), bin]) {
      await assert.rejects(resumeInTerminal({ cwd: invalid, sessionId }, env), /原目录不可用/);
    }
  } finally {
    if (originalBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = originalBin;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("紧凑窗口保留状态、导航与逐条 Relay 诊断，HTTP 探测不覆盖连接状态", async () => {
  const ctx = makeFixtureDeps({ probeRelayUrl: async () => { throw new Error("探测超时"); } });
  ctx.snap.embedded = { state: "disabled", enabled: false };
  const screen = render(<App deps={ctx.deps} onExit={() => {}} />);
  try {
    await waitForText(screen.lastFrame, /PID 5150/);
    for (const [columns, rows] of [[48, 24], [52, 24], [96, 30], [80, 24]] as const) {
      Object.defineProperties(screen.stdout, {
        columns: { value: columns, configurable: true }, rows: { value: rows, configurable: true },
      });
      screen.stdout.emit("resize");
      const home = await waitForText(screen.lastFrame, new RegExp(`\\n  ─{${columns - 4}}\\n`));
      assert.match(home, /总览[\s\S]*PID 5150[\s\S]*最近会话[\s\S]*↑↓ 切换/);
      assert.match(home, /q 退出 +\? 帮助/);
      assert.match(home, /relay-sg\.example\.com.*密钥错误/);
      assert.ok(home.split("\n").length < rows, home);
      screen.stdin.write("?");
      const help = await waitForText(screen.lastFrame, /快捷键帮助/);
      assert.match(help, /SDK 工作台/);
      assert.doesNotMatch(help, /…/);
      assert.ok(help.split("\n").length < rows, help);
      screen.stdin.write("/");
      const palette = await waitForText(screen.lastFrame, /打开设置/);
      assert.ok(palette.split("\n").length < rows, palette);
      screen.stdin.write("文".repeat(100) + "末尾");
      const query = await waitForText(screen.lastFrame, /末尾█/);
      assert.match(query, /没有匹配的命令/);
      assert.ok(query.split("\n").length < rows, query);
      screen.stdin.write("\x1b");
      await waitForText(screen.lastFrame, /最近会话/);
      for (const marker of [/会话列表/, /全局待决审批与问答队列/, /❯ Relay #1/, /配对二维码/, /实时日志/, /Daemon 配置项/]) {
        screen.stdin.write("\x1b[B");
        const panel = await waitForText(screen.lastFrame, marker);
        assert.match(panel, /↑↓ 切换 +Enter\/→ 操作.*q 退出 +\? 帮助/);
        assert.ok(panel.split("\n").length < rows, panel);
        assert.doesNotMatch(panel, /按 v 查看|MOCK-QR|secret-bridge-token|full_plain_secret/);
      }
      screen.stdin.write("\x1b");
      await waitForText(screen.lastFrame, /最近会话/);
    }
    screen.stdin.write("2");
    await waitForText(screen.lastFrame, /❯ Relay #1/);
    screen.stdin.write("p");
    const first = await waitForText(screen.lastFrame, /上次 HTTP .*探测超时/);
    assert.match(first, /Relay #1.*已连接/);
    assert.ok(first.split("\n").length <= 24, first);
    screen.stdin.write("\x1b[B");
    const second = await waitForText(screen.lastFrame, /❯ Relay #2/);
    assert.match(second, /密钥错误/);
    assert.doesNotMatch(second, /Relay #1|探测超时/);
    assert.ok(second.split("\n").length <= 24, second);
    screen.stdin.write("6");
    const logs = await waitForText(screen.lastFrame, /实时日志/);
    assert.doesNotMatch(logs, /Daemon 配置项/);
    assert.ok(logs.split("\n").length <= 24, logs);
    screen.stdin.write("3");
    const settings = await waitForText(screen.lastFrame, /Daemon 配置项/);
    assert.doesNotMatch(settings, /实时日志/);
    assert.ok(settings.split("\n").length <= 24, settings);
  } finally { screen.unmount(); }
});

test("连接面板之间切换会隐藏密钥，授权链接仅在 Tailscale 可见，配对请求随页面取消", async () => {
  const ctx = makeFixtureDeps();
  assert.ok(ctx.deps.embedded);
  ctx.snap.embedded = { state: "needs-login", enabled: true };
  ctx.deps.embedded.status = async () => ({ state: "needs-login", enabled: true, authURL: "https://login.tailscale.com/a/fixture123" });
  const signals: AbortSignal[] = [];
  const pair = ctx.deps.pair;
  ctx.deps.pair = async (signal) => {
    assert.ok(signal);
    signals.push(signal);
    return pair(signal);
  };
  const screen = render(<App deps={ctx.deps} initialView="network" onExit={() => {}} />);
  try {
    await waitForText(screen.lastFrame, /已连接/);
    screen.stdin.write("v");
    await waitForText(screen.lastFrame, /sec1_full_plain_secret/);
    screen.stdin.write("]");
    const tailscale = await waitForText(screen.lastFrame, /login\.tailscale\.com\/a\/fixture123/);
    assert.doesNotMatch(tailscale, /sec1_full_plain_secret/);
    assert.equal(signals.length, 0);
    screen.stdin.write("]");
    const pairing = await waitForText(screen.lastFrame, /MOCK-QR/);
    assert.doesNotMatch(pairing, /login\.tailscale|secret-bridge-token/);
    screen.stdin.write("v");
    await waitForText(screen.lastFrame, /secret-bridge-token/);
    screen.stdin.write("r");
    await waitForText(screen.lastFrame, /已请求刷新连接状态/);
    screen.stdin.write("]");
    const relays = await waitForText(screen.lastFrame, /Relay 节点配置明细/);
    assert.doesNotMatch(relays, /sec1_full_plain_secret|secret-bridge-token|login\.tailscale/);
    assert.equal(signals.length, 2);
    assert.ok(signals.every((signal) => signal.aborted));
  } finally { screen.unmount(); }
});

test("未知审批与会话加载失败不会显示零条记录", async () => {
  const ctx = makeFixtureDeps();
  ctx.snap.pendingUnavailable = true;
  ctx.snap.sessions = [];
  delete ctx.snap.totalSessions;
  ctx.snap.error = "无法加载会话";
  const screen = render(<App deps={ctx.deps} onExit={() => {}} />);
  try {
    const frame = await waitForText(() => screen.lastFrame(), /无法加载会话/);
    assert.match(frame, /│ — +│ │ — +│ │ — +│/);
    screen.stdin.write("4");
    await waitForText(() => screen.lastFrame(), /暂时无法获取审批队列/);
    screen.stdin.write("1");
    await waitForText(() => screen.lastFrame(), /会话列表暂不可用/);
  } finally {
    screen.unmount();
  }
});

test("TUI 顶栏与守护进程页：清晰展示 Daemon 运行状态、离线告警与一键启动", async () => {
  const ctx = makeFixtureDeps();
  ctx.snap.reachable = false;
  ctx.snap.error = "端口未响应";

  let exited: TuiExit | undefined;
  const screen = render(<App deps={ctx.deps} onExit={(r) => (exited = r)} />);
  try {
    await waitForText(() => screen.lastFrame(), /Daemon 未运行/);
    assert.match(screen.lastFrame() ?? "", /端口未响应/);

    // 按 3 切换到守护进程与配置页，可见实时日志并按 u 一键启动
    screen.stdin.write("3");
    await waitForText(() => screen.lastFrame(), /Daemon 进程与安全边界状态/);
    assert.match(screen.lastFrame() ?? "", /listening on 127\.0\.0\.1:8787/);

    screen.stdin.write("u");
    await waitForText(() => screen.lastFrame(), /Daemon 运行中/);
    assert.equal(ctx.getUpCalled(), 1);
    assert.equal(exited, undefined);

    // 按 q 必须触发 onExit 并真正结束 Ink 实例
    screen.stdin.write("q");
    await delay(50);
    assert.deepEqual(exited, { kind: "quit" });
  } finally {
    screen.unmount();
  }
});

test("TUI 网络与配对页：逐节点展示 Relay 明细配置、安全显隐密钥、内置 Tailscale 一键快速连接", async () => {
  const ctx = makeFixtureDeps();
  let exited: TuiExit | undefined;
  const screen = render(<App deps={ctx.deps} onExit={(r) => (exited = r)} />);
  try {
    await waitForText(() => screen.lastFrame(), /Daemon 运行中/);

    // 按 2 切换到网络与配对页
    screen.stdin.write("2");
    const netFrame = await waitForText(() => screen.lastFrame(), /Relay 节点配置明细/);

    // 清晰显示每个节点的环境变量键、地址、手机端点、实时状态与错误原因，且默认掩码隐藏原始密钥
    assert.match(netFrame, /RELAY_URL \/ RELAY_SECRET/);
    assert.match(netFrame, /RELAY_URL_2 \/ RELAY_SECRET_2/);
    assert.match(netFrame, /https:\/\/relay-sh\.example\.com\/d\/abcdefghijklmnopqrst/);
    assert.match(netFrame, /密钥错误/);
    assert.ok(!netFrame.includes("sec1_full_plain_secret_0abcd"));
    assert.ok(!netFrame.includes("secret-bridge-token-value-123456"));

    // 按 v 展开查看 Relay 明文密钥核对配置
    screen.stdin.write("v");
    await waitForText(() => screen.lastFrame(), /sec1_full_plain_secret_0abcd/);

    // 在弹窗输入含数字与字母 q 的 URL 时，绝不会误触顶层切页或退出
    screen.stdin.write("a");
    await waitForText(() => screen.lastFrame(), /第 1\/2 步：输入服务器地址/);
    screen.stdin.write("https://q123.example.com");
    await waitForText(() => screen.lastFrame(), /q123\.example\.com/);
    assert.equal(exited, undefined);
    screen.stdin.write("\x1b"); // Esc 关闭表单
    await delay(30);

    // 按 t 一键快速连接内置 Tailscale：自动打开浏览器授权链接并轮询到就绪地址
    screen.stdin.write("t");
    await waitForText(() => screen.lastFrame(), /http:\/\/100\.99\.88\.77:8787/);
    assert.deepEqual(ctx.openedUrls, ["https://login.tailscale.com/a/fixture123"]);
  } finally {
    screen.unmount();
  }
});

test("TUI SDK 会话工作台：快速续接后支持切模型、切思考档位、轮换权限、Skills 补全、审批建议与分支", async () => {
  const ctx = makeFixtureDeps();
  const screen = render(<App deps={ctx.deps} initialView="sessions" onExit={() => {}} />);
  try {
    // 会话页直接可见会话与右侧最近消息预览
    await waitForText(() => screen.lastFrame(), /重构 cr 终端控制台/);
    await waitForText(() => screen.lastFrame(), /你好！已准备好/);

    // 按 w 接入 SDK 会话工作台
    screen.stdin.write("w");
    await waitForText(() => screen.lastFrame(), /对话记录/);
    await waitForText(() => screen.lastFrame(), /21%/); // 上下文百分比

    // 输入 / 调出斜杠命令与服务端发现的 /review Skill 自动补全
    screen.stdin.write("/rev");
    await waitForText(() => screen.lastFrame(), /\/review.*代码审查 Skill/);
    screen.stdin.write("\x1b"); // Esc 清空草稿
    await waitForText(screen.lastFrame, /发送 ▸ 输入消息/);

    // 使用 /model opus 切换模型
    screen.stdin.write("/model opus");
    await waitForText(screen.lastFrame, /发送 ▸ \/model opus/);
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /下一轮主模型已设为：opus/);

    // 使用 /effort high 切换思考强度
    screen.stdin.write("/effort high");
    await waitForText(screen.lastFrame, /发送 ▸ \/effort high/);
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /下一轮思考档位已设为：high/);

    // 使用 /perm acceptEdits 切换权限模式
    screen.stdin.write("/perm acceptEdits");
    await waitForText(screen.lastFrame, /发送 ▸ \/perm acceptEdits/);
    screen.stdin.write("\r");
    await waitForText(screen.lastFrame, /权限.*acceptEdits/);

    // 发送真实消息，断言全部 SDK 覆盖参数准确传给 api.send
    screen.stdin.write("请执行架构检查");
    await waitForText(screen.lastFrame, /发送 ▸ 请执行架构检查/);
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /已发送/);

    assert.equal(ctx.sentCalls.length, 1);
    assert.equal(ctx.sentCalls[0]?.text, "请执行架构检查");
    assert.equal(ctx.sentCalls[0]?.options?.model, "opus");
    assert.equal(ctx.sentCalls[0]?.options?.effort, "high");
    assert.equal(ctx.sentCalls[0]?.options?.permissionMode, "acceptEdits");

    // 实时收到带权限规则建议的审批帧，按 a 批准并应用 SDK 建议
    const approval: ApprovalCard = {
      interactionId: "int-sdk-1",
      sessionId: "11111111-1111-4111-8111-111111111111",
      kind: "approval",
      toolName: "Bash",
      input: { command: "pnpm test" },
      prompt: "允许运行测试吗？",
      expiresAt: Date.now() + 120_000,
      suggestions: [
        { id: "sug-session-1", destination: "session", type: "addRules", description: "本会话允许 pnpm test" },
      ],
    };
    ctx.emitFrame({ type: "approval", interaction: approval });
    await waitForText(() => screen.lastFrame(), /本会话允许 pnpm test/);

    screen.stdin.write("a");
    await waitForText(() => screen.lastFrame(), /已批准 Bash/);
    assert.equal(ctx.decisions.length, 1);
    assert.deepEqual(ctx.decisions[0], {
      id: "int-sdk-1",
      decision: { decision: "allow_once", applySuggestionIds: ["sug-session-1"] },
    });
  } finally {
    screen.unmount();
  }
});

test("TUI SDK 高级能力：子代理角色覆盖、后台任务停止、运行中 Steer 插队、/compact、/rewind 与 /btw", async () => {
  const ctx = makeFixtureDeps();
  const screen = render(<App deps={ctx.deps} initialView="sessions" onExit={() => {}} />);
  try {
    await waitForText(() => screen.lastFrame(), /重构 cr 终端控制台/);
    screen.stdin.write("w");
    await waitForText(() => screen.lastFrame(), /对话记录/);

    // 1. 打开 /subagents 抽屉覆盖 code-reviewer 角色模型，并切到子标签页停止运行中后台任务
    ctx.emitFrame({
      type: "task",
      sessionId: "11111111-1111-4111-8111-111111111111",
      runId: "22222222-2222-4222-8222-222222222222",
      taskId: "task-bg-1",
      revision: 1,
      status: "running",
      subagentType: "explore",
      description: "扫描代码库",
    });

    screen.stdin.write("/subagents");
    await waitForText(screen.lastFrame, /发送 ▸ \/subagents/);
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /code-reviewer/);
    screen.stdin.write("\r"); // 覆盖角色模型为列表中第一项 opus
    await waitForText(() => screen.lastFrame(), /opus \(已覆盖\)/);

    screen.stdin.write("]"); // 切换到后台任务子页
    await waitForText(() => screen.lastFrame(), /扫描代码库/);
    screen.stdin.write("x"); // 停止该任务
    await waitForText(() => screen.lastFrame(), /已请求停止后台任务 task-bg-1/);
    assert.deepEqual(ctx.stoppedTasks, [{ sessionId: "11111111-1111-4111-8111-111111111111", taskId: "task-bg-1" }]);
    screen.stdin.write("\x1b"); // 关闭抽屉
    await waitForText(screen.lastFrame, /^(?![\s\S]*子代理模型覆盖与后台任务中心)[\s\S]*发送 ▸ 输入消息/);

    // 2. /rewind 检查点 dryRun 预览与确认执行
    screen.stdin.write("/rewind");
    await waitForText(screen.lastFrame, /发送 ▸ \/rewind/);
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /修改配置文件前/);
    screen.stdin.write("\r"); // dryRun 预览
    await waitForText(() => screen.lastFrame(), /可回退：预计变更 1 个文件/);
    screen.stdin.write("y"); // 确认执行回退
    await waitForText(screen.lastFrame, /^(?![\s\S]*SDK 文件检查点与安全回退)[\s\S]*已回退文件至检查点/);
    assert.deepEqual(ctx.rewindCalls, [
      {
        sessionId: "11111111-1111-4111-8111-111111111111",
        userMessageId: "77777777-7777-4777-8777-777777777777",
        dryRun: true,
      },
      {
        sessionId: "11111111-1111-4111-8111-111111111111",
        userMessageId: "77777777-7777-4777-8777-777777777777",
        dryRun: false,
      },
    ]);

    // 3. /compact 带重点说明直接触发压缩
    screen.stdin.write("/compact 保留接口契约");
    await waitForText(screen.lastFrame, /保留接口契约/);
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /已启动带重点说明的上下文压缩/);
    assert.deepEqual(ctx.compactCalls, [
      { sessionId: "11111111-1111-4111-8111-111111111111", instructions: "保留接口契约" },
    ]);

    // 4. /btw 旁白只读问答
    screen.stdin.write("/btw 总结当前上下文");
    await waitForText(screen.lastFrame, /总结当前上下文/);
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /这是一个只读旁白回答/);
    screen.stdin.write("\x1b");
    await waitForText(screen.lastFrame, /^(?![\s\S]*旁白只读问答)[\s\S]*发送 ▸ 输入消息/);

    // 5. 运行中 Steer 队列与 Ctrl+S 立即插队发送
    ctx.emitFrame({
      type: "run",
      sessionId: "11111111-1111-4111-8111-111111111111",
      runId: "22222222-2222-4222-8222-222222222222",
      state: "started",
    });
    await waitForText(() => screen.lastFrame(), /Steer补充/);

    screen.stdin.write("补充检查边界条件");
    await waitForText(screen.lastFrame, /补充检查边界条件/);
    screen.stdin.write("\r");
    await waitForText(() => screen.lastFrame(), /排队中的补充指令/);
    assert.equal(ctx.steerCalls.length, 1);
    assert.equal(ctx.steerCalls[0]?.text, "补充检查边界条件");

    screen.stdin.write("\x13"); // Ctrl+S 立即插队发送
    await waitForText(() => screen.lastFrame(), /已将首条 Steer 立即插队/);
    assert.equal(ctx.sendNowCalls.length, 1);
  } finally {
    screen.unmount();
  }
});
