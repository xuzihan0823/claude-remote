// 内置 Tailscale 助手契约的单测：只覆盖纯函数（快照解析、地址校验、可执行文件查找）。
// 不触网、不启动真实 tailscale，也不读用户配置。

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  embeddedBase,
  helperCandidates,
  isOfficialAuthUrl,
  localTargetAddress,
  MAX_SNAPSHOT_LINE_LENGTH,
  parseHelperSnapshot,
  resolveHelperExecutable,
} from "../src/tailscale/helper.js";

test("快照只接受约定状态：坏 JSON、非对象、未知状态和超长行一律忽略", () => {
  assert.deepEqual(parseHelperSnapshot('{"state":"starting"}'), { state: "starting" });
  assert.deepEqual(parseHelperSnapshot('{"state":"stopped"}'), { state: "stopped" });
  assert.deepEqual(parseHelperSnapshot('{"state":"unavailable"}'), { state: "unavailable" });
  for (const line of [
    "",
    "not json",
    "[]",
    "null",
    '"running"',
    '{"state":"connected"}',
    '{"state":42}',
    "x".repeat(MAX_SNAPSHOT_LINE_LENGTH + 1),
  ]) {
    assert.equal(parseHelperSnapshot(line), undefined, line.slice(0, 24));
  }
});

test("授权链接只保留官方 HTTPS 设备地址，非 needs-login 状态不保留", () => {
  for (const authURL of [
    "http://login.tailscale.com/a/abc",
    "https://login.tailscale.com@example.com/a/abc",
    "https://example.com/login.tailscale.com/a/abc",
    "https://login.tailscale.com.example.com/a/abc",
    "https://login.tailscale.com/",
    "https://login.tailscale.com/a/abc#fragment",
    "https://login.tailscale.com:8443/a/abc",
  ]) {
    assert.equal(isOfficialAuthUrl(authURL), false, authURL);
  }
  assert.equal(isOfficialAuthUrl("https://login.tailscale.com/a/abc123"), true);
  assert.equal(isOfficialAuthUrl("https://login.tailscale.com/a/abc123?provider=google"), true);

  assert.deepEqual(
    parseHelperSnapshot('{"state":"needs-login","authURL":"https://login.tailscale.com/a/abc123"}'),
    { state: "needs-login", authURL: "https://login.tailscale.com/a/abc123" },
  );
  assert.deepEqual(
    parseHelperSnapshot('{"state":"needs-login","authURL":"https://example.com/a/abc123"}'),
    { state: "needs-login" },
  );
  assert.deepEqual(
    parseHelperSnapshot('{"state":"running","authURL":"https://login.tailscale.com/a/abc123"}'),
    { state: "running" },
  );
});

test("IPv4 只在 running 且属于 100.64/10 时随快照给出", () => {
  assert.deepEqual(
    parseHelperSnapshot('{"state":"running","ipv4":"100.101.102.103"}'),
    { state: "running", ipv4: "100.101.102.103" },
  );
  for (const ipv4 of ["10.0.0.1", "100.101.102.1030", "fd7a:115c::1", "100.63.0.1", "100.128.0.1", ""]) {
    assert.deepEqual(parseHelperSnapshot(JSON.stringify({ state: "running", ipv4 })), { state: "running" }, ipv4);
  }
  assert.deepEqual(
    parseHelperSnapshot('{"state":"starting","ipv4":"100.101.102.103"}'),
    { state: "starting" },
  );
});

test("发布地址只接受合法 100.64/10 与真实端口", () => {
  assert.equal(embeddedBase("100.64.0.5", 8787), "http://100.64.0.5:8787");
  for (const ipv4 of [undefined, "", "10.0.0.1", "100.101.102.1030", "fd7a:115c::1", "100.63.0.1"]) {
    assert.equal(embeddedBase(ipv4, 8787), undefined, String(ipv4));
  }
  for (const port of [0, -1, 70_000, 1.5, Number.NaN]) {
    assert.equal(embeddedBase("100.64.0.5", port), undefined, String(port));
  }
});

test("转发目标：通配地址与 localhost 换成回环，IPv6 加方括号", () => {
  assert.equal(localTargetAddress("0.0.0.0", 8787), "127.0.0.1:8787");
  assert.equal(localTargetAddress("::", 8787), "127.0.0.1:8787");
  assert.equal(localTargetAddress("", 8787), "127.0.0.1:8787");
  assert.equal(localTargetAddress("localhost", 8787), "127.0.0.1:8787");
  assert.equal(localTargetAddress("127.0.0.1", 8787), "127.0.0.1:8787");
  assert.equal(localTargetAddress("100.64.1.2", 9), "100.64.1.2:9");
  assert.equal(localTargetAddress("::1", 8787), "[::1]:8787");
  assert.equal(localTargetAddress("[::1]", 8787), "[::1]:8787");
});

test("助手查找：显式覆盖、打包布局、源码构建产物；非 macOS 不提供", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cr-ts-helper-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packaged = join(root, "dist", "bin", "darwin-arm64", "cr-tailscale-helper");
  const lookup = (entryDir: string, env: NodeJS.ProcessEnv = {}): string | undefined =>
    resolveHelperExecutable({ platform: "darwin", arch: "arm64", entryDir, env });

  assert.equal(resolveHelperExecutable({ platform: "linux", arch: "x64", env: {} }), undefined);
  assert.equal(lookup(join(root, "dist")), undefined);

  // 打包：dist/daemon.js 与 dist/bin/darwin-<arch>/cr-tailscale-helper 同级。
  await mkdir(join(root, "dist", "bin", "darwin-arm64"), { recursive: true });
  await writeFile(packaged, "");
  assert.equal(lookup(join(root, "dist")), packaged);
  assert.deepEqual(helperCandidates(join(root, "dist"), "arm64")[0], packaged);

  // 入口被拆到 dist/chunks/ 时的同级 dist/bin。
  await mkdir(join(root, "dist", "chunks"), { recursive: true });
  assert.equal(lookup(join(root, "dist", "chunks")), packaged);

  // 源码运行：packages/daemon/src → 仓库根的 dist/npm/dist。
  const built = join(root, "dist", "npm", "dist", "bin", "darwin-arm64", "cr-tailscale-helper");
  await mkdir(join(root, "dist", "npm", "dist", "bin", "darwin-arm64"), { recursive: true });
  await writeFile(built, "");
  assert.equal(lookup(join(root, "packages", "daemon", "src")), built);

  const override = join(root, "custom-helper");
  assert.equal(lookup(join(root, "dist"), { CR_TAILSCALE_HELPER: override }), override);
  assert.equal(
    resolveHelperExecutable({ platform: "linux", arch: "x64", env: { CR_TAILSCALE_HELPER: override } }),
    override,
  );
  assert.equal(lookup(join(root, "dist"), { CR_TAILSCALE_HELPER: "relative/helper" }), undefined);
});
