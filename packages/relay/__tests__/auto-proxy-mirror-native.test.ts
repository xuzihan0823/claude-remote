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
function run(t: TestContext, options: Record<string, unknown>) {
  assert.ok(python);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-mirror-native-test-")));
  t.after(() => {
    assert.equal(realpathSync(root), root);
    assert.equal(dirname(root), realpathSync(tmpdir()));
    assert.ok(root.split("/").at(-1)?.startsWith("relay-mirror-native-test-"));
    rmSync(root, { recursive: true, force: true });
  });
  const result = spawnSync(python, [harness, helper, root, JSON.stringify(options)], { encoding: "utf8", timeout: 5000,
    env: { PATH: process.env.PATH, DOCKER_HOST: "", PYTHONDONTWRITEBYTECODE: "1" } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout) as { statuses: number[]; calls: string[][]; output: string };
}

test("auto mirror native: known business handle_path keeps its original strip-prefix behavior", (t) => {
  assert.deepEqual(run(t, { mirror_fragment: true, adapted_business_rewrite: "/files" }).statuses, [0]);
});
for (const adapted_business_rewrite of ["/agent", "/private", "/relay-downloads"]) {
  test(`auto mirror native: refuses unknown business rewrite ${adapted_business_rewrite}`, (t) => {
    const result = run(t, { mirror_fragment: true, adapted_business_rewrite });
    assert.deepEqual(result.statuses, [2]);
    assert.ok(!result.calls.some((call) => call.includes("pull") || call.includes("create")));
  });
}
for (const options of [
  { mode: "auto", requested_domain: "relay.example.com", host_caddy_active: true },
  { mode: "auto", requested_domain: "relay.example.com", external_docker_caddy: true, dir_mount: true },
  { mode: "auto", requested_domain: "relay.example.com", external_docker_caddy: true, dir_mount: true, host_net: true },
  { mode: "auto", requested_domain: "203.0.113.10", tls: true },
]) {
  test(`auto mirror native: PR57 Caddy target works with verified Relay bundle ${JSON.stringify(options)}`, (t) => {
    const result = run(t, { mirror: true, ...options });
    assert.deepEqual(result.statuses, [0]);
    assert.equal(result.calls.filter((call) => call.includes("load")).length, 1);
    assert.ok(!result.calls.some((call) => call.includes("pull")));
  });
}
