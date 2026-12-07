import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { deriveDeviceId, generateDeviceKey } from "../src/protocol.js";

const enabled = process.env.RELAY_DOCKER_INTEGRATION === "1";
const fixture = fileURLToPath(new URL("./fixtures/auto-proxy-docker.py", import.meta.url));
const helper = fileURLToPath(new URL("../../../deploy/relay/auto-proxy.py", import.meta.url));

for (const scenario of ["success", "validate-rollback"] as const) {
  test(`自动接入真实 Docker/Caddy：${scenario}`, {
    skip: !enabled && "requires explicit RELAY_DOCKER_INTEGRATION=1 in an isolated CI runner",
    timeout: 240_000,
  }, () => {
    assert.equal(process.platform, "linux", "real Docker integration runs only in an isolated Linux CI runner");
    const deviceKey = generateDeviceKey();
    const identity = JSON.stringify({ deviceKey, deviceId: deriveDeviceId(deviceKey) });
    const result = spawnSync("python3", [fixture, helper, scenario, identity], {
      env: process.env,
      encoding: "utf8",
      timeout: 220_000,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`DOCKER_INTEGRATION_OK ${scenario}`));
  });
}
