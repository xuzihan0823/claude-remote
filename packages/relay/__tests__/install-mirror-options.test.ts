import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fixture, test } from "./fixtures/install-fixture.js";
import { mirrorEnv, mirrorHelper } from "./fixtures/install-mirror-fixture.js";

for (const args of [["--image", "example.com/custom"], ["--version", "0.0.1"]]) {
  test(`install mirror: rejects custom override before deployment ${args.join(" ")}`, (t) => {
    const f = fixture(t);
    mirrorHelper(f);
    const result = f.run(args, mirrorEnv);
    assert.equal(result.status, 1);
    assert.match(result.output, /镜像站模式/);
    assert.equal(existsSync(f.installDir), false);
    assert.doesNotMatch(f.calls(), /docker|systemctl|mkdir|od|curl/);
  });
}

test("install mirror: rejects custom inherited image without modifying upgrade", (t) => {
  const f = fixture(t);
  f.seed({ RELAY_IMAGE: "example.com/custom" });
  const original = f.config();
  mirrorHelper(f);
  const result = f.run(["--non-interactive"], mirrorEnv);
  assert.equal(result.status, 1);
  assert.equal(f.config(), original);
  assert.doesNotMatch(f.calls(), /--components|compose pull|compose up/);
});

test("install mirror: official pinned version upgrade retains original secret and uses local imports", (t) => {
  const f = fixture(t);
  f.seed({ RELAY_VERSION: "0.1.1" });
  mirrorHelper(f);
  const result = f.run(["--non-interactive"], { ...mirrorEnv, TEST_INSTALL_DIRECTORY: f.installDir, TEST_EXPECT_UPGRADE: "1" });
  assert.equal(result.status, 0, result.output);
  assert.match(f.config(), /RELAY_VERSION=0.1.1/);
  assert.match(f.config(), new RegExp(`RELAY_SECRET=${"b".repeat(64)}`));
  assert.doesNotMatch(f.calls(), /compose pull/);
});

test("install mirror: missing local module refuses installation before Docker preparation", (t) => {
  const f = fixture(t);
  const result = f.run(["--domain", "relay.example.com"], mirrorEnv);
  assert.equal(result.status, 1);
  assert.match(result.output, /缺少本地镜像校验工具/);
  assert.doesNotMatch(f.calls(), /docker|systemctl|curl/);
});
