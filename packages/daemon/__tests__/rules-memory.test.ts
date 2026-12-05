import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { Server } from "node:http";
import type { ListenOptions } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { InteractionManager, InteractionStore } from "@claude-remote/interactions";
import { resolveAdminSocketPath } from "../src/config.js";
import { ApprovalBridge } from "../src/run/approval.js";
import { TurnRunner } from "../src/run/runner.js";
import { DaemonServer } from "../src/server.js";
import { ActivityTracker } from "../src/watch/activity.js";
import { SessionWatcher } from "../src/watch/watcher.js";
import { memoryHttp } from "./fixtures/memory-http.js";

const TOKEN = "rules-memory-fixture";
const API = "/api/rules-memory";
const MISSING_ID = "0".repeat(32);
const LIMIT = 256 * 1024;

function setEnv(t: TestContext, key: string, value: string): void {
  const previous = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

async function put(path: string, content = "# Fixture\n"): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return path;
}

async function harness(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cr-rm-")));
  const cwd = join(root, "workspace");
  const home = join(root, "home");
  const configDir = join(root, "config");
  const projectsDir = join(root, "projects");
  const projectDir = join(projectsDir, "indexed-project");
  setEnv(t, process.platform === "win32" ? "USERPROFILE" : "HOME", home);
  setEnv(t, "CLAUDE_CONFIG_DIR", configDir);
  await mkdir(cwd);
  await mkdir(home);
  await put(join(projectDir, "session.jsonl"), JSON.stringify({ type: "user", cwd }) + "\n");

  const tracker = new ActivityTracker({ cooldownMs: 120000 });
  const watcher = new SessionWatcher({ projectsDir });
  const store = new InteractionStore(":memory:");
  const manager = new InteractionManager(store);
  const approvals = new ApprovalBridge({ manager, onEvent: () => {} });
  let sdkCalls = 0;
  const runner = new TurnRunner({
    permissions: approvals,
    gate: { isIdle: (id) => tracker.getStatus(id) === "idle", beginRun: (id) => tracker.beginRun(id), endRun: (id) => tracker.endRun(id) },
    queryFactory: () => {
      sdkCalls++;
      throw new Error("Rules and memory must not start the SDK");
    },
  });
  // These tests exercise the business listener. Stub the unrelated admin socket bind.
  const adminListen = t.mock.method(Server.prototype, "listen", function (
    this: Server, options: ListenOptions, ready: () => void,
  ) {
    assert.ok(options.path);
    if (process.platform !== "win32") writeFileSync(options.path, "", { flag: "wx" });
    queueMicrotask(ready);
    return this;
  });
  const wire = memoryHttp(t);
  const dataDir = join(root, ".data");
  const server = new DaemonServer({
    config: {
      token: TOKEN, daemonId: "aaaaaaaa-2222-4333-8444-555555555555", host: "127.0.0.1", port: 0,
      projectsDir, uploadsDir: join(root, "uploads"), dataDir,
      adminSocketPath: resolveAdminSocketPath(join(root, ".env")),
      cooldownMs: 120000, interactionsDbPath: ":memory:", permissionTimeoutMs: 5000, relays: [],
    },
    tracker, watcher, approvals, runner, version: "fixture", notifier: async () => {},
    claudeCliVersion: () => "unknown", isCliAlive: async () => false,
  });
  t.after(async () => {
    wire.close();
    await server.close();
    watcher.close();
    tracker.dispose();
    manager.close();
    store.close();
    await rm(root, { recursive: true, force: true });
    assert.equal(sdkCalls, 0);
  });
  try {
    await server.listen();
  } finally {
    wire.restoreListen();
    adminListen.mock.restore();
  }
  const get = (path: string) => wire.fetchJson(path, { token: TOKEN });
  const scope = (path = API, selected = cwd) => path + "?" + new URLSearchParams({ cwd: selected });
  return { root, cwd, home, configDir, projectsDir, projectDir, get, scope, unauthenticated: wire.fetchJson };
}

function idFor(category: string, path: string): string {
  return createHash("sha256").update(`${category}\0${path}`).digest("hex").slice(0, 32);
}

test("lists the three Markdown categories and reads by opaque id with path-free file metadata", async (t) => {
  const h = await harness(t);
  const body = "# Project memory\n保留原文 🐟\n";
  const memory = await put(join(h.projectDir, "memory", "MEMORY.md"), body);
  const expected = [
    ["user_rule", "CLAUDE.md", await put(join(h.configDir, "CLAUDE.md"))],
    ["user_rule", "a.MD", await put(join(h.configDir, "rules", "a.MD"))],
    ["user_rule", "z.md", await put(join(h.configDir, "rules", "one", "two", "z.md"))],
    ["project_rule", "CLAUDE.md", await put(join(h.cwd, "CLAUDE.md"))],
    ["project_rule", "CLAUDE.md", await put(join(h.cwd, ".claude", "CLAUDE.md"))],
    ["project_rule", "AGENTS.md", await put(join(h.cwd, "AGENTS.md"))],
    ["project_rule", "CLAUDE.local.MD", await put(join(h.cwd, "CLAUDE.local.MD"))],
    ["project_rule", "project.md", await put(join(h.cwd, ".claude", "rules", "project.md"))],
    ["project_memory", "MEMORY.md", memory],
    ["project_memory", "a.md", await put(join(h.projectDir, "memory", "a.md"))],
  ] as const;
  const result = await h.get(h.scope());
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.json).sort(), ["cwd", "items"]);
  assert.equal(result.json.cwd, h.cwd);
  const items = result.json.items as Array<Record<string, unknown>>;
  assert.deepEqual(items.map(({ category, name }) => [category, name]), expected.map(([category, name]) => [category, name]));
  assert.deepEqual(items.map(({ id }) => id).sort(), expected.map(([category, , path]) => idFor(category, path)).sort());
  for (const item of items) {
    assert.deepEqual(Object.keys(item).sort(), ["category", "id", "mtimeMs", "name", "sizeBytes"]);
    assert.equal(typeof item.mtimeMs, "number");
  }
  for (const [, , path] of expected) assert.equal(JSON.stringify(result.json).includes(path), false);
  const id = idFor("project_memory", memory);
  const item = items.find((entry) => entry.id === id);
  assert.ok(item);
  const detail = await h.get(h.scope(`${API}/${id}`));
  assert.deepEqual(detail, { status: 200, json: { ...item, sizeBytes: Buffer.byteLength(body), content: body, truncated: false } });
  assert.equal(JSON.stringify(detail.json).includes(h.root), false);
  assert.deepEqual(await h.get(`${API}/${id}`), { status: 404, json: { error: "rule_not_found" } });
});

test("uses the encoded project fallback and safely truncates at a UTF-8 boundary", async (t) => {
  const h = await harness(t);
  const fallback = join(h.projectsDir, h.cwd.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
  const prefix = "x".repeat(LIMIT - 2);
  const content = `${prefix}🐟tail`;
  const large = await put(join(fallback, "MEMORY.md"), content);
  const exact = await put(join(fallback, "exact.md"), `${prefix}é`);
  const listing = await h.get(h.scope());
  assert.equal(listing.status, 200);
  const items = listing.json.items as Array<Record<string, unknown>>;
  assert.deepEqual(items.map((item) => item.name), ["MEMORY.md", "exact.md"]);
  const detail = await h.get(h.scope(`${API}/${idFor("project_memory", large)}`));
  assert.equal(detail.status, 200);
  assert.equal(detail.json.content === prefix, true);
  assert.equal(detail.json.truncated, true);
  assert.equal(detail.json.sizeBytes, Buffer.byteLength(content));
  const boundary = await h.get(h.scope(`${API}/${idFor("project_memory", exact)}`));
  assert.equal(boundary.status, 200);
  assert.equal(boundary.json.content === `${prefix}é`, true);
  assert.equal(boundary.json.truncated, false);
});

test("matches canonical cwd and ignores linked rule roots and encoded project directories", async (t) => {
  const h = await harness(t);
  const alternate = join(h.root, "linked-workspace");
  await symlink(h.cwd, alternate, "dir");
  await put(join(h.projectsDir, "alternate-project", "session.jsonl"), JSON.stringify({ type: "user", cwd: alternate }));
  const indexed = await put(join(h.projectDir, "memory", "mapped.md"));
  const outside = join(h.root, "outside");
  await put(join(outside, "memory", "outside.md"));
  await put(join(outside, "CLAUDE.md"));
  await put(join(h.cwd, "AGENTS.md"));
  await symlink(outside, h.configDir, "dir");
  await symlink(outside, join(h.cwd, ".claude"), "dir");
  await symlink(outside, join(h.projectsDir, alternate.replace(/[^a-zA-Z0-9]/g, "-")), "dir");

  const route = h.scope(API, alternate);
  const mapped = await h.get(route);
  assert.equal(mapped.status, 200);
  assert.deepEqual((mapped.json.items as Array<Record<string, unknown>>).map((item) => item.id), [idFor("project_memory", indexed)]);
  const direct = await h.get(h.scope());
  assert.equal(direct.status, 200);
  assert.deepEqual((direct.json.items as Array<Record<string, unknown>>).map((item) => item.name), ["AGENTS.md", "mapped.md"]);
  await rm(dirname(indexed), { recursive: true });
  const fallbackDir = join(h.projectsDir, h.cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const canonical = await put(join(fallbackDir, "memory", "canonical.md"));
  const fallback = await h.get(route);
  assert.equal(fallback.status, 200);
  assert.deepEqual((fallback.json.items as Array<Record<string, unknown>>).map((item) => item.id), [idFor("project_memory", canonical)]);

  await put(join(fallbackDir, "another.jsonl"), JSON.stringify({ type: "user", cwd: outside }));
  assert.deepEqual(await h.get(route), { status: 200, json: { cwd: alternate, items: [] } });
});

test("skips links, sensitive paths, non-Markdown and deep files, and caps each recursive scan", async (t) => {
  const h = await harness(t);
  const rules = join(h.configDir, "rules");
  const projectRules = join(h.cwd, ".claude", "rules");
  const memory = join(h.projectDir, "memory");
  const outside = await put(join(h.root, "outside", "secret.md"));
  const stale = await put(join(rules, "stale.md"));
  const staleId = idFor("user_rule", stale);
  assert.equal((await h.get(h.scope(`${API}/${staleId}`))).status, 200);
  await rm(stale);
  await symlink(outside, stale, "file");
  await symlink(dirname(outside), join(rules, "linked-dir"), "dir");
  await symlink(outside, join(h.cwd, "AGENTS.md"), "file");
  await link(outside, join(rules, "hard.md"));
  await mkdir(join(rules, "directory.md"));
  for (const name of [".env.md", ".git/hidden.md", "settings.json/hidden.md", ".credentials.json/hidden.md",
    ".mcp.json/hidden.md", ".claude.json/hidden.md", "settings.local.json/hidden.md", "installed_plugins.json/hidden.md",
    "not-md.txt", "a/b/c/deep.md"]) await put(join(rules, name));
  const checked = await h.get(h.scope());
  assert.deepEqual(checked, { status: 200, json: { cwd: h.cwd, items: [] } });
  assert.deepEqual(await h.get(h.scope(`${API}/${staleId}`)), { status: 404, json: { error: "rule_not_found" } });
  await put(join(h.cwd, "CLAUDE.md"));
  await put(join(h.configDir, "CLAUDE.md"));
  for (const directory of [rules, projectRules, memory]) {
    for (let n = 104; n >= 0; n--) await put(join(directory, `entry-${String(n).padStart(3, "0")}.md`));
  }
  const capped = await h.get(h.scope());
  assert.equal(capped.status, 200);
  const items = capped.json.items as Array<Record<string, unknown>>;
  for (const [category, count] of [["user_rule", 101], ["project_rule", 101], ["project_memory", 100]]) {
    const entries = items.filter((item) => item.category === category);
    assert.equal(entries.length, count);
    assert.equal(entries.at(-1)?.name, "entry-099.md");
  }
});

test("rules-memory applies Bearer auth, the cwd whitelist, and opaque ID validation", async (t) => {
  const h = await harness(t);
  await put(join(h.configDir, "CLAUDE.md"));
  await put(join(h.home, "AGENTS.md"));
  for (const route of [API, `${API}/${MISSING_ID}`]) {
    assert.deepEqual(await h.unauthenticated(h.scope(route)), { status: 401, json: { error: "unauthorized" } });
    for (const invalid of ["", "relative", "\0"]) {
      assert.deepEqual(await h.get(h.scope(route, invalid)), { status: 400, json: { error: "invalid_cwd" } });
    }
    assert.deepEqual(await h.get(h.scope(route, join(h.root, "unknown"))), { status: 400, json: { error: "unknown_cwd" } });
  }
  for (const id of ["", "%2e%2e%2foutside.md", "a%2Fb", "A".repeat(32), MISSING_ID + "%0A"]) {
    assert.deepEqual(await h.get(h.scope(`${API}/${id}`)), { status: 400, json: { error: "invalid_rule_id" } }, id);
  }
  assert.deepEqual(await h.get(h.scope(`${API}/${MISSING_ID}`)), { status: 404, json: { error: "rule_not_found" } });
  const fallback = await h.get(API);
  assert.equal(fallback.status, 200);
  assert.equal(fallback.json.cwd, h.home);
  assert.deepEqual(fallback, await h.get(h.scope(API, h.home)));
  assert.deepEqual((fallback.json.items as Array<Record<string, unknown>>).map((item) => item.name), ["CLAUDE.md", "AGENTS.md"]);
});
