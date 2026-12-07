import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const python = ["python3", "python"].find((candidate) => spawnSync(candidate, ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"], { encoding: "utf8" }).status === 0);
const test = process.platform === "win32" || !python ? nodeTest.skip : nodeTest;
const helper = fileURLToPath(new URL("../../../deploy/relay/image-bundle.py", import.meta.url));
const harness = fileURLToPath(new URL("./fixtures/image-bundle-lifecycle.py", import.meta.url));
function run(t: TestContext, options: Record<string, unknown>) {
  assert.ok(python);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-bundle-lifecycle-")));
  t.after(() => {
    assert.equal(realpathSync(root), root);
    assert.equal(dirname(root), realpathSync(tmpdir()));
    assert.ok(root.split("/").at(-1)?.startsWith("relay-bundle-lifecycle-"));
    rmSync(root, { recursive: true, force: true });
  });
  const result = spawnSync(python, [harness, helper, root, JSON.stringify(options)], { encoding: "utf8", timeout: 5000,
    env: { PATH: process.env.PATH, DOCKER_HOST: "", PYTHONDONTWRITEBYTECODE: "1" } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout) as { status?: number; remaining?: string[]; output?: string; timedOut?: boolean; marker?: boolean };
}

for (const [cli_signal, status] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129], ["SIGQUIT", 131]] as const) {
  test(`image bundle lifecycle: CLI ${cli_signal} cleans partial download and returns signal status`, (t) => {
    const result = run(t, { cli_signal });
    assert.equal(result.status, status);
    assert.deepEqual(result.remaining, []);
    assert.match(result.output ?? "", /临时文件已清理/);
  });
}
for (const runner of ["active", "exited"]) {
  test(`image bundle lifecycle: command timeout reaps descendants with ${runner} CLI parent`, (t) => {
    const result = run(t, { runner });
    assert.equal(result.timedOut, true);
    assert.equal(result.marker, false);
  });
}
