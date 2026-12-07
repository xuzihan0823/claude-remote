import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";

const test = process.platform === "win32" ? nodeTest.skip : nodeTest;
const script = fileURLToPath(new URL("../../../deploy/relay/publish-mirror.py", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/mirror-publish-fixture.py", import.meta.url));
interface Result {
  error: string | null;
  result: Record<string, unknown> | null;
  calls: string[][];
  root_unchanged: boolean;
  business_unchanged: boolean;
  fragment: string | null;
  public_exists: boolean;
  state_exists: boolean;
  entry_is_symlink: boolean;
  unmanaged_value: string | null;
  staging_leftovers: string[];
  status: number;
  retry_error: string | null;
  state_value: Record<string, unknown> | null;
  entry_exists: boolean;
  entry_value: string | null;
  foreign_releases: boolean;
  state_unchanged: boolean | null;
}
function run(option: Record<string, unknown> = {}): Result {
  const result = spawnSync("python3", [fixture, script, JSON.stringify(option)], {
    encoding: "utf8", timeout: 8000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout) as Result;
}

test("mirror publisher: preview validates bundle and routes without changing configuration", () => {
  const result = run({ plan_only: true });
  assert.equal(result.error, null);
  assert.equal(result.public_exists, false);
  assert.equal(result.state_exists, false);
  assert.equal(result.fragment, null);
  assert.equal(result.root_unchanged, true);
  assert.equal(result.business_unchanged, true);
  assert.ok(result.calls.every((argv) => !argv.includes("reload") && !argv.includes("validate")));
});

test("mirror publisher: publishes both architectures and verifies HTTPS before updating entry", () => {
  const result = run();
  assert.equal(result.error, null);
  assert.equal(result.result?.release, "release-test");
  assert.equal(result.root_unchanged, true);
  assert.equal(result.business_unchanged, true);
  assert.equal(result.public_exists, true);
  assert.equal(result.state_exists, true);
  assert.match(result.fragment ?? "", /handle_path \/relay-downloads\/\*/);
  assert.deepEqual(result.staging_leftovers, []);
  assert.equal(result.calls.filter((argv) => argv.includes("reload")).length, 1);
  assert.equal(result.calls.filter((argv) => argv[0] === "curl").length, 3);
});

test("mirror publisher: matching immutable release can be published again", () => {
  const result = run({ repeat: true });
  assert.equal(result.error, null);
  assert.equal(result.root_unchanged, true);
  assert.equal(result.business_unchanged, true);
  assert.deepEqual(result.staging_leftovers, []);
});

for (const option of [{ bad_sha: true }, { bundle_symlink: true }, { unmanaged_public: true }, { unknown_fragment: true }, { route_conflict: true }, { base: "http://example.com/relay-downloads" }, { base: "https://user:password@example.com/relay-downloads" }]) {
  test(`mirror publisher: rejects unsafe input without reload ${JSON.stringify(option)}`, () => {
    const result = run(option);
    assert.ok(result.error);
    assert.equal(result.root_unchanged, true);
    assert.equal(result.business_unchanged, true);
    assert.ok(result.calls.every((argv) => !argv.includes("reload")));
    assert.deepEqual(result.staging_leftovers, []);
    if ("unmanaged_public" in option) assert.equal(result.unmanaged_value, "preserve-user-data");
  });
}

for (const option of [{ validate_failure: true }, { probe_failure: true }]) {
  test(`mirror publisher: failed validation restores owned route ${JSON.stringify(option)}`, () => {
    const result = run(option);
    assert.ok(result.error);
    assert.equal(result.fragment, null);
    assert.equal(result.root_unchanged, true);
    assert.equal(result.business_unchanged, true);
    assert.deepEqual(result.staging_leftovers, []);
    assert.equal(result.calls.filter((argv) => argv.includes("reload")).length, "probe_failure" in option ? 2 : 0);
  });
}

test("mirror publisher: external root edit is kept and never reloaded", () => {
  const result = run({ external_root: true });
  assert.ok(result.error);
  assert.equal(result.root_unchanged, false);
  assert.equal(result.business_unchanged, true);
  assert.equal(result.fragment, null);
  assert.ok(result.calls.every((argv) => !argv.includes("reload")));
});

test("mirror publisher: rejects a replaced entry symlink without reading or rewriting its target", () => {
  const result = run({ entry_symlink: true });
  assert.ok(result.error);
  assert.equal(result.entry_is_symlink, true);
  assert.equal(result.root_unchanged, true);
  assert.equal(result.business_unchanged, true);
});

for (const manifest_mode of ["noncanonical", "duplicate", "extra", "entry-extra", "bool-schema", "large"]) {
  test(`mirror publisher: rejects runtime-incompatible manifest ${manifest_mode} before Docker`, () => {
    const result = run({ manifest_mode });
    assert.ok(result.error);
    assert.deepEqual(result.calls, []);
    assert.equal(result.public_exists, false);
  });
}
for (const wrapper_mode of ["comment", "base", "sha", "allowed", "payload", "expanded-payload", "extra-shell"]) {
  test(`mirror publisher: rejects unpinned or modified wrapper ${wrapper_mode} before Docker`, () => {
    const result = run({ wrapper_mode });
    assert.ok(result.error);
    assert.deepEqual(result.calls, []);
    assert.equal(result.public_exists, false);
  });
}
test("mirror publisher: accepts equivalent payload gzip bytes produced with different metadata", () => {
  assert.equal(run({ wrapper_mode: "gzip-variant" }).error, null);
});
for (const repeat_fault of ["route", "root", "duplicate", "unknown", "directory", "symlink", "hardlink", "changed"]) {
  test(`mirror publisher: rejects changed route or immutable inventory on repeat ${repeat_fault}`, () => {
    const result = run({ repeat_fault });
    assert.ok(result.error);
    assert.equal(result.calls.filter((argv) => argv.includes("reload")).length, 1);
    assert.equal(result.root_unchanged, true);
    assert.equal(result.business_unchanged, true);
  });
}
for (const conflict_path of ["/relay*", "/*", "/relay-downloads/private", "/relay-downloads"]) {
  test(`mirror publisher: rejects overlapping reserved path ${conflict_path}`, () => {
    const result = run({ route_conflict: true, conflict_path });
    assert.ok(result.error);
    assert.ok(result.calls.every((argv) => !argv.includes("reload")));
  });
}
for (const replace_public of ["symlink", "directory"]) {
  test(`mirror publisher: external public ${replace_public} receives no release writes`, () => {
    const result = run({ replace_public });
    assert.ok(result.error);
    assert.equal(result.foreign_releases, false);
    assert.equal(result.unmanaged_value, "preserve-user-data");
    assert.ok(result.calls.every((argv) => !argv.includes("reload")));
  });
}
for (const signal_name of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) {
  for (const signal_stage of ["fragment", "validate", "reload", "probe", "entry", "committed"]) {
    test(`mirror publisher: real ${signal_name} at ${signal_stage} preserves transaction state`, () => {
      const result = run({ signal_name, signal_stage });
      if (signal_stage === "committed") {
        assert.equal(result.error, null);
        assert.equal(result.state_value?.status, "complete");
        assert.equal(result.entry_exists, true);
        assert.ok(result.fragment);
      } else {
        assert.ok(result.error);
        assert.equal(result.status, 128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1, SIGQUIT: 3 }[signal_name] ?? 0));
        assert.equal(result.fragment, null);
        assert.equal(result.entry_exists, false);
        assert.equal(result.state_value?.status, "preparing");
      }
      assert.deepEqual(result.staging_leftovers, []);
      assert.equal(result.root_unchanged, true);
      assert.equal(result.business_unchanged, true);
    });
  }
}
for (const options of [{ validate_failure: true }, { reload_failure: true }, { probe_failure: true }, { signal_stage: "entry" }]) {
  test(`mirror publisher: initial failure can safely retry ${JSON.stringify(options)}`, () => {
    const result = run({ ...options, retry: true });
    assert.ok(result.error);
    assert.equal(result.retry_error, null);
    assert.equal(result.state_value?.status, "complete");
    assert.equal(result.entry_exists, true);
  });
}
test("mirror publisher: latest HTTPS failure removes the uncommitted entry and route", () => {
  const result = run({ latest_failure: true });
  assert.ok(result.error);
  assert.equal(result.entry_exists, false);
  assert.equal(result.fragment, null);
  assert.equal(result.state_value?.status, "preparing");
});
test("mirror publisher: external latest entry is kept without replacement", () => {
  const result = run({ external_entry: true });
  assert.ok(result.error);
  assert.equal(result.entry_value, "external-user-entry");
});
test("mirror publisher: external state record is kept without replacement", () => {
  const result = run({ external_state: true });
  assert.ok(result.error);
  assert.deepEqual(result.state_value, { external: "preserve-user-data" });
});

test("mirror publisher: preparing journal cannot adopt a foreign directory on retry", () => {
  const result = run({ replace_public: "directory", retry: true });
  assert.ok(result.error);
  assert.ok(result.retry_error);
  assert.equal(result.state_value?.status, "preparing");
  assert.equal(result.state_value?.public_identity, null);
  assert.equal(result.state_value?.releases_identity, null);
  assert.equal(result.unmanaged_value, "preserve-user-data");
  assert.equal(result.fragment, null);
  assert.equal(result.entry_exists, false);
  assert.ok(result.calls.every((argv) => !argv.includes("reload")));
});
for (const signal_stage of ["preparing", "public-created", "releases-created"]) {
  test(`mirror publisher: journaled directory creation remains retryable after real SIGTERM ${signal_stage}`, () => {
    const result = run({ signal_stage, retry: true });
    assert.ok(result.error);
    assert.equal(result.status, 143);
    assert.equal(result.retry_error, null);
    assert.equal(result.state_value?.status, "complete");
    assert.ok(Array.isArray(result.state_value?.public_identity));
    assert.ok(Array.isArray(result.state_value?.releases_identity));
    assert.equal(result.entry_exists, true);
  });
}
for (const repeat_fault of ["public-replaced", "releases-replaced", "identity-missing"]) {
  test(`mirror publisher: persisted journal rejects changed directory ownership ${repeat_fault}`, () => {
    const result = run({ repeat_fault });
    assert.ok(result.error);
    assert.equal(result.state_unchanged, true);
    assert.equal(result.calls.filter((argv) => argv.includes("reload")).length, 1);
    if (repeat_fault !== "identity-missing") {
      assert.equal(result.unmanaged_value, "preserve-user-data");
      const identity = repeat_fault === "public-replaced" ? "public_identity" : "releases_identity";
      assert.ok(Array.isArray(result.state_value?.[identity]));
    }
  });
}
