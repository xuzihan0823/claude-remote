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
interface Result { statuses: number[]; output: string; terminal: string; calls: string[][]; files: Record<string, string>; original_sources: Record<string, string>; backendExists: boolean; backendId: string | null; firstSecretFile: string | null; firstBackendId: string | null; mirrorTemps: string[] }
function run(t: TestContext, options: Record<string, unknown> = {}): Result {
  assert.ok(python);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-auto-mirror-test-")));
  t.after(() => {
    assert.equal(realpathSync(root), root);
    assert.equal(dirname(root), realpathSync(tmpdir()));
    assert.ok(root.split("/").at(-1)?.startsWith("relay-auto-mirror-test-"));
    rmSync(root, { recursive: true, force: true });
  });
  const result = spawnSync(python, [harness, helper, root, JSON.stringify(options)], { encoding: "utf8", timeout: 5000,
    env: { PATH: process.env.PATH, DOCKER_HOST: "", PYTHONDONTWRITEBYTECODE: "1" } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const value = JSON.parse(result.stdout) as Result;
  assert.deepEqual(value.mirrorTemps, []);
  assert.doesNotMatch(value.output + value.terminal, /private-value-must-not-leak/);
  return value;
}
const bundleCalls = (result: Result) => result.calls.filter((call) => (call[0] === "curl" && call.includes("--url")) || call.includes("load"));
function sourcesUnchanged(result: Result) {
  for (const [path, original] of Object.entries(result.original_sources)) assert.equal(result.files[path], original, path);
}
function noBackend(result: Result) {
  assert.equal(result.backendExists, false);
  assert.ok(!("backend/relay.env" in result.files));
  assert.ok(!("legacy/sites/claude-remote-relay.caddy" in result.files));
}

test("auto mirror: confirmation shows pinned HTTPS source, imports only Relay and preserves Caddy cache", (t) => {
  const result = run(t, { mirror: true });
  assert.deepEqual(result.statuses, [0]);
  assert.match(result.terminal, /https:\/\/mirror\.example\.com\/releases\/v1/);
  assert.equal(result.calls.filter((call) => call.includes("load")).length, 1);
  const create = result.calls.find((call) => call[1] === "create");
  assert.ok(create?.includes("--pull=never"));
  assert.equal(create?.at(-1), "ghcr.io/xuzihan0823/claude-remote-relay:latest");
  assert.ok(!result.calls.some((call) => call.includes("pull")));
  assert.ok(!result.calls.some((call) => call.some((arg) => /caddy:2|caddy-linux/.test(arg))));
});
for (const options of [{ create_cache_mismatch: true }, { create_cache_missing: true }]) {
  test(`auto mirror: cache change before create refuses startup and registry fallback ${JSON.stringify(options)}`, (t) => {
    const result = run(t, { mirror: true, ...options });
    assert.deepEqual(result.statuses, [1]);
    noBackend(result);
    sourcesUnchanged(result);
    assert.ok(result.calls.some((call) => call[1] === "create" && call.includes("--pull=never")));
    assert.ok(!result.calls.some((call) => call[1] === "start" || call[1] === "pull"));
    assert.match(result.output, /本次变更已恢复/);
    if (options.create_cache_mismatch) assert.match(result.output, /实际镜像 ID.*不匹配/);
  });
}
for (const options of [{ answer: "n\n" }, { answer: "" }, { signal: "confirmation" }, { mutate_confirm: "file" }, { mutate_confirm: "container" }]) {
  test(`auto mirror: no bundle download or import before confirmation and rechecks ${JSON.stringify(options)}`, (t) => {
    const result = run(t, { mirror: true, ...options });
    assert.notEqual(result.statuses[0], 0);
    assert.deepEqual(bundleCalls(result), []);
    noBackend(result);
  });
}
for (const image_options of [{ manifest_hash: true }, { archive_hash: true }, { archive: "tag" }, { config_arch: "arm64" }, { download_partial: true }]) {
  test(`auto mirror: invalid artifact restores transaction ${JSON.stringify(image_options)}`, (t) => {
    // The fixture's hash pin is overridden explicitly for the manifest hash case.
    const result = run(t, { mirror: true, image_options, ...(image_options.manifest_hash ? { mirror_sha: "0".repeat(64) } : {}) });
    assert.deepEqual(result.statuses, [1]);
    sourcesUnchanged(result);
    noBackend(result);
    assert.match(result.output, /本次变更已恢复/);
    assert.ok(!result.calls.some((call) => call.includes("pull") || call.includes("load")));
    assert.doesNotMatch(result.output, /cr relay add/);
  });
}
for (const options of [{ fail: "load" }, { signal: "load" }, { fail: "validate" }, { fail: "reload" }, { mutate_load: true }]) {
  test(`auto mirror: load, signal and later transaction failures roll back ${JSON.stringify(options)}`, (t) => {
    const result = run(t, { mirror: true, ...options });
    assert.equal(result.statuses[0], options.signal ? 143 : 1);
    noBackend(result);
    assert.match(result.output, /本次变更已恢复/);
    assert.ok(!result.calls.some((call) => call.includes("pull")));
    if (!options.mutate_load) sourcesUnchanged(result);
  });
}

for (const [signal_name, status] of [["SIGINT", 130], ["SIGHUP", 129], ["SIGQUIT", 131]] as const) {
  test(`auto mirror: ${signal_name} while importing cleans temp and rolls back`, (t) => {
    const result = run(t, { mirror: true, signal: "load", signal_name });
    assert.deepEqual(result.statuses, [status]);
    noBackend(result);
    sourcesUnchanged(result);
  });
}
for (const [signal_download, status] of [["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  test(`auto mirror: ${signal_download} during partial download cleans owned files`, (t) => {
    const result = run(t, { mirror: true, image_options: { signal_download } });
    assert.deepEqual(result.statuses, [status]);
    noBackend(result);
    sourcesUnchanged(result);
  });
}

test("auto mirror: existing healthy backend keeps original container and key without image acquisition", (t) => {
  const result = run(t, { mirror: true, reuse: true, existing_fragment: true, repeat: true });
  assert.deepEqual(result.statuses, [0, 0]);
  assert.equal(result.backendId, result.firstBackendId);
  assert.equal(result.files["backend/relay.env"], result.firstSecretFile);
  assert.deepEqual(bundleCalls(result), []);
});

test("auto mirror: imported backend remains reusable without mirror configuration", (t) => {
  const result = run(t, { mirror: true, repeat: true, repeat_without_mirror: true });
  assert.deepEqual(result.statuses, [0, 0]);
  assert.equal(result.backendId, result.firstBackendId);
  assert.equal(result.files["backend/relay.env"], result.firstSecretFile);
  assert.equal(result.calls.filter((call) => call.includes("load")).length, 1);
  assert.ok(!result.calls.some((call) => call[1] === "pull"));
});

test("auto mirror: ordinary unconfigured flow still pulls official latest", (t) => {
  const result = run(t);
  assert.deepEqual(result.statuses, [0]);
  assert.ok(result.calls.some((call) => call[0] === "docker" && call[1] === "pull"));
  assert.deepEqual(bundleCalls(result), []);
});

test("auto mirror: exact managed download fragment and directory remain usable on existing Caddy", (t) => {
  const result = run(t, { mirror_fragment: true, repeat: true });
  assert.deepEqual(result.statuses, [0, 0]);
  assert.match(result.files["legacy/sites/claude-remote-relay-mirror.caddy"] ?? "", /^# claude-remote relay mirror v1\n/);
});
for (const mutate_confirm of ["mirror_directory", "mirror_fragment"]) {
  test(`auto mirror: rechecks managed download sources after confirmation ${mutate_confirm}`, (t) => {
    const result = run(t, { mirror: true, mirror_fragment: true, mutate_confirm });
    assert.deepEqual(result.statuses, [2]);
    noBackend(result);
    assert.deepEqual(bundleCalls(result), []);
  });
}
for (const mirror_fragment of ["root", "prefix"]) {
  test(`auto mirror: refuses modified managed fragment ${mirror_fragment}`, (t) => {
    const result = run(t, { mirror_fragment });
    assert.deepEqual(result.statuses, [2]);
    noBackend(result);
    sourcesUnchanged(result);
  });
}
for (const adapted_mirror of ["root", "prefix", "path", "extra"]) {
  test(`auto mirror: refuses unknown native mirror adaptation ${adapted_mirror}`, (t) => {
    const result = run(t, { mirror_fragment: true, adapted_mirror });
    assert.deepEqual(result.statuses, [2]);
    noBackend(result);
  });
}
test("auto mirror: accepts Caddy hiding its own Caddyfile and managed fragment", (t) => {
  assert.deepEqual(run(t, { mirror_fragment: true, adapted_mirror: "caddy-hide" }).statuses, [0]);
});
test("auto mirror: refuses hiding an unrelated Caddy file", (t) => {
  assert.deepEqual(run(t, { mirror_fragment: true, adapted_mirror: "caddy-hide-extra" }).statuses, [2]);
});
test("auto mirror: same fragment under unknown name remains unsupported", (t) => {
  assert.deepEqual(run(t, { mirror_fragment: true, mirror_filename: "unknown.caddy" }).statuses, [2]);
});
test("auto mirror: native file_server without known source fragment is rejected", (t) => {
  assert.deepEqual(run(t, { adapted_mirror: true }).statuses, [2]);
});
for (const options of [{ mirror_base: "http://mirror.example.com" }, { mirror_sha: "A".repeat(64) }]) {
  test(`auto mirror: rejects invalid source settings without acquisition ${JSON.stringify(options)}`, (t) => {
    const result = run(t, { mirror: true, ...options });
    assert.deepEqual(result.statuses, [2]);
    noBackend(result);
    assert.deepEqual(bundleCalls(result), []);
  });
}
