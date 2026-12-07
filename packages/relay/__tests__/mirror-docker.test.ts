import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const enabled = process.env.RELAY_MIRROR_DOCKER_INTEGRATION === "1";
test("mirror: real HTTPS download, validated Docker import, cache reuse and native Caddy route", {
  skip: enabled ? false : "requires explicit RELAY_MIRROR_DOCKER_INTEGRATION=1 in an isolated CI runner",
}, () => {
  assert.ok(process.env.RELAY_MIRROR_ARTIFACTS, "Both architecture CI artifacts are required");
  const fixture = fileURLToPath(new URL("./fixtures/mirror-docker-integration.py", import.meta.url));
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const result = spawnSync("python3", [fixture, root], {
    encoding: "utf8", timeout: 540000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
  assert.equal(report.architecture, "amd64");
  assert.equal(report.archive_downloads, 2);
  assert.equal(report.repeat_used_cache, true);
  assert.equal(report.relay_health, "0.1.1");
  assert.equal(report.native_caddy_mirror_route, "accepted");
});
