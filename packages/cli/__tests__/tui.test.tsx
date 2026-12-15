import { CONFIG_FIELDS } from "../src/config.js";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { render as inkRender } from "ink-testing-library";
import type { ReactElement } from "react";

import { Api, ApiError, type ApprovalCard, type Decision, type RenderMessage, type ServerFrame, type SessionSummary, type TailscaleStatus } from "../src/api.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readConfig, rotateToken, setConfig } from "../src/config.js";
import { configuredRelayBases, type DaemonSnapshot } from "../src/daemon-control.js";
import { readRelayFile, runRelay } from "../src/relay.js";
import { App as ConsoleApp, type TuiExit } from "../src/tui/App.js";
import { consoleLanguage } from "../src/tui/language.js";
import { summarizeChannels } from "../src/tui/channels.js";
import type { PairingDetails, TuiDeps } from "../src/tui/deps.js";
import type { ScrollEvent } from "../src/tui/mouse-scroll.js";

// Keep the existing English regression cases independent of the shell locale.
function App(props: Parameters<typeof ConsoleApp>[0]): React.JSX.Element {
  return <ConsoleApp initialLanguage="en" {...props} />;
}

type Screen = ReturnType<typeof inkRender>;
const screens: Screen[] = [];
const fixtures: string[] = [];
afterEach(() => {
  for (const screen of screens.splice(0)) { screen.unmount(); screen.cleanup(); }
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

function resize(screen: Screen, columns: number, rows = 30): void {
  Object.defineProperties(screen.stdout, { columns: { value: columns, configurable: true }, rows: { value: rows, configurable: true } });
  screen.stdout.emit("resize");
}

function render(tree: ReactElement, columns = 100, rows = 30): Screen {
  const screen = inkRender(tree);
  screens.push(screen);
  resize(screen, columns, rows);
  return screen;
}

async function key(screen: Screen, input: string): Promise<void> {
  screen.stdin.write(input);
  await settle();
}

async function chooseVertical(ui: Screen, label: string): Promise<void> {
  for (let step = 0; step < 32; step++) {
    if (ui.lastFrame()?.includes(`❯ ${label}`)) { await key(ui, "\r"); return; }
    await key(ui, "\x1b[B");
  }
  assert.fail(`找不到可纵向选择的「${label}」\n${ui.lastFrame()}`);
}

async function chooseAction(ui: Screen, label: string): Promise<void> {
  for (let step = 0; step < 16; step++) {
    if (ui.lastFrame()?.includes(`❯ ${label}`)) { await key(ui, "\r"); return; }
    await key(ui, "\x1b[C");
  }
  assert.fail(`找不到可横向选择的按钮「${label}」\n${ui.lastFrame()}`);
}

async function homeChoice(ui: Screen, number: string): Promise<void> {
  await key(ui, number);
}

async function selectSetting(ui: Screen, label: string): Promise<void> {
  let previous: string | undefined;
  for (;;) {
    const selected = ui.lastFrame()?.split("\n").find((line) => line.includes("❯ "));
    assert.ok(selected && selected !== previous, `找不到配置项 ${label}`);
    if (selected.includes(`❯ ${label}`)) return;
    previous = selected;
    await key(ui, "\x1b[B");
  }
}

const now = Date.now();
const sessions: SessionSummary[] = [
  { sessionId: "a1b2c3d4-0000-4000-8000-000000000001", cwd: "/projects/claude-remote", projectDirName: "x",
    title: "修复 WS 半开连接检测", lastPreview: "", lastActiveAt: now - 3_600_000, sizeBytes: 1, status: "idle" },
  { sessionId: "e5f6a7b8-0000-4000-8000-000000000002", cwd: "/projects/pi-remote", projectDirName: "y",
    title: "Relay 重连丢消息", lastPreview: "", lastActiveAt: now - 60_000, sizeBytes: 1, status: "daemon-driving" },
];
const card: ApprovalCard = {
  interactionId: "int-1", sessionId: sessions[1]!.sessionId, kind: "approval", toolName: "Bash",
  input: { command: "rm -rf build" }, prompt: "Run Bash?", expiresAt: now + 300_000,
};

function fakeDeps(overrides: Partial<TuiDeps> = {}) {
  const calls = { decide: [] as Array<[string, Decision]>, search: [] as Array<[string, boolean]>, sent: [] as Array<[string, string]>, steered: [] as Array<[string, string, string | undefined]>, aborted: [] as Array<[string, string | undefined]>, subscriptions: [] as string[], unsubscriptions: [] as string[], closed: 0, restarts: 0 };
  const root = mkdtempSync(join(tmpdir(), "cr-tui-"));
  fixtures.push(root);
  const envFile = join(root, ".env");
  writeFileSync(envFile, "BRIDGE_TOKEN=old-token\n");
  let push: ((f: ServerFrame) => void) | undefined;
  let connection: ((connected: boolean) => void) | undefined;
  const snap: DaemonSnapshot = {
    launchd: { loaded: true, installed: true, pid: 1 }, reachable: true, unauthorized: false,
    version: "0.1.0", claudeCliVersion: "2.1.0", uptimeMs: 3 * 86_400_000, sessions, totalSessions: sessions.length, pending: [card],
  };
  const deps: TuiDeps = {
    baseUrl: "http://127.0.0.1:8787",
    api: {
      search: async (q: string, full?: boolean) => {
        calls.search.push([q, full === true]);
        return { results: [{ ...sessions[1]!, match: { field: "content", snippet: "…git filter-repo…", seq: 3 } }], truncated: false };
      },
      messages: async () => ({ messages: [{ seq: 1, blockIndex: 0, uuid: "u", role: "user", kind: "text", text: "你好" }], hasMore: false }),
      send: async (_id: string, text: string) => {
        calls.sent.push([_id, text]);
        return { runId: "r" };
      },
      steer: async (sessionId, text, options) => {
        calls.steered.push([sessionId, text, options?.runId]);
        return { sessionId, runId: options?.runId ?? "r", clientMessageId: options?.clientMessageId ?? "steer",
          state: "queued", revision: 1, text };
      },
      abort: async (id, options) => { calls.aborted.push([id, options?.runId]); return {}; },
      decide: async (id: string, d: Decision) => {
        calls.decide.push([id, d]);
        return { status: d.type === "allow_once" ? "allowed" : "denied" };
      },
      pending: async () => [card],
    },
    snapshot: async () => snap,
    connect: (handlers) => {
      push = handlers.onFrame;
      connection = handlers.onConnection;
      connection?.(true);
      return { subscribe: (id) => { calls.subscriptions.push(id); }, unsubscribe: (id) => { calls.unsubscriptions.push(id); }, close: () => { calls.closed += 1; } };
    },
    control: {
      available: true,
      up: async () => true,
      down: async () => {},
      restart: async () => {
        calls.restarts += 1;
        return true;
      },
    },
    config: {
      read: () => readConfig(envFile),
      set: (field, raw) => setConfig(envFile, field, raw),
      rotateToken: () => void rotateToken(envFile),
    },
    relay: async () => 0,
    configureTailscale: async () => ({ base: "https://mac.example.ts.net", refreshed: true }),
    pair: async () => ({ qr: "[QR]", bases: ["http://203.0.113.10:8787"], token: "fixture-pair-token" }),
    readLogTail: () => ["line 1", "error: boom"],
    ...overrides,
  };
  return { deps, calls, envFile, push: (f: ServerFrame) => push?.(f), connection: (up: boolean) => connection?.(up) };
}

async function settle(ms = 80): Promise<void> {
  await delay(ms);
}

async function slashCommand(ui: ReturnType<typeof render>, name: string): Promise<void> {
  ui.stdin.write("/");
  await settle();
  ui.stdin.write(name);
  await settle();
  ui.stdin.write("\r");
  await settle();
}

const nodeBase = "http://100.101.102.103:8787";
const deviceLink = "https://login.tailscale.com/a/test-device";
const runningNode = { enabled: true, state: "running", base: nodeBase } as const;

test("内置节点只认已发布的运行地址，回环监听不能信任普通网卡或过期地址", async () => {
  const { deps } = fakeDeps();
  const snap = { ...await deps.snapshot(), connect: { bases: [nodeBase], relays: [] } };
  const route = (embedded: TailscaleStatus) => summarizeChannels({ ...snap, embedded }, "127.0.0.1");
  assert.equal(route(runningNode).hasMobileRoute, true);
  assert.match(route(runningNode).summary, /内置 Tailscale 已就绪/);
  assert.equal(route({ ...runningNode, state: "stopped" }).hasMobileRoute, false);
  assert.equal(route({ ...runningNode, enabled: false }).hasMobileRoute, false);
  assert.equal(route({ ...runningNode, base: "http://100.64.1.2:8787" }).hasMobileRoute, false);
  assert.equal(summarizeChannels(snap, "127.0.0.1").hasMobileRoute, false);
});

function embeddedFixture() {
  let status: TailscaleStatus = { state: "disabled", enabled: false };
  const opened: string[] = [];
  let logins = 0;
  let stops = 0;
  const embedded: NonNullable<TuiDeps["embedded"]> = {
    status: async () => status,
    login: async () => {
      logins++;
      return status = { enabled: true, state: "needs-login", authURL: deviceLink };
    },
    off: async () => { stops++; return status = { enabled: false, state: "disabled" }; },
    openBrowser: async (url) => { opened.push(url); },
  };
  const bases = (): string[] => status.base ? [status.base] : ["http://100.64.1.2:8787"];
  const setup = fakeDeps({
    embedded, listenHost: "127.0.0.1",
    snapshot: async () => ({
      launchd: { installed: false, loaded: false }, reachable: true, unauthorized: false, sessions: [], totalSessions: 0, pending: [],
      connect: { bases: bases(), relays: [] }, embedded: status,
    }),
    pair: async () => ({ bases: bases(), token: "fixture-pair-token", qr: "[QR:NODE]",
      ...(status.base ? { embeddedTailscaleBase: status.base } : {}) }),
    configureTailscale: async () => ({ base: "https://mac.example.ts.net", refreshed: true }),
  });
  return { ...setup, opened, embedded, logins: () => logins, stops: () => stops, set: (next: TailscaleStatus) => { status = next; } };
}

test("内置节点：首次连接明确启用，在浏览器授权后直接进入扫码，首页与检测页识别节点", async () => {
  const f = embeddedFixture();
  const ui = render(<App deps={f.deps} onExit={() => {}} />, 80, 24);
  await settle();
  await key(ui, "3");
  assert.match(ui.lastFrame() ?? "", /❯ 内置 Tailscale.*推荐[\s\S]*系统 Tailscale[\s\S]*同一局域网[\s\S]*Relay/);
  assert.ok((ui.lastFrame() ?? "").split("\n").length <= 24);
  await key(ui, "\r");
  assert.equal(f.logins(), 0);
  await chooseAction(ui, "启用并授权");
  assert.deepEqual(f.opened, [deviceLink]);
  assert.match(ui.lastFrame() ?? "", /浏览器/);
  f.set({ state: "needs-approval", enabled: true, authURL: deviceLink });
  await settle(1100);
  assert.match(ui.lastFrame() ?? "", /管理员批准/);
  assert.deepEqual(f.opened, [deviceLink]);
  f.set(runningNode);
  await settle(1100);
  assert.match(ui.lastFrame() ?? "", /\[QR:NODE\][\s\S]*内置 Tailscale/);
  assert.ok(ui.frames.every((frame) => !/test-device|fixture-pair-token/.test(frame)));
  await chooseAction(ui, "完成");
  assert.match(ui.lastFrame() ?? "", /▎[^\n]*Overview[\s\S]*Tailscale\s+Ready/);
  assert.match(ui.lastFrame() ?? "", /● Online/);
  await key(ui, "4");
  assert.match(ui.lastFrame() ?? "", /内置 Tailscale 已就绪.*手机上确认/);
  assert.equal(f.calls.restarts, 0);
  assert.equal(f.logins(), 1);
});

test("内置节点：从设置继续授权，浏览器失败可重试，节点掉线时不展示其他地址的二维码", async () => {
  const f = embeddedFixture();
  f.set({ enabled: true, state: "needs-login", authURL: deviceLink });
  let attempts = 0;
  f.embedded.openBrowser = async () => { if (++attempts === 1) throw new Error(deviceLink); };
  f.deps.pair = async () => ({ bases: ["http://100.64.1.2:8787"], qr: "[QR:WRONG]", token: "fixture-pair-token" });
  const ui = render(<App deps={f.deps} initialView="settings" onExit={() => {}} />);
  await settle();
  await chooseVertical(ui, "Embedded Tailscale");
  assert.equal(attempts, 0);
  await chooseAction(ui, "打开浏览器");
  assert.match(ui.lastFrame() ?? "", /未能打开浏览器/);
  await chooseAction(ui, "打开浏览器");
  assert.equal(attempts, 2);
  f.set(runningNode);
  await settle(1100);
  assert.match(ui.lastFrame() ?? "", /内置节点地址已失效/);
  assert.ok(ui.frames.every((frame) => !/test-device|QR:WRONG|fixture-pair-token/.test(frame)));
  assert.equal(f.logins(), 0);
});

test("内置节点：管理已启用的节点，关闭须二次确认，取消和返回都不关闭", async () => {
  const f = embeddedFixture();
  f.set(runningNode);
  const ui = render(<App deps={f.deps} initialView="settings" onExit={() => {}} />);
  await settle();
  await chooseVertical(ui, "Embedded Tailscale");
  assert.match(ui.lastFrame() ?? "", /已就绪/);
  await chooseAction(ui, "关闭节点");
  assert.match(ui.lastFrame() ?? "", /断开[\s\S]*❯ 取消/);
  await key(ui, "\x1b");
  assert.equal(f.stops(), 0);
  await chooseAction(ui, "关闭节点");
  await chooseAction(ui, "确认关闭");
  assert.equal(f.stops(), 1);
  assert.equal(f.logins(), 0);
  await key(ui, "\x1b");
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /▎[^\n]*Overview/);
  assert.match(ui.lastFrame() ?? "", /No phone route yet/);
});

test("内置节点：返回中止等待，迟到的授权请求不会打开浏览器或配对", async () => {
  const f = embeddedFixture();
  let pending: AbortSignal | undefined;
  let resolve!: (value: TailscaleStatus) => void;
  f.embedded.login = (signal) => new Promise((done) => { pending = signal; resolve = done; });
  const ui = render(<App deps={f.deps} initialView="connect" onExit={() => {}} />);
  await settle();
  await key(ui, "\r");
  await key(ui, "\r");
  await key(ui, "\x03");
  assert.ok(pending?.aborted);
  resolve({ enabled: true, state: "needs-login", authURL: deviceLink });
  await settle();
  assert.match(ui.lastFrame() ?? "", /选择连接方式/);
  assert.deepEqual(f.opened, []);
});

test("内置节点：旧服务、缺少助手与非法授权地址均能安全返回系统方案", async () => {
  const f = embeddedFixture();
  f.embedded.status = async () => { throw new ApiError(404, "not_supported"); };
  const ui = render(<App deps={f.deps} initialView="connect" onExit={() => {}} />, 52, 16);
  await settle();
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /升级|重启/);
  await key(ui, "\x1b");
  f.embedded.status = async () => ({ state: "disabled", enabled: false, helperMissing: true });
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /助手/);
  assert.equal(f.logins(), 0);
  await key(ui, "\x1b");
  f.embedded.status = async () => ({ state: "disabled", enabled: false });
  f.embedded.login = async () => ({ state: "needs-login", enabled: true, authURL: "https://example.com/a/invalid" });
  await key(ui, "\r");
  await key(ui, "\r");
  assert.deepEqual(f.opened, []);
  assert.doesNotMatch(ui.lastFrame() ?? "", /example\.com/);
  await key(ui, "\x1b");
  await chooseVertical(ui, "系统 Tailscale");
  assert.match(ui.lastFrame() ?? "", /\[QR:NODE\]/);
});

test("初次连接：回环地址优先引导，配置完成直接扫码，退出随 cr 运行的服务要确认", async () => {
  const { deps, calls } = fakeDeps();
  const snap = await deps.snapshot();
  deps.snapshot = async () => ({
    ...snap, launchd: { loaded: false, installed: false }, hosting: "attached", pending: [],
    sessions: [], totalSessions: 0, connect: { bases: ["http://127.0.0.1:8787"], relays: [] },
  });
  const exits: TuiExit[] = [];
  const ui = render(<App deps={deps} onExit={(exit) => exits.push(exit)} />, 80, 24);
  await settle();
  const home = ui.lastFrame() ?? "";
  assert.match(home, /claude remote/);
  assert.match(home, /CONTROL CENTER/);
  assert.match(home, /● Online/);
  assert.match(home, /▎[^\n]*Overview/);
  assert.match(home, /Quitting stops the daemon/);
  assert.match(home, /No phone route yet/);
  assert.ok(home.split("\n").length <= 24);
  resize(ui, 36, 16);
  await settle();
  assert.match(ui.lastFrame() ?? "", /Quitting stops/);
  resize(ui, 80, 24);
  await settle();
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /❯ .*Tailscale[\s\S]*局域网[\s\S]*Relay/);
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /\[QR\]/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /fixture-pair-token/);
  await chooseAction(ui, "完成");
  await key(ui, "q");
  assert.match(ui.lastFrame() ?? "", /手机.*断开[\s\S]*❯ 取消/);
  await key(ui, "\r");
  await key(ui, "\x03");
  assert.match(ui.lastFrame() ?? "", /❯ 取消/);
  await key(ui, "\x1b");
  await slashCommand(ui, "quit");
  assert.deepEqual(exits, []);
  await chooseAction(ui, "退出并停止服务");
  assert.deepEqual(exits, [{ kind: "quit" }]);
  assert.equal(calls.restarts, 0);
});

test("首页：状态决定建议，用户移动后刷新仍选中同一操作，数字固定直达", async () => {
  const { deps, calls, push } = fakeDeps();
  const base = await deps.snapshot();
  let homeSessions: boolean | undefined;
  deps.snapshot = async (_signal, withSessions) => {
    if (homeSessions === undefined) homeSessions = withSessions;
    return { ...base, connect: { bases: ["https://mac.example.ts.net"], relays: [] } };
  };
  const exits: TuiExit[] = [];
  const ui = render(<App deps={deps} onExit={(exit) => exits.push(exit)} />);
  await settle();
  assert.equal(homeSessions, true);
  let frame = ui.lastFrame() ?? "";
  assert.match(frame, /claude remote/);
  assert.match(frame, /CONTROL CENTER/);
  assert.match(frame, /● Online/);
  assert.match(frame, /DAEMON\s+SESSIONS\s+APPROVALS/);
  assert.match(frame, /Running\s+02\s+01/);
  assert.match(frame, /▎[^\n]*Overview/);
  assert.match(frame, /Tailscale\s+Detected/);
  assert.match(frame, /Relay 重连丢消息\s+Waiting/);
  assert.match(frame, /修复 WS 半开连接检测\s+Idle/);
  assert.match(frame, /↑↓ Navigate.*Enter Select.*Commands.*Help/);
  assert.doesNotMatch(frame, /重启 daemon|127\.0\.0\.1|3d 0h|\[[1-7]\]/);
  await key(ui, "\x1b[B");
  assert.match(ui.lastFrame() ?? "", /▎[^\n]*Sessions/);
  push({ type: "approval.resolved", interactionId: card.interactionId, status: "denied" });
  await settle();
  frame = ui.lastFrame() ?? "";
  assert.match(frame, /▎[^\n]*Sessions/);
  assert.doesNotMatch(frame, /DAEMON\s+SESSIONS/);
  assert.match(frame, /Sessions.*02/);
  assert.match(frame, /Relay 重连丢消息\s+Working/);
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /会话列表/);
  push({ type: "approval", interaction: card });
  await key(ui, "\x1b");
  await key(ui, "p");
  assert.doesNotMatch(ui.lastFrame() ?? "", /fixture-pair-token/);
  await key(ui, "3");
  const paired = ui.lastFrame() ?? "";
  assert.match(paired, /\[QR\]/);
  assert.ok(paired.includes("http://203.0.113.10:8787"));
  assert.ok(!paired.includes("fixture-pair-token"));
  await key(ui, "\x1b");
  assert.doesNotMatch(ui.lastFrame() ?? "", /fixture-pair-token/);
  for (const [number, view] of [["1", /会话列表/], ["2", /▎[^\n]*Settings/], ["4", /连接检测/], ["5", /Run Bash\?/]] as const) {
    await key(ui, number);
    assert.match(ui.lastFrame() ?? "", view);
    await key(ui, "\x1b");
  }
  await key(ui, "6");
  assert.equal(calls.restarts, 0);
  await key(ui, "q");
  assert.match(ui.lastFrame() ?? "", /后台.*运行/);
  await chooseAction(ui, "仅退出控制台");
  assert.deepEqual(exits, [{ kind: "quit" }]);
});

test("首页：Relay 异常给出检测和更换入口，检测不推断手机已连通", async () => {
  const { deps } = fakeDeps();
  const snap = await deps.snapshot();
  deps.snapshot = async () => ({ ...snap, pending: [], connect: { bases: [], relays: [{ state: "error", error: "offline" }] } });
  deps.localChannels = async () => [];
  const ui = render(<App deps={deps} onExit={() => {}} />, 48, 16);
  await settle();
  const home = ui.lastFrame() ?? "";
  assert.match(home, /Relay error — open Connections/);
  assert.match(home, /● Relay\s+Error/);
  assert.doesNotMatch(home, /Phone connected|iPhone connected/i);
  await key(ui, "4");
  assert.match(ui.lastFrame() ?? "", /重新检测/);
  await chooseAction(ui, "更换连接方式");
  assert.match(ui.lastFrame() ?? "", /选择连接方式/);
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /重新检测/);
});

test("配对：仅二维码能放下时优先扫码，手动查看才显示凭据，刷新后隐藏", async () => {
  const qr = Array(27).fill("Q".repeat(54)).join("\n");
  const { deps } = fakeDeps({ pair: async () => ({
    bases: ["https://mac.example.ts.net"], token: "sensitive-test-token", qr,
  }) });
  const ui = render(<App deps={deps} initialView="pair" onExit={() => {}} />, 80, 36);
  await settle();
  assert.equal(ui.lastFrame()?.match(/Q{54}/g)?.length, 27);
  assert.doesNotMatch(ui.lastFrame() ?? "", /sensitive-test-token/);
  await chooseAction(ui, "手动配对");
  await chooseAction(ui, "显示令牌");
  assert.match(ui.lastFrame() ?? "", /sensitive-test-token/);
  await chooseAction(ui, "刷新");
  assert.doesNotMatch(ui.lastFrame() ?? "", /sensitive-test-token/);
});

test("仅本机监听时忽略枚举出的直连地址，局域网向导明确确认才应用并转到配对", async () => {
  const { deps, calls, envFile } = fakeDeps({ listenHost: "127.0.0.1" });
  const snap = await deps.snapshot();
  const exits: TuiExit[] = [];
  const bases = ["http://100.64.1.2:8787", "http://192.168.1.4:8787", "http://demo.local:8787"];
  deps.snapshot = async () => ({ ...snap, pending: [], connect: { bases, relays: [] } });
  deps.localChannels = async () => bases;
  const ui = render(<App deps={deps} onExit={(exit) => exits.push(exit)} />, 80, 24);
  await settle();
  assert.match(ui.lastFrame() ?? "", /▎[^\n]*Overview/);
  assert.match(ui.lastFrame() ?? "", /No phone route yet/);
  await key(ui, "4");
  assert.match(ui.lastFrame() ?? "", /尚无手机远程通道/);
  await chooseAction(ui, "选择连接方式");
  await chooseVertical(ui, "同一局域网");
  assert.match(ui.lastFrame() ?? "", /192\.168\.1\.4[\s\S]*❯ 取消/);
  await key(ui, "\r");
  assert.doesNotMatch(readFileSync(envFile, "utf8"), /BRIDGE_HOST/);
  assert.equal(calls.restarts, 0);
  await key(ui, "\r");
  await chooseAction(ui, "保存并重启");
  assert.match(readFileSync(envFile, "utf8"), /BRIDGE_HOST=192\.168\.1\.4/);
  assert.equal(calls.restarts, 1);
  assert.deepEqual(exits, [{ kind: "reload", then: "pair" }]);
});

test("局域网向导：外部服务不会被另一个控制台改写或重启", async () => {
  const { deps, envFile, calls } = fakeDeps({ listenHost: "127.0.0.1" });
  const snap = await deps.snapshot();
  deps.snapshot = async () => ({ ...snap, hosting: "external", launchd: { loaded: false, installed: false } });
  const ui = render(<App deps={deps} initialView="connect" onExit={() => assert.fail("不应重载")} />);
  await settle();
  await chooseVertical(ui, "同一局域网");
  assert.match(ui.lastFrame() ?? "", /由其他进程管理/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /保存并重启/);
  await key(ui, "\r");
  assert.equal(calls.restarts, 0);
  assert.doesNotMatch(readFileSync(envFile, "utf8"), /BRIDGE_HOST/);
});

test("Relay 向导等目标节点连通再扫码，保存成功不等于在线", async () => {
  const url = "https://relay.example.com";
  const base = url + "/d/abcdefghijklmnop";
  const { deps, push } = fakeDeps({ listenHost: "127.0.0.1" });
  const snap = await deps.snapshot();
  let connected = false;
  let attempts = 0;
  deps.snapshot = async () => ({
    ...snap, pending: [],
    connect: { bases: [base], relays: [{ base, state: connected ? "connected" : "error", error: "offline" }] },
  });
  deps.relay = async (args) => {
    assert.equal(args[0], "add");
    assert.equal(args[1], url);
    attempts++;
    return 0;
  };
  deps.pair = async () => ({ bases: [base], token: "fixture-pair-token", qr: "[QR:RELAY]" });
  const ui = render(<App deps={deps} onExit={() => {}} />);
  await settle();
  assert.match(ui.lastFrame() ?? "", /Relay error — open Connections/);
  assert.match(ui.lastFrame() ?? "", /● Relay\s+Error/);
  await key(ui, "3");
  await chooseVertical(ui, "自建中转");
  await chooseVertical(ui, "添加 Relay 节点");
  await key(ui, url);
  await key(ui, "\r");
  await key(ui, "x".repeat(40));
  await key(ui, "\r");
  assert.equal(attempts, 1);
  assert.doesNotMatch(ui.lastFrame() ?? "", /QR:RELAY/);
  connected = true;
  push({ type: "channels" });
  await settle(150);
  assert.match(ui.lastFrame() ?? "", /QR:RELAY/);
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /选择连接方式/);
  assert.equal(attempts, 1);
});

test("检测成功只描述本机通道，配对可就地排查并返回", async () => {
  const { deps } = fakeDeps({ listenHost: "127.0.0.1", localChannels: async () => ["https://demo.example.ts.net"] });
  const ui = render(<App deps={deps} initialView="pair" onExit={() => {}} />);
  await settle();
  await chooseAction(ui, "连接不上");
  assert.match(ui.lastFrame() ?? "", /Tailscale 已发现地址.*请在手机上确认连接/);
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /❯ 完成/);
  await chooseAction(ui, "手动配对");
  await chooseAction(ui, "显示令牌");
  assert.match(ui.lastFrame() ?? "", /fixture-pair-token/);
  await key(ui, "/");
  assert.doesNotMatch(ui.lastFrame() ?? "", /fixture-pair-token/);
  await key(ui, "\x1b");
  assert.doesNotMatch(ui.lastFrame() ?? "", /fixture-pair-token/);
});

test("服务维护：停止默认取消，取消后保留会话草稿", async () => {
  const { deps } = fakeDeps();
  let stops = 0;
  deps.control.down = async () => { stops++; };
  const ui = render(<App deps={deps} initialView="chat" onExit={() => {}} />);
  await settle();
  await key(ui, "\r");
  await key(ui, "未发送草稿");
  await key(ui, "\x1b[Z");
  await key(ui, "down");
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /❯ 取消.*确认停止/);
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /未发送草稿/);
  assert.equal(stops, 0);
  await key(ui, "\x1b[Z");
  await key(ui, "down");
  await key(ui, "\r");
  await chooseAction(ui, "确认停止");
  assert.equal(stops, 1);
});

test("配对：首个快照迟到但地址相同，保留已经打开的手动配对和令牌", async () => {
  const { deps } = fakeDeps();
  const initial = await deps.snapshot();
  const details = { bases: [nodeBase], embeddedTailscaleBase: nodeBase, token: "fixture-manual", qr: "[QR:NODE]" };
  let publish!: (snap: DaemonSnapshot & { embedded: TailscaleStatus }) => void;
  const snapshot = new Promise<DaemonSnapshot>((resolve) => { publish = resolve; });
  deps.snapshot = () => snapshot;
  let reads = 0;
  deps.pair = async () => { reads++; return details; };
  const ui = render(<App deps={deps} initialView="pair" onExit={() => {}} />);
  await settle();
  await chooseAction(ui, "手动配对");
  await chooseAction(ui, "显示令牌");
  assert.match(ui.lastFrame() ?? "", /fixture-manual/);
  publish({ ...initial, connect: { bases: [nodeBase], relays: [] }, embedded: runningNode });
  await settle();
  assert.equal(reads, 1);
  assert.match(ui.lastFrame() ?? "", /fixture-manual/);
  await chooseAction(ui, "刷新");
  assert.equal(reads, 2);
  assert.doesNotMatch(ui.lastFrame() ?? "", /fixture-manual/);
});

test("配对：页面打开后通道地址变化会更新二维码，普通状态刷新不重新生成", async () => {
  const lan = "http://192.168.1.2:8787";
  const tailscale = "http://100.64.1.2:8787";
  let bases = [lan];
  let pairReads = 0;
  const { deps, push } = fakeDeps();
  const snap = await deps.snapshot();
  deps.snapshot = async () => ({ ...snap, connect: { bases: [...bases], relays: [] } });
  deps.pair = async () => {
    pairReads += 1;
    return { bases: [...bases], token: "fixture-pair-token", qr: bases.includes(tailscale) ? "[QR:TAILSCALE]" : "[QR:LAN]" };
  };
  const ui = render(<App deps={deps} initialView="pair" onExit={() => {}} />);
  await settle(200);
  assert.match(ui.lastFrame() ?? "", /\[QR:LAN\]/);

  bases = [tailscale, lan];
  push({ type: "channels" });
  await settle(200);
  assert.match(ui.lastFrame() ?? "", /\[QR:TAILSCALE\]/);
  assert.ok(ui.lastFrame()?.includes(tailscale));

  const reads = pairReads;
  push({ type: "channels" });
  await settle(200);
  assert.equal(pairReads, reads, "地址未变时不重新读取配对凭据或重置二维码视图");

  bases = [lan];
  push({ type: "channels" });
  await settle(200);
  assert.match(ui.lastFrame() ?? "", /\[QR:LAN\]/);
  assert.ok(!ui.lastFrame()?.includes(tailscale));
});

test("配对：自动更新取消旧请求，迟到结果不能覆盖新二维码，离开页面时清理请求", async () => {
  const lan = "http://192.168.1.2:8787";
  const tailscale = "http://100.64.1.2:8787";
  const replacement = "http://100.64.1.3:8787";
  let bases = [lan];
  let pending = false;
  const requests: Array<{ signal: AbortSignal; resolve: (details: PairingDetails) => void }> = [];
  const { deps, push } = fakeDeps();
  const snap = await deps.snapshot();
  deps.snapshot = async () => ({ ...snap, connect: { bases: [...bases], relays: [] } });
  deps.pair = async (signal) => {
    if (pending) return new Promise<PairingDetails>((resolve) => {
      assert.ok(signal);
      requests.push({ signal, resolve });
    });
    return { bases: [...bases], token: "fixture-pair-token", qr: "[QR:LAN]" };
  };
  const ui = render(<App deps={deps} initialView="pair" onExit={() => {}} />);
  await settle(200);
  pending = true;
  bases = [tailscale, lan];
  push({ type: "channels" });
  await settle(200);
  assert.equal(requests.length, 1);

  bases = [replacement, lan];
  push({ type: "channels" });
  await settle(200);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.signal.aborted, true);
  requests[1]!.resolve({ bases, token: "fixture-pair-token", qr: "[QR:CURRENT]" });
  await settle();
  requests[0]!.resolve({ bases: [tailscale, lan], token: "fixture-pair-token", qr: "[QR:STALE]" });
  await settle();
  assert.match(ui.lastFrame() ?? "", /\[QR:CURRENT\]/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /\[QR:STALE\]/);

  bases = [lan];
  push({ type: "channels" });
  await settle(200);
  assert.equal(requests.length, 3);
  ui.unmount();
  assert.equal(requests[2]!.signal.aborted, true);
  requests[2]!.resolve({ bases, token: "fixture-pair-token", qr: "[QR:AFTER-UNMOUNT]" });
});

test("配对：二维码放不下时仍可读取完整地址与令牌，刷新失败清除旧凭据", async () => {
  const base = "https://relay.example.com/d/fixture-device-id";
  const token = "fixture-long-manual-pairing-token-0123456789";
  const qr = Array.from({ length: 18 }, () => "Q".repeat(36)).join("\n");
  const { deps } = fakeDeps({ pair: async () => ({ bases: [base], token, qr }) });
  const ui = render(<App deps={deps} initialView="pair" onExit={() => {}} />, 66, 13);
  await settle();
  assert.doesNotMatch(ui.lastFrame() ?? "", /Q{5}/);
  assert.match(ui.lastFrame() ?? "", /至少需 40 列 × 24 行/);
  assert.ok(!ui.lastFrame()?.includes(token));
  await chooseAction(ui, "显示令牌");
  resize(ui, 29, 18);
  await settle();
  const manual = (ui.lastFrame() ?? "").replace(/\s/g, "");
  assert.ok(manual.includes(base));
  assert.ok(manual.includes(token));
  deps.pair = async () => { throw new Error("fixture admin unavailable"); };
  await chooseAction(ui, "刷新");
  assert.match(ui.lastFrame() ?? "", /fixture admin unavailable/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /fixture-long|relay\.example/);
  deps.pair = async () => ({ bases: [base], token, qr: undefined });
  await chooseAction(ui, "刷新");
  assert.match(ui.lastFrame() ?? "", /二维码生成失败/);
  assert.ok(!ui.lastFrame()?.replace(/\s/g, "").includes(token));
  await chooseAction(ui, "显示令牌");
  assert.ok(ui.lastFrame()?.replace(/\s/g, "").includes(token));
});

test("配对：地址过多时可翻页，并在同一终端切到完整二维码", async () => {
  const bases = Array.from({ length: 20 }, (_, i) => `https://relay-${i}.example.com/d/test`);
  const qr = Array.from({ length: 10 }, () => "[QR row]").join("\n");
  const { deps } = fakeDeps({ pair: async () => ({ qr, bases, token: "fixture-pair-token" }) });
  const ui = render(<App deps={deps} initialView="pair" onExit={() => {}} />, 62, 17);
  await settle();
  assert.equal(ui.lastFrame()?.match(/\[QR row\]/g)?.length, 10);
  await chooseAction(ui, "手动配对");
  await chooseAction(ui, "显示令牌");
  assert.ok(ui.lastFrame()?.includes(bases[0]!));
  assert.ok(ui.lastFrame()?.includes("fixture-pair-token"));
  await key(ui, "\x1b[6~");
  await key(ui, "\x1b[6~");
  assert.ok(ui.lastFrame()?.includes(bases.at(-1)!));
  await chooseAction(ui, "查看二维码");
  assert.equal(ui.lastFrame()?.match(/\[QR row\]/g)?.length, 10);
  assert.doesNotMatch(ui.lastFrame() ?? "", /relay-19/);
  await chooseAction(ui, "手动配对");
  assert.doesNotMatch(ui.lastFrame() ?? "", /fixture-pair-token/);
  await chooseAction(ui, "显示令牌");
  await key(ui, "\x1b[5~");
  await key(ui, "\x1b[5~");
  assert.ok(ui.lastFrame()?.includes("fixture-pair-token"));
});

test("配置页接入 Tailscale：展示授权链接，成功直接扫码，手动配对保留新地址与原令牌", async () => {
  const relay = "https://relay.example.com/d/test";
  const base = "https://mac.example.ts.net:8443";
  const consent = "https://login.example.com/authorize/fixture-consent";
  let configured = false;
  let attempts = 0;
  let finish: (() => void) | undefined;
  const { deps, calls } = fakeDeps({
    pair: async () => ({ qr: configured ? "[new QR]" : "[old QR]", token: "fixture-pair-token", bases: configured ? [relay, base] : [relay] }),
    configureTailscale: async (out) => {
      attempts++;
      out(consent);
      await new Promise<void>((resolve) => { finish = resolve; });
      configured = true;
      return { base, refreshed: true };
    },
  });
  const ui = render(<App deps={deps} onExit={() => assert.fail("控制台意外退出")} />, 40, 22);
  await settle();
  await homeChoice(ui, "3");
  assert.doesNotMatch(ui.lastFrame() ?? "", /接入 Tailscale/);
  await key(ui, "\x1b");
  await homeChoice(ui, "2");
  const settingsFrame = ui.lastFrame() ?? "";
  assert.match(settingsFrame, /❯ Tailscale/);
  assert.doesNotMatch(settingsFrame, /Embedded Tailscale|System Tailscale/);
  assert.equal(attempts, 0);
  await key(ui, "\r");
  assert.ok(ui.lastFrame()?.replace(/\s/g, "").includes(consent));
  assert.doesNotMatch(ui.lastFrame() ?? "", /old QR|fixture-pair-token/);
  await key(ui, "t");
  assert.equal(attempts, 1);
  finish!();
  await settle();
  assert.match(ui.lastFrame() ?? "", /已接入 Tailscale/);
  assert.match(ui.lastFrame() ?? "", /HTTPS Serve/);
  assert.ok(ui.lastFrame()?.replace(/\s/g, "").includes(base));
  assert.match(ui.lastFrame() ?? "", /new QR[\s\S]*❯ 完成/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /❯ Tailscale|取消接入|正在接入|fixture-pair-token/);
  await key(ui, "t");
  assert.match(ui.lastFrame() ?? "", /已接入 Tailscale/);
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /❯ Tailscale/);
  await key(ui, "\x1b");
  await homeChoice(ui, "3");
  assert.match(ui.lastFrame() ?? "", /new QR/);
  await chooseAction(ui, "手动配对");
  await chooseAction(ui, "显示令牌");
  const paired = ui.lastFrame() ?? "";
  for (const value of [base, relay, "fixture-pair-token"]) assert.ok(paired.replace(/\s/g, "").includes(value));
  assert.equal(calls.restarts, 0);
  assert.equal(calls.closed, 0);
});

test("Tailscale 直连瞬时成功打开配对，保留地址，Esc 回到设置不重复配置", async () => {
  const base = "http://100.64.0.1:8788";
  let attempts = 0;
  const { deps, calls } = fakeDeps({
    pair: async () => ({ qr: "[QR]", bases: [base], token: "fixture-pair-token" }),
    configureTailscale: async () => { attempts++; return { base, refreshed: true }; },
  });
  const ui = render(<App deps={deps} initialView="settings" onExit={() => assert.fail("意外退出")} />, 40, 16);
  await settle();
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /已接入 Tailscale/);
  assert.match(ui.lastFrame() ?? "", /Tailscale IP 直连/);
  assert.ok(ui.lastFrame()?.replace(/\s/g, "").includes(base));
  assert.match(ui.lastFrame() ?? "", /❯ 完成/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /❯ Tailscale|取消接入|正在接入|重试/);
  await key(ui, "\x1b[B");
  assert.match(ui.lastFrame() ?? "", /已接入 Tailscale/);
  assert.equal(attempts, 1);
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /❯ Tailscale/);
  assert.equal(attempts, 1);
  assert.equal(calls.restarts, 0);
});

test("配置页接入 Tailscale：授权失败可重试，保存后通知失败也显示可用地址", async () => {
  const base = "https://mac.example.ts.net";
  const consent = "https://login.example.com/consent";
  let attempts = 0;
  const { deps } = fakeDeps({
    pair: async () => undefined,
    configureTailscale: async (out) => {
      if (++attempts === 1) {
        out(consent);
        throw new Error("尚需授权");
      }
      return { base, refreshed: false };
    },
  });
  const ui = render(<App deps={deps} initialView="settings" onExit={() => {}} />);
  await settle();
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /尚需授权/);
  assert.ok(ui.lastFrame()?.includes(consent));
  await chooseAction(ui, "重试");
  assert.equal(attempts, 2);
  assert.match(ui.lastFrame() ?? "", /地址可用/);
  assert.ok(ui.lastFrame()?.includes(base));
  assert.doesNotMatch(ui.lastFrame() ?? "", /尚需授权/);
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /❯ Tailscale/);
});

test("配置页接入 Tailscale：可取消等候授权，离开后忽略迟到的结果", async () => {
  const signals: AbortSignal[] = [];
  const releases: Array<() => void> = [];
  const { deps } = fakeDeps({
    configureTailscale: async (out, signal) => {
      signals.push(signal);
      await new Promise<void>((resolve) => { releases.push(resolve); });
      out("迟到的授权链接");
      return { base: "https://mac.example.ts.net", refreshed: true };
    },
  });
  const ui = render(<App deps={deps} initialView="settings" onExit={() => {}} />);
  await settle();
  await key(ui, "\r");
  await key(ui, "\x1b");
  assert.equal(signals[0]?.aborted, true);
  releases[0]!();
  await settle();
  assert.match(ui.lastFrame() ?? "", /❯ Tailscale/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /已接入|迟到/);
});

test("配置页：方向键进入设置，回车接入 Tailscale，失败可回车重试，成功直接扫码", async () => {
  const base = "https://mac.example.ts.net";
  let attempts = 0;
  const { deps, calls } = fakeDeps({
    configureTailscale: async () => {
      if (++attempts === 1) throw new Error("请先连接 Tailscale");
      return { base, refreshed: true };
    },
    pair: async () => ({ qr: "[QR]", bases: attempts === 2 ? [base] : [], token: "fixture-pair-token" }),
  });
  const ui = render(<App deps={deps} onExit={() => assert.fail("意外退出")} />, 42, 16);
  await settle();
  for (let step = 0; step < 8; step += 1) await key(ui, "\x1b[B");
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /❯ Tailscale[\s\S]*Relay nodes/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /cr relay add/);
  assert.equal(attempts, 0);
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /请先连接 Tailscale[\s\S]*❯ 重试/);
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /已接入 Tailscale[\s\S]*❯ 完成/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /❯ Tailscale/);
  assert.equal(attempts, 2);
  assert.equal(calls.restarts, 0);
  assert.doesNotMatch(ui.lastFrame() ?? "", /fixture-pair-token/);
  assert.ok(ui.lastFrame()?.includes(base));
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /claude remote/);
  assert.match(ui.lastFrame() ?? "", /● Online/);
  assert.match(ui.lastFrame() ?? "", /▎[^\n]*Overview/);
});

test("首页：紧凑窗口保持关键信息与操作提示，不显示旧数字快捷键", async () => {
  const { deps } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} />);
  for (const [columns, rows] of [[100, 30], [80, 24], [52, 17], [36, 13], [24, 10]] as const) {
    resize(ui, columns, rows);
    await settle();
    const frame = ui.lastFrame() ?? "";
    const lines = frame.split("\n");
    assert.ok(lines.length <= rows, frame);
    assert.doesNotMatch(frame, /\[[1-7]\]/, frame);
    assert.ok(frame.includes("▎"), frame);
    if (columns >= 52) assert.match(frame, /● Online/, frame);
    if (columns >= 80) {
      assert.match(frame, /claude remote/);
      assert.match(frame, /CONTROL CENTER/);
      assert.match(frame, /DAEMON\s+SESSIONS\s+APPROVALS/);
      assert.match(frame, /Connections/);
      assert.match(frame, /Recent sessions/);
      assert.match(frame, /↑↓ Navigate.*Enter Select.*Commands.*Help/);
    }
  }
  resize(ui, 100, 30);
  await settle();
  for (let step = 0; step < 12; step += 1) await key(ui, "\x1b[B");
  assert.match(ui.lastFrame() ?? "", /▎[^\n]*Settings/);
  for (let step = 0; step < 12; step += 1) await key(ui, "\x1b[A");
  assert.match(ui.lastFrame() ?? "", /▎[^\n]*Overview/);
});

test("审批：通过首页 5 明确允许一次，WS resolved 后横幅消失", async () => {
  const { deps, calls, push } = fakeDeps();
  const base = await deps.snapshot();
  deps.snapshot = async () => ({ ...base, pending: calls.decide.length > 0 ? [] : [card] });
  const ui = render(<App deps={deps} onExit={() => {}} />);
  await settle(200);
  await homeChoice(ui, "5");
  await settle();
  assert.match(ui.lastFrame() ?? "", /Run Bash\?/);
  await key(ui, "\r");
  await key(ui, "y");
  assert.equal(calls.decide.length, 0);
  await chooseAction(ui, "允许一次");
  await settle();
  assert.deepEqual(calls.decide, [["int-1", { type: "allow_once" }]]);
  assert.match(ui.lastFrame() ?? "", /已允许 Bash/);
  assert.match(ui.lastFrame() ?? "", /没有待审批的操作/);

  // 新审批经 WS 推来 → 回主界面能看到横幅；resolved 帧后消失
  ui.stdin.write("\u001b");
  await settle();
  push({ type: "approval", interaction: { ...card, interactionId: "int-2", toolName: "Edit", input: { file_path: "/a.ts" } } });
  await settle();
  assert.match(ui.lastFrame() ?? "", /Running\s+02\s+01/);
  push({ type: "approval.resolved", interactionId: "int-2", status: "allowed" });
  await settle();
  assert.match(ui.lastFrame() ?? "", /Running\s+02\s+00/);
  ui.unmount();
});

test("搜索：/search 输入关键词，Tab 切全文，结果带片段", async () => {
  const { deps, calls } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} />);
  await settle(200);
  await slashCommand(ui, "search");
  ui.stdin.write("filter");
  await settle(30);
  ui.stdin.write("\t");
  await settle(600);
  assert.deepEqual(calls.search.at(-1), ["filter", true]);
  const frame = ui.lastFrame() ?? "";
  assert.match(frame, /Relay 重连丢消息 ↳ …git filter-repo…/);
  assert.doesNotMatch(frame, /修复 WS 半开连接检测/);
  ui.unmount();
});

test("聊天：窄屏切换列表/对话，Ctrl+O 只接管空闲会话", async () => {
  const exits: TuiExit[] = [];
  const { deps, calls } = fakeDeps();
  const ui = render(<App deps={deps} onExit={(e) => exits.push(e)} initialView="main" />, 80);
  await settle();
  assert.match(ui.lastFrame() ?? "", /会话列表/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /你好/);
  assert.deepEqual(calls.subscriptions, []);
  await key(ui, "\x1b[B");
  await key(ui, "\r");
  assert.doesNotMatch(ui.lastFrame() ?? "", /会话列表/);
  assert.match(ui.lastFrame() ?? "", /你好/);
  await key(ui, "\x0f");
  assert.deepEqual(exits, []);
  assert.match(ui.lastFrame() ?? "", /空闲后可接管/);
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /会话列表/);
  assert.deepEqual(calls.unsubscriptions, [sessions[1]!.sessionId]);
  await key(ui, "\x1b[A");
  await key(ui, "\x0f");
  assert.deepEqual(exits, [{ kind: "resume", session: sessions[0] }]);
});

test("聊天：宽屏双栏随选切换，空闲发送与运行中引导、中止", async () => {
  const { deps, calls, push } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} initialView="chat" />, 114);
  await settle();
  assert.match(ui.lastFrame() ?? "", /会话列表.*空闲/);
  assert.match(ui.lastFrame() ?? "", /你好/);
  assert.deepEqual(calls.subscriptions, [sessions[0]!.sessionId]);
  await key(ui, "\r");
  await key(ui, "继续");
  await key(ui, "\r");
  assert.deepEqual(calls.sent, [[sessions[0]!.sessionId, "继续"]]);
  assert.match(ui.lastFrame() ?? "", /已发送[\s\S]*继续/);
  await key(ui, "\x1b");
  await key(ui, "\x1b[B");
  assert.deepEqual(calls.subscriptions, sessions.map(({ sessionId }) => sessionId));
  assert.deepEqual(calls.unsubscriptions, [sessions[0]!.sessionId]);
  push({ type: "session-state", sessionId: sessions[1]!.sessionId, status: "daemon-driving", activeRunId: "run-2" });
  await key(ui, "\r");
  await key(ui, "补充要求");
  await key(ui, "\r");
  assert.deepEqual(calls.steered, [[sessions[1]!.sessionId, "补充要求", "run-2"]]);
  assert.match(ui.lastFrame() ?? "", /引导已排队[\s\S]*补充要求/);
  await key(ui, "\t");
  await chooseAction(ui, "中止当前轮次");
  assert.deepEqual(calls.aborted, [[sessions[1]!.sessionId, "run-2"]]);
  assert.match(ui.lastFrame() ?? "", /已请求中止当前轮次/);
  resize(ui, 103);
  await settle();
  assert.doesNotMatch(ui.lastFrame() ?? "", /会话列表/);
  assert.match(ui.lastFrame() ?? "", /引导已排队/);
  ui.unmount();
  assert.equal(calls.closed, 1);
  assert.deepEqual(calls.unsubscriptions, sessions.map(({ sessionId }) => sessionId));
});

test("daemon 未运行：命令面板中可选择启动", async () => {
  let upCalled = false;
  const { deps } = fakeDeps({
    snapshot: async () => ({ launchd: { loaded: false, installed: true }, reachable: false, unauthorized: false, sessions: [], pending: [], error: "fetch failed" }),
    control: { available: true, up: async () => { upCalled = true; return true; }, down: async () => {}, restart: async () => true },
  });
  const ui = render(<App deps={deps} onExit={() => {}} />);
  await settle(200);
  const offline = ui.lastFrame() ?? "";
  assert.match(offline, /● Offline/);
  assert.match(offline, /DAEMON\s+SESSIONS\s+APPROVALS/);
  assert.match(offline, /Offline\s+--\s+--/);
  assert.match(offline, /Daemon offline — open Connections/);
  assert.match(offline, /Waiting for daemon/);
  await key(ui, "/");
  await chooseVertical(ui, "启动 daemon");
  await settle();
  assert.equal(upCalled, true);
  ui.unmount();
});

test("设置：菜单进入，改审批超时（秒→毫秒写 .env）并重启 daemon，按 r 恢复默认且不插额外行", async () => {
  const { deps, calls, envFile } = fakeDeps();
  let exited: TuiExit | undefined;
  const ui = render(<App deps={deps} onExit={(r) => (exited = r)} />);
  await settle(300);
  await homeChoice(ui, "2");
  await settle();
  let frame = ui.lastFrame() ?? "";
  assert.match(frame, /Listen address\s+127\.0\.0\.1/);
  assert.match(frame, /Reset token/);
  await selectSetting(ui, "Approval timeout");
  assert.match(ui.lastFrame() ?? "", /❯ Approval timeout[\s\S]*?300 s/);
  assert.match(ui.lastFrame() ?? "", /Deny unanswered requests/);
  ui.stdin.write("\r");
  await settle();
  ui.stdin.write("600");
  await settle();
  ui.stdin.write("\r");
  await settle(200);
  assert.match(readFileSync(envFile, "utf8"), /^PERMISSION_TIMEOUT_MS=600000$/m);
  assert.equal(calls.restarts, 1);
  assert.equal(exited, undefined);
  frame = ui.lastFrame() ?? "";
  assert.match(frame, /Approval timeout\s+600 s/);
  assert.match(frame, /Saved/);
  assert.match(frame, /daemon restarted/);
  assert.doesNotMatch(frame, /审批超时（秒）|恢复审批超时默认值/);
  await key(ui, "r");
  await settle(200);
  assert.doesNotMatch(readFileSync(envFile, "utf8"), /PERMISSION_TIMEOUT_MS/);
  assert.match(ui.lastFrame() ?? "", /Approval timeout[\s\S]*?300 s/);
  ui.unmount();
});

test("设置：非法端口提示错误不写入；合法端口重启后重载 TUI", async () => {
  const { deps, calls, envFile } = fakeDeps();
  let exited: TuiExit | undefined;
  const ui = render(<App deps={deps} onExit={(r) => (exited = r)} initialView="settings" />);
  await settle(300);
  await selectSetting(ui, "Port");
  ui.stdin.write("\r");
  await settle();
  ui.stdin.write("99999");
  await settle();
  ui.stdin.write("\r");
  await settle(150);
  assert.match(ui.lastFrame() ?? "", /1–65535/);
  assert.doesNotMatch(readFileSync(envFile, "utf8"), /BRIDGE_PORT/);
  assert.equal(calls.restarts, 0);
  // 还在编辑：清空重输
  for (let i = 0; i < 5; i += 1) {
    ui.stdin.write("\x7f");
    await settle(20);
  }
  ui.stdin.write("8790");
  await settle();
  ui.stdin.write("\r");
  await settle(200);
  assert.match(readFileSync(envFile, "utf8"), /^BRIDGE_PORT=8790$/m);
  assert.equal(calls.restarts, 1);
  assert.deepEqual(exited, { kind: "reload", then: "settings" });
  ui.unmount();
});

test("设置：开机自启 Enter 直接切换，退出 TUI 让 main 切换托管方式（不重启 daemon）", async () => {
  const { deps, envFile, calls } = fakeDeps();
  let exited: TuiExit | undefined;
  const ui = render(<App deps={deps} onExit={(r) => (exited = r)} initialView="settings" />);
  await settle(300);
  await selectSetting(ui, "Start at login");
  ui.stdin.write("\r");
  await settle(200);
  assert.match(readFileSync(envFile, "utf8"), /AUTOSTART=on/);
  assert.deepEqual(exited, { kind: "reload", then: "settings" });
  assert.equal(calls.restarts, 0);
  ui.unmount();
});

test("设置：重置 token 默认取消、明确选择后确认，之后重载并打开配对", async () => {
  const { deps, envFile } = fakeDeps();
  let exited: TuiExit | undefined;
  const ui = render(<App deps={deps} onExit={(r) => (exited = r)} initialView="settings" />);
  await settle(300);
  await selectSetting(ui, "Reset token");
  ui.stdin.write("\r");
  await settle();
  const confirmFrame = ui.lastFrame() ?? "";
  assert.match(confirmFrame, /pair again/);
  assert.match(confirmFrame, /❯ Cancel[\s\S]*Reset token/);
  await key(ui, "y");
  assert.match(readFileSync(envFile, "utf8"), /BRIDGE_TOKEN=old-token/);
  await chooseAction(ui, "Cancel");
  await settle();
  assert.match(readFileSync(envFile, "utf8"), /BRIDGE_TOKEN=old-token/);
  ui.stdin.write("\r");
  await settle();
  await chooseAction(ui, "Reset token");
  await settle(200);
  assert.doesNotMatch(readFileSync(envFile, "utf8"), /old-token/);
  assert.deepEqual(exited, { kind: "reload", then: "pair" });
  ui.unmount();
});

test("设置：只读显示 relay 状态（取自 daemon 快照，同行展示）", async () => {
  const base = { launchd: { loaded: true, installed: true }, reachable: true, unauthorized: false, sessions: [], pending: [] };
  const file = { configured: true, enabled: true, relays: [{ url: "https://r.example.com", base: "https://r.example.com/d/abc" }] };
  const cases: Array<[DaemonSnapshot, RegExp]> = [
    [{ ...base, relayFile: file, connect: { bases: [], relays: [{ state: "connected", base: file.relays[0]!.base, since: now }] } }, /Relay nodes[^\n]*1\/1 connected/],
    [{ ...base, relayFile: file, connect: { bases: [], relays: [{ state: "error", error: "auth", base: file.relays[0]!.base, since: now }] } }, /Relay nodes[^\n]*Invalid relay key/],
    [{ ...base, relayFile: { ...file, enabled: false } }, /Relay nodes[^\n]*Disabled/],
    [{ ...base, relayFile: { configured: false, enabled: false, relays: [] } }, /Relay nodes[^\n]*Not configured/],
  ];
  for (const [snap, expected] of cases) {
    const { deps } = fakeDeps({ snapshot: async () => snap });
    const ui = render(<App deps={deps} onExit={() => {}} initialView="settings" />);
    await settle(300);
    const frame = ui.lastFrame() ?? "";
    assert.match(frame, expected);
    for (let i = 0; i < CONFIG_FIELDS.length + 5; i += 1) {
      ui.stdin.write("\x1b[B");
      await settle(20);
    }
    assert.match(ui.lastFrame() ?? "", /❯ Reset token/);
    ui.unmount();
  }
});

test("Settings Control Center：顶栏侧栏选中与条目顺序，内置能力决定 Tailscale 命名", async () => {
  const { deps } = fakeDeps();
  const ui = render(<App deps={deps} initialView="settings" onExit={() => {}} />, 100, 34);
  await settle();
  const frame = ui.lastFrame() ?? "";
  assert.match(frame, /claude remote\s+CONTROL CENTER/);
  assert.match(frame, /▎[^\n]*Settings/);
  assert.match(frame, /│\s+Settings/);
  assert.match(frame, /❯ Tailscale[\s\S]*Relay nodes[\s\S]*Listen address[\s\S]*Port[\s\S]*Start at login[\s\S]*Bark[\s\S]*ntfy[\s\S]*Approval timeout[\s\S]*Terminal cooldown[\s\S]*Claude binary[\s\S]*Uploads directory[\s\S]*Reset token/);
  assert.doesNotMatch(frame, /Embedded Tailscale|System Tailscale/);
  const arrows = frame.split("\n").filter((line) => line.includes("❯"));
  assert.equal(arrows.length, 1, frame);
  assert.match(arrows[0]!, /❯ Tailscale/);
  ui.unmount();

  const f = embeddedFixture();
  const embeddedUi = render(<App deps={f.deps} initialView="settings" onExit={() => {}} />, 100, 34);
  await settle();
  const embeddedFrame = embeddedUi.lastFrame() ?? "";
  assert.match(embeddedFrame, /❯ Embedded Tailscale[\s\S]*System Tailscale[\s\S]*Relay nodes/);
  assert.doesNotMatch(embeddedFrame, /❯ Tailscale\b|一键配置 Tailscale/);
});

test("Settings Control Center：100x34 / 80x24 / 42x16 边界保持布局，短屏可到末项并识别当前配置", async () => {
  const { deps, envFile } = fakeDeps();
  const timeout = CONFIG_FIELDS.find((field) => field.key === "PERMISSION_TIMEOUT_MS");
  assert.ok(timeout);
  setConfig(envFile, timeout, "600");
  for (const [columns, rows] of [[100, 34], [80, 24], [42, 16]] as const) {
    const ui = render(<App deps={deps} initialView="settings" onExit={() => {}} />, columns, rows);
    await settle();
    let frame = ui.lastFrame() ?? "";
    assert.ok(frame.split("\n").length <= rows, frame);
    assert.match(frame, /claude remote/, frame);
    assert.match(frame, /│\s+Settings/, frame);
    if (columns >= 64) {
      assert.match(frame, /claude remote\s+CONTROL CENTER/, frame);
      assert.match(frame, /▎[^\n]*Settings/, frame);
    } else {
      assert.match(frame, /▎/, frame);
    }
    await selectSetting(ui, "Approval timeout");
    frame = ui.lastFrame() ?? "";
    assert.match(frame, /❯ Approval timeout/, frame);
    assert.match(frame, /600 s/, frame);
    await selectSetting(ui, "Reset token");
    frame = ui.lastFrame() ?? "";
    assert.match(frame, /❯ Reset token/, frame);
    assert.ok(frame.split("\n").length <= rows, frame);
    ui.unmount();
  }
});

test("Settings：Esc 取消编辑返回列表且不写值", async () => {
  const { deps, envFile, calls } = fakeDeps();
  const timeout = CONFIG_FIELDS.find((field) => field.key === "PERMISSION_TIMEOUT_MS");
  assert.ok(timeout);
  setConfig(envFile, timeout, "450");
  const ui = render(<App deps={deps} initialView="settings" onExit={() => {}} />);
  await settle();
  await selectSetting(ui, "Approval timeout");
  assert.match(ui.lastFrame() ?? "", /Approval timeout[^\n]*450 s/);
  await key(ui, "\r");
  await key(ui, "777");
  assert.match(ui.lastFrame() ?? "", /777/);
  await key(ui, "\x1b");
  const frame = ui.lastFrame() ?? "";
  assert.match(frame, /❯ Approval timeout/);
  assert.match(frame, /450 s/);
  assert.doesNotMatch(frame, /777/);
  assert.match(readFileSync(envFile, "utf8"), /^PERMISSION_TIMEOUT_MS=450000$/m);
  assert.equal(calls.restarts, 0);
});

test("Settings：列表不显示访问 token 与 Bark/ntfy 推送凭据", async () => {
  const { deps, envFile } = fakeDeps();
  const bark = CONFIG_FIELDS.find((field) => field.key === "BARK_URL");
  const ntfy = CONFIG_FIELDS.find((field) => field.key === "NTFY_URL");
  assert.ok(bark && ntfy);
  const barkSecret = "fixture-bark-secret-key";
  const ntfySecret = "fixture-ntfy-secret-topic";
  setConfig(envFile, bark, `https://bark.example.com/${barkSecret}`);
  setConfig(envFile, ntfy, `https://ntfy.example.com/${ntfySecret}`);
  const ui = render(<App deps={deps} initialView="settings" onExit={() => {}} />);
  await settle();
  await selectSetting(ui, "Bark");
  assert.match(ui.lastFrame() ?? "", /❯ Bark/);
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /••••/);
  await key(ui, "\x1b");
  await selectSetting(ui, "ntfy");
  assert.match(ui.lastFrame() ?? "", /❯ ntfy/);
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /••••/);
  await key(ui, "\x1b");
  await selectSetting(ui, "Reset token");
  assert.match(ui.lastFrame() ?? "", /❯ Reset token/);
  assert.ok(ui.frames.every((frame) => !/old-token|fixture-bark-secret-key|fixture-ntfy-secret-topic/.test(frame)));
});

test("Settings：/ 打开命令面板后 Esc 关闭并保留当前选择", async () => {
  const { deps } = fakeDeps();
  const ui = render(<App deps={deps} initialView="settings" onExit={() => {}} />);
  await settle();
  await selectSetting(ui, "Approval timeout");
  await key(ui, "/");
  assert.match(ui.lastFrame() ?? "", /更多操作/);
  await key(ui, "\x1b");
  const frame = ui.lastFrame() ?? "";
  assert.doesNotMatch(frame, /更多操作/);
  assert.match(frame, /▎[^\n]*Settings/);
  assert.match(frame, /❯ Approval timeout/);
  assert.match(frame, /300 s/);
});

test("会话详情：PgUp 翻历史停在原地，PgDn 回到底部跟随新消息", async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ seq: i + 1, blockIndex: 0, uuid: `u${i}`, role: "user" as const, kind: "text" as const, text: `第${i}行` }));
  const { deps, push } = fakeDeps();
  deps.api = { ...deps.api!, messages: async () => ({ messages: many, hasMore: false }) } as NonNullable<TuiDeps["api"]>;
  const ui = render(<App deps={deps} onExit={() => {}} initialView="chat" />);
  await settle(200);
  ui.stdin.write("\r");
  await settle();
  assert.match(ui.lastFrame() ?? "", /第39行/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /已上翻/);

  ui.stdin.write("\u001b[5~"); // PgUp
  await settle();
  const scrolled = ui.lastFrame() ?? "";
  assert.match(scrolled, /已上翻 \d+ 行/);
  assert.doesNotMatch(scrolled, /第39行/);

  // 翻上去时来了新消息，视口不跟着跳
  push({ type: "message", sessionId: sessions[0]!.sessionId, message: { seq: 41, blockIndex: 0, uuid: "u41", role: "user", kind: "text", text: "第40行" } });
  await settle();
  assert.doesNotMatch(ui.lastFrame() ?? "", /第40行/);

  for (let i = 0; i < 5; i += 1) {
    ui.stdin.write("\u001b[6~"); // PgDn
    await settle(30);
  }
  assert.doesNotMatch(ui.lastFrame() ?? "", /已上翻/);
  assert.match(ui.lastFrame() ?? "", /第40行/);
  ui.unmount();
});

test("命令面板：筛选、方向键执行与 Esc 恢复搜索", async (t) => {
  const { deps, calls } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} />);
  t.after(ui.unmount);
  await settle(200);
  await slashCommand(ui, "search");
  ui.stdin.write("filter");
  await settle(300);
  ui.stdin.write("\x1b[Z");
  await settle();
  assert.match(ui.lastFrame() ?? "", /更多操作  搜索操作/);
  ui.stdin.write("not-a-command");
  await settle();
  ui.stdin.write("\r");
  await settle();
  assert.match(ui.lastFrame() ?? "", /没有匹配的命令/);
  ui.stdin.write("\x1b");
  await settle();
  assert.match(ui.lastFrame() ?? "", /filter/);
  assert.deepEqual(calls.search, [["filter", false]]);

  ui.stdin.write("\x1b[Z");
  await settle();
  ui.stdin.write("aprvl");
  await settle();
  ui.stdin.write("\r");
  await settle();
  assert.match(ui.lastFrame() ?? "", /Run Bash\?/);
  assert.equal(calls.decide.length, 0);
  ui.stdin.write("\x1b");
  await settle();
  ui.stdin.write("\x1b[Z");
  await settle();
  ui.stdin.write("配对");
  await settle();
  assert.match(ui.lastFrame() ?? "", /手机配对/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /查看 daemon 日志/);
  ui.stdin.write("\r");
  await settle();
  assert.match(ui.lastFrame() ?? "", /\[QR\]/);
});

test("配置页：表单添加 Relay 并热加载，用新地址扫码，兼容原斜杠入口", async (t) => {
  const { deps, envFile } = fakeDeps();
  const url = "https://relay.example.com";
  const secret = "x".repeat(40);
  let reloads = 0;
  deps.relay = (args, out, signal) => runRelay(args, {
    envFile, out, signal,
    fetch: async (input) => {
      assert.equal(String(input), `${url}/healthz`);
      return Response.json({ ok: true });
    },
    reload: async () => { reloads += 1; return { kind: "reloaded" }; },
    restart: async () => assert.fail("应使用热加载"),
    connectInfo: async () => ({ bases: [], relays: readRelayFile(envFile).relays.map((entry) => ({
      state: "connected", base: entry.base!, since: now,
    })) }),
  });
  deps.pair = async () => ({ qr: "[QR]", bases: configuredRelayBases(envFile), token: "fixture-pair-token" });
  const ui = render(<App deps={deps} onExit={() => {}} />);
  t.after(ui.unmount);
  await settle();
  await slashCommand(ui, "relay add");
  assert.match(ui.lastFrame() ?? "", /地址 ❯/);
  ui.stdin.write("invalid");
  await settle();
  ui.stdin.write("\r");
  await settle();
  assert.match(ui.lastFrame() ?? "", /请输入有效的 Relay 地址/);
  ui.stdin.write("\x1b");
  await settle();
  assert.equal(readRelayFile(envFile).configured, false);

  await key(ui, "\x1b");
  await homeChoice(ui, "2");
  await selectSetting(ui, "Relay nodes");
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /❯ 添加 Relay 节点/);
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /添加 Relay 节点[\s\S]*地址 ❯/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /\/relay add/);
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /❯ 添加 Relay 节点/);
  await key(ui, "\r");
  ui.stdin.write(`${url}/`);
  await settle();
  ui.stdin.write("\r");
  await settle();
  assert.match(ui.lastFrame() ?? "", /密钥 ❯/);
  ui.stdin.write("bad");
  await settle();
  ui.stdin.write("\r");
  await settle();
  assert.match(ui.lastFrame() ?? "", /relay 密钥至少/);
  assert.equal(readRelayFile(envFile).configured, false);
  ui.stdin.write("\x7f");
  await settle(30);
  ui.stdin.write("\x7f");
  await settle(30);
  ui.stdin.write("\x7f");
  await settle(30);
  ui.stdin.write(secret);
  await settle();
  assert.match(ui.lastFrame() ?? "", /\*{20}/);
  assert.ok(ui.frames.every((frame) => !frame.includes(secret)));
  ui.stdin.write("\r");
  await settle(150);
  assert.match(ui.lastFrame() ?? "", /已连接 relay/);
  assert.equal(readRelayFile(envFile).relays[0]?.url, url);
  assert.equal(reloads, 1);

  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /❯ Relay nodes/);
  await slashCommand(ui, "pair");
  assert.match(ui.lastFrame() ?? "", /\[QR\]/);
  assert.match(ui.lastFrame() ?? "", /https:\/\/relay\.example\.com\/d\//);
  await slashCommand(ui, "logs");
  assert.match(ui.lastFrame() ?? "", /daemon 日志/);
  assert.match(ui.lastFrame() ?? "", /error: boom/);
  await slashCommand(ui, "config");
  assert.match(ui.lastFrame() ?? "", /Reset token/);
  assert.ok(ui.frames.every((frame) => !frame.includes(secret)));
});

test("配置页：Relay 检查失败可重新填写，Esc 取消进行中的请求并回到管理菜单", async () => {
  let attempts = 0;
  let pending: AbortSignal | undefined;
  const { deps } = fakeDeps({
    relay: async (args, out, signal) => {
      assert.equal(args[0], "add");
      if (++attempts === 1) { out("检查失败"); return 1; }
      pending = signal;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      out("过期结果");
      return 0;
    },
  });
  const ui = render(<App deps={deps} initialView="settings" onExit={() => {}} />);
  await settle();
  await key(ui, "\x1b[B");
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /❯ 添加 Relay 节点/);
  for (let attempt = 1; attempt <= 2; attempt++) {
    await key(ui, "\r");
    await key(ui, "https://relay.example.com");
    await key(ui, "\r");
    await key(ui, "x".repeat(40));
    await key(ui, "\r");
    assert.equal(attempts, attempt);
    if (attempt === 1) assert.match(ui.lastFrame() ?? "", /检查失败/);
  }
  assert.match(ui.lastFrame() ?? "", /处理中/);
  await key(ui, "\x1b");
  assert.equal(pending?.aborted, true);
  assert.match(ui.lastFrame() ?? "", /❯ Relay nodes/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /过期结果/);
});

test("Relay 检查失败时显示错误，可在控制台重试，离开后中止检查", async (t) => {
  const { deps, envFile } = fakeDeps();
  let activeSignal: AbortSignal | undefined;
  let waitForAbort = false;
  deps.relay = (args, out, signal) => runRelay(args, {
    envFile, out, signal,
    fetch: async () => {
      activeSignal = signal;
      if (!waitForAbort) return Response.json({ ok: false }, { status: 503 });
      await delay(10_000, undefined, { signal });
      return Response.json({ ok: true });
    },
    restart: async () => assert.fail("未写入配置时不能重启"),
    connectInfo: async () => ({ bases: [], relays: [] }),
  });
  const ui = render(<App deps={deps} onExit={() => {}} />);
  t.after(ui.unmount);
  await settle();
  await slashCommand(ui, "relay add");
  const fill = async (): Promise<void> => {
    ui.stdin.write("https://relay.example.com");
    await settle();
    ui.stdin.write("\r");
    await settle();
    ui.stdin.write("x".repeat(40));
    await settle();
    ui.stdin.write("\r");
    await settle();
  };
  await fill();
  assert.match(ui.lastFrame() ?? "", /503/);
  assert.match(ui.lastFrame() ?? "", /添加 Relay 节点/);
  assert.equal(readRelayFile(envFile).configured, false);
  await chooseVertical(ui, "添加 Relay 节点");
  await settle();
  waitForAbort = true;
  await fill();
  assert.match(ui.lastFrame() ?? "", /处理中/);
  ui.unmount();
  await settle();
  assert.equal(activeSignal?.aborted, true);
  assert.equal(readRelayFile(envFile).configured, false);
});

test("会话详情：长回复完整换行，保留代码缩进和空行", async (t) => {
  const longLine = `${"中".repeat(45)}回答末尾`;
  const { deps } = fakeDeps();
  deps.api = { ...deps.api!, messages: async () => ({
    messages: [{ seq: 1, blockIndex: 0, uuid: "u", role: "assistant", kind: "text", text: `回复开头\n${longLine}\n\n代码：\n    const value = 1;` }],
    hasMore: false,
  }) };
  const ui = render(<App deps={deps} onExit={() => {}} initialView="chat" />);
  t.after(ui.unmount);
  await settle(200);
  ui.stdin.write("\r");
  await settle();
  const frame = ui.lastFrame() ?? "";
  assert.match(frame, /回复开头/);
  assert.match(frame, /回答(?:\n +)?末尾\n *\n *代码：\n {8}const value = 1;/);
  assert.doesNotMatch(frame, /中…/);
});

test("首页与帮助展示快捷键说明", async () => {
  const { deps } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} />);
  await settle(200);
  const main = ui.lastFrame() ?? "";
  assert.match(main, /CONTROL CENTER/);
  assert.match(main, /▎[^\n]*Overview/);
  assert.match(main, /↑↓ Navigate.*Enter Select.*Commands.*Help/);
  assert.doesNotMatch(main, /\[[1-7]\]/);
  await key(ui, "?");
  await settle();
  const help = ui.lastFrame() ?? "";
  assert.match(help, /控制台快捷键说明/);
  assert.match(help, /1-5 直接打开/);
  assert.match(help, /滚轮/);
  ui.unmount();
});

function block(seq: number, fields: Partial<RenderMessage>): RenderMessage {
  return { seq, blockIndex: 0, uuid: `message-${seq}`, role: "assistant", kind: "text", ...fields };
}

test("聊天流按会话与 UTF-16 offset 拼接，重复、冲突、缺口、落盘和 clear", async () => {
  const { deps, push } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} initialView="session" />, 82);
  await settle();
  const id = sessions[0]!.sessionId;
  const stream = (offset: number, text: string, key = "response:0", sessionId = id): void =>
    push({ type: "stream", sessionId, key, offset, text });
  stream(0, "甲🙂");
  stream(3, "乙");
  stream(3, "乙");
  stream(2, "错误重叠");
  stream(9, "错误缺口");
  stream(0, "其他会话", "response:0", sessions[1]!.sessionId);
  await settle();
  assert.match(ui.lastFrame() ?? "", /甲🙂乙/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /乙乙|错误重叠|错误缺口|其他会话/);
  push({ type: "message", sessionId: id, message: block(3, { blockIndex: 2, apiMessageId: "response", text: "甲🙂乙" }) });
  stream(0, "甲🙂乙");
  stream(0, "临时草稿", "other:0");
  await settle();
  assert.equal(ui.lastFrame()?.match(/甲🙂乙/g)?.length, 1);
  assert.match(ui.lastFrame() ?? "", /临时草稿/);
  push({ type: "stream", sessionId: id, clear: true });
  await settle();
  assert.doesNotMatch(ui.lastFrame() ?? "", /临时草稿/);
  assert.match(ui.lastFrame() ?? "", /甲🙂乙/);
});

test("聊天将工具调用和结果按 ID 配对，展示任务、思考与详情", async () => {
  const { deps, push } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} initialView="session" />, 95, 36);
  await settle();
  const id = sessions[0]!.sessionId;
  push({ type: "session-state", sessionId: id, status: "daemon-driving", activeRunId: "run" });
  const message = (seq: number, fields: Partial<RenderMessage>): void => push({ type: "message", sessionId: id, message: block(seq, fields) });
  message(2, { kind: "thinking", text: "检查入口\n继续推演边界" });
  message(3, { kind: "tool_use", toolUseId: "test", toolName: "Bash", toolInput: { command: "pnpm test" } });
  message(4, { kind: "tool_use", toolUseId: "bad", toolName: "Edit", toolInput: { file_path: "packages/cli/src/tui/App.tsx" } });
  message(5, { kind: "tool_use", toolUseId: "running", toolName: "Read", toolInput: { file_path: "README.md" } });
  message(6, { kind: "tool_result", toolUseId: "bad", role: "user", text: "文件不可写", isError: true });
  message(7, { kind: "tool_result", toolUseId: "test", role: "user", text: "通过 15 项\n没有跳过" });
  push({ type: "task", sessionId: id, runId: "run", taskId: "worker", status: "running", revision: 1, description: "检查后台任务" });
  push({ type: "task", sessionId: id, runId: "run", taskId: "worker", status: "completed", revision: 2, description: "检查后台任务" });
  push({ type: "task", sessionId: id, runId: "run", taskId: "worker", status: "failed", revision: 1, description: "旧事件" });
  await settle();
  const frame = ui.lastFrame() ?? "";
  assert.match(frame, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] +Read +README\.md/);
  assert.match(frame, /✓ Bash +pnpm test · 通过 15 项/);
  assert.match(frame, /✗ Edit +packages\/cli\/src\/tui\/App\.tsx · 文件不可写/);
  assert.match(frame, /✓ 检查后台任务/);
  assert.match(frame, /◇ 思考 · 检查入口/);
  assert.doesNotMatch(frame, /继续推演边界|没有跳过|旧事件/);
  await key(ui, "\t");
  await chooseAction(ui, "切换工具详情");
  assert.match(ui.lastFrame() ?? "", /继续推演边界/);
  assert.match(ui.lastFrame() ?? "", /没有跳过/);
  await key(ui, "\x14");
  assert.doesNotMatch(ui.lastFrame() ?? "", /继续推演边界|没有跳过/);
});

test("聊天内联审批：输入和粘贴保留为草稿，显式选择后可审批与问答", async () => {
  const { deps, calls, push } = fakeDeps();
  const id = sessions[0]!.sessionId;
  const ui = render(<App deps={deps} onExit={() => {}} initialView="session" />, 87, 33);
  await settle();
  push({ type: "approval", interaction: { ...card, interactionId: "inline", sessionId: id } });
  await settle();
  assert.match(ui.lastFrame() ?? "", /Bash[\s\S]*Run Bash\?[\s\S]*Ctrl\+P/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /会话列表/);
  await key(ui, "h");
  await key(ui, "y");
  await key(ui, "n");
  assert.equal(calls.decide.length, 0);
  assert.match(ui.lastFrame() ?? "", /hyn/);
  await key(ui, "\x7f");
  await key(ui, "\x7f");
  await key(ui, "\x7f");
  await key(ui, "\x1b[200~y\x1b[201~");
  assert.equal(calls.decide.length, 0);
  await key(ui, "\x7f");
  await key(ui, "y");
  assert.equal(calls.decide.length, 0);
  const openDecision = async (): Promise<void> => { await key(ui, "\t"); await chooseAction(ui, "处理审批"); };
  await openDecision();
  assert.match(ui.lastFrame() ?? "", /❯ 返回.*拒绝.*允许一次/);
  await chooseAction(ui, "允许一次");
  assert.deepEqual(calls.decide, [["inline", { type: "allow_once" }]]);
  assert.match(ui.lastFrame() ?? "", /已允许 Bash/);
  push({ type: "approval", interaction: { ...card, interactionId: "question", sessionId: id, toolName: "AskUserQuestion",
    kind: "question", questions: [
      { question: "使用哪种布局？", options: [{ label: "单栏" }, { label: "双栏" }] },
      { question: "运行哪些检查？", multiSelect: true, options: [{ label: "类型" }, { label: "测试" }] },
    ] } });
  await settle();
  assert.match(ui.lastFrame() ?? "", /使用哪种布局/);
  await openDecision();
  await chooseVertical(ui, "2  双栏");
  assert.match(ui.lastFrame() ?? "", /运行哪些检查/);
  await chooseVertical(ui, "1  [ ] 类型");
  await chooseVertical(ui, "2  [ ] 测试");
  assert.equal(calls.decide.length, 1);
  await chooseVertical(ui, "提交选择");
  assert.deepEqual(calls.decide[1], ["question", { type: "answer", answers: { "使用哪种布局？": "双栏", "运行哪些检查？": "类型, 测试" } }]);
  push({ type: "approval", interaction: { ...card, interactionId: "deny", sessionId: id } });
  await settle();
  await openDecision();
  await chooseAction(ui, "拒绝");
  assert.equal(calls.decide[2]?.[1].type, "deny");
});

test("聊天原地浮层保留会话，Esc 关闭且非空草稿可输入斜杠", async () => {
  const { deps, calls } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} initialView="session" />, 78);
  await settle();
  await key(ui, "/");
  assert.match(ui.lastFrame() ?? "", /你好[\s\S]*更多操作[\s\S]*查看待审批/);
  await key(ui, "re");
  await key(ui, "\x1b[B");
  assert.match(ui.lastFrame() ?? "", /更多操作  re/);
  await key(ui, "\x1b");
  assert.doesNotMatch(ui.lastFrame() ?? "", /更多操作  re/);
  assert.match(ui.lastFrame() ?? "", /你好/);
  await key(ui, "src");
  await key(ui, "/");
  assert.match(ui.lastFrame() ?? "", /src\//);
  await key(ui, "\r");
  assert.deepEqual(calls.sent, [[sessions[0]!.sessionId, "src/"]]);
  await slashCommand(ui, "sttngs");
  const settingsFrame = ui.lastFrame() ?? "";
  assert.match(settingsFrame, /▎[^\n]*Settings/);
  assert.match(settingsFrame, /│\s+Settings/);
  assert.deepEqual(calls.unsubscriptions, [sessions[0]!.sessionId]);
});

test("聊天抢占和旧 daemon 的错误提示，失败时保留草稿", async () => {
  const { deps, push } = fakeDeps();
  deps.api!.send = async () => { throw new ApiError(409, "not_idle", undefined, "terminal-driving"); };
  delete deps.api!.steer;
  const id = sessions[0]!.sessionId;
  const ui = render(<App deps={deps} onExit={() => {}} initialView="session" />, 78);
  await settle();
  push({ type: "status", sessionId: id, status: "terminal-driving" });
  await key(ui, "怎么处理");
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /会话正被终端占用/);
  assert.match(ui.lastFrame() ?? "", /❯ 怎么处理/);
  push({ type: "session-state", sessionId: id, status: "daemon-driving", activeRunId: "run" });
  await settle();
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /不支持运行中补充指令/);
  assert.match(ui.lastFrame() ?? "", /❯ 怎么处理/);
});

test("聊天切换立即中止旧请求，迟到的历史与旧 WS 帧不污染新会话", async () => {
  const { deps, push } = fakeDeps();
  const first = sessions[0]!.sessionId;
  const second = sessions[1]!.sessionId;
  let firstSignal: AbortSignal | undefined;
  let finishOld: ((page: { messages: RenderMessage[]; hasMore: boolean }) => void) | undefined;
  deps.api!.messages = (id, _limit, options) => id === first
    ? new Promise((resolve) => { finishOld = resolve; firstSignal = options?.signal; })
    : Promise.resolve({ messages: [block(1, { text: "新会话正文" })], hasMore: false });
  const ui = render(<App deps={deps} onExit={() => {}} initialView="chat" />, 110);
  await settle();
  await key(ui, "\x1b[B");
  assert.equal(firstSignal?.aborted, true);
  finishOld?.({ messages: [block(200, { text: "旧会话迟到" })], hasMore: false });
  push({ type: "stream", sessionId: first, key: "old:0", offset: 0, text: "旧会话流帧" });
  push({ type: "message", sessionId: second, message: block(2, { text: "新会话实时" }) });
  await settle();
  assert.match(ui.lastFrame() ?? "", /新会话正文[\s\S]*新会话实时/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /旧会话迟到|旧会话流帧/);
});

test("会话列表加载下一页，历史 PgUp 请求带 beforeSeq", async () => {
  const { deps } = fakeDeps();
  const third: SessionSummary = { ...sessions[0]!, sessionId: "third", title: "更早的会话" };
  const offsets: number[] = [];
  const before: Array<number | undefined> = [];
  const base = await deps.snapshot();
  deps.snapshot = async () => ({ ...base, totalSessions: 3 });
  deps.api!.sessions = async (_limit, offset) => { offsets.push(offset ?? -1); return { sessions: [third], total: 3 }; };
  deps.api!.messages = async (_id, _limit, options) => {
    before.push(options?.beforeSeq);
    return options?.beforeSeq === undefined ? { messages: [block(12, { text: "最新正文" })], firstSeq: 11, hasMore: true }
      : { messages: [block(10, { text: "更早正文" })], firstSeq: 10, hasMore: false };
  };
  const ui = render(<App deps={deps} onExit={() => {}} initialView="chat" />, 80);
  await settle();
  await key(ui, "\x1b[B");
  assert.deepEqual(offsets, [2]);
  await key(ui, "\x1b[B");
  assert.match(ui.lastFrame() ?? "", /更早的会话/);
  await key(ui, "\r");
  await key(ui, "\x1b[5~");
  assert.deepEqual(before, [undefined, 11]);
  assert.match(ui.lastFrame() ?? "", /更早正文[\s\S]*最新正文/);
});

test("Relay 管理：窄终端可浏览所有节点状态，取消删除并按地址热加载删除", async () => {
  const { deps, envFile } = fakeDeps();
  const lastUrl = "https://relay-10.example.com/a-long-subpath-for-this-test/target";
  const urls = [...Array.from({ length: 9 }, (_, index) => `https://relay-${index + 1}.example.com`), lastUrl];
  const remoteOnly = "https://runtime.example.com";
  const secret = "test-".repeat(8);
  const args: string[][] = [];
  let reloads = 0;
  const base = await deps.snapshot();
  writeFileSync(envFile, urls.map((url, index) => {
    const suffix = index === 0 ? "" : `_${index + 1}`;
    return `RELAY_URL${suffix}=${url}\nRELAY_SECRET${suffix}=${secret}\n`;
  }).join("") + "RELAY_DEVICE_ID=fixture-device\nRELAY_DEVICE_KEY=fixture-key\n");
  const connectInfo = async () => ({ bases: [], relays: [
    { state: "connected" as const, base: `${urls[0]}/d/other-device` },
    { state: "error" as const, base: `${urls[1]}/d/fixture-device`, error: "auth" },
    ...(readRelayFile(envFile).relays.some(({ url }) => url === lastUrl)
      ? [{ state: "connecting" as const, base: `${lastUrl}/d/fixture-device` }] : []),
    { state: "connected" as const, base: `${remoteOnly}/d/fixture-device` },
  ] });
  deps.snapshot = async () => ({ ...base, relayFile: readRelayFile(envFile), connect: await connectInfo() });
  deps.relay = (command, out, signal) => {
    args.push(command);
    return runRelay(command, {
      envFile, out, signal, connectInfo,
      reload: async () => { reloads += 1; return { kind: "reloaded" }; },
      fetch: async () => assert.fail("浏览与删除无需请求公网 Relay"),
      restart: async () => assert.fail("应使用热加载"),
    });
  };
  const ui = render(<App deps={deps} onExit={() => {}} initialView="relay" />, 54, 13);
  await settle();
  assert.match(ui.lastFrame() ?? "", /11 个节点/);
  assert.match(ui.lastFrame() ?? "", /\[已连接\] https:\/\/relay-1\.example\.com/);
  assert.match(ui.lastFrame() ?? "", /\[连接异常\] https:\/\/relay-2\.example\.com/);
  assert.match(ui.lastFrame() ?? "", /\[尚未加载\] https:\/\/relay-3\.example\.com/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /relay-10\.example\.com/);

  await key(ui, "\x1b[6~"); // PgDn
  await chooseVertical(ui, "[连接中] https://relay-10.example.com");
  assert.match(ui.lastFrame() ?? "", /移除 Relay 节点/);
  assert.ok((ui.lastFrame() ?? "").split("\n").map((line) => line.trim()).join("").includes(lastUrl));
  await key(ui, "\r"); // 按默认选项取消
  assert.deepEqual(args, []);
  assert.deepEqual(readRelayFile(envFile).relays.map(({ url }) => url), urls);

  await key(ui, "\x1b[B");
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /仅由 daemon 报告/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /确认移除/);
  await key(ui, "\x1b");
  await key(ui, "\x1b[A");
  await key(ui, "\r");
  await chooseAction(ui, "确认移除");
  assert.deepEqual(args, [["remove", lastUrl]]);
  assert.deepEqual(readRelayFile(envFile).relays.map(({ url }) => url), urls.slice(0, -1));
  assert.match(readFileSync(envFile, "utf8"), /RELAY_DEVICE_KEY=fixture-key/);
  assert.equal(reloads, 1);
  assert.match(ui.lastFrame() ?? "", /10 个节点/);
  assert.ok(ui.frames.every((frame) => !frame.includes(secret)));
});

test("配置页进入 Relay 管理：支持启停、移除确认，Esc 返回 设置", async () => {
  const { deps, envFile } = fakeDeps();
  const url = "https://relay.example.com";
  const args: string[][] = [];
  const base = await deps.snapshot();
  writeFileSync(envFile, `RELAY_URL=${url}\nRELAY_SECRET=${"x".repeat(38)}\n`);
  deps.snapshot = async () => ({ ...base, relayFile: readRelayFile(envFile) });
  deps.relay = (command, out, signal) => {
    args.push(command);
    return runRelay(command, {
      envFile, out, signal, fetch, reload: async () => ({ kind: "reloaded" }),
      restart: async () => assert.fail("应使用热加载"),
      connectInfo: async () => ({ bases: [], relays: [] }), waitMs: 0,
    });
  };
  const ui = render(<App deps={deps} onExit={() => {}} initialView="settings" />);
  await settle();
  await selectSetting(ui, "Relay nodes");
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /❯ \[状态未知\] https:\/\/relay\.example\.com/);
  await chooseVertical(ui, "停用 Relay");
  assert.equal(readRelayFile(envFile).enabled, false);
  assert.match(ui.lastFrame() ?? "", /\[已停用\] https:\/\/relay\.example\.com/);
  await chooseVertical(ui, "启用 Relay");
  assert.equal(readRelayFile(envFile).enabled, true);
  await key(ui, "\x1b[H"); // Home
  await chooseVertical(ui, "[状态未知] https://relay.example.com");
  assert.match(ui.lastFrame() ?? "", /❯ 取消.*确认移除/);
  await key(ui, "y");
  await chooseAction(ui, "取消");
  assert.equal(readRelayFile(envFile).configured, true);
  await chooseVertical(ui, "[状态未知] https://relay.example.com");
  await chooseAction(ui, "确认移除");
  assert.equal(readRelayFile(envFile).configured, false);
  assert.deepEqual(args, [["off"], ["on"], ["remove", url]]);
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /❯ Relay nodes/);
});

test("检测自动执行，重测、日志和离开会中止三个检查分支", async () => {
  const { deps } = fakeDeps();
  const base = await deps.snapshot();
  const signals: Record<"snapshot" | "channels" | "relay", AbortSignal[]> = { snapshot: [], channels: [], relay: [] };
  deps.snapshot = async (signal, withSessions) => {
    if (!signal || withSessions !== false) return base;
    signals.snapshot.push(signal);
    return base;
  };
  deps.localChannels = async (signal) => { signals.channels.push(signal); return ["https://device.example.com"]; };
  deps.relay = async (args, out, signal) => {
    assert.deepEqual(args, ["status"]);
    signals.relay.push(signal);
    out("阶段1：公网进程在线\n阶段2：认证通过\n阶段3：WS 已连接");
    await delay(10_000, undefined, { signal });
    return 0;
  };
  const ui = render(<App deps={deps} onExit={() => {}} initialView="doctor" />);
  await settle();
  const original = ui.lastFrame() ?? "";
  assert.match(original, /本机服务（Daemon） +可达 · 0\.1\.0 · 3d 0h · launchd 托管/);
  assert.match(original, /Claude CLI +2\.1\.0/);
  assert.match(original, /本机配对通道 +可用[\s\S]*device\.example\.com/);
  assert.match(original, /阶段1：[\s\S]*阶段2：[\s\S]*阶段3：/);
  for (const group of Object.values(signals)) assert.equal(group.length, 1);
  await chooseAction(ui, "重新检测");
  assert.equal(signals.relay.length, 2);
  assert.equal(signals.relay[0]?.aborted, true);
  await chooseAction(ui, "查看日志");
  assert.match(ui.lastFrame() ?? "", /daemon 日志[\s\S]*error: boom/);
  for (const group of [signals.channels, signals.relay]) assert.ok(group.every((signal) => signal.aborted));
  assert.ok(signals.relay.every((signal) => signals.snapshot.includes(signal) && signal.aborted));
  await chooseAction(ui, "返回检测");
  assert.equal(signals.relay.length, 3);
  await key(ui, "\x1b");
  assert.equal(signals.relay[2]?.aborted, true);
  assert.match(ui.lastFrame() ?? "", /CONTROL CENTER/);
  assert.match(ui.lastFrame() ?? "", /▎[^\n]*Overview/);
});

test("诊断离线时探测本机 CLI 版本，迟到结果不会覆盖日志页", async () => {
  const { deps } = fakeDeps();
  const base = await deps.snapshot();
  let finishVersion: ((version: string) => void) | undefined;
  let versionSignal: AbortSignal | undefined;
  deps.snapshot = async () => ({ ...base, reachable: false, claudeCliVersion: "unknown" });
  deps.claudeVersion = (signal) => new Promise((resolve) => { versionSignal = signal; finishVersion = resolve; });
  const ui = render(<App deps={deps} onExit={() => {}} initialView="doctor" />);
  await settle();
  assert.match(ui.lastFrame() ?? "", /离线/);
  await chooseAction(ui, "查看日志");
  assert.equal(versionSignal?.aborted, true);
  finishVersion?.("2.5.0 (Claude Code)");
  await settle();
  assert.doesNotMatch(ui.lastFrame() ?? "", /2\.5\.0/);
});

test("检测区分未配置与故障，窄终端可上下滚动、查看空日志并返回", async () => {
  const { deps } = fakeDeps();
  const base = await deps.snapshot();
  deps.snapshot = async () => ({ ...base, unauthorized: true, relayFile: { configured: false, enabled: false, relays: [] } });
  deps.localChannels = async () => ["https://device.example.com"];
  deps.relay = async (_args, out) => { out("开关     off\n汇总     未配置\n报告末行"); return 0; };
  deps.readLogTail = () => [];
  const ui = render(<App deps={deps} onExit={() => {}} initialView="doctor" />, 92, 22);
  await settle();
  assert.match(ui.lastFrame() ?? "", /连接检测.*1 项需留意 4\/4/);
  assert.match(ui.lastFrame() ?? "", /✗ +本机服务（Daemon） +认证失败/);
  assert.match(ui.lastFrame() ?? "", /· +Relay 转发 +未配置/);
  resize(ui, 36, 13);
  await settle();
  assert.ok(ui.lastFrame()!.split("\n").length <= 13);
  assert.doesNotMatch(ui.lastFrame() ?? "", /报告末行/);
  await key(ui, "\x1b[6~");
  await key(ui, "\x1b[6~");
  assert.match(ui.lastFrame() ?? "", /报告末行/);
  await chooseAction(ui, "查看日志");
  assert.match(ui.lastFrame() ?? "", /daemon 日志[\s\S]*日志为空/);
  await chooseAction(ui, "返回检测");
  assert.match(ui.lastFrame() ?? "", /❯ 重新检测/);
});

test("审批可选第十个以后的答案，断线后高亮的允许操作失效", async () => {
  const { deps, calls, push, connection } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} initialView="approvals" />, 48, 15);
  await settle();
  await key(ui, "\r");
  await key(ui, "\x1b[C");
  await key(ui, "\x1b[C");
  assert.match(ui.lastFrame() ?? "", /❯ 允许一次/);
  connection(false);
  await settle();
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /等待实时连接/);
  connection(true);
  await settle();
  await key(ui, "\r");
  assert.match(ui.lastFrame() ?? "", /❯ 返回.*允许一次/);
  assert.deepEqual(calls.decide, []);
  await key(ui, "\x1b");
  push({ type: "approval.resolved", interactionId: card.interactionId, status: "denied" });
  push({ type: "approval", interaction: { ...card, interactionId: "many", kind: "question",
    questions: [{ question: "选择位置", options: Array.from({ length: 12 }, (_, i) => ({ label: `位置 ${i + 1}` })) }] } });
  await settle();
  await key(ui, "\r");
  await chooseVertical(ui, "12  位置 12");
  assert.deepEqual(calls.decide, [["many", { type: "answer", answers: { "选择位置": "位置 12" } }]]);
});

test("Api.steer 发送 daemon 所需轮次与客户端 UUID，显式轮次不再探测", async (t) => {
  const sessionId = sessions[0]!.sessionId;
  const trace: Array<{ path: string; method: string | undefined; body: unknown }> = [];
  t.mock.method(globalThis, "fetch", async (input: string, options?: RequestInit) => {
    const { pathname } = new URL(input);
    const body: unknown = typeof options?.body === "string" ? JSON.parse(options.body) : undefined;
    trace.push({ path: pathname, method: options?.method, body });
    if (pathname.endsWith("/state")) return Response.json({ activeRunId: "run-current" });
    return Response.json({ sessionId, state: "queued", revision: 1, ...(body as object) }, { status: 202 });
  });
  const api = new Api("http://example.com", "fixture-token");
  const receipt = await api.steer(sessionId, "引导");
  assert.deepEqual(trace.map(({ path, method }) => [path, method]), [
    [`/api/sessions/${sessionId}/state`, "GET"], [`/api/sessions/${sessionId}/steer`, "POST"],
  ]);
  assert.match(receipt.clientMessageId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(trace[1]?.body, { runId: "run-current", clientMessageId: receipt.clientMessageId, text: "引导" });
  await api.steer(sessionId, "显式轮次", { runId: "specific", clientMessageId: "specific-message" });
  assert.equal(trace.length, 3);
  assert.deepEqual(trace[2]?.body, { runId: "specific", clientMessageId: "specific-message", text: "显式轮次" });
});

test("断开 WS 立即禁用审批并清除草稿，重连重新拉取历史", async () => {
  const { deps, calls, push, connection } = fakeDeps();
  let historyReads = 0;
  const id = sessions[1]!.sessionId;
  deps.api!.messages = async () => {
    historyReads += 1;
    return { messages: [block(1, { text: historyReads === 1 ? "旧历史" : "重连正文" })], hasMore: false };
  };
  const ui = render(<App deps={deps} onExit={() => {}} initialView="chat" />, 80);
  await settle();
  await key(ui, "\x1b[B");
  await key(ui, "\r");
  push({ type: "stream", sessionId: id, key: "before:0", offset: 0, text: "断线前的草稿" });
  await settle();
  assert.match(ui.lastFrame() ?? "", /断线前的草稿/);
  connection(false);
  await settle();
  assert.match(ui.lastFrame() ?? "", /等待实时连接/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /断线前的草稿/);
  await key(ui, "y");
  assert.equal(calls.decide.length, 0);
  await key(ui, "\x7f");
  connection(true);
  await settle();
  assert.equal(historyReads, 2);
  assert.doesNotMatch(ui.lastFrame() ?? "", /旧历史/);
  assert.match(ui.lastFrame() ?? "", /重连正文/);
  assert.equal(calls.subscriptions.length, 1);
  ui.unmount();
  assert.deepEqual(calls.unsubscriptions, [id]);
  assert.equal(calls.closed, 1);
  assert.equal(ui.stdout.listenerCount("resize"), 0);
});

test("命令面板重启默认取消，确认后有 spinner，重复按键只派发一次，完成后仍可导航", async () => {
  const { deps } = fakeDeps();
  let calls = 0;
  let complete: ((result: boolean) => void) | undefined;
  deps.control.restart = () => new Promise((resolve) => { calls += 1; complete = resolve; });
  const ui = render(<App deps={deps} onExit={() => assert.fail("重启应留在 TUI")} />);
  await settle();
  await slashCommand(ui, "restart");
  assert.match(ui.lastFrame() ?? "", /断开手机连接[\s\S]*❯ 取消/);
  await key(ui, "\r");
  assert.equal(calls, 0);
  await slashCommand(ui, "restart");
  await chooseAction(ui, "确认重启");
  assert.match(ui.lastFrame() ?? "", /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] 重启中/);
  await key(ui, "\r");
  await key(ui, "/");
  assert.equal(calls, 1);
  complete?.(true);
  await settle();
  assert.match(ui.lastFrame() ?? "", /daemon 已重启/);
  await homeChoice(ui, "2");
  const settingsFrame = ui.lastFrame() ?? "";
  assert.match(settingsFrame, /claude remote\s+CONTROL CENTER/);
  assert.match(settingsFrame, /▎[^\n]*Settings/);
  assert.match(settingsFrame, /│\s+Settings/);
});

test("按钮栏严格忽略 ↑↓，且 ←→ 在两端停住不循环", async () => {
  const { deps } = fakeDeps();
  const ui = render(<App deps={deps} initialView="pair" onExit={() => {}} />);
  await settle();
  assert.match(ui.lastFrame() ?? "", /❯ 完成/);
  await key(ui, "\x1b[A");
  await key(ui, "\x1b[B");
  assert.match(ui.lastFrame() ?? "", /❯ 完成/);
  await key(ui, "\x1b[D");
  assert.match(ui.lastFrame() ?? "", /❯ 完成/);
  await key(ui, "\x1b[C");
  assert.match(ui.lastFrame() ?? "", /❯ 手动配对/);
  await key(ui, "\x1b[A");
  await key(ui, "\x1b[B");
  assert.match(ui.lastFrame() ?? "", /❯ 手动配对/);
});

test("滚轮事件绝不移动首页菜单，仅滚动检测与聊天正文", async () => {
  let emitScroll: ((event: ScrollEvent) => void) | undefined;
  const onScroll = (listener: (event: ScrollEvent) => void): () => void => {
    emitScroll = listener;
    return () => { if (emitScroll === listener) emitScroll = undefined; };
  };
  const { deps } = fakeDeps();
  const ui = render(<App deps={deps} onScroll={onScroll} onExit={() => {}} />);
  await settle();
  assert.match(ui.lastFrame() ?? "", /▎[^\n]*Overview/);
  emitScroll?.({ direction: "down", lines: 3 });
  emitScroll?.({ direction: "down", lines: 3 });
  await settle();
  assert.match(ui.lastFrame() ?? "", /▎[^\n]*Overview/);

  await homeChoice(ui, "4");
  const manyLines = Array.from({ length: 30 }, (_, i) => `日志第${i}行`).join("\n");
  deps.readLogTail = () => manyLines.split("\n");
  await chooseAction(ui, "查看日志");
  await settle();
  assert.match(ui.lastFrame() ?? "", /日志第29行/);
  emitScroll?.({ direction: "up", lines: 6 });
  await settle();
  assert.doesNotMatch(ui.lastFrame() ?? "", /日志第29行/);
});

test("配对页分类排序地址、展示 E2EE 状态，并支持一键复制令牌与地址", async () => {
  const copied: Array<{ text: string }> = [];
  const { deps } = fakeDeps({
    e2eeEnabled: true,
    copyToClipboard: async (text) => { copied.push({ text }); },
    pair: async () => ({
      qr: "[QR]",
      token: "pair-secret-token",
      bases: [
        "http://127.0.0.1:8787",
        "http://192.168.1.20:8787",
        "https://relay.example.com/d/abcdefghijklmnop",
        "https://mac.tailnet.ts.net",
      ],
    }),
  });
  const ui = render(<App deps={deps} initialView="pair" onExit={() => {}} />, 96, 30);
  await settle();
  const frame = ui.lastFrame() ?? "";
  assert.match(frame, /端到端加密：已启用/);
  const tsIndex = frame.indexOf("[Tailscale 推荐]");
  const relayIndex = frame.indexOf("[Relay 公网]");
  const lanIndex = frame.indexOf("[局域网直连]");
  const loopIndex = frame.indexOf("[仅本机]");
  assert.ok(tsIndex >= 0 && tsIndex < relayIndex && relayIndex < lanIndex && lanIndex < loopIndex);

  assert.doesNotMatch(frame, /pair-secret-token/);
  await chooseAction(ui, "手动配对");
  await chooseAction(ui, "复制令牌");
  assert.equal(copied.at(-1)?.text, "pair-secret-token");
  assert.match(ui.lastFrame() ?? "", /已复制访问令牌/);
  await chooseAction(ui, "复制地址");
  assert.match(copied.at(-1)?.text ?? "", /^https:\/\/mac\.tailnet\.ts\.net/);
});

test("配置页与配对页无顶部页签，Tab/[/]/←→ 不切页且配对页不含 Tailscale 按钮", async () => {
  const { deps } = fakeDeps();
  const settingsUi = render(<App deps={deps} initialView="settings" onExit={() => {}} />);
  await settle();
  const settingsFrame = settingsUi.lastFrame() ?? "";
  assert.match(settingsFrame, /claude remote\s+CONTROL CENTER/);
  assert.match(settingsFrame, /▎[^\n]*Settings/);
  assert.match(settingsFrame, /│\s+Settings/);
  assert.match(settingsFrame, /❯ Tailscale/);
  assert.doesNotMatch(settingsFrame, /^  设置$|Tab 切页|2 手机配对|3 Relay 节点/m);
  await key(settingsUi, "\t");
  await key(settingsUi, "]");
  await key(settingsUi, "[");
  await key(settingsUi, "\x1b[C");
  const unchanged = settingsUi.lastFrame() ?? "";
  assert.match(unchanged, /▎[^\n]*Settings/);
  assert.match(unchanged, /❯ Tailscale/);

  const pairUi = render(<App deps={deps} initialView="pair" onExit={() => {}} />);
  await settle();
  assert.match(pairUi.lastFrame() ?? "", /^  手机配对\n/);
  assert.doesNotMatch(pairUi.lastFrame() ?? "", /Tab 切页|接入 Tailscale|1 设置/);
  await key(pairUi, "\t");
  await key(pairUi, "]");
  assert.match(pairUi.lastFrame() ?? "", /手机配对/);
});

test("聊天页修复：↑ 不掉操作栏、→ 进入输入、f 搜索、空输入 ↑↓ 翻历史、Ctrl+P 审批、Ctrl+C/Ctrl+X 分离", async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ seq: i + 1, blockIndex: 0, uuid: `m${i}`, role: "user" as const, kind: "text" as const, text: `历史消息${i}` }));
  const { deps, calls, push } = fakeDeps();
  deps.api = { ...deps.api!, messages: async () => ({ messages: many, hasMore: false }) };
  const exits: TuiExit[] = [];
  const ui = render(<App deps={deps} onExit={(exit) => exits.push(exit)} initialView="chat" />, 112, 28);
  await settle();

  // 第 1 条按 ↑ 不会打开底部操作栏
  await key(ui, "\x1b[A");
  assert.doesNotMatch(ui.lastFrame() ?? "", /切换工具详情/);

  // f 直接进入搜索
  await key(ui, "f");
  assert.match(ui.lastFrame() ?? "", /Tab 切换：/);
  await key(ui, "\x1b");

  // 宽屏按 → 进入对话，空输入按 ↑ 翻历史
  await key(ui, "\x1b[C");
  await key(ui, "\x1b[A");
  assert.match(ui.lastFrame() ?? "", /已上翻 \d+ 行/);
  await key(ui, "\x1b[B");
  assert.doesNotMatch(ui.lastFrame() ?? "", /已上翻/);

  // Ctrl+P 直接进入内联审批，Esc 返回对话（不掉入 toolsOpen）
  push({ type: "approval", interaction: { ...card, interactionId: "fast-p", sessionId: sessions[0]!.sessionId } });
  await settle();
  await key(ui, "\x10");
  assert.match(ui.lastFrame() ?? "", /❯ 返回.*拒绝.*允许一次/);
  await key(ui, "\x1b");
  assert.doesNotMatch(ui.lastFrame() ?? "", /❯ 返回.*拒绝/);
  assert.doesNotMatch(ui.lastFrame() ?? "", /切换工具详情/);

  // Ctrl+P 后可直接批准
  await key(ui, "\x10");
  await chooseAction(ui, "允许一次");
  assert.deepEqual(calls.decide, [["fast-p", { type: "allow_once" }]]);

  // Ctrl+X 中止运行，Ctrl+C 先清空非空输入框不退出，再按 Ctrl+C 退出
  push({ type: "session-state", sessionId: sessions[0]!.sessionId, status: "daemon-driving", activeRunId: "run-x" });
  await settle();
  await key(ui, "草稿");
  await key(ui, "\x18");
  assert.deepEqual(calls.aborted, [[sessions[0]!.sessionId, "run-x"]]);
  await key(ui, "\x03");
  assert.deepEqual(exits, []);
  assert.doesNotMatch(ui.lastFrame() ?? "", /草稿/);
  await key(ui, "\x03");
  assert.deepEqual(exits, [{ kind: "quit" }]);
});

test("提问卡支持按数字键 1-9 直接选择", async () => {
  const { deps, calls, push } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} initialView="approvals" />);
  await settle();
  push({ type: "approval.resolved", interactionId: card.interactionId, status: "denied" });
  push({
    type: "approval",
    interaction: {
      ...card,
      interactionId: "q-num",
      kind: "question",
      toolName: "AskUserQuestion",
      questions: [{ question: "选一项", options: [{ label: "Alpha" }, { label: "Beta" }] }],
    },
  });
  await settle();
  await key(ui, "\r");
  await key(ui, "2");
  assert.deepEqual(calls.decide, [["q-num", { type: "answer", answers: { "选一项": "Beta" } }]]);
});

test("中文控制台：侧栏即时切换全部区域，浏览不配对、不审批、不启动检测", async () => {
  let pairCalls = 0;
  let checks = 0;
  const { deps, calls } = fakeDeps({
    pair: async () => { pairCalls++; return { bases: [], token: "fixture-only", qr: "[test-qr]" }; },
    relay: async () => { checks++; return 0; },
  });
  const ui = render(<ConsoleApp deps={deps} initialLanguage="zh" onExit={() => {}} />, 100, 34);
  await settle();
  assert.match(ui.lastFrame() ?? "", /控制中心.*在线[\s\S]*本机服务\s+会话\s+待审批[\s\S]*最近会话/);
  for (const expected of [/会话 · 02/, /待审批 · 01/, /运行连接检测/, /查看配对码/, /error: boom/, /进入设置/]) {
    await key(ui, "\x1b[B");
    assert.match(ui.lastFrame() ?? "", expected);
    assert.doesNotMatch(ui.lastFrame() ?? "", /最近会话|fixture-only|test-qr/);
  }
  assert.equal(pairCalls, 0);
  assert.equal(checks, 0);
  assert.deepEqual(calls.decide, []);
  assert.deepEqual(calls.subscriptions, []);
  await key(ui, "\x1b[C");
  assert.match(ui.lastFrame() ?? "", /❯ Tailscale/);
  await selectSetting(ui, "端口");
  await key(ui, "\r");
  await key(ui, "4210");
  await key(ui, "\x1b[D");
  assert.match(ui.lastFrame() ?? "", /Enter 保存/);
  await key(ui, "\x1b");
  await key(ui, "\x1b[D");
  assert.match(ui.lastFrame() ?? "", /进入设置/);
  await key(ui, "\x1b[A");
  assert.match(ui.lastFrame() ?? "", /实时日志[\s\S]*error: boom/);
  await key(ui, "\x1b[A");
  await key(ui, "\x1b[C");
  assert.equal(pairCalls, 1);
  await key(ui, "\x1b[D");
  assert.match(ui.lastFrame() ?? "", /查看配对码/);
  assert.equal(calls.restarts, 0);
});

test("控制台：中英文可切换，窄屏设置与命令弹层不丢失焦点", async () => {
  assert.equal(consoleLanguage(""), "zh");
  assert.equal(consoleLanguage("zh_CN.UTF-8"), "zh");
  assert.equal(consoleLanguage("en-US"), "en");
  const { deps } = fakeDeps();
  const ui = render(<App deps={deps} onExit={() => {}} />, 42, 16);
  await settle();
  await key(ui, "l");
  assert.match(ui.lastFrame() ?? "", /总览[\s\S]*最近会话/);
  for (let i = 0; i < 6; i++) await key(ui, "\x1b[B");
  assert.match(ui.lastFrame() ?? "", /监听地址/);
  await key(ui, "L");
  assert.match(ui.lastFrame() ?? "", /Listen address/);
  await key(ui, "l");
  await key(ui, "/");
  await key(ui, "\x1b[A");
  await key(ui, "\x1b");
  assert.match(ui.lastFrame() ?? "", /进入设置/);
  await key(ui, "\x1b[C");
  await selectSetting(ui, "重置令牌");
  await key(ui, "\r");
  await key(ui, "\x1b[C");
  assert.match(ui.lastFrame() ?? "", /❯ 确认重置/);
  await key(ui, "\x1b[D");
  assert.match(ui.lastFrame() ?? "", /❯ 取消/);
  assert.ok((ui.lastFrame() ?? "").split("\n").length <= 16);
});

test("总览：方向键选卡片和最近会话，按会话 ID 打开，左键返回会话侧栏", async () => {
  const { deps, calls, push } = fakeDeps();
  const base = await deps.snapshot();
  deps.snapshot = async () => ({ ...base, connect: { bases: ["http://192.168.1.5:8787"], relays: [] } });
  const ui = render(<App deps={deps} initialLanguage="zh" onExit={() => {}} />, 118, 34);
  await settle();
  for (const label of ["本机服务", "会话", "待审批"]) {
    await key(ui, "\x1b[C");
    assert.ok(ui.lastFrame()?.includes(`❯ ${label}`));
  }
  await key(ui, "\x1b[B");
  assert.match(ui.lastFrame() ?? "", /❯ 局域网/);
  await key(ui, "\x1b[B");
  assert.match(ui.lastFrame() ?? "", /❯ Relay 重连丢消息/);
  base.sessions = [{ ...sessions[0]!, lastActiveAt: now }, sessions[1]!];
  push({ type: "channels" });
  await settle();
  assert.match(ui.lastFrame() ?? "", /修复 WS 半开连接检测[\s\S]*❯ Relay 重连丢消息/);
  assert.deepEqual(calls.subscriptions, []);
  await key(ui, "\r");
  assert.deepEqual(calls.subscriptions, [sessions[1]!.sessionId]);
  await key(ui, "\x1b[D");
  assert.doesNotMatch(ui.lastFrame() ?? "", /控制中心/);
  await key(ui, "\x1b");
  await key(ui, "\x1b[D");
  assert.match(ui.lastFrame() ?? "", /会话 · 02/);
  await key(ui, "\x1b[B");
  await key(ui, "\x1b[C");
  assert.match(ui.lastFrame() ?? "", /Run Bash\?/);
  await key(ui, "\x1b[D");
  assert.match(ui.lastFrame() ?? "", /待审批 · 01/);
  assert.deepEqual(calls.decide, []);
});
