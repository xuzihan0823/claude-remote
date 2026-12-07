import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest, type TestContext } from "node:test";

export const test = process.platform === "win32" ? nodeTest.skip : nodeTest;
export const TEST_SECRET = "a".repeat(64);

const source = readFileSync(fileURLToPath(new URL("../../../../deploy/relay/install.sh", import.meta.url)), "utf8");
export const standardCaddy = readFileSync(fileURLToPath(new URL("../../../../deploy/relay/Caddyfile", import.meta.url)), "utf8");
export const standardCompose = readFileSync(fileURLToPath(new URL("../../../../deploy/relay/docker-compose.yml", import.meta.url)), "utf8");
const python = ["python3", "python"].map((candidate) => spawnSync(candidate, ["-c", "import pty, termios, sys; print(sys.executable)"], { encoding: "utf8" })).find((result) => result.status === 0)?.stdout.trim();
const ptyAvailable = !!python && spawnSync(python, ["-c", "import os, pty; m, s = pty.openpty(); os.close(m); os.close(s)"], { encoding: "utf8" }).status === 0;
// Linux CI must exercise the real pipe + controlling TTY path, never silently skip it.
if (process.platform === "linux") assert.ok(ptyAvailable, "Linux installer tests require Python stdlib pty and a usable pseudoterminal");
export const ptySkip = !ptyAvailable && "Python stdlib pty or OS pseudoterminal unavailable on this host";
const ptyRunner = String.raw`
import errno, fcntl, json, os, pty, select, signal, subprocess, sys, termios, threading, time
script, args, answers = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3])
master, slave = pty.openpty()
# Reproduce a test runner that starts its descendants with SIGINT ignored.
if os.environ.get('TEST_PTY_IGNORE_SIGINT') == '1':
    signal.signal(signal.SIGINT, signal.SIG_IGN)
def setup():
    os.setsid()
    # A noninteractive Bash cannot trap SIGINT inherited as SIG_IGN.
    # Start this foreground terminal session with normal signal semantics.
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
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
diagnostics = []
term_attempts = 0
term_at = 0.0
def process_state(pid):
    state = {'pid': pid, 'available': os.path.isdir('/proc/%d' % pid)}
    try:
        state['pgid'] = os.getpgid(pid)
    except OSError as error:
        state['pgidError'] = error.errno
    if not state['available']:
        return state
    # Read only process names, wait channels and the selected signal masks.
    # Never collect environment, command lines or installer configuration.
    for name in ('comm', 'wchan', 'status'):
        try:
            with open('/proc/%d/%s' % (pid, name)) as source:
                value = source.read(8192 if name == 'status' else 128)
            if name == 'status':
                state['signals'] = {key: value.strip() for line in value.splitlines()
                    for key, separator, value in [line.partition(':')]
                    if separator and key in ('SigBlk', 'SigIgn', 'SigCgt', 'SigPnd', 'ShdPnd')}
            else:
                state[name] = value.strip()
        except OSError as error:
            state[name + 'Error'] = error.errno
    for fd in (0, 3):
        try:
            target = os.readlink('/proc/%d/fd/%d' % (pid, fd))
            state['fd%d' % fd] = 'pipe' if target.startswith('pipe:') else 'tty' if target.startswith(('/dev/pts/', '/dev/tty')) else 'other'
        except OSError as error:
            state['fd%dError' % fd] = error.errno
    try:
        with open('/proc/%d/syscall' % pid) as source:
            syscall = source.read(512).split()
        if syscall:
            state['syscall'] = {'number': syscall[0]}
            read_number = {'x86_64': '0', 'aarch64': '63'}.get(os.uname().machine)
            if syscall[0] == read_number and len(syscall) > 1:
                state['syscall']['readFd'] = int(syscall[1], 0)
    except OSError as error:
        state['syscallError'] = error.errno
    return state
def capture_diagnostic(phase):
    snapshot = {'phase': phase, 'shell': process_state(proc.pid)}
    try:
        snapshot['foregroundPgid'] = os.tcgetpgrp(master)
        flags = termios.tcgetattr(master)[3]
        snapshot['ISIG'] = bool(flags & termios.ISIG)
        snapshot['ICANON'] = bool(flags & termios.ICANON)
    except (OSError, termios.error) as error:
        snapshot['terminalError'] = error.args[0]
    if not snapshot['shell']['available']:
        diagnostics.append(snapshot)
        return
    try:
        with open('/proc/%d/task/%d/children' % (proc.pid, proc.pid)) as source:
            children = source.read(4096).split()
        snapshot['children'] = [process_state(int(pid)) for pid in children[:16] if pid.isdigit()]
        snapshot['childrenTruncated'] = len(children) > 16
    except OSError as error:
        snapshot['childrenError'] = error.errno
    diagnostics.append(snapshot)
deadline = time.monotonic() + 8

def wait_for_terminal_read():
    # Bash prints the prompt before it enters read. Send terminal signals once
    # the shell reads the control TTY, so the test exercises cancellation of read.
    if not sys.platform.startswith('linux') or output.rstrip().endswith(b'HELPER_CONFIRM [y/N]:'):
        return
    ready_deadline = min(deadline, time.monotonic() + 0.5)
    while time.monotonic() < ready_deadline and proc.poll() is None:
        state = process_state(proc.pid)
        if state.get('syscall', {}).get('readFd') == 3 or 'syscallError' in state:
            return
        time.sleep(0.005)

def prompts_seen():
    return (output.count('访问地址 ['.encode()) + output.count('访问地址（'.encode())
            + output.count('relay 域名（'.encode()) + output.count('请选择操作'.encode())
            + output.count('HELPER_CONFIRM [y/N]'.encode()) + output.count('HTTPS 端口选择'.encode())
            + output.count('确认停止以上服务'.encode()) + output.count('请输入接入域名'.encode())
            + output.count('是否现在安装并启动 Docker'.encode()))
def dispatch():
    global sent, term_attempts, term_at
    if sent >= len(answers) or prompts_seen() <= sent:
        return
    answer = answers[sent]
    if answer == '<SIGTERM>':
        wait_for_terminal_read()
        capture_diagnostic('before-sigterm')
        term_at = time.monotonic()
        term_attempts = 1
        os.killpg(proc.pid, signal.SIGTERM)
    else:
        if chr(3) in answer:
            wait_for_terminal_read()
            capture_diagnostic('before-ctrl-c')
        os.write(master, answer.encode())
    sent += 1

try:
    while True:
        if time.monotonic() > deadline:
            capture_diagnostic('deadline-timeout')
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
        elif proc.poll() is not None:
            break
        dispatch()
        # A signal sent while the shell was still entering read can be lost with
        # the cancelled command. Retry a bounded number of times, then fail.
        if (term_attempts and term_attempts < 3 and proc.poll() is None
                and time.monotonic() - term_at > 1):
            capture_diagnostic('sigterm-retry')
            term_attempts += 1
            term_at = time.monotonic()
            os.killpg(proc.pid, signal.SIGTERM)
finally:
    try:
        # PTY EOF/EIO can arrive before waitpid observes a normal Darwin exit.
        # Allow bounded natural termination before treating the child as stuck.
        try:
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            capture_diagnostic('reap-timeout')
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
decoded_output = output.decode(errors='replace')
if timed_out or (diagnostics and proc.returncode != 130) or os.environ.get('TEST_PTY_DIAGNOSTICS') == '1':
    decoded_output += '\nPTY_DIAGNOSTICS=' + json.dumps(diagnostics, sort_keys=True) + '\n'
print(json.dumps({'status': proc.returncode, 'output': decoded_output, 'sent': sent, 'timedOut': timed_out, 'diagnostics': diagnostics}))
`;

export interface RunResult {
  status: number | null;
  output: string;
  sent?: number;
  timedOut?: boolean;
  diagnostics?: unknown[];
}

export function fixture(t: TestContext, options: { docker?: boolean; tty?: string; portTty?: string; realTty?: boolean; python3?: boolean; installName?: string; portTool?: "ss" | "lsof" | "none" } = {}) {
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
  'context inspect --format {{.Endpoints.docker.Host}}') printf '%s\n' 'unix:///var/run/docker.sock' ;;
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
      const parsed = JSON.parse(result.stdout) as RunResult;
      if (extraEnv.TEST_PTY_DIAGNOSTICS === "1") console.info(`PTY_DIAGNOSTICS=${JSON.stringify(parsed.diagnostics)}`);
      return parsed;
    },
  };
}

export function sharedSnapshot(f: ReturnType<typeof fixture>) {
  return readdirSync(f.installDir).sort().map((name) => [name, readFileSync(join(f.installDir, name))]);
}

export function sharedFixture(t: TestContext, options: Parameters<typeof fixture>[1] = {}) {
  const f = fixture(t, options);
  f.seed();
  writeFileSync(join(f.installDir, "docker-compose.yml"), standardCompose + "\n  # shared configuration\n  other-service:\n    image: example.com/other-service\n");
  return f;
}

export function assertGuideReadOnly(f: ReturnType<typeof fixture>, before: ReturnType<typeof sharedSnapshot>, result: RunResult) {
  assert.deepEqual(sharedSnapshot(f), before);
  assert.doesNotMatch(f.calls(), /^(docker|systemctl|curl|install|mkdir|mktemp|cp|chmod|mv|rm|od|python3)$/m);
  assert.doesNotMatch(result.output, /a{64}|b{64}|服务器端已就绪|升级完成|Mac 尚需接入/);
}

export function assertProxyGuide(output: string) {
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
