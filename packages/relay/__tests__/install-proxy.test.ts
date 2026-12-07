import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertGuideReadOnly, assertProxyGuide, fixture, ptySkip, sharedFixture, sharedSnapshot, test } from "./fixtures/install-fixture.js";

test("代理指南：--proxy-guide 无需 root 或环境探测，只打印可执行步骤", (t) => {
  const f = sharedFixture(t, { docker: false });
  f.helper();
  for (const name of ["id", "uname", "curl", "od", "install", "mkdir", "systemctl", "python3"]) f.mock(name, "exit 95");
  const before = sharedSnapshot(f);
  const result = f.stdinPipe(["--proxy-guide"], { COMPOSE_FILE: "private-value-must-not-leak" });
  assert.equal(result.status, 0, result.output);
  assertProxyGuide(result.output);
  assertGuideReadOnly(f, before, result);
  assert.doesNotMatch(f.calls(), /^(id|uname|sed|tr)$/m);
  assert.doesNotMatch(result.output, /private-value-must-not-leak|请选择操作|PIPE_SCRIPT_FINISHED/);
  const help = f.run(["--help"]);
  assert.equal(help.status, 0, help.output);
  assert.match(help.output, /--proxy-guide.*只读/);
});

test("代理指南：打印的后端示例在隔离目录拒绝不可用 Docker、同名容器和旧密钥", (t) => {
  const f = fixture(t);
  const guide = f.run(["--proxy-guide"]);
  assert.equal(guide.status, 0, guide.output);
  const body = guide.output.match(/sudo bash <<'RELAY_BACKEND'\n([\s\S]*?)\nRELAY_BACKEND/)?.[1];
  assert.ok(body, "guide must contain a copyable quoted backend block");
  const backendDir = join(f.root, "backend");
  const script = join(f.root, "backend-example.sh");
  writeFileSync(script, body.replaceAll("/opt/claude-remote-relay-backend", backendDir));
  f.mock("docker", 'case "$*" in info) exit "${TEST_INFO_STATUS:-0}" ;; "container inspect "*) exit "${TEST_CONTAINER_STATUS:-1}" ;; run*) exit 0 ;; *) exit 96 ;; esac');
  const run = (extraEnv: Record<string, string> = {}) => {
    const result = spawnSync("/bin/bash", [script], { cwd: f.root, env: { ...f.env, ...extraEnv }, encoding: "utf8", timeout: 8000 });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const unavailable = run({ TEST_INFO_STATUS: "1" });
  assert.notEqual(unavailable.status, 0, unavailable.output);
  assert.ok(!existsSync(backendDir));
  const collision = run({ TEST_CONTAINER_STATUS: "0" });
  assert.notEqual(collision.status, 0, collision.output);
  assert.ok(!existsSync(backendDir));
  const first = run();
  assert.equal(first.status, 0, first.output);
  const envFile = join(backendDir, "relay.env");
  const before = readFileSync(envFile);
  assert.match(before.toString(), /^RELAY_SECRET=a{64}$/m);
  assert.equal(statSync(backendDir).mode & 0o777, 0o700);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  const second = run();
  assert.notEqual(second.status, 0, second.output);
  assert.deepEqual(readFileSync(envFile), before);
  assert.equal(f.calls().match(/^run -d --name claude-remote-relay-backend /gm)?.length, 1);
  assert.doesNotMatch(first.output + second.output, /a{64}/);
});

test("自动接入：选择 1 委托 helper，显示计划和进度而不是手动命令", (t) => {
  const f = sharedFixture(t, { tty: "1\n" });
  const helper = join(f.root, "auto-proxy.py");
  writeFileSync(helper, "# fixture helper; executed only by the private python3 mock\n");
  f.mock("python3", 'if [ "$1" = -c ]; then exit 0; fi\nprintf "HELPER_PLAN_AND_PROGRESS\\n"\nprintf "%s\\n" "$@" > "$TEST_HELPER_ARGS"');
  const argsFile = join(f.root, "helper-args");
  const before = sharedSnapshot(f);
  const result = f.run([], { TEST_HELPER_ARGS: argsFile });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /HELPER_PLAN_AND_PROGRESS/);
  assert.deepEqual(readFileSync(argsFile, "utf8").trimEnd().split("\n"), [helper, "--legacy-dir", f.installDir]);
  assert.doesNotMatch(result.output, /docker run|以下是操作步骤|PIPE_SCRIPT_FINISHED/);
  assert.deepEqual(sharedSnapshot(f), before);
});

for (const [status, expected] of [[0, 0], [3, 0], [1, 1], [130, 130], [143, 143], [99, 1]] as const) {
  test(`自动接入：本地 helper 退出 ${status} 映射 ${expected}，保留本地工具和共享配置`, (t) => {
    const f = sharedFixture(t, { tty: "1\n", installName: "legacy dir with spaces" });
    const helper = f.helper();
    const before = sharedSnapshot(f);
    const result = f.run([], { TEST_HELPER_STATUS: String(status), COMPOSE_FILE: "untrusted-script.py" });
    assert.equal(result.status, expected, result.output);
    assert.deepEqual(readFileSync(f.helperArgs, "utf8").trimEnd().split("\n"), [helper, "--legacy-dir", f.installDir]);
    assert.ok(existsSync(helper));
    assert.deepEqual(sharedSnapshot(f), before);
    assert.doesNotMatch(f.calls(), /^(curl|mktemp|rm|docker|systemctl|od)$/m);
    assert.doesNotMatch(result.output, /docker run|以下是操作步骤|untrusted-script\.py|HELPER_CONSUMED_STDIN/);
    assert.equal(result.output.match(/请选择操作/g)?.length, 1);
    if (status === 1) assert.match(result.output, /HELPER_ROLLBACK_ATTEMPTED/);
  });
}

test("自动接入：不支持的布局返回菜单，可选 2 手动指南", (t) => {
  const f = sharedFixture(t, { tty: "1\n2\n" });
  f.helper(true);
  const before = sharedSnapshot(f);
  const result = f.stdinPipe([], { TEST_HELPER_STATUS: "2" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /未识别到受支持的 Caddy 布局/);
  assert.equal(result.output.match(/请选择操作/g)?.length, 2);
  assertProxyGuide(result.output);
  assert.deepEqual(sharedSnapshot(f), before);
  assert.doesNotMatch(result.output, /PIPE_SCRIPT_FINISHED|HELPER_CONSUMED_STDIN/);
  const temps = f.helperTemps();
  assert.equal(temps.length, 1);
  assert.ok(temps[0]);
  assert.ok(!existsSync(temps[0]));
});

for (const mode of ["missing", "old", "broken"] as const) {
  test(`自动接入：Python ${mode} 短提示后返回菜单，不下载或安装`, (t) => {
    const f = sharedFixture(t, { tty: "1\n2\n", python3: mode !== "missing" });
    if (mode === "broken") f.mock("python3", "printf 'PRIVATE_PYTHON_ERROR\\n' >&2; exit 127");
    const before = sharedSnapshot(f);
    const result = f.stdinPipe([], { TEST_PYTHON_STATUS: "1" });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /Python.*3\.9/);
    assert.equal(result.output.match(/请选择操作/g)?.length, 2);
    assertProxyGuide(result.output);
    assert.deepEqual(sharedSnapshot(f), before);
    assert.doesNotMatch(f.calls(), /^(curl|mktemp|systemctl|docker|install|od)$/m);
    assert.doesNotMatch(result.output, /PRIVATE_PYTHON_ERROR|HELPER_PLAN|PIPE_SCRIPT_FINISHED/);
  });
}

for (const status of [0, 3, 1, 130, 143]) {
  test(`自动接入：pipe 下载 helper 退出 ${status} 后清理已核验临时文件`, (t) => {
    const f = sharedFixture(t, { tty: "1\n" });
    f.helper(true);
    const before = sharedSnapshot(f);
    const result = f.stdinPipe([], { TEST_HELPER_STATUS: String(status), RELAY_RAW_BASE: "https://example.com/trusted-relay" });
    assert.equal(result.status, status === 3 ? 0 : status, result.output);
    const temps = f.helperTemps();
    assert.equal(temps.length, 1);
    assert.ok(temps[0]);
    assert.deepEqual(readFileSync(f.helperArgs, "utf8").trimEnd().split("\n"), [temps[0], "--legacy-dir", f.installDir]);
    assert.ok(!existsSync(temps[0]));
    assert.ok(f.calls().includes(`https://example.com/trusted-relay/auto-proxy.py -o ${temps[0]}`));
    assert.ok(f.calls().includes(`-f -- ${temps[0]}`));
    assert.deepEqual(sharedSnapshot(f), before);
    assert.doesNotMatch(result.output, /PIPE_SCRIPT_FINISHED|HELPER_CONSUMED_STDIN|docker run/);
    assert.doesNotMatch(f.calls(), /^(docker|systemctl|install|od)$/m);
  });
}

for (const mode of ["failed", "empty"] as const) {
  test(`自动接入：下载 ${mode} 不执行工具，清理临时文件并回菜单`, (t) => {
    const f = sharedFixture(t, { tty: "1\n0\n" });
    const template = f.helper(true);
    if (mode === "empty") writeFileSync(template, "");
    const result = f.stdinPipe([], { TEST_DOWNLOAD_FAIL: mode === "failed" ? "1" : "0" });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /下载自动接入工具失败/);
    assert.equal(result.output.match(/请选择操作/g)?.length, 2);
    assert.ok(!existsSync(f.helperArgs));
    const temps = f.helperTemps();
    assert.equal(temps.length, 1);
    assert.ok(temps[0]);
    assert.ok(!existsSync(temps[0]));
    assert.doesNotMatch(result.output, /HELPER_PLAN|PIPE_SCRIPT_FINISHED/);
  });
}

test("自动接入：下载 helper 保持当前 root 执行用户的 0600 私有权限", (t) => {
  const f = sharedFixture(t, { tty: "1\n" });
  f.helper(true);
  const metadata = join(f.root, "helper-metadata");
  f.mock("python3", `if [ "$1" = -c ]; then exit 0; fi
exec '${process.execPath}' -e 'const fs = require("node:fs"); const s = fs.statSync(process.argv[1]); fs.writeFileSync(process.env.TEST_METADATA, JSON.stringify({mode: s.mode & 0o777, uid: s.uid}));' "$1"`);
  const result = f.stdinPipe([], { TEST_METADATA: metadata });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(JSON.parse(readFileSync(metadata, "utf8")), { mode: 0o600, uid: process.getuid?.() });
  assert.ok(f.helperTemps().every((path) => !existsSync(path)));
});

for (const mode of ["failed", "unsafe"] as const) {
  test(`自动接入：mktemp ${mode} 回菜单，不执行或删除未经核验的路径`, (t) => {
    const f = sharedFixture(t, { tty: "1\n0\n" });
    const sentinel = f.helper(true);
    const before = readFileSync(sentinel);
    f.mock("mktemp", mode === "failed" ? "exit 1" : 'printf "%s\\n" "$TEST_SENTINEL"');
    const result = f.stdinPipe([], { TEST_SENTINEL: sentinel });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, mode === "failed" ? /无法创建.*私有临时文件/ : /临时路径不安全/);
    assert.equal(result.output.match(/请选择操作/g)?.length, 2);
    assert.deepEqual(readFileSync(sentinel), before);
    assert.ok(!existsSync(f.helperArgs));
    assert.doesNotMatch(f.calls(), /^(curl|rm|cp|docker|systemctl)$/m);
  });
}

for (const signal of ["INT", "TERM"] as const) {
  test(`自动接入：下载期间 ${signal} 保留 trap 退出语义并清理临时文件`, (t) => {
    const f = sharedFixture(t, { tty: "1\n" });
    f.mock("curl", `kill -${signal} "$PPID"; exit 1`);
    const result = f.stdinPipe();
    assert.equal(result.status, signal === "INT" ? 130 : 143, result.output);
    assert.match(result.output, signal === "INT" ? /已取消，保留现有服务和配置/ : /安装已终止/);
    const temps = f.helperTemps();
    assert.equal(temps.length, 1);
    assert.ok(temps[0]);
    assert.ok(!existsSync(temps[0]));
    assert.ok(!existsSync(f.helperArgs));
  });
}

for (const signal of ["INT", "TERM"] as const) {
  test(`自动接入：helper 运行中 ${signal} 不替 helper 断言回滚成功`, (t) => {
    const f = sharedFixture(t, { tty: "1\n" });
    f.helper(true);
    f.mock("python3", `if [ "$1" = -c ]; then exit 0; fi\nprintf 'HELPER_ROLLBACK_INCOMPLETE\\n'\nkill -${signal} "$PPID"; exit ${signal === "INT" ? 130 : 143}`);
    const result = f.stdinPipe();
    assert.equal(result.status, signal === "INT" ? 130 : 143, result.output);
    assert.match(result.output, /HELPER_ROLLBACK_INCOMPLETE/);
    assert.match(result.output, /自动接入已中断，请检查上方回滚结果与备份路径/);
    assert.doesNotMatch(result.output, /已取消，保留现有服务和配置/);
    assert.equal(f.helperTemps().length, 1);
    assert.ok(f.helperTemps().every((path) => !existsSync(path)));
  });
}

for (const answer of ["y\n", "\n", "\u0004", "\u0003"] as const) {
  test(`自动接入：真实 pipe 同屏 helper 确认 ${JSON.stringify(answer)} 不消费脚本文本`, { skip: ptySkip }, (t) => {
    const f = sharedFixture(t, { realTty: true });
    f.helper(true);
    const result = f.pipe(["1\n", answer], [], { TEST_HELPER_CONFIRM: "1" });
    assert.equal(result.timedOut, false, result.output);
    assert.equal(result.sent, 2, result.output);
    assert.equal(result.status, answer === "\u0003" ? 130 : 0, result.output);
    assert.equal(result.output.match(/HELPER_CONFIRM \[y\/N\]/g)?.length, 1);
    if (answer === "y\n") assert.match(result.output, /HELPER_PLAN_AND_PROGRESS/);
    else assert.doesNotMatch(result.output, /HELPER_PLAN_AND_PROGRESS/);
    assert.doesNotMatch(result.output, /HELPER_CONSUMED_STDIN|PIPE_SCRIPT_FINISHED|docker run/);
    const temps = f.helperTemps();
    assert.equal(temps.length, 1);
    assert.ok(temps[0]);
    assert.ok(!existsSync(temps[0]));
  });
}

for (const [choice, label] of [["2\n", "复用指南"], ["3\n", "独占指南"], ["0\n", "取消"], ["\n", "默认取消"], ["bad\n2\n", "非法输入重试"]] as const) {
  test(`代理指南：pipe + 独立终端 FD 菜单${label}不改共享配置`, (t) => {
    const f = sharedFixture(t, { tty: choice });
    const before = sharedSnapshot(f);
    const result = f.stdinPipe();
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /检测位置：.*docker-compose\.yml/);
    assert.match(result.output, /无法确认属于可直接覆盖的标准 Relay 专用部署/);
    assert.match(result.output, /可能仍为其他服务提供代理/);
    assert.match(result.output, /覆盖.*影响这些服务/);
    assert.match(result.output, /1.*自动接入已有 Caddy（推荐）/);
    assert.match(result.output, /2.*查看手动接入步骤/);
    assert.match(result.output, /3.*查看全新独占部署步骤/);
    assert.match(result.output, /0.*退出，保留现有服务/);
    assertGuideReadOnly(f, before, result);
    assert.doesNotMatch(result.output, /PIPE_SCRIPT_FINISHED/);
    if (choice.endsWith("2\n")) assertProxyGuide(result.output);
    else if (choice === "3\n") {
      assert.match(result.output, /以下是操作步骤，尚未执行安装/);
      assert.match(result.output, /全新独占服务器/);
      assert.match(result.output, /80.*443.*空闲/);
      assert.match(result.output, /独立环境.*执行/);
      assert.match(result.output, /不是.*绕过当前目录保护/);
      assert.match(result.output, /curl -fsSL https:\/\/raw\.githubusercontent\.com\/xuzihan0823\/claude-remote\/main\/deploy\/relay\/install\.sh \| sudo bash/);
    } else {
      assert.match(result.output, /已退出，保留现有服务/);
      assert.doesNotMatch(result.output, /docker run|cr relay add/);
    }
    if (choice.startsWith("bad")) assert.equal(result.output.match(/请选择操作/g)?.length, 2);
  });
}

for (const tty of ["", "1"]) {
  test(`代理指南：菜单 EOF ${JSON.stringify(tty)} 非零退出且不修改配置`, (t) => {
    const f = sharedFixture(t, { tty });
    const before = sharedSnapshot(f);
    const result = f.stdinPipe();
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /未收到完整选项.*取消/);
    assertGuideReadOnly(f, before, result);
    assert.doesNotMatch(result.output, /docker run|cr relay add|PIPE_SCRIPT_FINISHED/);
  });
}

for (const [answer, label] of [["2\n", "复用"], ["3\n", "独占"], ["0\n", "取消"], ["\n", "默认取消"], ["bad\n", "非法输入"], ["\u0004", "EOF"], ["\u0003", "Ctrl-C"]] as const) {
  test(`代理指南：真实 pipe 和控制 TTY 菜单${label}`, { skip: ptySkip }, (t) => {
    const f = sharedFixture(t, { realTty: true });
    const before = sharedSnapshot(f);
    const result = f.pipe(label === "非法输入" ? [answer, "2\n"] : [answer]);
    assert.equal(result.timedOut, false, result.output);
    assert.equal(result.sent, label === "非法输入" ? 2 : 1, result.output);
    if (label === "EOF" || label === "Ctrl-C") assert.notEqual(result.status, 0, result.output);
    else assert.equal(result.status, 0, result.output);
    assertGuideReadOnly(f, before, result);
    assert.doesNotMatch(result.output, /PIPE_SCRIPT_FINISHED/);
    if (label === "复用" || label === "非法输入") assertProxyGuide(result.output);
  });
}

test("代理指南：无 TTY 和原有带参数调用早停，提供具体查看命令", (t) => {
  for (const args of [[], ["--non-interactive"], ["--domain", "relay.example.com"], ["--https-port", "8443"]]) {
    const f = sharedFixture(t, args.length ? { tty: "1\n" } : {});
    const before = sharedSnapshot(f);
    const result = f.stdinPipe(args);
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /\| bash -s -- --proxy-guide/);
    assert.doesNotMatch(result.output, /sudo bash -s -- --proxy-guide/);
    assert.match(result.output, /检测位置：.*docker-compose\.yml/);
    assertGuideReadOnly(f, before, result);
    assert.doesNotMatch(result.output, /请选择操作|docker run|cr relay add|PIPE_SCRIPT_FINISHED/);
  }
});

test("代理指南：各类现有保护说明具体原因和位置，不输出配置值", (t) => {
  const cases: { file?: string; content?: string; env?: Record<string, string>; reason: RegExp; services?: string }[] = [
    { env: { COMPOSE_FILE: "private-value-must-not-leak" }, reason: /COMPOSE_FILE/ },
    { env: { COMPOSE_ENV_FILES: "private-value-must-not-leak" }, reason: /COMPOSE_ENV_FILES/ },
    { file: ".env", content: "COMPOSE_FILE=private-value-must-not-leak\n", reason: /COMPOSE_FILE/ },
    { file: "compose.yaml", content: "services: {}\n", reason: /Compose 配置/ },
    { file: "docker-compose.override.yml", content: "services: {}\n", reason: /Compose 配置/ },
    { file: "Caddyfile", content: "import private-value-must-not-leak\n", reason: /Caddy 配置/ },
    { services: "caddy\nrelay\nprivate-value-must-not-leak", reason: /非专用 Relay 配置/ },
  ];
  for (const item of cases) {
    const f = fixture(t);
    f.seed();
    if (item.file) writeFileSync(join(f.installDir, item.file), item.content ?? "");
    const before = sharedSnapshot(f);
    const result = f.stdinPipe([], { ...item.env, ...(item.services ? { TEST_SERVICES: item.services } : {}) });
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, item.reason);
    assert.ok(result.output.includes(item.file ? join(f.installDir, item.file) : item.services ? join(f.installDir, "docker-compose.yml") : "进程环境"), result.output);
    assert.match(result.output, /可能仍为其他服务提供代理/);
    assert.match(result.output, /--proxy-guide/);
    assert.deepEqual(sharedSnapshot(f), before);
    assert.doesNotMatch(f.calls(), /^(systemctl|curl|install|mkdir|mktemp|cp|chmod|mv|rm|od)$/m);
    assert.doesNotMatch(result.output, /private-value-must-not-leak|a{64}|b{64}|cr relay add/);
  }
});
