import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readStaticExtensions } from "../src/static-extensions.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cr-static-extensions-"));
  const cwd = join(root, "workspace");
  const configDir = join(root, "user-config");
  const globalConfigPath = join(root, "global.json");
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([
    mkdir(join(cwd, ".claude"), { recursive: true }),
    mkdir(join(configDir, "plugins"), { recursive: true }),
  ]);
  return { root, cwd, configDir, globalConfigPath };
}

const json = (path: string, value: unknown) => writeFile(path, JSON.stringify(value));

test("static extensions project only safe identifiers and settings, with Claude Code scope precedence", async (t) => {
  const f = await fixture(t);
  const secretPath = join(f.root, "private-executable");
  const stdio = { command: secretPath, args: ["--api-key", "argument-secret"], env: { TOKEN: "env-secret" } };
  const http = {
    type: "http", url: "https://example.com/private?token=url-secret",
    headers: { Authorization: "Bearer header-secret" },
    oauth: { clientSecret: "oauth-secret" }, headersHelper: "fixture-secret-command",
  };
  const global = {
    mcpServers: {
      user: http, shared: stdio, override: http,
      "https://example.com/invalid-name": http, [secretPath]: stdio,
      "invalid-type": false, missing: {}, "invalid\nname": http,
    },
    oauthAccount: { emailAddress: "fixture@example.com" },
    projects: {
      [f.cwd]: {
        mcpServers: { local: stdio, override: stdio }, disabledMcpServers: ["user"],
        disabledMcpjsonServers: ["project-state-off"],
      },
      [join(f.root, "another-project")]: { mcpServers: { outside: http } },
    },
  };
  await Promise.all([
    json(f.globalConfigPath, global),
    json(join(f.cwd, ".mcp.json"), { mcpServers: {
      shared: http, override: http, "project-settings-off": http, "project-state-off": http,
      "project-user-off": http, "local-settings-off": http, team: { ...http, type: "sse" },
    } }),
    json(join(f.configDir, "settings.json"), {
      enabledPlugins: { "format@demo": true, "user-disabled@demo": false, "bad@demo": "false" },
      disabledMcpjsonServers: ["project-user-off"],
      env: { SECRET: "settings-secret" },
    }),
    json(join(f.cwd, ".claude", "settings.json"), {
      enabledPlugins: { "format@demo": true, "requested@demo": true },
      disabledMcpjsonServers: ["project-settings-off"],
    }),
    json(join(f.cwd, ".claude", "settings.local.json"), {
      enabledPlugins: { "format@demo": false, [secretPath]: true },
      disabledMcpjsonServers: ["local-settings-off", "override"],
    }),
    json(join(f.configDir, "plugins", "installed_plugins.json"), {
      version: 2, plugins: {
        "format@demo": [{ scope: "user", installPath: secretPath, version: "secret-version" }],
        "team@demo": [{ scope: "project", projectPath: f.cwd, installPath: secretPath }],
        "multiple@demo": [{ scope: "user" }, { scope: "local", projectPath: f.cwd }],
        "other@demo": [{ scope: "project", projectPath: join(f.root, "another-project") }],
        "invalid@demo": [false, { scope: "project" }, { scope: "unrecognized" }],
        [secretPath]: [{ scope: "user" }],
      },
    }),
  ]);

  const summary = await readStaticExtensions(f.cwd, f);
  assert.deepEqual(summary, {
    status: "static",
    mcp: [
      { name: "local", source: "local", status: "configured" },
      { name: "local-settings-off", source: "project", status: "disabled" },
      { name: "override", source: "local", status: "configured" },
      { name: "project-settings-off", source: "project", status: "disabled" },
      { name: "project-state-off", source: "project", status: "disabled" },
      { name: "project-user-off", source: "project", status: "disabled" },
      { name: "shared", source: "project", status: "configured" },
      { name: "team", source: "project", status: "configured" },
      { name: "user", source: "user", status: "disabled" },
    ],
    plugins: [
      { name: "format@demo", source: "local", installed: true, enabled: false },
      { name: "multiple@demo", source: "local", installed: true },
      { name: "requested@demo", source: "project", installed: false, enabled: true },
      { name: "team@demo", source: "project", installed: true },
      { name: "user-disabled@demo", source: "user", installed: false, enabled: false },
    ],
  });
  assert.doesNotMatch(JSON.stringify(summary), /secret|https?:|command|env|headers|oauth|private-executable|installPath/i);
  assert.equal(await readFile(f.globalConfigPath, "utf8"), JSON.stringify(global));
});

test("static extensions skip malformed, oversized and symlinked inputs independently", async (t) => {
  const f = await fixture(t);
  const projectSettings = join(f.cwd, ".claude", "settings.json");
  const outside = join(f.root, "other.json");
  await Promise.all([
    writeFile(f.globalConfigPath, '{"mcpServers":'),
    writeFile(projectSettings, "{}"),
    json(outside, { mcpServers: { leaked: { command: "fixture" } }, enabledPlugins: { leaked: true } }),
    writeFile(join(f.configDir, "settings.json"), '\uFEFF{"enabledPlugins":{"visible@demo":true}}'),
    json(join(f.configDir, "plugins", "installed_plugins.json"), {
      version: 1, plugins: { "legacy@demo": { installPath: outside }, invalid: null },
    }),
  ]);
  await Promise.all([
    truncate(projectSettings, 16 * 1024 * 1024 + 1),
    symlink(outside, join(f.cwd, ".mcp.json")),
    symlink(outside, join(f.cwd, ".claude", "settings.local.json")),
  ]);
  assert.deepEqual(await readStaticExtensions(f.cwd, f), {
    status: "static",
    mcp: [],
    plugins: [
      { name: "legacy@demo", source: "user", installed: true },
      { name: "visible@demo", source: "user", installed: false, enabled: true },
    ],
  });
  assert.deepEqual(await readStaticExtensions(join(f.root, "missing-workspace"), {
    configDir: join(f.root, "missing-config"), globalConfigPath: join(f.root, "missing-global.json"),
  }), { status: "static", mcp: [], plugins: [] });
});

test("the configured Claude directory relocates settings, plugins and the global MCP file", async (t) => {
  const f = await fixture(t);
  await json(join(f.configDir, ".claude.json"), { mcpServers: { relocated: { command: "fixture" } } });
  assert.deepEqual(await readStaticExtensions(f.cwd, { configDir: f.configDir }), {
    status: "static", mcp: [{ name: "relocated", source: "user", status: "configured" }], plugins: [],
  });
});
