import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { fixture } from "./install-fixture.js";

export const mirrorEnv = { RELAY_IMAGE_MIRROR_BASE: "https://mirror.example.com/releases/v1", RELAY_IMAGE_MIRROR_SHA256: "a".repeat(64) };
export function mirrorHelper(f: ReturnType<typeof fixture>) {
  writeFileSync(join(f.root, "image-bundle.py"), "# isolated fixture helper; private python3 mock only\n");
  f.mock("python3", String.raw`
if [ "$1" = -c ]; then exit 0; fi
[ -f "$1" ] || exit 96
[ "$2" = --validate-only ] && exit 0
if [ "$2" = --docker-endpoint ]; then
  printf '%s\n' "@@{TEST_DOCKER_ENDPOINT:-unix:///var/run/docker.sock}"
  exit 0
fi
[ "@@{DOCKER_HOST:-}" = "@@{TEST_DOCKER_ENDPOINT:-unix:///var/run/docker.sock}" ] && [ -z "@@{DOCKER_CONTEXT:-}" ] || exit 93
[ "$2" = --components ] && [ "$3" = relay,caddy ] || exit 95
[ ! -e "$TEST_INSTALL_DIRECTORY/.env" ] || [ "$TEST_EXPECT_UPGRADE" = 1 ] || exit 94
[ "@@{TEST_BUNDLE_FAIL:-0}" = 0 ] || exit 91
printf 'BUNDLE_VERIFIED_RELAY_CADDY\n'
`.replaceAll("@@", "$"));
}
