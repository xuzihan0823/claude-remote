import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const python = ["python3", "python"].find((candidate) => spawnSync(candidate, ["-c", "import fcntl, sys; sys.exit(sys.version_info < (3, 9))"], { encoding: "utf8" }).status === 0);
const test = process.platform === "win32" || !python ? nodeTest.skip : nodeTest;
const helper = fileURLToPath(new URL("../../../deploy/relay/auto-proxy.py", import.meta.url));
const harness = fileURLToPath(new URL("./fixtures/auto-proxy-harness.py", import.meta.url));
const ttyHarness = fileURLToPath(new URL("./fixtures/auto-proxy-tty.py", import.meta.url));
const ptyAvailable = !!python && spawnSync(python, ["-c", "import os, pty; master, slave = pty.openpty(); os.close(master); os.close(slave)"], { encoding: "utf8" }).status === 0;
const owner = "io.claude-remote.relay-auto-proxy.owner=v1";
const backendId = "b".repeat(64);

interface Result {
  statuses: number[];
  output: string;
  terminal: string;
  calls: string[][];
  files: Record<string, string>;
  permissions: Record<string, number>;
  hostCaddyGroup: number;
  originalHostCaddyGroup: number;
  original_sources: Record<string, string>;
  backendExists: boolean;
  backendId: string | null;
  backendNetworks: string[];
  firstSecretFile: string | null;
  firstBackendId: string | null;
  backupExists: boolean;
  runnerTimedOut: boolean | null;
  markerExists: boolean | null;
  ttyRead: string | null;
  ttyWritten: string | null;
  ttyError: string | null;
  ttyFdClosed: boolean | null;
  runnerDiagnostic: string | null;
  runnerFailureMessage: string | null;
  rootFileInode: number;
  originalRootFileInode: number;
  listedSites: string[] | null;
}

function run(t: TestContext, options: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}): Result {
  assert.ok(python);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-auto-proxy-test-")));
  t.after(() => {
    assert.equal(realpathSync(root), root);
    assert.equal(dirname(root), realpathSync(tmpdir()));
    assert.ok(root.split("/").at(-1)?.startsWith("relay-auto-proxy-test-"));
    rmSync(root, { recursive: true, force: true });
  });
  const baseEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of ["http_proxy", "https_proxy", "all_proxy", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    delete baseEnv[key];
  }
  const result = spawnSync(python, [harness, helper, root, JSON.stringify(options)], {
    cwd: root, encoding: "utf8", timeout: 10000,
    // The fixture never launches Docker or curl: every call goes to FakeRunner.
    env: { ...baseEnv, DOCKER_HOST: "", PYTHONDONTWRITEBYTECODE: "1", ...extraEnv },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const value = JSON.parse(result.stdout) as Result;
  assert.doesNotMatch(value.output + value.terminal, /private-value-must-not-leak/);
  return value;
}

function file(result: Result, path: string): string {
  const value = result.files[path];
  assert.notEqual(value, undefined, `missing fixture file: ${path}`);
  assert.ok(value !== undefined);
  return value;
}

function unchangedSources(result: Result) {
  for (const [path, original] of Object.entries(result.original_sources)) assert.equal(result.files[path], original, path);
}

function noMutation(result: Result, existingBackendFile = false) {
  assert.equal(result.backendExists, false);
  assert.equal(result.backupExists, false);
  if (existingBackendFile) assert.equal(file(result, "backend/relay.env"), "private-value-must-not-leak");
  else assert.ok(!("backend/relay.env" in result.files));
  assert.ok(!("legacy/sites/claude-remote-relay.caddy" in result.files));
  assert.ok(!result.calls.some((call) => call[0] === "docker" && ["pull", "create", "start", "rm"].includes(call[1] ?? "")));
  assert.ok(!result.calls.some((call) => call[0] === "docker" && call[1] === "network" && ["connect", "disconnect"].includes(call[2] ?? "")));
  assert.doesNotMatch(result.output + result.terminal, /[a-f0-9]{64}|cr relay add/);
}

function restored(result: Result) {
  unchangedSources(result);
  assert.ok(!("legacy/sites/claude-remote-relay.caddy" in result.files));
  assert.ok(!("backend/relay.env" in result.files));
  assert.equal(result.backendExists, false);
  assert.match(result.output, /本次变更已恢复/);
  assert.doesNotMatch(result.output, /cr relay add|服务器本机检查通过|[a-f0-9]{64}/);
}

test("auto-proxy: --help is import-safe and needs no Docker/root checks", () => {
  assert.ok(python);
  const result = spawnSync(python, [helper, "--help"], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--legacy-dir/);
  assert.doesNotMatch(result.stdout, /cr relay add/);
});

test("auto-proxy: production terminal factory supports nonseekable duplex IO and closes its FD", (t) => {
  const result = run(t, { raw_tty: true });
  assert.equal(result.ttyError, null);
  assert.equal(result.ttyRead, "y\n");
  assert.equal(result.ttyWritten, "plan\n");
  assert.equal(result.ttyFdClosed, true);
});

for (const [answer, expected] of [["y\n", true], ["n\n", false], ["\n", false], ["\u0004", false]] as const) {
  test(`auto-proxy: production /dev/tty confirmation ${JSON.stringify(answer)} ignores opposing stdin`, {
    // Linux CI must actually execute these tests; unavailable macOS PTYs may skip.
    skip: !ptyAvailable && process.platform !== "linux" ? "OS pseudoterminals unavailable" : false,
  }, () => {
    assert.ok(python);
    const result = spawnSync(python, [ttyHarness, helper, JSON.stringify(answer)], {
      encoding: "utf8", timeout: 10000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const terminal = JSON.parse(result.stdout) as { status: number; output: string; sent: boolean; timedOut: boolean };
    assert.equal(terminal.timedOut, false, terminal.output);
    assert.equal(terminal.status, 0, terminal.output);
    assert.equal(terminal.sent, true, terminal.output);
    assert.ok(terminal.output.includes(`AUTO_PROXY_CONFIRM=${String(expected)}`), terminal.output);
  });
}

for (const [name, options] of [
  ["no running candidate", { no_candidate: true }],
  ["multiple candidates", { multiple_candidates: true }],
  ["ambiguous bridge networks", { ambiguous_network: true }],
  ["only built-in bridge", { builtin_network: true }],
  ["custom launch flags", { bad_command: true }],
  ["sites is not a bind mount", { no_bind: true }],
  ["domain missing", { no_domain: true }],
  ["ambiguous HTTPS mapping", { bad_ports: true }],
  ["occupied backend loopback port", { port_busy: true }],
  ["unknown site file", { unknown_file: true }],
  ["unsafe writable configuration", { unsafe_mode: true }],
  ["configuration symlink", { symlink: true }],
  ["unknown existing backend directory", { unknown_backend_dir: true }],
  ["adapted reserved matcher", { adapted_conflict: true }],
] as const) {
  test(`auto-proxy: refuses ${name} without mutations`, (t) => {
    const result = run(t, options);
    assert.deepEqual(result.statuses, [2], result.output);
    assert.match(result.output, /不支持自动接入.*未修改配置/);
    noMutation(result, "unknown_backend_dir" in options);
  });
}

for (const answer of ["n\n", "\n", "", "y", "yes\n"]) {
  test(`auto-proxy: confirmation ${JSON.stringify(answer)} defaults to no, including EOF`, (t) => {
    const result = run(t, { answer });
    assert.deepEqual(result.statuses, [3], result.output);
    unchangedSources(result);
    noMutation(result);
    assert.match(result.terminal, /现有 Caddy.*legacy-caddy-1/);
    assert.match(result.terminal, /现有网络.*shared/);
    assert.match(result.terminal, /HTTPS.*https:\/\/example.com/);
    assert.match(result.terminal, /\/agent、\/d\/\*、\/healthz/);
    assert.match(result.terminal, /确认自动执行.*y\/N/);
  });
}

for (const business of [
  "handle /agent {\n reverse_proxy old:8790\n}\n",
  "handle /agent* {\n reverse_proxy old:8790\n}\n",
  "handle /d/* {\n reverse_proxy old:8790\n}\n",
  "handle /d/device/path {\n reverse_proxy old:8790\n}\n",
  "handle /healthz {\n respond 404\n}\n",
  "handle /* {\n reverse_proxy old:8790\n}\n",
  "@conflict path /app* /agent\nhandle @conflict {\n reverse_proxy old:8790\n}\n",
  "@unknown path_regexp private-regex\nhandle @unknown {\n reverse_proxy old:8790\n}\n",
  "rewrite * /private-value-must-not-leak\n",
  "reverse_proxy old:8790\n",
  "redir * /app/ 302\n",
  "handle / {\n redir * https://example.com/app 302\n}\n",
  "handle / {\n redir * //example.com/app 302\n}\n",
  "handle / {\n redir * /{http.request.uri} 302\n}\n",
]) {
  test(`auto-proxy: unknown or conflicting routes are refused (${business.split("\n")[0]})`, (t) => {
    const result = run(t, { business });
    assert.deepEqual(result.statuses, [2], result.output);
    unchangedSources(result);
    noMutation(result);
  });
}

test("auto-proxy: never overwrites an unknown same-name fragment", (t) => {
  const result = run(t, { unknown_fragment: true });
  assert.deepEqual(result.statuses, [2]);
  assert.equal(file(result, "legacy/sites/claude-remote-relay.caddy"), "# private configuration\nrespond 404\n");
  assert.equal(result.backendExists, false);
  assert.equal(result.backupExists, false);
});

for (const root_text of [
  "{$RELAY_DOMAIN} {\n respond 404\n}\n",
  "{$RELAY_DOMAIN} {\n import /etc/caddy/sites/*.caddy\n import /etc/caddy/sites/*.caddy\n}\n",
  "{$RELAY_DOMAIN} {\n import /etc/caddy/sites/*.caddy\n}\nexample.com {\n respond 404\n}\n",
  "{$RELAY_DOMAIN} {\n import /etc/caddy/sites/*.caddy\n rewrite * /private-value-must-not-leak\n}\n",
]) {
  test("auto-proxy: unknown root layouts remain untouched", (t) => {
    const result = run(t, { root_text });
    assert.deepEqual(result.statuses, [2]);
    unchangedSources(result);
    noMutation(result);
  });
}

test("auto-proxy: deploys a uniquely named backend and three routes with private key/backup", (t) => {
  const result = run(t);
  assert.deepEqual(result.statuses, [0], result.output);
  unchangedSources(result);
  assert.equal(result.backendExists, true);
  const secret = file(result, "backend/relay.env").match(/^RELAY_SECRET=([a-f0-9]{64})$/m)?.[1];
  assert.ok(secret);
  assert.match(file(result, "backend/relay.env"), /RELAY_HOST=0\.0\.0\.0\nRELAY_PORT=8790/);
  assert.equal(result.permissions.backend, 0o700);
  assert.equal(result.permissions["backend/relay.env"], 0o600);
  assert.equal(result.permissions["legacy/sites/claude-remote-relay.caddy"], 0o600);
  const fragment = file(result, "legacy/sites/claude-remote-relay.caddy");
  assert.match(fragment, /path \/agent \/d\/\* \/healthz/);
  assert.match(fragment, /reverse_proxy claude-remote-relay-backend:8790/);
  assert.doesNotMatch(fragment, /reverse_proxy relay:|tls|example.com/);
  const create = result.calls.find((call) => call[1] === "create");
  assert.ok(create);
  assert.ok(create.includes(owner));
  assert.ok(create.includes("d".repeat(64)));
  assert.ok(create.includes("127.0.0.1:8790:8790"));
  assert.ok(create.includes("--network-alias"));
  assert.ok(result.calls.some((call) => call[1] === "exec" && call[4] === "adapt"));
  const validateIndex = result.calls.findIndex((call) => call[4] === "validate");
  const reloadIndex = result.calls.findIndex((call) => call[4] === "reload");
  assert.ok(validateIndex >= 0 && reloadIndex > validateIndex);
  const heads = result.calls.filter((call) => call[0] === "curl" && call.includes("--head"));
  assert.equal(heads.length, 2);
  assert.ok(heads.every((call) => call.at(-1) === "https://example.com/"));
  assert.ok(result.calls.filter((call) => call[0] === "curl" && !call.includes("--head")).every((call) => call.at(-1)?.endsWith("/healthz")));
  assert.ok(result.calls.some((call) => call.includes("example.com:443:127.0.0.1:443")));
  assert.match(result.output, /本机检查通过.*尚未验证公网/);
  assert.ok(result.output.includes(`cr relay add https://example.com ${secret}`));
  assert.match(result.output, /Mac.*cr relay status.*确认公网连接/);
  assert.ok(!result.terminal.includes(secret), "secret is generated only after confirmation");
  for (const [path, mode] of Object.entries(result.permissions)) {
    if (path.startsWith("backups")) assert.equal(mode, path in result.files ? 0o600 : 0o700, path);
  }
  const manifestPath = Object.keys(result.files).find((path) => path.endsWith("/manifest.json"));
  assert.ok(manifestPath);
  assert.match(file(result, manifestPath), /"fragmentExisted": false/);
  assert.ok(!result.calls.some((call) => call[0] === "docker" && ["compose", "restart", "stop"].includes(call[1] ?? "")));
  assert.ok(!result.calls.some((call) => call.includes("--force") || call.includes("--remove-orphans")));
});

test("auto-proxy: TLS SNI policies do not participate in HTTP route matcher auditing", (t) => {
  const result = run(t, { tls: true });
  assert.deepEqual(result.statuses, [0], result.output);
  unchangedSources(result);
});

for (const matcher of ["sni", "path_regexp"]) {
  test(`auto-proxy: unknown HTTP matcher ${matcher} remains unsupported beside valid TLS policies`, (t) => {
    const result = run(t, { tls: true, adapted_unknown_http_matcher: matcher });
    assert.deepEqual(result.statuses, [2], result.output);
    assert.match(result.output, /未知 matcher/);
    unchangedSources(result);
    noMutation(result);
  });
}

test("auto-proxy: standard TLS snippets and pure404 fallback are supported", (t) => {
  const result = run(t, { tls: true, business: "@app path / /app* /files*\nhandle @app {\n reverse_proxy app:8080 {\n flush_interval -1\n }\n}\nhandle {\n respond \"Not Found\" 404\n}\n" });
  assert.deepEqual(result.statuses, [0], result.output);
  unchangedSources(result);
});

for (const redirect of ["redir /app/ 302", "redir * /app/ 302"]) {
  test(`auto-proxy: guarded static redirect is supported (${redirect})`, (t) => {
    const result = run(t, { business: `handle / {\n ${redirect}\n}\nhandle /app* {\n reverse_proxy app:8080\n}\n`, head_status: "302" });
    assert.deepEqual(result.statuses, [0], result.output);
    unchangedSources(result);
    assert.equal(result.calls.filter((call) => call[0] === "curl" && call.includes("--head")).length, 2);
  });
}

for (const stage of ["pull", "create", "start", "validate", "reload", "backend_health", "https_health"]) {
  test(`auto-proxy: ${stage} failure cleans only transaction-created resources`, (t) => {
    const result = run(t, { fail: stage });
    assert.deepEqual(result.statuses, [1], result.output);
    restored(result);
    assert.equal(result.backupExists, true);
    if (["validate", "reload", "https_health"].includes(stage)) {
      assert.ok(result.calls.some((call) => call[4] === "reload"), "restores original Caddy config with graceful reload");
    }
    if (stage !== "pull") assert.ok(result.calls.some((call) => call[1] === "rm" && call.at(-1) === backendId));
  });
}

test("auto-proxy: command stderr is retained privately without stdout or secret disclosure", (t) => {
  const result = run(t, { runner_failure: "pull" });
  assert.deepEqual(result.statuses, [1], result.output);
  restored(result);
  assert.equal(result.runnerDiagnostic, `private-value-must-not-leak\nRELAY_SECRET=${"f".repeat(64)}`);
  assert.ok(result.runnerFailureMessage);
  assert.match(result.runnerFailureMessage, /本机命令执行失败/);
  assert.doesNotMatch(result.runnerDiagnostic ?? "", /stdout-must-not-be-retained/);
  assert.doesNotMatch(result.runnerFailureMessage, /private-value-must-not-leak|f{64}|stdout-must-not-be-retained/);
  assert.match(result.output, /失败原因：本机命令执行失败/);
  assert.doesNotMatch(result.output + result.terminal, /private-value-must-not-leak|f{64}|stdout-must-not-be-retained/);
});

test("auto-proxy: arbitrary exception text stays private during rollback", (t) => {
  const result = run(t, { unknown_failure: "pull" });
  assert.deepEqual(result.statuses, [1]);
  restored(result);
  assert.doesNotMatch(result.output, /失败原因：|private-value-must-not-leak/);
});

test("auto-proxy: changed root HEAD response triggers rollback", (t) => {
  const result = run(t, { head_changed: true });
  assert.deepEqual(result.statuses, [1]);
  restored(result);
});

test("auto-proxy: alternating inspect Mounts order preserves the same container configuration", (t) => {
  const result = run(t, { reorder_mounts: true, repeat: true });
  assert.deepEqual(result.statuses, [0, 0], result.output);
  unchangedSources(result);
  assert.equal(result.backendId, result.firstBackendId);
  assert.equal(file(result, "backend/relay.env"), result.firstSecretFile);
});

for (const mutation of ["file", "container", "mount_source", "mount_destination", "command"]) {
  test(`auto-proxy: rejects ${mutation} changes during confirmation`, (t) => {
    const result = run(t, { mutate_confirm: mutation });
    assert.deepEqual(result.statuses, [2], result.output);
    noMutation(result);
    assert.match(result.output, /确认期间/);
  });
}

test("auto-proxy: reuses a manually provisioned matching backend/key without recreating", (t) => {
  const result = run(t, { reuse: true });
  assert.deepEqual(result.statuses, [0], result.output);
  assert.equal(result.backendId, backendId);
  assert.equal(file(result, "backend/relay.env"), result.firstSecretFile);
  assert.match(file(result, "backend/relay.env"), /^RELAY_SECRET=a{64}$/m);
  assert.ok(!result.calls.some((call) => ["pull", "create", "start", "rm"].includes(call[1] ?? "")));
  assert.match(result.terminal, /复用已核验容器及原密钥/);
});

test("auto-proxy: reuses the official README secret-only env file with image defaults", (t) => {
  const result = run(t, { reuse: true, secret_only: true });
  assert.deepEqual(result.statuses, [0], result.output);
  assert.equal(file(result, "backend/relay.env"), `RELAY_SECRET=${"a".repeat(64)}\n`);
  assert.equal(result.backendId, backendId);
  assert.ok(!result.calls.some((call) => ["create", "rm"].includes(call[1] ?? "")));
});

for (const option of ["wrong_key", "wrong_image"]) {
  test(`auto-proxy: refuses existing backend ${option} mismatch without revealing key`, (t) => {
    const result = run(t, { reuse: true, [option]: true });
    assert.deepEqual(result.statuses, [2]);
    assert.equal(result.backendId, backendId);
    assert.equal(result.backupExists, false);
    assert.doesNotMatch(result.output + result.terminal, /a{64}|f{64}|cr relay add/);
  });
}

for (const stage of ["network", "backend_health", "validate", "reload", "https_health"]) {
  test(`auto-proxy: reused backend survives ${stage} failure and only new attachment is removed`, (t) => {
    const result = run(t, { reuse: true, needs_connect: true, fail: stage });
    assert.deepEqual(result.statuses, [1], result.output);
    unchangedSources(result);
    assert.equal(result.backendId, backendId);
    assert.deepEqual(result.backendNetworks, ["bridge"]);
    assert.match(file(result, "backend/relay.env"), /^RELAY_SECRET=a{64}$/m);
    assert.ok(!("legacy/sites/claude-remote-relay.caddy" in result.files));
    assert.ok(!result.calls.some((call) => call[1] === "rm"));
    assert.ok(result.calls.some((call) => call[1] === "network" && call[2] === "disconnect"));
    assert.doesNotMatch(result.output, /a{64}|cr relay add/);
  });
}

test("auto-proxy: pre-existing network attachment and managed fragment survive failed rerun", (t) => {
  const result = run(t, { reuse: true, existing_fragment: true, fail: "https_health" });
  assert.deepEqual(result.statuses, [1]);
  assert.equal(result.backendId, backendId);
  assert.deepEqual(result.backendNetworks, ["shared"]);
  assert.match(file(result, "legacy/sites/claude-remote-relay.caddy"), /Managed by claude-remote/);
  assert.ok(!result.calls.some((call) => call[1] === "rm" || call[2] === "disconnect"));
});

test("auto-proxy: repeated execution keeps identical container, key and fragment", (t) => {
  const result = run(t, { repeat: true });
  assert.deepEqual(result.statuses, [0, 0], result.output);
  assert.equal(file(result, "backend/relay.env"), result.firstSecretFile);
  assert.equal(result.backendId, result.firstBackendId);
  assert.equal(result.calls.filter((call) => call[1] === "create").length, 1);
  assert.ok(!result.calls.some((call) => call[1] === "rm" || call[2] === "disconnect"));
  unchangedSources(result);
});

for (const stage of ["confirmation", "create", "start", "validate", "reload", "https_health"]) {
  test(`auto-proxy: SIGTERM during ${stage} preserves existing service and returns 143`, (t) => {
    const result = run(t, { signal: stage });
    assert.deepEqual(result.statuses, [143], result.output);
    restored(result);
  });
}

test("auto-proxy: KeyboardInterrupt rolls back and returns 130", (t) => {
  const result = run(t, { keyboard: "reload" });
  assert.deepEqual(result.statuses, [130]);
  restored(result);
});

test("auto-proxy: business edits during image pull abort deployment without overwriting the external edit", (t) => {
  const result = run(t, { mutate_pull: true });
  assert.deepEqual(result.statuses, [1], result.output);
  assert.match(file(result, "legacy/sites/business.caddy"), /# external change during pull/);
  assert.match(result.output, /失败原因：部署期间源配置发生变化/);
  assert.equal(result.files["legacy/Caddyfile"], result.original_sources["legacy/Caddyfile"]);
  assert.equal(result.backendExists, false);
  assert.ok(!("backend/relay.env" in result.files));
  assert.ok(!("legacy/sites/claude-remote-relay.caddy" in result.files));
  assert.ok(!result.calls.some((call) => call[1] === "create" || call[4] === "reload"));
  assert.doesNotMatch(result.output, /cr relay add/);
});

test("auto-proxy: external fragment replacement after validate is neither loaded nor deleted", (t) => {
  const result = run(t, { mutate_validate: true });
  assert.deepEqual(result.statuses, [1], result.output);
  unchangedSources(result);
  assert.match(file(result, "legacy/sites/claude-remote-relay.caddy"), /external replacement/);
  assert.ok(!result.calls.some((call) => call[4] === "reload"));
  assert.equal(result.backendExists, false);
  assert.match(result.output, /回滚未完全成功/);
  assert.doesNotMatch(result.output, /本次变更已恢复|cr relay add/);
});

for (const runner_cleanup of ["active_parent", "exited_parent"]) {
  test(`auto-proxy: timeout kills the CLI process group (${runner_cleanup})`, (t) => {
    const result = run(t, { runner_cleanup });
    assert.equal(result.runnerTimedOut, true);
    assert.equal(result.markerExists, false, "a child must not mutate files after rollback begins");
  });
}

test("auto-proxy: failed original reload is reported honestly with a retained backup", (t) => {
  const result = run(t, { fail: "reload", rollback_fail: true });
  assert.deepEqual(result.statuses, [1]);
  assert.match(result.output, /回滚未完全成功.*原 Caddy 配置 reload 失败/);
  assert.match(result.output, /私有备份保留于/);
  assert.doesNotMatch(result.output, /本次变更已恢复|cr relay add/);
  assert.equal(result.backupExists, true);
});

test("auto-proxy (auto): attaches dedicated domain to host systemd Caddy and preserves file mode", (t) => {
  const result = run(t, { mode: "auto", host_caddy_active: true, requested_domain: "relay.example.com" });
  assert.deepEqual(result.statuses, [0], result.output);
  const caddyfile = file(result, "host-etc-caddy/Caddyfile");
  assert.match(caddyfile, /app\.example\.com/);
  assert.match(caddyfile, /# BEGIN claude-remote-relay v1\nrelay\.example\.com \{\n    reverse_proxy 127\.0\.0\.1:8790 \{\n        flush_interval -1\n    \}\n\}\n# END claude-remote-relay v1/);
  assert.equal(result.permissions["host-etc-caddy/Caddyfile"], 0o644);
  const create = result.calls.find((call) => call[1] === "create");
  assert.ok(create && !create.includes("--network"));
  assert.ok(result.calls.some((call) => call[0] === "/fake/caddy" && call[1] === "validate"));
  assert.ok(result.calls.some((call) => call[0] === "systemctl" && call[1] === "reload" && call[2] === "caddy"));
  const secret = file(result, "backend/relay.env").match(/^RELAY_SECRET=([a-f0-9]{64})$/m)?.[1];
  assert.ok(secret);
  assert.ok(result.output.includes(`cr relay add https://relay.example.com ${secret}`));
  assert.match(result.terminal, /宿主机 systemd 服务 caddy\.service/);
});

test("auto-proxy (auto): host systemd Caddy rerun is idempotent and preserves existing block", (t) => {
  const result = run(t, { mode: "auto", host_caddy_active: true, requested_domain: "relay.example.com", repeat: true });
  assert.deepEqual(result.statuses, [0, 0], result.output);
  assert.equal(result.calls.filter((call) => call[1] === "create").length, 1);
  assert.equal(file(result, "backend/relay.env"), result.firstSecretFile);
  assert.equal(file(result, "host-etc-caddy/Caddyfile").match(/# BEGIN claude-remote-relay v1/g)?.length, 1);
});

test("auto-proxy (auto): host systemd Caddy refuses conflicting domain without --reuse-site and supports free IPv4", (t) => {
  const conflict = run(t, { mode: "auto", host_caddy_active: true, requested_domain: "app.example.com" });
  assert.deepEqual(conflict.statuses, [2], conflict.output);
  unchangedSources(conflict);
  noMutation(conflict);

  const ipConflict = run(t, {
    mode: "auto",
    host_caddy_active: true,
    host_adapted_hosts: ["app.example.com", "203.0.113.10"],
    requested_domain: "203.0.113.10",
  });
  assert.deepEqual(ipConflict.statuses, [2], ipConflict.output);
  assert.match(ipConflict.output, /已占用 203\.0\.113\.10/);
  unchangedSources(ipConflict);
  noMutation(ipConflict);

  const ipFree = run(t, { mode: "auto", host_caddy_active: true, requested_domain: "203.0.113.10" });
  assert.deepEqual(ipFree.statuses, [0], ipFree.output);
  const caddyfile = file(ipFree, "host-etc-caddy/Caddyfile");
  assert.match(caddyfile, /203\.0\.113\.10 \{\n    tls \{\n        issuer acme \{\n            profile shortlived\n            disable_tlsalpn_challenge\n        \}\n    \}\n    reverse_proxy 127\.0\.0\.1:8790/);
  assert.match(ipFree.output, /cr relay add https:\/\/203\.0\.113\.10 /);
});

test("auto-proxy (auto): host and Docker Caddy refuse domains covered by a wildcard site", (t) => {
  for (const target of [
    { host_caddy_active: true, host_adapted_hosts: ["*.example.com"] },
    { external_docker_caddy: true, dir_mount: true, docker_adapted_hosts: ["*.example.com"] },
  ]) {
    const result = run(t, { mode: "auto", requested_domain: "relay.example.com", ...target });
    assert.deepEqual(result.statuses, [2], result.output);
    assert.match(result.output, /已配置站点/);
    unchangedSources(result);
    noMutation(result);
    const independent = run(t, { mode: "auto", requested_domain: "relay.test.example.com", ...target });
    assert.deepEqual(independent.statuses, [0], independent.output);
  }
});

test("auto-proxy (auto): preserves restricted Caddyfile ownership on write and rollback", (t) => {
  const effectiveGroup = process.getegid?.();
  if (process.geteuid?.() !== 0 && !process.getgroups?.().some((group) => group !== effectiveGroup)) {
    t.skip("requires a supplementary group or root");
    return;
  }
  for (const fail of [undefined, "reload"]) {
    const result = run(t, { mode: "auto", host_caddy_active: true, requested_domain: "relay.example.com", restricted_group: true, fail });
    assert.deepEqual(result.statuses, [fail ? 1 : 0], result.output);
    assert.equal(result.permissions["host-etc-caddy/Caddyfile"], 0o640);
    assert.notEqual(result.originalHostCaddyGroup, effectiveGroup);
    assert.equal(result.hostCaddyGroup, result.originalHostCaddyGroup);
    if (fail) unchangedSources(result);
  }
});

test("auto-proxy (auto): host systemd Caddy rolls back modified Caddyfile and backend on reload failure", (t) => {
  const result = run(t, { mode: "auto", host_caddy_active: true, requested_domain: "relay.example.com", fail: "reload" });
  assert.deepEqual(result.statuses, [1], result.output);
  unchangedSources(result);
  assert.equal(result.permissions["host-etc-caddy/Caddyfile"], 0o644);
  assert.equal(result.backendExists, false);
  assert.ok(!("backend/relay.env" in result.files));
  assert.match(result.output, /本次变更已恢复/);
});

test("auto-proxy (auto): attaches dedicated domain to external Docker Caddy with directory bind mount", (t) => {
  const result = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    dir_mount: true,
    requested_domain: "relay.example.com",
  });
  assert.deepEqual(result.statuses, [0], result.output);
  const caddyfile = file(result, "legacy/Caddyfile");
  assert.match(caddyfile, /# BEGIN claude-remote-relay v1\nrelay\.example\.com \{\n    reverse_proxy claude-remote-relay-backend:8790 \{/);
  const create = result.calls.find((call) => call[1] === "create");
  assert.ok(create && create.includes("--network"));
  assert.ok(result.calls.some((call) => call[1] === "exec" && call[4] === "validate"));
  assert.ok(result.calls.some((call) => call[1] === "exec" && call[4] === "reload"));
  assert.match(result.output, /cr relay add https:\/\/relay\.example\.com /);
});

test("auto-proxy (auto): attaches dedicated domain to host-network Docker Caddy via loopback upstream", (t) => {
  const result = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    host_net: true,
    dir_mount: true,
    requested_domain: "relay.example.com",
  });
  assert.deepEqual(result.statuses, [0], result.output);
  const caddyfile = file(result, "legacy/Caddyfile");
  assert.match(caddyfile, /reverse_proxy 127\.0\.0\.1:8790 \{/);
  const create = result.calls.find((call) => call[1] === "create");
  assert.ok(create && !create.includes("--network"));
  assert.match(result.terminal, /宿主机网络 \(host\)/);
});

test("auto-proxy (auto): external Docker Caddy rolls back Caddyfile on validate failure", (t) => {
  const result = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    dir_mount: true,
    requested_domain: "relay.example.com",
    fail: "validate",
  });
  assert.deepEqual(result.statuses, [1], result.output);
  unchangedSources(result);
  assert.equal(result.backendExists, false);
  assert.ok(!("backend/relay.env" in result.files));
  assert.match(result.output, /本次变更已恢复/);
});

test("auto-proxy (auto): external Docker Caddy with single-file :ro mount updates in-place preserving inode", (t) => {
  const result = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    ro_mount: true,
    root_text: "app.example.com {\n    reverse_proxy app:3000\n}\n",
    requested_domain: "relay.example.com",
    repeat: true,
  });
  assert.deepEqual(result.statuses, [0, 0], result.output);
  assert.equal(result.rootFileInode, result.originalRootFileInode);
  const caddyfile = file(result, "legacy/Caddyfile");
  assert.match(caddyfile, /app\.example\.com/);
  assert.match(caddyfile, /# BEGIN claude-remote-relay v1\nrelay\.example\.com \{\n    reverse_proxy claude-remote-relay-backend:8790 \{/);
  assert.equal(caddyfile.match(/# BEGIN claude-remote-relay v1/g)?.length, 1);
  assert.ok(result.calls.some((call) => call[1] === "exec" && call[2] === "-i" && call[5] === "validate"));
  assert.ok(result.calls.some((call) => call[1] === "exec" && call[4] === "reload"));
  assert.match(result.terminal, /单文件挂载原地更新/);
  assert.match(result.output, /cr relay add https:\/\/relay\.example\.com /);
});

test("auto-proxy (auto): single-file mount pre-validate failure never touches Caddyfile, and reload failure rolls back in-place", (t) => {
  const preFail = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    ro_mount: true,
    root_text: "app.example.com {\n    reverse_proxy app:3000\n}\n",
    requested_domain: "relay.example.com",
    fail: "pre_validate",
  });
  assert.deepEqual(preFail.statuses, [1], preFail.output);
  assert.equal(preFail.rootFileInode, preFail.originalRootFileInode);
  unchangedSources(preFail);
  assert.equal(preFail.backendExists, false);
  assert.ok(!preFail.calls.some((call) => call[1] === "exec" && call[4] === "reload"));

  const reloadFail = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    ro_mount: true,
    root_text: "app.example.com {\n    reverse_proxy app:3000\n}\n",
    requested_domain: "relay.example.com",
    fail: "reload",
  });
  assert.deepEqual(reloadFail.statuses, [1], reloadFail.output);
  assert.equal(reloadFail.rootFileInode, reloadFail.originalRootFileInode);
  unchangedSources(reloadFail);
  assert.equal(reloadFail.backendExists, false);
  assert.match(reloadFail.output, /本次变更已恢复/);
});

test("auto-proxy (auto): Docker Caddy refuses IPv4 when port 80 is not mapped or IP is already occupied", (t) => {
  const no80 = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    no_port_80: true,
    requested_domain: "203.0.113.10",
  });
  assert.deepEqual(no80.statuses, [2], no80.output);
  assert.match(no80.output, /占用 80 端口/);
  noMutation(no80);

  const ipBusy = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    docker_adapted_hosts: ["203.0.113.10", "panel.example.com"],
    requested_domain: "203.0.113.10",
  });
  assert.deepEqual(ipBusy.statuses, [2], ipBusy.output);
  assert.match(ipBusy.output, /已占用 203\.0\.113\.10/);
  noMutation(ipBusy);
});

test("auto-proxy (auto): --list-sites and --reuse-site attach routes to existing single-file Caddy site with rollback safety", (t) => {
  const root_text = [
    "http://203.0.113.10 {",
    "    redir https://panel.example.com{uri} permanent",
    "}",
    "",
    "panel.example.com {",
    "    encode zstd gzip",
    "    reverse_proxy new-api:3000 {",
    "        flush_interval -1",
    "    }",
    "}",
    "",
    "redirect.example.com {",
    "    redir https://panel.example.com{uri} permanent",
    "}",
    "",
    "conflict.example.com {",
    "    reverse_proxy app:8080",
    "}",
    "",
  ].join("\n");
  const docker_adapted = {
    apps: {
      http: {
        servers: {
          srv0: {
            listen: [":443"],
            routes: [
              { match: [{ host: ["203.0.113.10"] }], handle: [] },
              { match: [{ host: ["panel.example.com"] }], handle: [] },
              {
                match: [{ host: ["conflict.example.com"] }],
                handle: [{ match: [{ path: ["/healthz"] }], handle: [] }],
              },
            ],
          },
        },
      },
    },
  };

  const listed = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    ro_mount: true,
    root_text,
    docker_adapted,
    list_sites: true,
  });
  assert.deepEqual(listed.listedSites, ["panel.example.com"]);

  const attached = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    ro_mount: true,
    root_text,
    docker_adapted,
    requested_domain: "panel.example.com",
    reuse_site: true,
    repeat: true,
  });
  assert.deepEqual(attached.statuses, [0, 0], attached.output);
  assert.equal(attached.rootFileInode, attached.originalRootFileInode);
  const updated = file(attached, "legacy/Caddyfile");
  assert.match(updated, /reverse_proxy new-api:3000/);
  assert.match(updated, /@claude_remote_relay path \/agent \/d\/\* \/healthz/);
  assert.match(updated, /reverse_proxy claude-remote-relay-backend:8790/);
  assert.equal(updated.match(/# BEGIN claude-remote-relay v1/g)?.length, 1);
  assert.match(attached.terminal, /复用已有 Docker Caddy 站点挂载 Relay 路由/);
  assert.match(attached.output, /cr relay add https:\/\/panel\.example\.com /);

  const headChanged = run(t, {
    mode: "auto",
    external_docker_caddy: true,
    ro_mount: true,
    root_text,
    docker_adapted,
    requested_domain: "panel.example.com",
    reuse_site: true,
    head_changed: true,
  });
  assert.deepEqual(headChanged.statuses, [1], headChanged.output);
  assert.equal(headChanged.rootFileInode, headChanged.originalRootFileInode);
  unchangedSources(headChanged);
  assert.equal(headChanged.backendExists, false);
});

test("auto-proxy: docker pull timeout reports explicit Failure reason and rolls back cleanly", (t) => {
  const result = run(t, { timeout_pull: true });
  assert.deepEqual(result.statuses, [1], result.output);
  assert.match(result.output, /失败原因：拉取后端镜像超时/);
  restored(result);
});

test("auto-proxy: docker pull timeout with local proxy offers drop-in recovery only after explicit y confirmation", (t) => {
  const declined = run(t, { timeout_pull: true, local_proxy_available: true, proxy_answer: "n\n" });
  assert.deepEqual(declined.statuses, [1], declined.output);
  assert.match(declined.output, /检测到本机代理 127\.0\.0\.1:7890 可用/);
  assert.match(declined.terminal, /确认配置 Docker 代理并重启重试/);
  assert.ok(!("systemd/docker.service.d/http-proxy.conf" in declined.files));
  restored(declined);

  const accepted = run(t, {
    timeout_pull: true,
    local_proxy_available: true,
    proxy_answer: "y\n",
    retry_pull_succeeds: true,
  });
  assert.deepEqual(accepted.statuses, [0], accepted.output);
  const dropin = file(accepted, "systemd/docker.service.d/http-proxy.conf");
  assert.match(dropin, /HTTP_PROXY=http:\/\/127\.0\.0\.1:7890/);
  assert.match(dropin, /HTTPS_PROXY=http:\/\/127\.0\.0\.1:7890/);
  assert.equal(accepted.permissions["systemd/docker.service.d/http-proxy.conf"], 0o644);
  assert.ok(accepted.calls.some((call) => call[0] === "systemctl" && call[1] === "daemon-reload"));
  assert.ok(accepted.calls.some((call) => call[0] === "systemctl" && call[1] === "restart" && call[2] === "docker"));
  assert.match(accepted.output, /cr relay add https:\/\/example\.com /);

  const explicitProxyEnv = run(t, { timeout_pull: true, local_proxy_available: true, proxy_answer: "y\n" }, { HTTPS_PROXY: "http://127.0.0.1:8888" });
  assert.deepEqual(explicitProxyEnv.statuses, [1], explicitProxyEnv.output);
  assert.doesNotMatch(explicitProxyEnv.terminal, /确认配置 Docker 代理并重启重试/);
  assert.ok(!("systemd/docker.service.d/http-proxy.conf" in explicitProxyEnv.files));
});
