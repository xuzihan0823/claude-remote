import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, readlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertGuideReadOnly, fixture, ptySkip, sharedFixture, sharedSnapshot, test } from "./fixtures/install-fixture.js";

type Fixture = ReturnType<typeof fixture>;

// Every curl invocation stays inside the fixture's private PATH. The numbered
// responses exercise routing without contacting GitHub, a proxy, or Docker.
function mockDownload(f: Fixture) {
  f.helper(true);
  f.mock("curl", String.raw`
count=0
[ ! -f "$TEST_DOWNLOAD_COUNT" ] || IFS= read -r count < "$TEST_DOWNLOAD_COUNT"
count=$((count + 1))
printf '%s\n' "$count" > "$TEST_DOWNLOAD_COUNT"
printf '%s\n' "$*" >> "$TEST_DOWNLOAD_ARGS"
if IFS= read -r unexpected; then printf 'CURL_CONSUMED_STDIN\n'; exit 97; fi
if ( : <&3 ) 2>/dev/null; then printf 'CURL_INHERITED_FD3\n'; exit 98; fi
output=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = -o ]; then output=$2; shift; fi
  shift
done
[ -n "$output" ] || exit 96
if [ "$count" -eq 1 ]; then
  if [ "@@{TEST_PARTIAL:-0}" = 1 ]; then printf 'PARTIAL_MUST_NOT_EXECUTE\n' > "$output"; fi
  if [ "@@{TEST_CURL_ERROR:-0}" = 1 ]; then printf 'PRIVATE_PROXY_CREDENTIALS\n' >&2; fi
  status=@@{TEST_FIRST_STATUS:-0}
else
  # The first response must have been discarded before trying another route.
  [ ! -s "$output" ] || { printf 'PARTIAL_NOT_CLEARED\n'; exit 95; }
  status=@@{TEST_SECOND_STATUS:-0}
fi
[ "$status" = 0 ] || exit "$status"
[ "@@{TEST_EMPTY:-0}" = 0 ] || exit 0
cp "$TEST_HELPER_TEMPLATE" "$output"
`.replaceAll("@@", "$"));
  return {
    TEST_DOWNLOAD_COUNT: join(f.root, "download-count"),
    TEST_DOWNLOAD_ARGS: join(f.root, "download-args"),
  };
}

function reset(f: Fixture, env: ReturnType<typeof mockDownload>) {
  writeFileSync(env.TEST_DOWNLOAD_COUNT, "0\n");
  writeFileSync(env.TEST_DOWNLOAD_ARGS, "");
  writeFileSync(f.env.TEST_CALLS, "");
  writeFileSync(f.env.TEST_TEMP_PATHS, "");
}

function downloads(env: ReturnType<typeof mockDownload>) {
  return readFileSync(env.TEST_DOWNLOAD_ARGS, "utf8").trimEnd().split("\n");
}

function assertBounded(calls: string[]) {
  for (const call of calls) {
    assert.match(call, /(?:^| )--connect-timeout 5(?: |$)/);
    assert.match(call, /(?:^| )--max-time 20(?: |$)/);
    assert.match(call, /(?:^| )--retry 0(?: |$)/);
    assert.doesNotMatch(call, /(?:^| )-k(?: |$)|--insecure/);
  }
}

function assertClean(f: Fixture, before: ReturnType<typeof sharedSnapshot>, output: string) {
  assert.deepEqual(sharedSnapshot(f), before);
  assert.equal(f.helperTemps().length, 1);
  assert.ok(f.helperTemps().every((path) => !existsSync(path)));
  assert.doesNotMatch(f.calls(), /^(docker|systemctl|install|od)$/m);
  assert.doesNotMatch(output, /a{64}|b{64}|PRIVATE_PROXY_CREDENTIALS|proxy-user|proxy-password|CURL_CONSUMED_STDIN|CURL_INHERITED_FD3|HELPER_CONSUMED_STDIN|PIPE_SCRIPT_FINISHED|PARTIAL_NOT_CLEARED|PARTIAL_MUST_NOT_EXECUTE/);
}

test("helper 下载：首请求成功，提示每次上限且只调用一次有界 curl", (t) => {
  const f = sharedFixture(t, { tty: "1\n" });
  const env = mockDownload(f);
  const before = sharedSnapshot(f);
  const result = f.stdinPipe([], env);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /正在下载自动接入工具.*20 秒/);
  assert.match(result.output, /HELPER_PLAN_AND_PROGRESS/);
  const calls = downloads(env);
  assert.equal(calls.length, 1);
  assertBounded(calls);
  assert.doesNotMatch(calls[0]!, /--proxy/);
  assertClean(f, before, result.output);
});

test("helper 下载：网络错误 5/6/7/18/28/35/52/55/56 仅本次通过本机 HTTP 代理重试", (t) => {
  const f = sharedFixture(t, { tty: "1\n" });
  const env = mockDownload(f);
  const before = sharedSnapshot(f);
  for (const status of [5, 6, 7, 18, 28, 35, 52, 55, 56]) {
    reset(f, env);
    const result = f.stdinPipe([], { ...env, TEST_FIRST_STATUS: String(status), TEST_PARTIAL: "1" });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /本次下载.*http:\/\/127\.0\.0\.1:7890.*重试/);
    assert.match(result.output, /HELPER_PLAN_AND_PROGRESS/);
    const calls = downloads(env);
    assert.equal(calls.length, 2);
    assertBounded(calls);
    assert.doesNotMatch(calls[0]!, /--proxy/);
    assert.match(calls[1]!, /--proxy http:\/\/127\.0\.0\.1:7890/);
    assertClean(f, before, result.output);
  }
});

test("helper 下载：错误 1/22/60/77 和空 200 不切换路由，清理并返回菜单", (t) => {
  const f = sharedFixture(t, { tty: "1\n0\n" });
  const env = mockDownload(f);
  const before = sharedSnapshot(f);
  for (const status of [1, 22, 60, 77, 0]) {
    reset(f, env);
    const result = f.stdinPipe([], { ...env, TEST_FIRST_STATUS: String(status), TEST_EMPTY: "1" });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /下载自动接入工具失败/);
    assert.equal(result.output.match(/请选择操作/g)?.length, 2);
    assert.equal(downloads(env).length, 1);
    assert.ok(!existsSync(f.helperArgs));
    assertClean(f, before, result.output);
  }
});

test("helper 下载：显式大小写代理与 NO_PROXY（含空值）阻止换路由且不泄漏凭据", (t) => {
  const f = sharedFixture(t, { tty: "1\n0\n" });
  const env = mockDownload(f);
  const before = sharedSnapshot(f);
  for (const variable of ["http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "no_proxy", "NO_PROXY"]) {
    const configured = variable.toLowerCase() === "no_proxy" ? "*" : "http://proxy-user:proxy-password@127.0.0.1:18888";
    for (const value of [configured, ""]) {
      reset(f, env);
      const result = f.stdinPipe([], { ...env, [variable]: value, TEST_FIRST_STATUS: "28", TEST_CURL_ERROR: "1" });
      assert.equal(result.status, 0, result.output);
      const calls = downloads(env);
      assert.equal(calls.length, 1, variable);
      assert.doesNotMatch(calls[0]!, /--proxy/);
      assert.ok(!existsSync(f.helperArgs));
      assertClean(f, before, result.output);
    }
  }
});

test("helper 下载：默认 curl 配置存在时不覆盖潜在的显式路由或输出配置内容", (t) => {
  const f = sharedFixture(t, { tty: "1\n0\n" });
  const env = mockDownload(f);
  const before = sharedSnapshot(f);
  writeFileSync(join(f.root, ".curlrc"), 'proxy = "http://proxy-user:proxy-password@127.0.0.1:18888"\n');
  writeFileSync(join(f.root, "curlrc"), 'proxy = "http://proxy-user:proxy-password@127.0.0.1:18888"\n');
  for (const variable of ["CURL_HOME", "XDG_CONFIG_HOME", "HOME"]) {
    reset(f, env);
    const result = f.stdinPipe([], { ...env, [variable]: f.root, TEST_FIRST_STATUS: "28" });
    assert.equal(result.status, 0, result.output);
    assert.equal(downloads(env).length, 1, variable);
    assertBounded(downloads(env));
    assert.ok(!existsSync(f.helperArgs));
    assertClean(f, before, result.output);
  }
});

test("helper 下载：部分首响应加兜底失败或空响应，最多两次且不执行残缺文件", (t) => {
  const f = sharedFixture(t, { tty: "1\n0\n" });
  const env = mockDownload(f);
  const before = sharedSnapshot(f);
  for (const failure of [
    { TEST_FIRST_STATUS: "18", TEST_SECOND_STATUS: "28", TEST_EMPTY: "0" },
    { TEST_FIRST_STATUS: "28", TEST_SECOND_STATUS: "0", TEST_EMPTY: "1" },
  ]) {
    reset(f, env);
    const result = f.stdinPipe([], { ...env, ...failure, TEST_PARTIAL: "1" });
    assert.equal(result.status, 0, result.output);
    assert.equal(downloads(env).length, 2);
    assertBounded(downloads(env));
    assert.equal(result.output.match(/请选择操作/g)?.length, 2);
    assert.ok(!existsSync(f.helperArgs));
    assertClean(f, before, result.output);
  }
});

test("helper 下载：重试前拒绝被替换为软链的临时文件，不清空链接目标", (t) => {
  const f = sharedFixture(t, { tty: "1\n0\n" });
  const sentinel = f.helper(true);
  const original = readFileSync(sentinel, "utf8");
  f.mock("curl", `while [ "$#" -gt 0 ]; do if [ "$1" = -o ]; then output=$2; break; fi; shift; done
rm -f -- "$output"
/bin/ln -s "$TEST_SENTINEL" "$output"
exit 28`);
  const result = f.stdinPipe([], { TEST_SENTINEL: sentinel });
  assert.equal(result.status, 0, result.output);
  assert.equal(readFileSync(sentinel, "utf8"), original);
  assert.equal(f.calls().match(/^curl$/gm)?.length, 1);
  assert.ok(!existsSync(f.helperArgs));
  // The loader must not delete an unverified path; remove only this fixture's
  // known symlink after checking it still targets our sentinel.
  const path = f.helperTemps()[0];
  assert.ok(path);
  assert.ok(lstatSync(path).isSymbolicLink());
  assert.equal(readlinkSync(path), sentinel);
  unlinkSync(path);
});

test("helper 下载：本地 helper 优先且保留退出码 0/2/3/1/130/143", (t) => {
  const f = sharedFixture(t, { tty: "1\n0\n" });
  const helper = f.helper();
  f.mock("curl", "exit 99");
  const before = sharedSnapshot(f);
  for (const status of [0, 2, 3, 1, 130, 143]) {
    const result = f.run([], { TEST_HELPER_STATUS: String(status) });
    assert.equal(result.status, status === 2 || status === 3 ? 0 : status, result.output);
    assert.ok(existsSync(helper));
    assert.deepEqual(sharedSnapshot(f), before);
    assert.doesNotMatch(f.calls(), /^(curl|mktemp|rm)$/m);
    assert.doesNotMatch(result.output, /正在下载|PIPE_SCRIPT_FINISHED|HELPER_CONSUMED_STDIN/);
  }
});

test("helper 下载：INT/TERM 保持 trap 状态码和私有临时文件清理", (t) => {
  const f = sharedFixture(t, { tty: "1\n" });
  const before = sharedSnapshot(f);
  for (const signal of ["INT", "TERM"] as const) {
    writeFileSync(f.env.TEST_CALLS, "");
    writeFileSync(f.env.TEST_TEMP_PATHS, "");
    f.mock("curl", `kill -${signal} "$PPID"; exit 28`);
    const result = f.stdinPipe();
    assert.equal(result.status, signal === "INT" ? 130 : 143, result.output);
    assert.equal(f.calls().match(/^curl$/gm)?.length, 1);
    assert.ok(!existsSync(f.helperArgs));
    assertClean(f, before, result.output);
  }
});

test("helper 下载：真实 PTY 选择 1，下载后默认取消不吞管道输入", { skip: ptySkip }, (t) => {
  const f = sharedFixture(t, { realTty: true });
  const env = mockDownload(f);
  const before = sharedSnapshot(f);
  const result = f.pipe(["1\n", "\n"], [], { ...env, TEST_HELPER_CONFIRM: "1", TEST_FIRST_STATUS: "28" });
  assert.equal(result.timedOut, false, result.output);
  assert.equal(result.status, 0, result.output);
  assert.equal(result.sent, 2);
  assert.equal(downloads(env).length, 2);
  assert.doesNotMatch(result.output, /HELPER_PLAN_AND_PROGRESS/);
  assertClean(f, before, result.output);
});

test("helper 下载：只读指南仍不触发任何下载", (t) => {
  const f = sharedFixture(t);
  const before = sharedSnapshot(f);
  const result = f.stdinPipe(["--proxy-guide"]);
  assert.equal(result.status, 0, result.output);
  assertGuideReadOnly(f, before, result);
});
