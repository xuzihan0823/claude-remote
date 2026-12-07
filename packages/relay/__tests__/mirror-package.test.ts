import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const fixture = fileURLToPath(new URL("./fixtures/mirror-package-fixture.py", import.meta.url));
for (const scenario of ["assemble", "reject", "wrapper", "pty", "images", "runner", "diagnostics"]) {
  test(`mirror package: ${scenario}`, () => {
    const result = spawnSync("python3", [fixture, scenario], { encoding: "utf8", timeout: 15000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /checks passed/);
  });
}
