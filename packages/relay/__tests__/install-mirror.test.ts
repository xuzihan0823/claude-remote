import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, test } from "./fixtures/install-fixture.js";
import { mirrorEnv, mirrorHelper } from "./fixtures/install-mirror-fixture.js";

test("install mirror: imports both images after port checks and compose preparation, before configuration", (t) => {
  const f = fixture(t);
  mirrorHelper(f);
  const result = f.run(["--domain", "relay.example.com"], { ...mirrorEnv, TEST_INSTALL_DIRECTORY: f.installDir });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /BUNDLE_VERIFIED_RELAY_CADDY/);
  const calls = f.calls();
  assert.ok(calls.indexOf("compose version") < calls.indexOf("--components relay,caddy"));
  assert.ok(calls.indexOf("--components relay,caddy") < calls.indexOf("od\n"));
  assert.doesNotMatch(calls, /compose pull/);
  assert.match(calls, /compose up -d --remove-orphans --pull never/);
  assert.match(f.config(), /RELAY_IMAGE=ghcr.io\/xuzihan0823\/claude-remote-relay\nRELAY_VERSION=latest/);
});

test("install mirror: import failure leaves installation directory and secrets absent", (t) => {
  const f = fixture(t);
  mirrorHelper(f);
  const result = f.run(["--domain", "relay.example.com"], { ...mirrorEnv, TEST_INSTALL_DIRECTORY: f.installDir, TEST_BUNDLE_FAIL: "1" });
  assert.equal(result.status, 1);
  assert.match(result.output, /不会回退外网镜像仓库/);
  assert.equal(existsSync(f.installDir), false);
  assert.doesNotMatch(f.calls(), /compose pull|compose up|^od$/m);
});

test("install mirror: busy port rejects before image acquisition", (t) => {
  const f = fixture(t);
  mirrorHelper(f);
  const result = f.run(["--domain", "relay.example.com"], { ...mirrorEnv, TEST_BUSY_PORT: "443" });
  assert.equal(result.status, 1);
  assert.doesNotMatch(f.calls(), /--components|compose pull|compose up/);
  assert.equal(existsSync(f.installDir), false);
});
test("install mirror: complete local installer uses bundled templates without GitHub fetch", (t) => {
  const f = fixture(t);
  mirrorHelper(f);
  writeFileSync(join(f.root, "docker-compose.yml"), readFileSync(join(f.root, "standard-compose.yml")));
  writeFileSync(join(f.root, "Caddyfile"), readFileSync(join(f.root, "standard-Caddyfile")));
  const result = f.run(["--domain", "relay.example.com"], { ...mirrorEnv, TEST_INSTALL_DIRECTORY: f.installDir });
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(f.calls(), /raw\.githubusercontent\.com/);
});

test("install mirror: normal source flow retains registry pull and existing compose arguments", (t) => {
  const f = fixture(t);
  const result = f.run(["--domain", "relay.example.com"]);
  assert.equal(result.status, 0, result.output);
  assert.match(f.calls(), /compose pull/);
  assert.match(f.calls(), /compose up -d --remove-orphans\n/);
  assert.doesNotMatch(f.calls(), /--components|--pull never|--validate-only/);
});
