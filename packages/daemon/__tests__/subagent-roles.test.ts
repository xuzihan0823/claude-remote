import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  canonicalRoleCwd, observeRoles, parseCliVersion, parseRoleOverrides, projectRoles, rebuildRoleModels,
  scanSubagentRoles, SubagentRoleError, globalModelOverridesRoles,
} from "../src/subagent-roles.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cr-subagent-roles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = join(root, "home");
  const cwd = join(root, "project");
  const userAgents = join(user, ".claude", "agents");
  const projectAgents = join(cwd, ".claude", "agents");
  await Promise.all([mkdir(projectAgents, { recursive: true }), mkdir(userAgents, { recursive: true })]);
  return { root, user, cwd, userAgents, projectAgents };
}

function role(name: string, extra = "", prompt = "Private role instructions."): string {
  return `---\nname: ${name}\ndescription: A concise description\n${extra}---\n${prompt}\n`;
}

test("static catalog parses YAML and rebuilds the original role definition, changing only its model", async (t) => {
  const { cwd, user, userAgents, projectAgents } = await fixture(t);
  const reviewer = [
    "---", "name: reviewer", "description: >-", "  Checks changes", "  before review.",
    "model: inherit", "effort: xhigh", 'tools: "Read, Bash(echo a,b)"', 'disallowedTools: [Write, "mcp__secret__*"]',
    "skills:", '  - "local:review"', "  - another-skill", "permissionMode: dontAsk", "maxTurns: 5", "background: false",
    "---", "", "  Private role instructions.  ", "Keep the second line.", "",
  ].join("\r\n");
  const file = join(projectAgents, "any-file-name.md");
  await writeFile(file, reviewer);
  await writeFile(join(userAgents, "gem.md"), role("gem"));
  await writeFile(join(userAgents, "wildcard.md"), role("wildcard", 'tools: "*"\n'));
  await writeFile(join(userAgents, "ignore.txt"), role("ignored-file"));
  const scan = await scanSubagentRoles(cwd, user);
  const catalog = projectRoles(scan, undefined, false);
  const uiRole = catalog.find(({ name }) => name === "reviewer");
  assert.ok(uiRole?.revision);
  assert.match(uiRole.roleId, /^[a-f0-9]{32}$/);
  assert.match(uiRole.revision, /^[a-f0-9]{64}$/);
  assert.equal(scan.roles.find(({ name }) => name === "reviewer")?.definition, undefined);
  assert.deepEqual(uiRole, {
    roleId: uiRole.roleId, name: "reviewer", description: "Checks changes before review.", source: "project",
    revision: uiRole.revision, status: "disk-only", toolsSummary: "restricted", editable: true, declaredModel: "inherit",
  });
  assert.equal(catalog.find(({ name }) => name === "gem")?.source, "user");
  assert.equal(catalog.find(({ name }) => name === "gem")?.toolsSummary, "inherit");
  assert.equal(catalog.find(({ name }) => name === "wildcard")?.toolsSummary, "all");
  assert.ok(!catalog.some(({ name }) => name === "ignored-file"));

  const request = parseRoleOverrides({ [uiRole.roleId]: { model: "sonnet", revision: uiRole.revision } });
  const fresh = await scanSubagentRoles(cwd, user, new Set([uiRole.roleId]));
  assert.deepEqual(rebuildRoleModels(request, fresh, undefined, false), {
    reviewer: {
      description: "Checks changes before review.", prompt: "Private role instructions.  \r\nKeep the second line.",
      tools: ["Read", "Bash(echo a,b)"], disallowedTools: ["Write", "mcp__secret__*"],
      skills: ["local:review", "another-skill"], effort: "xhigh", permissionMode: "dontAsk", maxTurns: 5,
      background: false, model: "sonnet",
    },
  });
  assert.equal(await readFile(file, "utf8"), reviewer);
});

test("unsafe frontmatter, invalid field types and empty prompts are catalogued as read-only without exporting data", async (t) => {
  const { cwd, user, projectAgents } = await fixture(t);
  const unsafe = [
    ["hooks", "hooks: {SessionStart: [{command: NEVER_SHOW_HOOK}]}"],
    ["isolation", "isolation: worktree"],
    ["memory", "memory: user"],
    ["mcp", "mcpServers: [{example: {command: NEVER_SHOW_MCP, env: {TOKEN: NEVER_SHOW_ENV}}}]"],
    ["omit", "omitClaudeMd: true"],
    ["color", "color: purple"],
    ["unknown", "customSecretField: NEVER_SHOW_UNKNOWN"],
    ["invalid", "tools: {Read: true}"],
  ];
  await Promise.all(unsafe.map(([name, field]) => writeFile(join(projectAgents, name + ".md"), role(name ?? "", field + "\n"))));
  await writeFile(join(projectAgents, "empty.md"), role("empty", "", " \t "));
  await writeFile(join(projectAgents, "redacted.md"),
    "---\nname: redacted\ndescription: \"Use /private/custom/secret SECRET_VAR=hidden \\u001b " + "x".repeat(300) +
    "\"\nmodel: C:/hidden/profile\n---\nPrivate role instructions.\n");
  const catalog = projectRoles(await scanSubagentRoles(cwd, user), undefined, false);
  for (const [name] of unsafe) {
    const item = catalog.find((entry) => entry.name === name);
    assert.ok(item && !item.editable);
    assert.equal(item.readOnlyReason, name === "invalid" ? "invalid_frontmatter" : "unsupported_frontmatter");
  }
  assert.equal(catalog.find(({ name }) => name === "empty")?.readOnlyReason, "empty_prompt");
  const redacted = catalog.find(({ name }) => name === "redacted");
  assert.equal(redacted?.description?.length, 256);
  assert.match(redacted?.description ?? "", /^Use \[path\] \[redacted\]/);
  assert.equal(redacted?.declaredModel, undefined);
  assert.doesNotMatch(JSON.stringify(catalog), /NEVER_SHOW|Private role instructions|hidden|custom\/secret|secretField/);
});

test("static scanner refuses file/directory links, hard links, traversal, nested definitions and files above the size limit", async (t) => {
  const { root, cwd, user, userAgents, projectAgents } = await fixture(t);
  const target = join(root, "outside.md");
  await writeFile(target, role("outside"));
  await Promise.all([
    symlink(target, join(projectAgents, "linked.md")),
    link(target, join(userAgents, "hard.md")),
    writeFile(join(projectAgents, "oversized.md"), role("oversized") + "x".repeat(128 * 1024)),
    writeFile(join(projectAgents, "safe.md"), role("safe")),
    mkdir(join(projectAgents, "nested")),
  ]);
  await writeFile(join(projectAgents, "nested", "nested.md"), role("hidden"));
  const scan = await scanSubagentRoles(cwd, user);
  assert.equal(scan.complete, false);
  assert.deepEqual(scan.roles.map(({ name }) => name), ["safe"]);
  assert.equal(projectRoles(scan, undefined, false).find(({ name }) => name === "safe")?.readOnlyReason, "incomplete_disk_scan");

  const linkedCwd = join(root, "linked-project");
  await symlink(cwd, linkedCwd);
  assert.equal(await canonicalRoleCwd(linkedCwd), undefined);
  assert.equal(await canonicalRoleCwd(cwd + "/../project"), undefined);
  assert.equal(await canonicalRoleCwd("relative/project"), undefined);
  assert.equal(await canonicalRoleCwd(cwd + "\0"), undefined);
  const linkedClaude = join(root, "linked-claude");
  await mkdir(linkedClaude);
  await symlink(join(cwd, ".claude"), join(linkedClaude, ".claude"));
  assert.deepEqual((await scanSubagentRoles(linkedClaude, user)).roles, []);
  const linkedAgents = join(root, "linked-agents");
  await mkdir(join(linkedAgents, ".claude"), { recursive: true });
  await symlink(projectAgents, join(linkedAgents, ".claude", "agents"));
  assert.deepEqual((await scanSubagentRoles(linkedAgents, user)).roles, []);
});

test("ancestor project definitions can block an override without leaving the allowed static roots", async (t) => {
  const { root, cwd, user, userAgents } = await fixture(t);
  const ancestor = join(root, ".claude", "agents");
  await mkdir(ancestor, { recursive: true });
  await writeFile(join(ancestor, "outside.md"), role("outside"));
  await writeFile(join(userAgents, "local.md"), role("local"));
  const blocked = await scanSubagentRoles(cwd, user);
  assert.deepEqual(blocked.roles.map(({ name }) => name), ["local"]);
  assert.equal(projectRoles(blocked, undefined, false).find(({ name }) => name === "local")?.readOnlyReason, "incomplete_disk_scan");
  await mkdir(join(cwd, ".git"));
  const available = await scanSubagentRoles(cwd, user);
  assert.equal(projectRoles(available, undefined, false).find(({ name }) => name === "local")?.editable, true);
});

test("SDK fusion never makes reserved, unknown, duplicate or shadowed roles editable", async (t) => {
  const { cwd, user, userAgents, projectAgents } = await fixture(t);
  await writeFile(join(userAgents, "review.md"), role("review"));
  await writeFile(join(projectAgents, "lower.md"), role("REVIEW"));
  await writeFile(join(projectAgents, "first.md"), role("same-source"));
  await writeFile(join(projectAgents, "second.md"), role("same-source", "model: opus\n"));
  await writeFile(join(projectAgents, "explore.md"), role("Explore"));
  await writeFile(join(projectAgents, "valid.md"), role("valid", "model: sonnet\n"));
  await writeFile(join(projectAgents, "collision.md"), role("collision"));
  const observed = observeRoles([
    { name: "Explore", description: "A concise description" },
    { name: "valid", description: "A concise description", model: "sonnet" },
    { name: "collision", source: "plugin", description: "A concise description" },
    { name: "vendor:review", description: "From a plugin" },
    { name: "from-sdk", description: "Some unknown source" },
    { name: "/private/hidden", description: "Never display unsafe identifiers" },
  ], undefined);
  const catalog = projectRoles(await scanSubagentRoles(cwd, user), observed, false);
  const valid = catalog.find(({ name }) => name === "valid");
  assert.equal(valid?.status, "loaded");
  assert.equal(valid?.editable, true);
  assert.equal(catalog.filter(({ readOnlyReason }) => readOnlyReason === "duplicate_role").length, 4);
  assert.ok(catalog.some(({ name, source, status }) => name === "Explore" && source === "built-in" && status === "loaded"));
  assert.ok(catalog.some(({ name, source, status }) => name === "worker" && source === "built-in" && status === "unverified"));
  assert.ok(catalog.some(({ name, source }) => name === "vendor:review" && source === "plugin"));
  assert.ok(catalog.some(({ name, source }) => name === "from-sdk" && source === "unknown"));
  assert.ok(catalog.some(({ name, readOnlyReason }) => name === "collision" && readOnlyReason === "role_source_conflict"));
  assert.ok(!catalog.some(({ name }) => name.includes("/")));
  assert.equal(catalog.filter(({ editable }) => editable).length, 1);
});

test("override input rejects nonopaque keys, extra fields, malformed values, and more than 20 entries", () => {
  const key = "a".repeat(32);
  const revision = "b".repeat(64);
  assert.deepEqual(parseRoleOverrides(undefined), []);
  assert.deepEqual(parseRoleOverrides({}), []);
  assert.deepEqual(parseRoleOverrides({ [key]: { model: "haiku", revision } }), [{ roleId: key, model: "haiku", revision }]);
  for (const invalid of [
    null, [], { "../outside.md": "sonnet" }, { [key]: "" }, { [key]: " haiku" }, { [key]: { model: "haiku", revision: "v1" } },
    { [key]: { model: "haiku", prompt: "injected" } }, JSON.parse('{"__proto__":"haiku"}') as unknown,
    Object.fromEntries(Array.from({ length: 21 }, (_, index) => [index.toString(16).padStart(32, "0"), "haiku"])),
  ]) {
    assert.throws(() => parseRoleOverrides(invalid), (error) =>
      error instanceof SubagentRoleError && error.code === "invalid_subagent_role_models" && error.status === 400);
  }
});

test("version capability is conservative for bundled and unknown CLIs and changes at 2.1.257", () => {
  assert.equal(parseCliVersion("2.1.212 (Claude Code)"), "2.1.212");
  assert.equal(parseCliVersion("2.1.257 /private/version-command"), undefined);
  assert.equal(globalModelOverridesRoles("2.1.212"), true);
  assert.equal(globalModelOverridesRoles("2.1.256"), true);
  assert.equal(globalModelOverridesRoles("2.1.257"), false);
  assert.equal(globalModelOverridesRoles("2.2.0"), false);
  assert.equal(globalModelOverridesRoles(undefined), true);
});
