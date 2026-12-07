import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { readGitWorkspace } from "../src/git-workspace.js";

function createRepo(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "cr-git-workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root });
  git("init", "-q", "-b", "fixture");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "tracked.txt"), "before\n");
  git("add", "--", "src/tracked.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  return root;
}

function writeManyFiles(dir: string): string[] {
  // Each file produces a 183-byte status record when listed individually.
  return Array.from({ length: 6_000 }, (_, index) => {
    const name = String(index).padStart(4, "0") + "-" + "x".repeat(170) + ".txt";
    writeFileSync(join(dir, name), "");
    return name;
  });
}

test("Git workspace folds large untracked directories and filters sensitive paths", async (t) => {
  const root = createRepo(t);
  const cache = join(root, ".pnpm-store");
  mkdirSync(cache);
  writeManyFiles(cache);
  for (const dir of [".env", ".ssh", "src/.ssh"]) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, "fixture.txt"), "");
  }
  writeFileSync(join(root, "src", "auth.p8"), "");

  assert.deepEqual(await readGitWorkspace(root, new AbortController().signal), {
    isGitRepo: true,
    branch: "fixture",
    dirty: true,
    files: [{ path: ".pnpm-store/", status: "??" }],
    diff: "",
    truncated: false,
  });
});

test("Git workspace keeps complete status records when stdout exceeds the buffer", async (t) => {
  const root = createRepo(t);
  writeFileSync(join(root, "src", "tracked.txt"), "after\n");
  const names = writeManyFiles(root);
  const remainingBytes = 1024 * 1024 - Buffer.byteLength(" M src/tracked.txt\0");
  const recordBytes = Buffer.byteLength(`?? ${names[0]}\0`);
  const completeRecords = Math.floor(remainingBytes / recordBytes);
  // The byte limit falls inside a filename, past its status prefix.
  assert.ok(remainingBytes % recordBytes > 3);
  assert.ok(completeRecords < names.length);

  const workspace = await readGitWorkspace(root, new AbortController().signal);
  assert.ok(workspace?.isGitRepo);
  assert.equal(workspace.dirty, true);
  assert.equal(workspace.truncated, true);
  assert.equal(workspace.files.length, 1 + completeRecords);
  assert.deepEqual(workspace.files[0], { path: "src/tracked.txt", status: " M", additions: 1, deletions: 1 });
  assert.deepEqual(workspace.files.slice(1), names.slice(0, completeRecords).map((path) => ({ path, status: "??" })));
  assert.match(workspace.diff, /-before\n\+after\n/);
});
