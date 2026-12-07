import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest, type TestContext } from "node:test";

const test = process.platform === "win32" ? nodeTest.skip : nodeTest;
const TEST_SECRET = "a".repeat(64);

const source = readFileSync(fileURLToPath(new URL("../../../deploy/relay/install.sh", import.meta.url)), "utf8");
const standardCaddy = readFileSync(fileURLToPath(new URL("../../../deploy/relay/Caddyfile", import.meta.url)), "utf8");
const standardCompose = readFileSync(fileURLToPath(new URL("../../../deploy/relay/docker-compose.yml", import.meta.url)), "utf8");
const python = ["python3", "python"].map((candidate) => spawnSync(candidate, ["-c", "import pty, termios, sys; print(sys.executable)"], { encoding: "utf8" })).find((result) => result.status === 0)?.stdout.trim();
const ptyAvailable = !!python && spawnSync(python, ["-c", "import os, pty; m, s = pty.openpty(); os.close(m); os.close(s)"], { encoding: "utf8" }).status === 0;
// Linux CI must exercise the real pipe + controlling TTY path, never silently skip it.
if (process.platform === "linux") assert.ok(ptyAvailable, "Linux installer tests require Python stdlib pty and a usable pseudoterminal");
const ptySkip = !ptyAvailable && "Python stdlib pty or OS pseudoterminal unavailable on this host";
const ptyRunner = String.raw`
import errno, fcntl, json, os, pty, select, signal, subprocess, sys, termios, threading, time
script, args, answers = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3])
master, slave = pty.openpty()
def setup():
    os.setsid()
    fcntl.ioctl(1, termios.TIOCSCTTY, 0)
proc = subprocess.Popen(['/bin/bash', '-s', '--'] + args, stdin=subprocess.PIPE, stdout=slave, stderr=slave, preexec_fn=setup)
os.close(slave)
def feed_script():
    try:
        proc.stdin.write(open(script, 'rb').read() + b'\nprintf "PIPE_SCRIPT_FINISHED\\n"\n')
        proc.stdin.close()
    except BrokenPipeError:
        pass
thread = threading.Thread(target=feed_script, daemon=True)
thread.start()
output = b''
sent = 0
timed_out = False
deadline = time.monotonic() + 8
try:
    while True:
        if time.monotonic() > deadline:
            timed_out = True
            break
        if select.select([master], [], [], 0.05)[0]:
            try:
                chunk = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO:
                    break
                raise
            if not chunk:
                break
            output += chunk
            prompts = output.count('访问地址 ['.encode()) + output.count('访问地址（'.encode()) + output.count('relay 域名（'.encode()) + output.count('请选择操作'.encode()) + output.count('HELPER_CONFIRM [y/N]'.encode()) + output.count('HTTPS 端口选择'.encode())
            if prompts > sent and sent < len(answers):
                if answers[sent] == '<SIGTERM>':
                    os.killpg(proc.pid, signal.SIGTERM)
                else:
                    os.write(master, answers[sent].encode())
                sent += 1
        elif proc.poll() is not None:
            break
finally:
    try:
        # PTY EOF/EIO can arrive before waitpid observes a normal Darwin exit.
        # Allow bounded natural termination before treating the child as stuck.
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            timed_out = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except PermissionError:
                # Accept an exit race only after observing and reaping the child.
                if proc.poll() is None:
                    raise
            proc.wait(timeout=1)
    finally:
        os.close(master)
        thread.join(timeout=1)
print(json.dumps({'status': proc.returncode, 'output': output.decode(errors='replace'), 'sent': sent, 'timedOut': timed_out}))
`;

interface RunResult {
  status: number | null;
  output: string;
  sent?: number;
  timedOut?: boolean;
}

function fixture(t: TestContext, options: { docker?: boolean; tty?: string; portTty?: string; realTty?: boolean; python3?: boolean; installName?: string; portTool?: "ss" | "lsof" | "none" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-install-test-")));
  const bin = join(root, "bin");
  const installDir = join(root, options.installName ?? "installation");
  const script = join(root, "install.sh");
  const calls = join(root, "calls");
  const helperArgs = join(root, "helper-args");
  const tempPaths = join(root, "temp-paths");
  const helperTemplate = join(root, "download-helper.py");
  t.after(() => {
    // Verify the exact resolved fixture path before recursive deletion.
    assert.equal(realpathSync(root), root);
    assert.equal(dirname(root), realpathSync(tmpdir()));
    assert.ok(root.split("/").at(-1)?.startsWith("relay-install-test-"));
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(bin);
  const composeTemplate = join(root, "standard-compose.yml");
  const caddyTemplate = join(root, "standard-Caddyfile");
  writeFileSync(composeTemplate, standardCompose);
  writeFileSync(caddyTemplate, standardCaddy);
  // Use a private PATH: no host Docker, package manager or daemon can be reached.
  for (const command of ["sed", "tr", "tail", "mkdir", "mktemp", "cp", "chmod", "mv", "rm", "cat", "dirname", "sleep", "sh"]) {
    const found = spawnSync("/bin/bash", ["-c", `command -v ${command}`], { encoding: "utf8" }).stdout.trim();
    assert.ok(found, `missing test prerequisite: ${command}`);
    const path = join(bin, command);
    const body = command === "mktemp"
      ? `created=$('${found}' "$@") || exit $?\nprintf '%s\\n' "$created" >> "$TEST_TEMP_PATHS"\nprintf '%s\\n' "$created"`
      : `exec '${found}' "$@"`;
    writeFileSync(path, `#!/bin/bash\nprintf '%s\\n' '${command}' "$*" >> "$TEST_CALLS"\n${body}\n`);
    chmodSync(path, 0o755);
  }
  const mock = (name: string, body: string) => {
    const path = join(bin, name);
    assert.ok(!existsSync(path) || lstatSync(path).isFile(), "mock must never overwrite a symlink");
    writeFileSync(path, `#!/bin/bash\nprintf '%s\\n' '${name}' \"$*\" >> \"$TEST_CALLS\"\n${body}\n`);
    chmodSync(path, 0o755);
  };
  if (options.python3 !== false) {
    // Never delegate to a real helper/Docker, even if a developer's Python is available.
    mock("python3", String.raw`
if [ "$1" = -c ]; then exit "@@{TEST_PYTHON_STATUS:-0}"; fi
printf '%s\n' "$@" > "$TEST_HELPER_ARGS"
[ -f "$1" ] && [ -s "$1" ] || exit 96
# Reading stdin must yield EOF, not remaining bash script text.
if IFS= read -r unexpected; then printf 'HELPER_CONSUMED_STDIN\n'; exit 97; fi
if [ "@@{TEST_HELPER_CONFIRM:-0}" = 1 ]; then
  printf 'HELPER_PLAN\nHELPER_CONFIRM [y/N]: '
  IFS= read -r answer </dev/tty || exit 3
  [ "$answer" = y ] || exit 3
fi
printf 'HELPER_PLAN_AND_PROGRESS\n'
case "@@{TEST_HELPER_STATUS:-0}" in
  2) printf '未识别到受支持的 Caddy 布局；未修改配置。\n' ;;
  1) printf 'HELPER_ROLLBACK_ATTEMPTED\n' ;;
esac
exit "@@{TEST_HELPER_STATUS:-0}"`.replaceAll("@@", "$"));
  }
  mock("id", "echo 0");
  mock("uname", "echo x86_64");
  mock("systemctl", "exit 0");
  mock("install", "exit 94");
  mock("od", `printf '%s' '${TEST_SECRET}'`);
  mock("realpath", '[ -f "$1" ] && printf "%s\\n" "$1"');
  if (options.portTool === undefined || options.portTool === "ss") {
    mock("ss", 'port=${!#}; port=${port##*:}; for busy in ${TEST_BUSY_PORTS:-${TEST_BUSY_PORT:-}}; do [ "$port" != "$busy" ] || { echo LISTEN; break; }; done; exit 0');
  } else if (options.portTool === "lsof") {
    mock("lsof", "exit 1");
  }
  mock("curl", String.raw`
case "$*" in
  *api.ipify.org* | *4.ipw.cn* | *ifconfig.me/ip*)
    [ "@@{TEST_IP_FAIL:-0}" = 0 ] || exit 1
    printf '%s' "@@{TEST_IP:-203.0.113.10}" ;;
  *get.docker.com*) exit 92 ;;
  */healthz*) [ "@@{TEST_HEALTH_FAIL:-0}" = 0 ] ;;
  *)
    template=""
    case "$*" in
      */docker-compose.yml*) template=$TEST_COMPOSE_TEMPLATE ;;
      */Caddyfile*) template=$TEST_CADDY_TEMPLATE ;;
      */auto-proxy.py*)
        [ "@@{TEST_DOWNLOAD_FAIL:-0}" = 0 ] || exit 1
        template=$TEST_HELPER_TEMPLATE ;;
    esac
    while [ "$#" -gt 0 ]; do
      if [ "$1" = -o ] && [ -n "$template" ]; then cp "$template" "$2"; exit 0; fi
      shift
    done
    exit 93 ;;
esac`.replaceAll("@@", "$"));
  if (options.docker !== false) {
    mock("docker", String.raw`
case "$*" in
  'compose config --services')
    [ "@@{TEST_CONFIG_FAIL:-0}" = 0 ] || exit 1
    printf '%s\n' "@@{TEST_SERVICES-relay
caddy}" ;;
  'compose ps -q caddy') [ "@@{TEST_RUNNING:-0}" = 1 ] && echo fixture-container; exit 0 ;;
  'compose port caddy 443') [ "@@{TEST_RUNNING:-0}" = 1 ] && echo "0.0.0.0:@@{TEST_OLD_PORT:-443}"; exit 0 ;;
  'compose port caddy 80') [ "@@{TEST_OLD_HTTP:-0}" = 1 ] && echo '0.0.0.0:80'; exit 0 ;;
  'compose pull') [ "@@{TEST_PULL_FAIL:-0}" = 0 ] ;;
  'compose up -d --remove-orphans') [ "@@{TEST_UP_FAIL:-0}" = 0 ] ;;
  *) exit 0 ;;
esac`.replaceAll("@@", "$"));
  }
  // The production script keeps its fixed /opt location; only this temporary copy is redirected.
  assert.equal(source.split("INSTALL_DIR=/opt/claude-remote-relay").length, 2);
  let isolatedSource = source.replace("INSTALL_DIR=/opt/claude-remote-relay", `INSTALL_DIR='${installDir}'`).replace("HEALTH_TIMEOUT_S=180", "HEALTH_TIMEOUT_S=1");
  assert.ok(!isolatedSource.includes("INSTALL_DIR=/opt/"));
  if (!options.realTty) {
    // A nonexistent fixture path guarantees no accidental reads from the developer's terminal.
    const ttyInput = join(root, "tty-input");
    if (options.tty !== undefined) writeFileSync(ttyInput, options.tty);
    if (options.portTty !== undefined) {
      // Reopening an actual TTY continues the input stream. Regular-file stand-ins need
      // separate address/port input files so reopening does not replay the address.
      const portTtyInput = join(root, "port-tty-input");
      writeFileSync(portTtyInput, options.portTty);
      const portOpen = "{ exec 3</dev/tty; } 2>/dev/null || return 1";
      assert.equal(isolatedSource.split(portOpen).length, 2);
      isolatedSource = isolatedSource.replace(portOpen, `{ exec 3<'${portTtyInput}'; } 2>/dev/null || return 1`);
    }
    isolatedSource = isolatedSource.replaceAll("/dev/tty", ttyInput);
  }
  writeFileSync(script, isolatedSource);
  const env = { PATH: bin, TEST_CALLS: calls, TEST_COMPOSE_TEMPLATE: composeTemplate, TEST_CADDY_TEMPLATE: caddyTemplate, TEST_HELPER_TEMPLATE: helperTemplate, TEST_HELPER_ARGS: helperArgs, TEST_TEMP_PATHS: tempPaths, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };
  return {
    root, installDir, script, env, mock, helperArgs,
    helper(download = false) {
      const path = download ? helperTemplate : join(root, "auto-proxy.py");
      writeFileSync(path, "# fixture helper; executed only by private python3 mock\n");
      return path;
    },
    helperTemps: () => existsSync(tempPaths) ? readFileSync(tempPaths, "utf8").trimEnd().split("\n").filter((path) => path.startsWith("/tmp/claude-remote-auto-proxy.")) : [],
    seed(config: Record<string, string> = {}) {
      mkdirSync(installDir);
      writeFileSync(join(installDir, ".env"), Object.entries({
        RELAY_SECRET: "b".repeat(64), RELAY_DOMAIN: "relay.example.com", RELAY_HTTPS_PORT: "443",
        RELAY_TLS_MODE: "acme", RELAY_VERSION: "latest", RELAY_CERT_FILE: "", RELAY_KEY_FILE: "", ...config,
      }).map(([key, value]) => `${key}=${value}\n`).join(""));
      writeFileSync(join(installDir, "docker-compose.yml"), standardCompose);
      writeFileSync(join(installDir, "Caddyfile"), standardCaddy);
    },
    config: () => readFileSync(join(installDir, ".env"), "utf8"),
    calls: () => existsSync(calls) ? readFileSync(calls, "utf8") : "",
    run(args: string[] = [], extraEnv: Record<string, string> = {}): RunResult {
      const result = spawnSync("/bin/bash", [script, ...args], {
        cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 8000,
      });
      assert.ifError(result.error);
      return { status: result.status, output: result.stdout + result.stderr };
    },
    stdinPipe(args: string[] = [], extraEnv: Record<string, string> = {}): RunResult {
      const result = spawnSync("/bin/bash", ["-s", "--", ...args], {
        cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 8000,
        input: readFileSync(script, "utf8") + '\nprintf "PIPE_SCRIPT_FINISHED\\n"\n',
      });
      assert.ifError(result.error);
      return { status: result.status, output: result.stdout + result.stderr };
    },
    pipe(answers: string[], args: string[] = [], extraEnv: Record<string, string> = {}): RunResult {
      assert.ok(python);
      const result = spawnSync(python, ["-c", ptyRunner, script, JSON.stringify(args), JSON.stringify(answers)], {
        cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 12000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout) as RunResult;
    },
  };
}

function sharedSnapshot(f: ReturnType<typeof fixture>) {
  return readdirSync(f.installDir).sort().map((name) => [name, readFileSync(join(f.installDir, name))]);
}

function sharedFixture(t: TestContext, options: Parameters<typeof fixture>[1] = {}) {
  const f = fixture(t, options);
  f.seed();
  writeFileSync(join(f.installDir, "docker-compose.yml"), standardCompose + "\n  # shared configuration\n  other-service:\n    image: example.com/other-service\n");
  return f;
}

function assertGuideReadOnly(f: ReturnType<typeof fixture>, before: ReturnType<typeof sharedSnapshot>, result: RunResult) {
  assert.deepEqual(sharedSnapshot(f), before);
  assert.doesNotMatch(f.calls(), /^(docker|systemctl|curl|install|mkdir|mktemp|cp|chmod|mv|rm|od|python3)$/m);
  assert.doesNotMatch(result.output, /a{64}|b{64}|服务器端已就绪|升级完成|Mac 尚需接入/);
}

function assertProxyGuide(output: string) {
  assert.match(output, /以下是操作步骤，尚未执行安装/);
  assert.match(output, /Docker 已安装.*8790.*可用/);
  assert.match(output, /\/opt\/claude-remote-relay-backend/);
  assert.match(output, /umask 077/);
  assert.match(output, /set -C|noclobber/);
  assert.match(output, /od -An -tx1 -N32 \/dev\/urandom \| tr -d ' \\n'/);
  assert.match(output, /root.*0600|0600.*root/);
  assert.match(output, /0700/);
  assert.match(output, /docker run -d --name claude-remote-relay-backend/);
  assert.match(output, /--restart unless-stopped/);
  assert.match(output, /--env-file \/opt\/claude-remote-relay-backend\/relay\.env/);
  assert.match(output, /-p 127\.0\.0\.1:8790:8790/);
  assert.match(output, /ghcr\.io\/xuzihan0823\/claude-remote-relay:latest/);
  assert.match(output, /docker inspect '<代理容器>' --format '\{\{json \.NetworkSettings\.Networks\}\}'/);
  assert.match(output, /docker network connect '<代理网络>' claude-remote-relay-backend/);
  assert.match(output, /claude-remote-relay-backend:8790/);
  assert.match(output, /path \/agent \/d\/\* \/healthz/);
  assert.match(output, /reverse_proxy 127\.0\.0\.1:8790/);
  assert.match(output, /flush_interval -1/);
  assert.match(output, /路径.*冲突|冲突.*路径/);
  assert.match(output, /独立子域名/);
  assert.match(output, /自行.*检查.*合并.*重载/);
  assert.match(output, /curl -fsS https:\/\/relay\.example\.com\/healthz/);
  assert.match(output, /cr relay add https:\/\/relay\.example\.com '<RELAY_SECRET>'/);
  assert.match(output, /README\.md#复用已有反向代理/);
}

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

test("pipe 脚本使用独立输入 FD 询问地址，不消费后续脚本文本", (t) => {
  const f = fixture(t, { tty: "relay.example.com\n" });
  const result = f.stdinPipe();
  assert.match(f.config(), /^RELAY_DOMAIN=relay\.example\.com$/m);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /PIPE_SCRIPT_FINISHED/);
});

test("真实 pipe 安装从控制终端询问地址，保留管道中的后续脚本", { skip: ptySkip }, (t) => {
  const f = fixture(t, { realTty: true });
  const result = f.pipe(["relay.example.com\n"]);
  assert.equal(result.status, 0, result.output);
  assert.equal(result.sent, 1, "pipe installation must prompt through /dev/tty");
  assert.match(f.config(), /^RELAY_DOMAIN=relay\.example\.com$/m);
  assert.match(result.output, /PIPE_SCRIPT_FINISHED/);
});

test("回车使用已展示的探测 IPv4，手填地址可规范化 HTTPS URL", (t) => {
  const ip = fixture(t, { tty: "\n" });
  const first = ip.stdinPipe();
  assert.equal(first.status, 0, first.output);
  assert.match(first.output, /访问地址 \[203\.0\.113\.10\]/);
  assert.match(ip.config(), /^RELAY_DOMAIN=203\.0\.113\.10$/m);
  assert.match(ip.config(), /^RELAY_TLS_MODE=ip$/m);
  const domain = fixture(t, { tty: "  https://relay.example.com/  \n" });
  const second = domain.stdinPipe();
  assert.equal(second.status, 0, second.output);
  assert.match(domain.config(), /^RELAY_DOMAIN=relay\.example\.com$/m);
  assert.match(domain.config(), /^RELAY_TLS_MODE=acme$/m);
});

test("探测失败仍可交互填写地址，非法输入重试后允许手动更正 IPv4", (t) => {
  const f = fixture(t, { tty: "bad..example.com\nhttps://relay.example.com:8443/\n203.0.113.20\n" });
  const result = f.stdinPipe([], { TEST_IP_FAIL: "1" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /探测失败/);
  assert.equal(result.output.match(/请输入合法域名或 IPv4/g)?.length, 2);
  assert.match(f.config(), /^RELAY_DOMAIN=203\.0\.113\.20$/m);
  assert.match(result.output, /PIPE_SCRIPT_FINISHED/);
});

test("终端 EOF 或不完整输入取消安装，不默默采用探测 IP", (t) => {
  for (const tty of ["", "relay.example.com"]) {
    const f = fixture(t, { tty });
    const result = f.stdinPipe();
    assert.notEqual(result.status, 0);
    assert.match(result.output, /已取消安装/);
    assert.ok(!existsSync(f.installDir));
    assert.doesNotMatch(f.calls(), /systemctl|compose|RAW_BASE|get\.docker/);
    assert.doesNotMatch(result.output, /cr relay add/);
  }
});

for (const [name, answer] of [["Ctrl-D", "\u0004"], ["Ctrl-C", "\u0003"]] as const) {
  test(`真实 pipe 的控制终端 ${name} 取消安装`, { skip: ptySkip }, (t) => {
    const f = fixture(t, { realTty: true });
    const result = f.pipe([answer]);
    assert.equal(result.sent, 1, result.output);
    assert.equal(result.timedOut, false, result.output);
    assert.notEqual(result.status, 0, result.output);
    assert.ok(!existsSync(f.installDir));
    assert.doesNotMatch(result.output, /cr relay add/);
  });
}

test("无控制终端的 pipe 安装保留公网 IPv4 自动默认值", (t) => {
  const f = fixture(t);
  const result = f.stdinPipe();
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, /访问地址 \[/);
  assert.match(f.config(), /^RELAY_DOMAIN=203\.0\.113\.10$/m);
  assert.match(result.output, /PIPE_SCRIPT_FINISHED/);
});

test("--domain 显式指定地址不探测、不读取终端", (t) => {
  const f = fixture(t, { tty: "ignored.example.com\n" });
  const result = f.stdinPipe(["--domain", " https://relay.example.com/ "], { TEST_IP_FAIL: "1" });
  assert.equal(result.status, 0, result.output);
  assert.match(f.config(), /^RELAY_DOMAIN=relay\.example\.com$/m);
  assert.doesNotMatch(f.calls(), /api\.ipify|4\.ipw|ifconfig/);
  assert.doesNotMatch(result.output, /访问地址 \[/);
});

test("--non-interactive 及既有 flags 调用即使有终端也不询问", (t) => {
  for (const args of [["--non-interactive"], ["--https-port", "8443"], ["--version", "fixture"]]) {
    const f = fixture(t, { tty: "ignored.example.com\n" });
    const result = f.stdinPipe(args);
    assert.equal(result.status, 0, result.output);
    assert.match(f.config(), /^RELAY_DOMAIN=203\.0\.113\.10$/m);
    assert.doesNotMatch(result.output, /访问地址 \[/);
    if (args[0] === "--https-port") {
      assert.match(f.config(), /^RELAY_HTTPS_PORT=8443$/m);
      assert.match(readFileSync(join(f.installDir, "docker-compose.override.yml"), "utf8"), /80:80/);
    }
  }
});

test("无终端且 IP 探测失败时明确报错，不写文件", (t) => {
  const f = fixture(t);
  const result = f.stdinPipe([], { TEST_IP_FAIL: "1" });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /--domain/);
  assert.ok(!existsSync(f.installDir));
});

test("地址拒绝非法 IP、点号、空白、端口和路径，不静默截断", (t) => {
  const f = fixture(t);
  const addresses = [
    "999.1.2.3", "203.0.113.256", "01.2.3.4", "1.2.3", "1.2.3.4.5", ".example.com", "example.com.",
    "bad..example.com", "bad-.example.com", "-bad.example.com", "bad_name.example.com", "bad name.example.com",
    "https://relay.example.com:8443/", "https://relay.example.com/path", "https://relay.example.com//",
    "https://relay.example.com/?a=1", "https://user@relay.example.com/", "relay.example.com#x", "a".repeat(64) + ".example.com",
  ];
  for (const address of addresses) {
    const result = f.run(["--domain", address]);
    assert.notEqual(result.status, 0, address);
    assert.match(result.output, /请输入合法域名或 IPv4/, address);
    assert.ok(!existsSync(f.installDir), address);
  }
  const invalidProbe = f.run([], { TEST_IP: "999.1.2.3" });
  assert.notEqual(invalidProbe.status, 0);
  assert.ok(!existsSync(f.installDir));
});

test("files 模式保留已有证书并只检查 HTTPS 端口", (t) => {
  const f = fixture(t);
  const cert = join(f.root, "fixture-fullchain.pem");
  const key = join(f.root, "fixture-key.pem");
  writeFileSync(cert, "fixture certificate");
  writeFileSync(key, "fixture key");
  const result = f.run(["--domain", "relay.example.com", "--https-port", "8443", "--cert", cert, "--key", key], { TEST_BUSY_PORT: "80" });
  assert.equal(result.status, 0, result.output);
  assert.match(f.config(), /^RELAY_TLS_MODE=files$/m);
  assert.ok(f.config().includes(`RELAY_CERT_FILE=${cert}\n`));
  assert.match(readFileSync(join(f.installDir, "docker-compose.override.yml"), "utf8"), /fullchain\.pem:ro/);
  assert.doesNotMatch(f.calls(), /sport = :80\n/);
  assert.match(result.output, /cr relay add https:\/\/relay\.example\.com:8443/);
});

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
    const result = f.pipe(answers, [], { TEST_BUSY_PORT: "443" });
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

test("本地 HTTPS 端口冲突在 Docker 安装和写配置前早停", (t) => {
  const f = fixture(t, { docker: false });
  const result = f.run(["--domain", "relay.example.com"], { TEST_BUSY_PORT: "443" });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /端口 443 已被占用/);
  assert.ok(!existsSync(f.installDir));
  assert.doesNotMatch(f.calls(), /get\.docker|systemctl/);
  assert.doesNotMatch(result.output, /cr relay add/);
});

test("IP 证书所需 80 端口冲突也在 Docker 安装前早停", (t) => {
  const f = fixture(t, { docker: false });
  const result = f.run(["--non-interactive"], { TEST_BUSY_PORT: "80" });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /80 端口.*已被占用/);
  assert.ok(!existsSync(f.installDir));
  assert.doesNotMatch(f.calls(), /get\.docker|systemctl/);
});

test("Docker 未安装时先提示所需端口，不假称公网已验证", (t) => {
  const f = fixture(t, { docker: false });
  const result = f.run(["--domain", "relay.example.com"]);
  assert.notEqual(result.status, 0); // Mock download deliberately fails; no Docker installation occurs.
  assert.ok(result.output.indexOf("放行 TCP 443") < result.output.indexOf("未检测到 Docker"));
  assert.match(result.output, /不验证公网可达性/);
  assert.match(result.output, /Docker 安装失败/);
  assert.doesNotMatch(result.output, /command not found|cr relay add/);
  assert.ok(!existsSync(f.installDir));
});

test("已有配置升级不询问，保留 secret、地址和旧参数", (t) => {
  const f = fixture(t, { tty: "ignored.example.com\n" });
  const retained = "b".repeat(64);
  f.seed({ RELAY_VERSION: "fixture-old" });
  const result = f.stdinPipe();
  assert.equal(result.status, 0, result.output);
  assert.match(f.config(), new RegExp(`^RELAY_SECRET=${retained}$`, "m"));
  assert.match(f.config(), /^RELAY_DOMAIN=relay\.example\.com$/m);
  assert.match(f.config(), /^RELAY_VERSION=fixture-old$/m);
  assert.doesNotMatch(result.output, /访问地址 \[/);
  assert.doesNotMatch(f.calls(), /api\.ipify|4\.ipw|ifconfig/);
  assert.ok(result.output.includes(`cr relay add https://relay.example.com ${retained}`));
});

test("升级仅豁免原 Relay 真实绑定的 HTTPS 端口", (t) => {
  const f = fixture(t);
  f.seed();
  const result = f.run([], { TEST_RUNNING: "1", TEST_BUSY_PORT: "443" });
  assert.equal(result.status, 0, result.output);
  assert.match(f.calls(), /compose port caddy 443/);
  assert.match(f.config(), /^RELAY_SECRET=b{64}$/m);
});

test("升级改端口时仍检查新端口冲突，失败不暴露已有 secret", (t) => {
  const f = fixture(t);
  f.seed();
  const before = f.config();
  const result = f.run(["--https-port", "8443"], { TEST_RUNNING: "1", TEST_BUSY_PORT: "8443" });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /端口 8443 已被占用/);
  assert.equal(f.config(), before);
  assert.doesNotMatch(f.calls(), /systemctl|compose pull/);
  assert.doesNotMatch(result.output, /b{64}|cr relay add/);
});

test("升级新增 HTTP-01 时不豁免其它服务占用的 80 端口", (t) => {
  const f = fixture(t);
  f.seed();
  const before = f.config();
  const result = f.run(["--https-port", "8443"], { TEST_RUNNING: "1", TEST_BUSY_PORT: "80" });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /80 端口.*已被占用/);
  assert.equal(f.config(), before);
  assert.doesNotMatch(result.output, /b{64}|cr relay add/);
});

test("有旧配置但没有 Docker 时明确拒绝升级，不安装或写入", (t) => {
  const f = fixture(t, { docker: false });
  f.seed();
  const before = f.config();
  const result = f.run([], { TEST_BUSY_PORT: "443" });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /无法校验已有 Compose 配置.*恢复 Docker/);
  assert.doesNotMatch(result.output, /command not found|b{64}|cr relay add/);
  assert.doesNotMatch(f.calls(), /get\.docker|systemctl|\nmkdir\n|\nmv\n/);
  assert.equal(f.config(), before);
});

test("拉镜像、启动或健康检查失败只给当前阶段指引，不输出 secret 和接入命令", (t) => {
  for (const extraEnv of [{ TEST_PULL_FAIL: "1" }, { TEST_UP_FAIL: "1" }, { TEST_HEALTH_FAIL: "1" }]) {
    const f = fixture(t);
    const result = f.run(["--domain", "relay.example.com"], extraEnv);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.output, /a{64}|cr relay add|服务器端已就绪|Mac 尚需接入/);
    assert.match(result.output, /失败|尚未就绪/);
  }
});

test("首次健康失败后重跑恢复成功仍给接入命令，且保留原 secret", (t) => {
  const f = fixture(t);
  const failure = f.run(["--domain", "relay.example.com"], { TEST_HEALTH_FAIL: "1" });
  assert.notEqual(failure.status, 0);
  assert.doesNotMatch(failure.output, /a{64}|cr relay add/);
  const before = f.config();
  const success = f.run();
  assert.equal(success.status, 0, success.output);
  assert.equal(f.config(), before);
  assert.ok(success.output.includes(`cr relay add https://relay.example.com ${TEST_SECRET}`));
});

test("已有配置删除 secret 后轮换成功会输出新接入命令", (t) => {
  const f = fixture(t);
  f.seed({ RELAY_SECRET: "" });
  const result = f.run();
  assert.equal(result.status, 0, result.output);
  assert.match(f.config(), /^RELAY_SECRET=a{64}$/m);
  assert.ok(result.output.includes(`cr relay add https://relay.example.com ${TEST_SECRET}`));
});

test("成功只确认服务器本机检查通过，并清晰提示在 Mac 接入与检查连接", (t) => {
  const f = fixture(t);
  const result = f.run(["--domain", "relay.example.com", "--image", "example.com/fixture-relay", "--version", "fixture"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /服务器端已就绪（本机检查通过）/);
  assert.match(result.output, /Mac 尚需接入.*Mac 终端/);
  assert.match(result.output, /Mac 上执行 cr relay status/);
  assert.match(f.config(), /^RELAY_IMAGE=example\.com\/fixture-relay$/m);
  assert.match(f.config(), /^RELAY_VERSION=fixture$/m);
  assert.ok(result.output.indexOf("[4/4]") < result.output.indexOf("cr relay add"));
  assert.match(f.calls(), /--connect-to relay\.example\.com:443:127\.0\.0\.1:443/);
});

test("ss/lsof 缺失或执行异常不能当作端口空闲", (t) => {
  const missing = fixture(t, { portTool: "none" });
  const noTool = missing.run(["--domain", "relay.example.com"]);
  assert.notEqual(noTool.status, 0);
  assert.match(noTool.output, /先安装 iproute2/);
  assert.ok(!existsSync(missing.installDir));
  for (const [tool, body] of [["ss", "exit 2"], ["lsof", "exit 2"], ["lsof", "echo 'fixture diagnostic' >&2; exit 1"]] as const) {
    const f = fixture(t, { portTool: tool });
    f.mock(tool, body);
    const result = f.run(["--domain", "relay.example.com"]);
    assert.notEqual(result.status, 0);
    assert.match(result.output, /无法检查本地端口/);
    assert.doesNotMatch(f.calls(), /systemctl|compose pull/);
    assert.ok(!existsSync(f.installDir));
  }
});

test("lsof 正常无匹配为端口空闲，有监听则早停", (t) => {
  const free = fixture(t, { portTool: "lsof" });
  const success = free.run(["--domain", "relay.example.com"]);
  assert.equal(success.status, 0, success.output);
  const busy = fixture(t, { portTool: "lsof" });
  busy.mock("lsof", "echo 123; exit 0");
  const failure = busy.run(["--domain", "relay.example.com"]);
  assert.notEqual(failure.status, 0);
  assert.match(failure.output, /端口 443 已被占用/);
  assert.ok(!existsSync(busy.installDir));
});

test("自动签证书的 HTTPS 不能和 HTTP-01 共用 80 端口", (t) => {
  const f = fixture(t, { docker: false });
  const result = f.run(["--domain", "relay.example.com", "--https-port", "80"]);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /HTTPS 不能同时使用 80/);
  assert.doesNotMatch(f.calls(), /get\.docker|systemctl/);
  assert.ok(!existsSync(f.installDir));
});

test("files 配置升级继续使用已有证书，--auto-cert 可恢复自动申请", (t) => {
  const f = fixture(t);
  const cert = join(f.root, "fixture-fullchain.pem");
  const key = join(f.root, "fixture-key.pem");
  writeFileSync(cert, "fixture certificate");
  writeFileSync(key, "fixture key");
  f.seed({ RELAY_CERT_FILE: cert, RELAY_KEY_FILE: key, RELAY_TLS_MODE: "files", RELAY_HTTPS_PORT: "80" });
  const upgraded = f.run();
  assert.equal(upgraded.status, 0, upgraded.output);
  assert.match(f.config(), /^RELAY_TLS_MODE=files$/m);
  const automatic = f.run(["--auto-cert", "--https-port", "443"]);
  assert.equal(automatic.status, 0, automatic.output);
  assert.match(f.config(), /^RELAY_TLS_MODE=acme$/m);
  assert.match(f.config(), /^RELAY_CERT_FILE=$/m);
  assert.ok(!existsSync(join(f.installDir, "docker-compose.override.yml")));
  assert.match(f.config(), /^RELAY_SECRET=b{64}$/m);
});

test("共享目录保护：caddy-only 或额外服务在变更端口时也不能被覆盖", (t) => {
  for (const services of ["caddy", "caddy\nrelay\nother-service", "relay", ""]) {
    const f = fixture(t);
    f.seed({ RELAY_SECRET: "" });
    const compose = join(f.installDir, "docker-compose.yml");
    const caddy = join(f.installDir, "Caddyfile");
    const before = [f.config(), readFileSync(compose, "utf8"), readFileSync(caddy, "utf8")];
    const result = f.run(["--non-interactive", "--domain", "relay.example.com", "--https-port", "8443"], { TEST_SERVICES: services, TEST_RUNNING: "1" });
    assert.notEqual(result.status, 0, `unexpected services: ${JSON.stringify(services)}`);
    assert.match(result.output, /非专用 Relay 配置|共享.*配置/);
    assert.deepEqual([f.config(), readFileSync(compose, "utf8"), readFileSync(caddy, "utf8")], before);
    assert.doesNotMatch(f.calls(), /get\.docker|systemctl|compose pull|compose up|\nmkdir\n|\nmv\n/);
    assert.doesNotMatch(result.output, /a{64}|cr relay add/);
  }
});

test("共享目录保护：额外 site import、站点和自定义路由必须早停", (t) => {
  for (const custom of [
    "\nimport /etc/caddy/sites/*.caddy\n",
    "\nother.example.com {\n  reverse_proxy other:8080\n}\n",
    "\nhandle_path /shared/* {\n  reverse_proxy other:8080\n}\n",
  ]) {
    const f = fixture(t);
    f.seed();
    const path = join(f.installDir, "Caddyfile");
    writeFileSync(path, standardCaddy + custom);
    const before = [f.config(), readFileSync(path, "utf8")];
    const result = f.run(["--https-port", "8443"], { TEST_RUNNING: "1" });
    assert.notEqual(result.status, 0, custom);
    assert.match(result.output, /Caddy.*配置.*停止|Caddy.*配置.*拒绝/);
    assert.deepEqual([f.config(), readFileSync(path, "utf8")], before);
    assert.doesNotMatch(f.calls(), /systemctl|compose pull|compose up|\nmkdir\n|\nmv\n/);
    assert.doesNotMatch(result.output, /b{64}|cr relay add/);
  }
});

test("共享目录保护：已有 compose 校验失败时不安装 Docker 或覆盖配置", (t) => {
  const f = fixture(t);
  f.seed();
  const before = f.config();
  const result = f.run(["--https-port", "8443"], { TEST_CONFIG_FAIL: "1" });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /无法校验已有 Compose 配置/);
  assert.equal(f.config(), before);
  assert.doesNotMatch(f.calls(), /systemctl|compose pull|compose up|get\.docker/);
  assert.doesNotMatch(result.output, /b{64}|cr relay add/);
});

test("共享目录保护：已停止的标准 Relay 及旧 TLS 模板仍可升级", (t) => {
  for (const caddy of [standardCaddy, '{$RELAY_DOMAIN} {\n  {$RELAY_TLS}\n  reverse_proxy relay:8790 {\n    flush_interval -1\n  }\n}\n']) {
    const f = fixture(t);
    f.seed();
    writeFileSync(join(f.installDir, "Caddyfile"), caddy);
    if (caddy !== standardCaddy) {
      writeFileSync(join(f.installDir, "docker-compose.yml"), standardCompose.replace("      RELAY_TLS_MODE: ${RELAY_TLS_MODE:-acme}\n", ""));
    }
    const result = f.run(["--non-interactive"], { TEST_RUNNING: "0", TEST_SERVICES: "caddy\nrelay" });
    assert.equal(result.status, 0, result.output);
    assert.match(f.calls(), /compose config --services/);
    assert.ok(f.calls().indexOf("compose config --services") < f.calls().indexOf("systemctl"));
    assert.match(f.config(), /^RELAY_SECRET=b{64}$/m);
  }
});

test("实际 Compose 模板保护：相同服务名下的外部挂载和自定义指令也拒绝覆盖", (t) => {
  const variants = [
    standardCompose.replace("./Caddyfile:/etc/caddy/Caddyfile:ro", "/etc/example-proxy/Caddyfile:/etc/caddy/Caddyfile:ro"),
    standardCompose.replace("    image: caddy:2", '    image: caddy:2\n    command: ["caddy", "run", "--config", "/config/other.json"]'),
    standardCompose.replace("    image: caddy:2", '    image: caddy:2\n    entrypoint: ["custom-caddy"]'),
    standardCompose.replace("      RELAY_DOMAIN:", "      EXTRA_CONFIG: /config/other.json\n      RELAY_DOMAIN:"),
    "include:\n  - other-compose.yml\n" + standardCompose,
  ];
  for (const compose of variants) {
    const f = fixture(t);
    f.seed();
    const path = join(f.installDir, "docker-compose.yml");
    writeFileSync(path, compose);
    const before = [f.config(), readFileSync(path, "utf8"), readFileSync(join(f.installDir, "Caddyfile"), "utf8")];
    const result = f.run(["--https-port", "8443"]);
    assert.notEqual(result.status, 0, "custom actual template must be rejected despite standard mocked service names");
    assert.match(result.output, /Compose 配置.*停止/);
    assert.deepEqual([f.config(), readFileSync(path, "utf8"), readFileSync(join(f.installDir, "Caddyfile"), "utf8")], before);
    assert.doesNotMatch(f.calls(), /systemctl|compose pull|compose up|\nmkdir\n|\nmv\n/);
  }
});

test("实际 Compose 模板保护：未知 override 挂载、命令和环境配置必须早停", (t) => {
  for (const custom of [
    '    volumes:\n      - "/etc/example-proxy/Caddyfile:/etc/caddy/Caddyfile:ro"\n',
    '    command: ["caddy", "run", "--config", "/config/other.json"]\n',
    '    environment:\n      EXTRA_CONFIG: /config/other.json\n',
  ]) {
    const f = fixture(t);
    f.seed();
    const path = join(f.installDir, "docker-compose.override.yml");
    writeFileSync(path, "services:\n  caddy:\n" + custom);
    const before = [f.config(), readFileSync(path, "utf8"), readFileSync(join(f.installDir, "docker-compose.yml"), "utf8")];
    const result = f.run(["--https-port", "8443"]);
    assert.notEqual(result.status, 0);
    assert.match(result.output, /Compose 配置.*停止/);
    assert.deepEqual([f.config(), readFileSync(path, "utf8"), readFileSync(join(f.installDir, "docker-compose.yml"), "utf8")], before);
    assert.doesNotMatch(f.calls(), /systemctl|compose pull|compose up|\nmkdir\n|\nmv\n/);
  }
});

test("实际 Compose 模板保护：进程和 dotenv 的 COMPOSE_FILE 不能切换实际配置", (t) => {
  for (const setting of ["process", "env-files-process", "COMPOSE_FILE=other-compose.yml\n", " export COMPOSE_FILE = other-compose.yml\n", "COMPOSE_ENV_FILES=other.env\n"]) {
    const f = fixture(t);
    f.seed();
    if (setting !== "process" && setting !== "env-files-process") writeFileSync(join(f.installDir, ".env"), f.config() + setting);
    const before = f.config();
    const selectedEnv: Record<string, string> = setting === "process" ? { COMPOSE_FILE: "other-compose.yml" } : setting === "env-files-process" ? { COMPOSE_ENV_FILES: "other.env" } : {};
    const result = f.run(["--https-port", "8443"], selectedEnv);
    assert.notEqual(result.status, 0);
    assert.match(result.output, /COMPOSE_(FILE|ENV_FILES).*停止/);
    assert.equal(f.config(), before);
    assert.doesNotMatch(f.calls(), /compose config|systemctl|compose pull|compose up|\nmkdir\n|\nmv\n/);
  }
  const alternate = fixture(t);
  alternate.seed();
  const path = join(alternate.installDir, "compose.yaml");
  writeFileSync(path, "services:\n  caddy:\n    image: caddy:2\n");
  const before = alternate.config();
  const result = alternate.run(["--https-port", "8443"]);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /Compose 配置.*停止/);
  assert.equal(alternate.config(), before);
  assert.equal(readFileSync(path, "utf8"), "services:\n  caddy:\n    image: caddy:2\n");
});

test("实际 Compose 模板保护：标准端口和当前/历史证书 override 保持可升级", (t) => {
  const port = fixture(t);
  port.seed({ RELAY_HTTPS_PORT: "8443" });
  writeFileSync(join(port.installDir, "docker-compose.override.yml"), 'services:\n  caddy:\n    ports:\n      - "80:80"\n');
  const portResult = port.run();
  assert.equal(portResult.status, 0, portResult.output);
  assert.match(port.config(), /^RELAY_HTTPS_PORT=8443$/m);
  for (const legacy of [false, true]) {
    const f = fixture(t);
    const cert = join(f.root, "fixture-fullchain.pem");
    const key = join(f.root, "fixture-key.pem");
    writeFileSync(cert, "fixture certificate");
    writeFileSync(key, "fixture key");
    f.seed({ RELAY_CERT_FILE: cert, RELAY_KEY_FILE: key, RELAY_TLS_MODE: "files" });
    if (legacy) {
      writeFileSync(join(f.installDir, "docker-compose.yml"), standardCompose.replace("      RELAY_TLS_MODE: ${RELAY_TLS_MODE:-acme}\n", ""));
      writeFileSync(join(f.installDir, "Caddyfile"), '{$RELAY_DOMAIN} {\n  {$RELAY_TLS}\n  reverse_proxy relay:8790 {\n    flush_interval -1\n  }\n}\n');
    }
    const environment = legacy ? '    environment:\n      RELAY_TLS: "tls /certs/fullchain.pem /certs/privkey.pem"\n' : "";
    writeFileSync(join(f.installDir, "docker-compose.override.yml"), `services:\n  caddy:\n${environment}    volumes:\n      - "${cert}:/certs/fullchain.pem:ro"\n      - "${key}:/certs/privkey.pem:ro"\n`);
    const result = f.run();
    assert.equal(result.status, 0, result.output);
    assert.match(f.config(), /^RELAY_TLS_MODE=files$/m);
    assert.match(f.config(), /^RELAY_SECRET=b{64}$/m);
  }
});
