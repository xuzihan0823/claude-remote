import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";

const python = ["python3", "python"].find((candidate) => spawnSync(candidate, ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"], { encoding: "utf8" }).status === 0);
const test = !python ? nodeTest.skip : nodeTest;
const helper = fileURLToPath(new URL("../../../deploy/relay/image-bundle.py", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/image-bundle-fixture.py", import.meta.url));
interface Result { error: string | null; result: Record<string, string> | null; calls: string[][]; loaded: string[]; output: string[]; remaining: string[] }
function run(options: Record<string, unknown> = {}): Result {
  assert.ok(python);
  const process = spawnSync(python, [fixture, helper, JSON.stringify(options)], { encoding: "utf8", timeout: 5000, env: { PATH: globalThis.process.env.PATH, PYTHONDONTWRITEBYTECODE: "1", DOCKER_HOST: "" } });
  assert.ifError(process.error);
  assert.equal(process.status, 0, process.stderr + process.stdout);
  const result = JSON.parse(process.stdout) as Result;
  assert.deepEqual(result.remaining, [], "all owned temporary directories must be cleaned");
  assert.doesNotMatch(JSON.stringify(result), /private-value-must-not-leak/);
  return result;
}
function rejectedBeforeLoad(options: Record<string, unknown>) {
  const result = run(options);
  assert.ok(result.error, JSON.stringify(options));
  assert.doesNotMatch(result.error, /unexpected:/);
  assert.deepEqual(result.loaded, []);
  return result;
}

test("image bundle: imports only requested Relay image, verifies every official tag and pins local endpoint", () => {
  const result = run();
  assert.equal(result.error, null);
  assert.match(result.result?.relay ?? "", /^sha256:[a-f0-9]{64}$/);
  assert.equal(result.loaded.length, 1);
  assert.ok(!result.calls.some((call) => call.some((arg) => /caddy-linux/.test(arg))));
  const dockerCalls = result.calls.filter((call) => call[0] === "docker" && call[1] !== "context");
  assert.ok(dockerCalls.every((call) => call[1] === "--host" && call[2] === "unix:///var/run/docker.sock"));
  for (const call of result.calls.filter((call) => call[0] === "curl")) {
    assert.equal(call[1], "-q");
    assert.ok(call.includes("--max-filesize"));
    assert.equal(call[call.indexOf("--connect-timeout") + 1], "5");
    assert.equal(call[call.indexOf("--retry") + 1], "0");
    assert.ok(!call.includes("--insecure"));
    assert.ok(!call.includes("--location"));
  }
});

test("image bundle: standard installer imports Relay and Caddy separately", () => {
  const result = run({ components: ["relay", "caddy"] });
  assert.equal(result.error, null);
  assert.equal(result.loaded.length, 2);
  assert.deepEqual(Object.keys(result.result ?? {}), ["relay", "caddy"]);
});

for (const options of [
  { docker_env: { DOCKER_CONTEXT: "context-a", DOCKER_HOST: "unix:///daemon-b.sock" }, context: "unix:///daemon-a.sock", expected: "unix:///daemon-a.sock" },
  { docker_env: { DOCKER_CONTEXT: "context-a", DOCKER_HOST: "tcp://remote.example.com:2375" }, context: "unix:///daemon-a.sock", expected: "unix:///daemon-a.sock" },
  { docker_env: { DOCKER_CONTEXT: "", DOCKER_HOST: "unix:///daemon-b.sock" }, context: "ssh://remote.example.com", expected: "unix:///daemon-b.sock" },
]) {
  test(`image bundle: effective endpoint follows Docker CLI precedence ${JSON.stringify(options.docker_env)}`, () => {
    const result = run(options);
    assert.equal(result.error, null);
    assert.ok(result.calls.filter((call) => call[0] === "docker" && call[1] !== "context").every((call) => call[2] === options.expected));
    assert.equal(result.calls.some((call) => call[1] === "context"), !!options.docker_env.DOCKER_CONTEXT);
  });
}
for (const options of [
  { docker_env: { DOCKER_CONTEXT: "remote", DOCKER_HOST: "unix:///daemon-b.sock" }, context: "ssh://remote.example.com" },
  { docker_env: { DOCKER_CONTEXT: "", DOCKER_HOST: "tcp://remote.example.com:2375" } },
]) {
  test(`image bundle: rejects effective remote endpoint despite other settings ${JSON.stringify(options.docker_env)}`, () => {
    assert.ok(!rejectedBeforeLoad(options).calls.some((call) => call[0] === "curl"));
  });
}

for (const arch of ["amd64", "x86_64", "arm64", "aarch64"]) {
  test(`image bundle: daemon architecture ${arch} selects matching artifact`, () => {
    const result = run({ arch });
    assert.equal(result.error, null);
    const expected = ["arm64", "aarch64"].includes(arch) ? "arm64" : "amd64";
    assert.ok(result.calls.some((call) => call.some((arg) => arg.endsWith(`/images/relay-linux-${expected}.tar.gz`))));
  });
}

for (const base of ["http://mirror.example.com", "https://user:secret@mirror.example.com", "https://mirror.example.com?token=secret", "https://mirror.example.com#fragment", "https://mirror.example.com/../private", "https://mirror.example.com/%2e%2e", "https://mirror.example.com/\nprivate"]) {
  test(`image bundle: rejects unsafe mirror URL ${JSON.stringify(base)}`, () => {
    assert.deepEqual(rejectedBeforeLoad({ base }).calls, []);
  });
}
for (const sha of ["A".repeat(64), "a".repeat(63), "", "sha256:" + "a".repeat(64)]) {
  test(`image bundle: rejects malformed pin ${sha.length}`, () => assert.deepEqual(rejectedBeforeLoad({ sha }).calls, []));
}
for (const options of [{ context: "ssh://remote.example.com" }, { context: "tcp://127.0.0.1:2375" }, { os: "windows" }, { arch: "riscv64" }]) {
  test(`image bundle: rejects unsafe daemon ${JSON.stringify(options)}`, () => {
    assert.ok(!rejectedBeforeLoad(options).calls.some((call) => call[0] === "curl"));
  });
}
for (const manifest_field of ["schema", "release", "version", "arch", "file", "sha", "size", "zero-size", "bool-size", "id", "tags", "extra", "duplicate", "noncanonical", "large"]) {
  test(`image bundle: rejects manifest ${manifest_field} before archive download`, () => {
    const result = rejectedBeforeLoad({ manifest_field });
    assert.equal(result.calls.filter((call) => call[0] === "curl").length, 1);
  });
}
for (const options of [{ manifest_hash: true }, { archive_hash: true }, { archive_size: true }, { download_partial: true }]) {
  test(`image bundle: rejects corrupt or partial download ${JSON.stringify(options)}`, () => { rejectedBeforeLoad(options); });
}
for (const archive of ["path", "absolute", "drive", "backslash", "tag", "config", "multi", "missing-layer", "repositories", "symlink", "hardlink", "device", "duplicate", "oci-other", "oci-other-config", "oci-bad-layer", "oci-external", "oci-ref", "oci-ref-only"]) {
  test(`image bundle: rejects unsafe Docker-save archive ${archive} before load`, () => { rejectedBeforeLoad({ archive }); });
}
test("image bundle: config architecture mismatch is rejected before load", () => { rejectedBeforeLoad({ config_arch: "arm64" }); });
for (const archive of ["oci", "oci-nested", "oci-tags"]) {
  test(`image bundle: accepts single-image Docker-save OCI metadata ${archive}`, () => {
    assert.equal(run({ archive, components: ["relay", "caddy"] }).error, null);
  });
}
for (const options of [{ attestation: true }, { attestation: true, components: ["relay", "caddy"] }]) {
  test(`image bundle: accepts buildx attestation evidence ${JSON.stringify(options)}`, () => {
    assert.equal(run(options).error, null);
  });
}
test("image bundle: rejects attestation evidence for another image", () => {
  rejectedBeforeLoad({ attestation: "bad-subject" });
});
test("image bundle: classic image store accepts the config digest after load", () => {
  const result = run({ store: "classic" });
  assert.equal(result.error, null);
  assert.equal(result.loaded.length, 1);
});
test("image bundle: classic store cache misses the manifest digest and reloads", () => {
  const result = run({ store: "classic", cache: true });
  assert.equal(result.error, null);
  assert.equal(result.loaded.length, 1);
});
test("image bundle: complete cache avoids large downloads and import", () => {
  const result = run({ cache: true });
  assert.equal(result.error, null);
  assert.equal(result.calls.filter((call) => call[0] === "curl").length, 1);
  assert.deepEqual(result.loaded, []);
});
for (const cache of ["partial", "wrong-arch"]) {
  test(`image bundle: ${cache} cache is replaced only with fully verified artifact`, () => {
    const result = run({ cache });
    assert.equal(result.error, null);
    assert.equal(result.loaded.length, 1);
  });
}
for (const options of [{ fail_load: true }, { post_id: true }, { post_arch: true, arch: "arm64" }, { post_missing: true }]) {
  test(`image bundle: aborts import or post-import identity failure ${JSON.stringify(options)}`, () => {
    const result = run(options);
    assert.ok(result.error);
    assert.doesNotMatch(result.error, /unexpected:/);
    assert.equal(result.loaded.length, 1);
    assert.ok(!result.calls.some((call) => call.includes("pull")));
  });
}
