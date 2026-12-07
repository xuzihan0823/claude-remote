import assert from "node:assert/strict";
import { fixture, test } from "./fixtures/install-fixture.js";
import { mirrorEnv, mirrorHelper } from "./fixtures/install-mirror-fixture.js";

for (const options of [
  { DOCKER_CONTEXT: "context-a", DOCKER_HOST: "unix:///daemon-b.sock", TEST_DOCKER_ENDPOINT: "unix:///daemon-a.sock" },
  { DOCKER_CONTEXT: "", DOCKER_HOST: "unix:///daemon-b.sock", TEST_DOCKER_ENDPOINT: "unix:///daemon-b.sock" },
]) {
  test(`install mirror: import and compose share pinned effective endpoint ${options.TEST_DOCKER_ENDPOINT}`, (t) => {
    const f = fixture(t);
    mirrorHelper(f);
    f.mock("docker", String.raw`
printf 'PINNED_DOCKER=%s CONTEXT=%s\n' "@@{DOCKER_HOST:-}" "@@{DOCKER_CONTEXT:-}" >> "$TEST_CALLS"
[ "@@{DOCKER_HOST:-}" = "$TEST_DOCKER_ENDPOINT" ] && [ -z "@@{DOCKER_CONTEXT:-}" ] || exit 92
case "$*" in
  'compose config --services') printf 'relay\ncaddy\n' ;;
  'compose ps -q caddy') exit 0 ;;
  'compose pull') exit 91 ;;
  *) exit 0 ;;
esac
`.replaceAll("@@", "$"));
    const result = f.run(["--domain", "relay.example.com"], { ...mirrorEnv, ...options, TEST_INSTALL_DIRECTORY: f.installDir });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /BUNDLE_VERIFIED_RELAY_CADDY/);
    assert.match(f.calls(), /--docker-endpoint/);
    assert.match(f.calls(), /compose up -d --remove-orphans --pull never/);
    const pinned = f.calls().split("\n").filter((line) => line.startsWith("PINNED_DOCKER="));
    assert.ok(pinned.length > 0);
    assert.ok(pinned.every((line) => line === `PINNED_DOCKER=${options.TEST_DOCKER_ENDPOINT} CONTEXT=`));
    assert.doesNotMatch(f.config(), /DOCKER_CONTEXT|DOCKER_HOST/);
    assert.doesNotMatch(f.calls(), /context use|context update|compose pull/);
  });
}
