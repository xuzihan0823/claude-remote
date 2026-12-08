import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertGuideReadOnly, assertProxyGuide, fixture, ptySkip, sharedFixture, sharedSnapshot, test, type RunResult } from "./fixtures/install-fixture.js";

const conflictContainer = "1".repeat(64);
const dockerPortList = "ps --no-trunc --format {{.ID}}|{{.Names}}|{{.Image}}|{{.Ports}}";
const localDockerContext = "'context inspect --format {{.Endpoints.docker.Host}}') printf '%s\\n' 'unix:///var/run/docker.sock' ;;";

test("端口重选：pipe 独立 FD 首次 443 忙后接受推荐继续安装", (t) => {
  const f = fixture(t, { tty: "\n" });
  const result = f.stdinPipe([], { TEST_BUSY_PORT: "443" });
  assert.equal(result.status, 0, result.output);
  assert.match(f.config(), /^RELAY_HTTPS_PORT=8443$/m);
  assert.match(result.output, /cr relay add https:\/\/203\.0\.113\.10:8443 /);
  assert.match(result.output, /PIPE_SCRIPT_FINISHED/);
});

test("端口重选：真实 pipe 首次输入 IP 后 443 忙，回车推荐 8443 直接完成安装", { skip: ptySkip }, (t) => {
  const f = fixture(t, { realTty: true });
  const result = f.pipe(["\n", "\n"], [], { TEST_BUSY_PORT: "443" });
  assert.equal(result.timedOut, false, result.output);
  assert.equal(result.status, 0, result.output);
  assert.equal(result.sent, 2, result.output);
  assert.match(result.output, /HTTPS 端口选择.*8443/);
  assert.match(result.output, /保留现有服务/);
  assert.match(f.config(), /^RELAY_HTTPS_PORT=8443$/m);
  assert.match(f.config(), /^RELAY_TLS_MODE=ip$/m);
  assert.match(readFileSync(join(f.installDir, "docker-compose.override.yml"), "utf8"), /80:80/);
  assert.match(result.output, /放行 TCP 8443 和 80/);
  assert.match(result.output, /cr relay add https:\/\/203\.0\.113\.10:8443 /);
  assert.match(result.output, /PIPE_SCRIPT_FINISHED/);
});

function assertPortCancelled(f: ReturnType<typeof fixture>, result: RunResult) {
  assert.ok(!existsSync(f.installDir), result.output);
  assert.doesNotMatch(f.calls(), /^(systemctl|install|mkdir|mktemp|cp|chmod|mv|rm|od|python3)$/m);
  assert.doesNotMatch(f.calls(), /compose pull|compose up|get\.docker/);
  assert.doesNotMatch(result.output, /PIPE_SCRIPT_FINISHED|a{64}|服务器端已就绪|Mac 尚需接入/);
}

for (const [answers, busy, expected] of [
  ["9443\n", "443", "9443"],
  ["\n", "443 8443", "9443"],
  ["\n", "443 8443 9443", "10443"],
  ["\n12443\n", "443 8443 9443 10443", "12443"],
  ["abc\n65536\n000443\n-1\n80\n443\n9443\n", "443", "9443"],
] as const) {
  test(`端口重选：独立 FD 自定义/推荐/重试 ${JSON.stringify(answers)}，忙端口 ${busy}`, (t) => {
    const f = fixture(t, { tty: "relay.example.com\n", portTty: answers });
    const result = f.stdinPipe([], { TEST_BUSY_PORTS: busy });
    assert.equal(result.status, 0, result.output);
    assert.match(f.config(), new RegExp(`^RELAY_HTTPS_PORT=${expected}$`, "m"));
    assert.match(f.config(), /^RELAY_TLS_MODE=acme$/m);
    assert.match(readFileSync(join(f.installDir, "docker-compose.override.yml"), "utf8"), /80:80/);
    assert.ok(result.output.includes(`放行 TCP ${expected} 和 80`));
    assert.ok(result.output.includes(`cr relay add https://relay.example.com:${expected} `));
    assert.ok(f.calls().includes(`--connect-to relay.example.com:${expected}:127.0.0.1:${expected}`));
    assert.match(result.output, /PIPE_SCRIPT_FINISHED/);
    // Every port probe must precede the first mutating stage.
    assert.ok(f.calls().lastIndexOf("\nss\n") < f.calls().indexOf("\nsystemctl\n"));
    assert.doesNotMatch(f.calls(), /sport = :(?:1|65535)\n/);
    if (answers.startsWith("abc")) {
      assert.equal(result.output.match(/HTTPS 端口选择/g)?.length, 7);
      assert.match(result.output, /前导零/);
      assert.match(result.output, /HTTPS 不能同时使用 80/);
      assert.match(result.output, /端口 443 已被占用/);
    }
    if (busy.endsWith("10443")) {
      assert.match(result.output, /固定候选均忙/);
      assert.doesNotMatch(result.output, /HTTPS 端口选择 \[/);
    }
  });
}

for (const [answer, expected] of [["0\n", 0], ["g\n", 0], ["", 1], ["9443", 1]] as const) {
  test(`端口重选：退出/指南/EOF ${JSON.stringify(answer)} 零变更`, (t) => {
    const f = fixture(t, { tty: "relay.example.com\n", portTty: answer, docker: false });
    const result = f.stdinPipe([], { TEST_BUSY_PORT: "443" });
    assert.equal(result.status, expected, result.output);
    assertPortCancelled(f, result);
    if (answer === "g\n") assertProxyGuide(result.output);
    else assert.match(result.output, /已退出|已取消安装/);
  });
}

for (const address of ["203.0.113.10", "relay.example.com"]) {
  for (const busy of ["443 80", ...(address === "203.0.113.10" ? ["80"] : [])]) {
    test(`端口重选：${address} 在 ${busy} 占用时仅给安全退出选项`, (t) => {
      const f = fixture(t, { tty: `${address}\n`, portTty: "\n8443\ng\n" });
      const result = f.stdinPipe([], { TEST_BUSY_PORTS: busy });
      assert.equal(result.status, 0, result.output);
      assertPortCancelled(f, result);
      assertProxyGuide(result.output);
      assert.match(result.output, /只换 HTTPS 端口不能解决/);
      assert.match(result.output, /IP 证书和非 443 域名自动证书都需要 80/);
      assert.equal(result.output.match(/HTTPS 端口选择/g)?.length, 3);
      assert.doesNotMatch(result.output, /HTTPS 端口选择 \[/);
      assert.doesNotMatch(f.calls(), /sport = :(8443|9443|10443)\n/);
    });
  }
}

for (const address of ["203.0.113.10", "relay.example.com"]) {
  test(`端口重选：真实 pipe + PTY ${address} 的 80 冲突不给无效推荐`, { skip: ptySkip }, (t) => {
    const f = fixture(t, { realTty: true });
    const result = f.pipe([`${address}\n`, "8443\n", "0\n"], [], { TEST_BUSY_PORTS: "443 80" });
    assert.equal(result.timedOut, false, result.output);
    assert.equal(result.sent, 3, result.output);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /只换 HTTPS 端口不能解决/);
    assert.doesNotMatch(result.output, /HTTPS 端口选择 \[/);
    assertPortCancelled(f, result);
  });
}

test("端口重选：80 忙但域名 443 恢复空闲时，仅允许 443 避免 HTTP-01", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n", portTty: "8443\n\n" });
  const probed = join(f.root, "443-probed");
  f.mock("ss", 'case "$*" in *:80) echo LISTEN ;; *:443) if [ ! -f "$TEST_PROBED" ]; then printf x > "$TEST_PROBED"; echo LISTEN; fi ;; esac');
  const result = f.stdinPipe([], { TEST_PROBED: probed });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /HTTPS 端口选择 \[443\]/);
  assert.match(result.output, /该 HTTPS 端口仍需要已被占用的 80/);
  assert.match(f.config(), /^RELAY_HTTPS_PORT=443$/m);
  assert.match(result.output, /放行 TCP 443。/);
  assert.ok(!existsSync(join(f.installDir, "docker-compose.override.yml")));
});

test("端口重选：域名 443 空闲时 80 忙仍使用 TLS-ALPN，不进入菜单", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n", portTty: "0\n" });
  const result = f.stdinPipe([], { TEST_BUSY_PORT: "80" });
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, /HTTPS 端口选择|TCP 443 和 80/);
  assert.ok(!existsSync(join(f.installDir, "docker-compose.override.yml")));
});

for (const args of [[], ["--https-port", "443"], ["--domain", "relay.example.com"], ["--non-interactive"], ["--version", "fixture"]]) {
  test(`端口重选：无 TTY 或显式 flags ${JSON.stringify(args)} 继续 fail closed`, (t) => {
    const f = fixture(t, args.length ? { tty: "relay.example.com\n", portTty: "9443\n" } : {});
    const result = f.stdinPipe(args, { TEST_BUSY_PORT: "443" });
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /端口 443 已被占用/);
    assert.doesNotMatch(result.output, /HTTPS 端口选择/);
    assertPortCancelled(f, result);
  });
}

test("端口重选：已有 Relay 自有 Caddy 的 80/443 升级不询问", (t) => {
  const f = fixture(t, { tty: "ignored.example.com\n", portTty: "0\n" });
  f.seed({ RELAY_DOMAIN: "203.0.113.10", RELAY_TLS_MODE: "ip" });
  writeFileSync(join(f.installDir, "docker-compose.override.yml"), 'services:\n  caddy:\n    ports:\n      - "80:80"\n');
  const result = f.stdinPipe([], { TEST_RUNNING: "1", TEST_OLD_HTTP: "1", TEST_BUSY_PORTS: "443 80" });
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, /HTTPS 端口选择|访问地址 \[/);
  assert.match(f.config(), /^RELAY_SECRET=b{64}$/m);
});

test("端口重选：非自有端口的标准升级即使有 TTY 也不询问且不变更", (t) => {
  const f = fixture(t, { tty: "ignored.example.com\n", portTty: "9443\n" });
  f.seed();
  const before = sharedSnapshot(f);
  const result = f.stdinPipe([], { TEST_BUSY_PORT: "443" });
  assert.notEqual(result.status, 0, result.output);
  assert.deepEqual(sharedSnapshot(f), before);
  assert.doesNotMatch(result.output, /HTTPS 端口选择/);
  assert.doesNotMatch(f.calls(), /systemctl|compose pull/);
});

test("端口重选：共享 Compose 保护在端口菜单前生效", (t) => {
  const f = sharedFixture(t, { tty: "0\n", portTty: "9443\n" });
  const before = sharedSnapshot(f);
  const result = f.stdinPipe([], { TEST_BUSY_PORT: "443" });
  assert.equal(result.status, 0, result.output);
  assertGuideReadOnly(f, before, result);
  assert.doesNotMatch(result.output, /HTTPS 端口选择/);
  assert.doesNotMatch(f.calls(), /^ss$/m);
});

for (const signal of ["INT", "TERM"] as const) {
  test(`端口重选：独立终端 FD 打开时 ${signal} 取消且零变更`, (t) => {
    const f = fixture(t, { tty: "relay.example.com\n", portTty: "9443\n" });
    // ss runs inside a command substitution: its PPID is that subshell, not the installer.
    // A replacement callback preserves Bash's $$ instead of JS replace interpreting it as $.
    writeFileSync(f.script, readFileSync(f.script, "utf8").replace("set -euo pipefail", () => "set -euo pipefail\nexport TEST_INSTALL_PID=$$"));
    f.mock("ss", `case "$*" in *:443) echo LISTEN ;; *:8443) kill -${signal} "$TEST_INSTALL_PID"; exit 1 ;; esac`);
    const result = f.stdinPipe();
    assert.equal(result.status, signal === "INT" ? 130 : 143, result.output + f.calls());
    assertPortCancelled(f, result);
  });
}

for (const tool of ["ss", "lsof"] as const) {
  test(`端口重选：推荐候选 ${tool} 检查异常直接失败，不能误当空闲`, (t) => {
    const f = fixture(t, { tty: "relay.example.com\n", portTty: "\n", portTool: tool });
    f.mock(tool, tool === "ss"
      ? 'case "$*" in *:443) echo LISTEN ;; *:80) exit 0 ;; *) exit 2 ;; esac'
      : 'case "$*" in *iTCP:443*) echo 123 ;; *iTCP:80*) exit 1 ;; *) exit 2 ;; esac');
    const result = f.stdinPipe();
    assert.notEqual(result.status, 0, result.output);
    assert.match(result.output, /无法检查本地端口 8443/);
    assertPortCancelled(f, result);
  });
}

test("端口重选：推荐展示后被抢占，拒绝旧推荐并刷新到 9443", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n", portTty: "\n\n" });
  const probed = join(f.root, "8443-probed");
  f.mock("ss", 'case "$*" in *:443) echo LISTEN ;; *:8443) if [ -f "$TEST_PROBED" ]; then echo LISTEN; else printf x > "$TEST_PROBED"; fi ;; esac');
  const result = f.stdinPipe([], { TEST_PROBED: probed });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /HTTPS 端口选择 \[8443\]/);
  assert.match(result.output, /端口 8443 已被占用/);
  assert.match(result.output, /HTTPS 端口选择 \[9443\]/);
  assert.match(f.config(), /^RELAY_HTTPS_PORT=9443$/m);
});

for (const [answer, expected] of [["9443\n", 0], ["bad\n", 0], ["0\n", 0], ["g\n", 0], ["\u0004", 1], ["\u0003", 130], ["<SIGTERM>", 143]] as const) {
  test(`端口重选：真实 pipe + PTY ${JSON.stringify(answer)} 保留脚本输入和退出语义`, { skip: ptySkip }, (t) => {
    const f = fixture(t, { realTty: true });
    const answers = ["relay.example.com\n", answer, ...(answer === "bad\n" ? ["9443\n"] : [])];
    const result = f.pipe(answers, [], { TEST_BUSY_PORT: "443", ...(answer === "\u0003" ? { TEST_PTY_DIAGNOSTICS: "1" } : {}) });
    assert.equal(result.timedOut, false, result.output);
    assert.equal(result.sent, answers.length, result.output);
    assert.equal(result.status, expected, result.output);
    if (answer === "9443\n" || answer === "bad\n") {
      assert.match(f.config(), /^RELAY_HTTPS_PORT=9443$/m);
      assert.match(result.output, /PIPE_SCRIPT_FINISHED/);
    } else {
      assertPortCancelled(f, result);
      if (answer === "g\n") assertProxyGuide(result.output);
    }
  });
}

test("端口冲突解决：检测到外部 Docker Caddy 占 80/443，选 a 直接自动接入并传入域名", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n", portTty: "a\n" });
  const helper = f.helper();
  f.mock("docker", String.raw`
case "$*" in
  ${localDockerContext}
  '${dockerPortList}')
    printf '${conflictContainer}|web-caddy|caddy:2|0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp\n' ;;
  *) exit 0 ;;
esac`);
  const result = f.run([], { TEST_BUSY_PORTS: "443 80" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Docker 容器 web-caddy（镜像 caddy:2）/);
  assert.match(result.output, /a 自动接入已有 Caddy/);
  assert.match(result.output, /HELPER_PLAN_AND_PROGRESS/);
  assert.deepEqual(readFileSync(f.helperArgs, "utf8").trimEnd().split("\n"), [
    helper, "--legacy-dir", f.installDir, "--mode", "auto", "--domain", "relay.example.com",
  ]);
  assert.ok(!existsSync(f.installDir));
});

test("端口冲突解决：IPv4 用户遇已有 Caddy 选 a 时可即时补填接入域名", (t) => {
  const f = fixture(t, { tty: "\n", portTty: "a\nrelay.example.com\n" });
  const helper = f.helper();
  f.mock("docker", String.raw`
case "$*" in
  ${localDockerContext}
  '${dockerPortList}')
    printf '${conflictContainer}|web-caddy|caddy:2|0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp\n' ;;
  *) exit 0 ;;
esac`);
  const result = f.run([], { TEST_BUSY_PORTS: "443 80" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /请输入接入域名/);
  assert.deepEqual(readFileSync(f.helperArgs, "utf8").trimEnd().split("\n"), [
    helper, "--legacy-dir", f.installDir, "--mode", "auto", "--domain", "relay.example.com",
  ]);
});

test("端口冲突解决：选 s 确认停止占用 80/443 的冲突 Docker 容器后直接完成安装", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n", portTty: "s\ny\n" });
  const stopped = join(f.root, "stopped");
  f.mock("ss", 'if [ -f "$TEST_STOPPED" ]; then exit 0; fi\ncase "$*" in *:443|*:80) echo "LISTEN 0 4096 0.0.0.0:443 0.0.0.0:* users:((\\"docker-proxy\\",pid=999,fd=4))" ;; esac');
  f.mock("docker", String.raw`
case "$*" in
  ${localDockerContext}
  '${dockerPortList}')
    [ -f "$TEST_STOPPED" ] || printf '${conflictContainer}|web-caddy|caddy:2|0.0.0.0:80->80/tcp, 0.0.0.0:442-443->442-443/tcp\n' ;;
  'stop ${conflictContainer}') printf x > "$TEST_STOPPED"; exit 0 ;;
  *) exit 0 ;;
esac`);
  const result = f.stdinPipe([], { TEST_STOPPED: stopped });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /确认停止以上服务并释放端口/);
  assert.match(result.output, /冲突服务已停止，所需端口已释放，继续安装/);
  assert.ok(f.calls().includes(`update --restart=no ${conflictContainer}\n`));
  assert.ok(f.calls().includes(`stop ${conflictContainer}\n`));
  assert.match(f.config(), /^RELAY_DOMAIN=relay\.example\.com$/m);
  assert.match(f.config(), /^RELAY_HTTPS_PORT=443$/m);
  assert.match(result.output, /PIPE_SCRIPT_FINISHED/);
});

test("端口冲突解决：选 s 拒绝二次确认保留现有容器且零变更", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n", portTty: "s\nn\n0\n" });
  f.mock("docker", String.raw`
case "$*" in
  ${localDockerContext}
  '${dockerPortList}')
    printf '${conflictContainer}|web-caddy|caddy:2|0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp\n' ;;
  *) exit 0 ;;
esac`);
  const result = f.stdinPipe([], { TEST_BUSY_PORTS: "443 80" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /已取消停止操作，保留现有服务/);
  assert.doesNotMatch(f.calls(), /stop [a-f0-9]+|update --restart=no/);
  assertPortCancelled(f, result);
});

test("端口冲突解决：默认域名走 HTTPS 443 时保留只占 TCP 80 的容器", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n", portTty: "s\ny\n" });
  const httpContainer = "2".repeat(64);
  f.mock("ss", 'case "$*" in *:80) echo LISTEN ;; *:443) if [ ! -f "$TEST_STOPPED" ]; then echo LISTEN; fi ;; esac');
  f.mock("docker", [
    "case \"$*\" in",
    "  " + localDockerContext,
    "  '" + dockerPortList + "')",
    "    printf '%s|http|example/http|0.0.0.0:80->80/tcp\\n' \"$TEST_HTTP_ID\"",
    "    if [ ! -f \"$TEST_STOPPED\" ]; then printf '%s|https|example/https|0.0.0.0:443->443/tcp\\n' \"$TEST_HTTPS_ID\"; fi ;;",
    "  'stop '\"$TEST_HTTPS_ID\") printf x > \"$TEST_STOPPED\" ;;",
    "  *) exit 0 ;;",
    "esac",
  ].join("\n"));
  const result = f.stdinPipe([], {
    TEST_STOPPED: join(f.root, "stopped"),
    TEST_HTTP_ID: httpContainer,
    TEST_HTTPS_ID: conflictContainer,
  });
  assert.equal(result.status, 0, result.output);
  assert.match(f.config(), /^RELAY_HTTPS_PORT=443$/m);
  assert.ok(f.calls().includes("stop " + conflictContainer + "\n"));
  assert.ok(!f.calls().includes("stop " + httpContainer + "\n"));
  assert.ok(!f.calls().includes("update --restart=no " + httpContainer + "\n"));
});

test("端口冲突解决：UDP 容器和远程 Docker 容器均不能作为本机 TCP 停止目标", (t) => {
  for (const [transport, endpoint] of [["udp", "unix:///var/run/docker.sock"], ["tcp", "ssh://example.com"]] as const) {
    const f = fixture(t, { tty: "relay.example.com\n", portTty: "s\ny\n0\n" });
    f.mock("docker", [
      "case \"$*\" in",
      "  'context inspect --format {{.Endpoints.docker.Host}}') printf '%s\\n' \"$TEST_DOCKER_ENDPOINT\" ;;",
      `  '${dockerPortList}')`,
      "    printf '%s|other|example/other|0.0.0.0:443->8443/%s\\n' \"$TEST_CONTAINER_ID\" \"$TEST_TRANSPORT\" ;;",
      "  *) exit 0 ;;",
      "esac",
    ].join("\n"));
    const result = f.stdinPipe([], { TEST_BUSY_PORTS: "443", TEST_CONTAINER_ID: conflictContainer, TEST_TRANSPORT: transport, TEST_DOCKER_ENDPOINT: endpoint });
    assert.equal(result.status, 0, result.output);
    assert.doesNotMatch(result.output, /Docker 容器 other|确认停止以上服务/);
    assert.doesNotMatch(f.calls(), /^(update|stop) /m);
    assertPortCancelled(f, result);
  }
});

test("端口冲突解决：检测到宿主机 caddy 进程占 443，显示占用详情并提供自动接入", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n", portTty: "a\n" });
  const helper = f.helper();
  f.mock("ss", 'case "$*" in *:443|*:80) echo \'LISTEN 0 4096 *:443 *:* users:(("caddy",pid=4321,fd=7))\' ;; esac');
  const result = f.run([]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /TCP 443：.*caddy/);
  assert.match(result.output, /a 自动接入已有 Caddy/);
  assert.deepEqual(readFileSync(f.helperArgs, "utf8").trimEnd().split("\n"), [
    helper, "--legacy-dir", f.installDir, "--mode", "auto", "--domain", "relay.example.com",
  ]);
});

test("端口冲突解决：确认后端口换了占用方时不停止任何容器", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n", portTty: "s\ny\n0\n" });
  f.mock("docker", [
    "case \"$*\" in",
    "  " + localDockerContext,
    "  '" + dockerPortList + "')",
    "    [ \"$DOCKER_HOST\" = unix:///var/run/docker.sock ] || exit 91",
    "    if [ -f \"$TEST_LISTED\" ]; then",
    "      printf '%s|replacement|example/other|0.0.0.0:443->8443/tcp\\n' \"$TEST_NEW_ID\"",
    "    else",
    "      printf '%s|original|example/other|0.0.0.0:443->8443/tcp\\n' \"$TEST_ORIGINAL_ID\"",
    "      printf x > \"$TEST_LISTED\"",
    "    fi ;;",
    "  *) exit 0 ;;",
    "esac",
  ].join("\n"));
  const result = f.stdinPipe([], {
    TEST_BUSY_PORTS: "443",
    TEST_LISTED: join(f.root, "listed"),
    TEST_ORIGINAL_ID: conflictContainer,
    TEST_NEW_ID: "2".repeat(64),
  });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /确认期间端口占用方已变化，未停止服务/);
  assert.match(result.output, /Docker 容器 replacement/);
  assert.doesNotMatch(f.calls(), /^(update|stop) /m);
  assertPortCancelled(f, result);
});

test("端口冲突解决：非交互模式仍 fail closed，只输出占用详情不停止任何服务", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n", portTty: "s\ny\n" });
  f.mock("docker", String.raw`
case "$*" in
  ${localDockerContext}
  '${dockerPortList}')
    printf '${conflictContainer}|web-caddy|caddy:2|0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp\n' ;;
  *) exit 0 ;;
esac`);
  const result = f.stdinPipe(["--domain", "relay.example.com"], { TEST_BUSY_PORTS: "443 80" });
  assert.notEqual(result.status, 0, result.output);
  assert.match(result.output, /Docker 容器 web-caddy（镜像 caddy:2）/);
  assert.match(result.output, /端口 443 已被占用/);
  assert.doesNotMatch(f.calls(), /stop [a-f0-9]+|systemctl/);
  assertPortCancelled(f, result);
});

test("端口冲突解决：IPv4 沿用失败时拉取可复用站点列表，选序号后传 --reuse-site 自动接入", (t) => {
  const f = fixture(t, { tty: "\n", portTty: "a\n\n1\n" });
  const helper = f.helper();
  f.mock("docker", String.raw`
case "$*" in
  ${localDockerContext}
  '${dockerPortList}')
    printf '${conflictContainer}|web-caddy|caddy:2|0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp\n' ;;
  *) exit 0 ;;
esac`);
  f.mock("python3", String.raw`
if [ "$1" = -c ]; then
  case "$2" in
    *json.load*) exec '${process.execPath}' -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const d=JSON.parse(s);for(const x of d.sites||[])console.log(x);})' ;;
    *) exit 0 ;;
  esac
fi
printf '%s\n' "$@" >> "$TEST_HELPER_ARGS"
case "$*" in
  *"--list-sites"*)
    printf '{"sites":["panel.example.com","app.example.com"]}\n'
    exit 0 ;;
  *"--reuse-site"*)
    printf 'HELPER_REUSE_SITE_OK\n'
    exit 0 ;;
  *)
    exit 2 ;;
esac`);
  const result = f.run([], { TEST_BUSY_PORTS: "443 80" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /1\) panel\.example\.com/);
  assert.match(result.output, /2\) app\.example\.com/);
  assert.match(result.output, /HELPER_REUSE_SITE_OK/);
  assert.deepEqual(readFileSync(f.helperArgs, "utf8").trimEnd().split("\n"), [
    helper, "--legacy-dir", f.installDir, "--mode", "auto", "--domain", "203.0.113.10",
    helper, "--legacy-dir", f.installDir, "--mode", "auto", "--list-sites",
    helper, "--legacy-dir", f.installDir, "--mode", "auto", "--domain", "panel.example.com", "--reuse-site",
  ]);
  assert.ok(!existsSync(f.installDir));
});

test("端口冲突解决：pipe 下载模式（stdout 含下载日志）仍可正确解析 --list-sites 并完成 --reuse-site", (t) => {
  const f = fixture(t, { tty: "\n", portTty: "a\n\n1\n" });
  f.helper(true);
  f.mock("docker", String.raw`
case "$*" in
  ${localDockerContext}
  '${dockerPortList}')
    printf '${conflictContainer}|web-caddy|caddy:2|0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp\n' ;;
  *) exit 0 ;;
esac`);
  f.mock("python3", String.raw`
if [ "$1" = -c ]; then
  case "$2" in
    *json.loads*) exec '${process.execPath}' -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const line of s.split(/\r?\n/).reverse()){const t=line.trim();if(!t.startsWith("{"))continue;try{const d=JSON.parse(t);if(d&&Array.isArray(d.sites)){for(const x of d.sites)console.log(x);break;}}catch{}}})' ;;
    *) exit 0 ;;
  esac
fi
printf '%s\n' "$@" >> "$TEST_HELPER_ARGS"
case "$*" in
  *"--list-sites"*)
    printf '==> 模拟前置日志干扰\n{"sites":["panel.example.com","app.example.com"]}\n'
    exit 0 ;;
  *"--reuse-site"*)
    printf 'HELPER_REUSE_SITE_DOWNLOAD_OK\n'
    exit 0 ;;
  *)
    exit 2 ;;
esac`);
  const result = f.stdinPipe([], { TEST_BUSY_PORTS: "443 80" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /1\) panel\.example\.com/);
  assert.match(result.output, /HELPER_REUSE_SITE_DOWNLOAD_OK/);
  assert.ok(!existsSync(f.installDir));
});
