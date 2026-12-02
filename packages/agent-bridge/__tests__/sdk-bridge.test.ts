import assert from "node:assert/strict";
import test from "node:test";

import type { QueryFactory } from "../src/sdk-bridge.js";
import { configuredClaudeExecutable, SessionToggleUnsupportedError, startSdkQuery, type StartQueryOptions } from "../src/sdk-bridge.js";

type QueryParams = Parameters<QueryFactory>[0];
type SdkQuery = ReturnType<QueryFactory>;

type SdkControls = Pick<SdkQuery, "stopTask" | "rewindFiles" | "reconnectMcpServer" | "reloadPlugins" | "toggleMcpServer" | "supportedAgents">;

function fakeQuery(controls: Partial<SdkControls> = {}): { factory: QueryFactory; params: () => QueryParams | undefined } {
  let captured: QueryParams | undefined;
  const factory = ((params: QueryParams): SdkQuery => {
    captured = params;
    const generator = (async function* () {})();
    const query = generator as unknown as Record<string, unknown>;
    Object.assign(query, controls);
    query.interrupt = async (): Promise<void> => undefined;
    query.close = (): void => undefined;
    return generator as unknown as SdkQuery;
  }) as unknown as QueryFactory;
  return { factory, params: () => captured };
}

function options(factory: QueryFactory, extra: Partial<StartQueryOptions> = {}) {
  const handle = startSdkQuery({
    cwd: "/tmp/project",
    prompt: "hello",
    canUseTool: async () => ({ behavior: "deny", message: "test" }),
    signal: new AbortController().signal,
    ...extra,
  }, factory);
  return handle;
}

test("SDK exposes supportedAgents and sends agent definitions only for ordinary turns", async () => {
  const agents = { reviewer: { description: "Reviews changes", prompt: "Review the changes.", model: "haiku" } };
  const supported = [{ name: "reviewer", description: "Reviews changes", model: "haiku" }];
  const fake = fakeQuery({ supportedAgents: async () => supported });
  const run = options(fake.factory, { agents });
  assert.deepEqual(await run.supportedAgents(), supported);
  assert.equal(fake.params()?.options?.agents, agents);
  run.close();

  const side = options(fake.factory, { agents, readOnlySideChat: true });
  assert.equal(fake.params()?.options?.agents, undefined);
  side.close();
  const ordinary = options(fake.factory);
  assert.equal(fake.params()?.options?.agents, undefined);
  ordinary.close();
});

test("resume turn passes model override and omits sessionId", () => {
  const fake = fakeQuery();
  const handle = options(fake.factory, { resume: "11111111-1111-4111-8111-111111111111", model: "fable" });
  const sdkOptions = fake.params()?.options as Record<string, unknown>;
  assert.equal(sdkOptions.resume, "11111111-1111-4111-8111-111111111111");
  assert.equal(sdkOptions.model, "fable");
  assert.equal(Object.hasOwn(sdkOptions, "sessionId"), false);
  assert.equal(sdkOptions.enableFileCheckpointing, true);
  assert.deepEqual(sdkOptions.extraArgs, { "replay-user-messages": null });
  handle.close();
});

test("new session passes explicit sessionId and model, without resume", () => {
  const fake = fakeQuery();
  const handle = options(fake.factory, { sessionId: "22222222-2222-4222-8222-222222222222", model: "claude-fable-5" });
  const sdkOptions = fake.params()?.options as Record<string, unknown>;
  assert.equal(sdkOptions.sessionId, "22222222-2222-4222-8222-222222222222");
  assert.equal(sdkOptions.model, "claude-fable-5");
  assert.equal(Object.hasOwn(sdkOptions, "resume"), false);
  handle.close();
});

test("omitted model remains omitted so SDK follows the Mac default", () => {
  const fake = fakeQuery();
  const handle = options(fake.factory, { resume: "33333333-3333-4333-8333-333333333333" });
  const sdkOptions = fake.params()?.options as Record<string, unknown>;
  assert.equal(Object.hasOwn(sdkOptions, "model"), false);
  handle.close();
});

test("SDK subagentModel is query-local and side chat inherits the existing environment", (t) => {
  const key = "CLAUDE_CODE_SUBAGENT_MODEL";
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  delete process.env[key];
  const fake = fakeQuery();
  const resume = "33333333-3333-4333-8333-333333333333";
  const first = options(fake.factory, { resume, subagentModel: "haiku", model: "opus" });
  const firstOptions = fake.params()?.options;
  assert.equal(firstOptions?.env?.[key], "haiku");
  assert.equal(firstOptions?.env?.CLAUDE_CODE_ENTRYPOINT, "claude-remote");
  assert.equal(firstOptions?.model, "opus");
  assert.equal(process.env[key], undefined);
  first.close();

  process.env[key] = "fable";
  const explicit = options(fake.factory, { resume, subagentModel: "sonnet" });
  assert.equal(fake.params()?.options?.env?.[key], "sonnet");
  assert.equal(process.env[key], "fable");
  const defaultTurn = options(fake.factory, { resume });
  assert.equal(fake.params()?.options?.env?.[key], "fable");
  const sideChat = options(fake.factory, { resume, subagentModel: "haiku", readOnlySideChat: true });
  assert.equal(fake.params()?.options?.env?.[key], "fable");
  assert.equal(firstOptions?.env?.[key], "haiku");
  for (const handle of [explicit, defaultTurn, sideChat]) handle.close();
});

test("only read-only side chats accept provider defaults and they cannot set host auth markers", (t) => {
  const original = process.env;
  process.env = { ANTHROPIC_MODEL: "process-model" };
  t.after(() => { process.env = original; });
  const sideChatEnv = { ANTHROPIC_MODEL: "settings-model", ANTHROPIC_API_KEY: "fixture-key", CLAUDE_CODE_HOST_AUTH_ENV_VAR: "ignored" };
  for (const readOnlySideChat of [false, true]) {
    const fake = fakeQuery();
    const handle = options(fake.factory, { readOnlySideChat, sideChatEnv });
    const env = fake.params()?.options?.env;
    assert.equal(env?.ANTHROPIC_MODEL, "process-model");
    assert.equal(env?.ANTHROPIC_API_KEY, readOnlySideChat ? "fixture-key" : undefined);
    assert.equal(env?.CLAUDE_CODE_HOST_AUTH_ENV_VAR, undefined);
    handle.close();
  }
});

test("permissionMode override is forwarded as the sdkOptions value", () => {
  const fake = fakeQuery();
  const handle = options(fake.factory, { resume: "77777777-7777-4777-8777-777777777777", permissionMode: "acceptEdits" });
  const sdkOptions = fake.params()?.options as Record<string, unknown>;
  assert.equal(sdkOptions.permissionMode, "acceptEdits");
  handle.close();
});

test("omitted permissionMode defaults to \"default\"", () => {
  const fake = fakeQuery();
  const handle = options(fake.factory, { resume: "88888888-8888-4888-8888-888888888888" });
  const sdkOptions = fake.params()?.options as Record<string, unknown>;
  assert.equal(sdkOptions.permissionMode, "default");
  handle.close();
});

test("resume and explicit sessionId are rejected as an invalid SDK option combination", () => {
  const fake = fakeQuery();
  assert.throws(() => options(fake.factory, {
    resume: "44444444-4444-4444-8444-444444444444",
    sessionId: "55555555-5555-4555-8555-555555555555",
  }), { name: "TypeError" });
  assert.equal(fake.params(), undefined);
});

test("env overrides CLAUDE_CODE_ENTRYPOINT to claude-remote while inheriting process.env", () => {
  const fake = fakeQuery();
  const handle = options(fake.factory, { resume: "66666666-6666-4666-8666-666666666666" });
  const sdkOptions = fake.params()?.options as Record<string, unknown>;
  const env = sdkOptions.env as Record<string, string>;
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, "claude-remote");
  // SDK options.env replaces the subprocess env entirely, so process.env must be
  // inherited explicitly. PATH is present on every realistic platform.
  assert.ok(typeof env.PATH === "string" && env.PATH.length > 0, "PATH should be inherited from process.env");
  handle.close();
});

test("env drops host-managed auth markers inherited from a Claude desktop session", () => {
  const keys = ["CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "CLAUDE_CODE_HOST_AUTH_ENV_VAR", "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH"];
  const previous = keys.map((k) => process.env[k]);
  try {
    for (const k of keys) process.env[k] = "1";
    const fake = fakeQuery();
    const handle = options(fake.factory, {});
    const env = (fake.params()?.options as Record<string, unknown>).env as Record<string, string>;
    for (const k of keys) assert.equal(Object.hasOwn(env, k), false, `${k} should be removed`);
    assert.ok(env.PATH, "other env must still be inherited");
    handle.close();
  } finally {
    keys.forEach((k, i) => {
      if (previous[i] === undefined) delete process.env[k];
      else process.env[k] = previous[i];
    });
  }
});

test("CLAUDE_BIN set injects pathToClaudeCodeExecutable; unset omits it", () => {
  const previous = process.env.CLAUDE_BIN;
  try {
    process.env.CLAUDE_BIN = "/opt/homebrew/bin/claude";
    const withBin = fakeQuery();
    const h1 = options(withBin.factory, {});
    const opts1 = withBin.params()?.options as Record<string, unknown>;
    assert.equal(opts1.pathToClaudeCodeExecutable, "/opt/homebrew/bin/claude");
    h1.close();

    delete process.env.CLAUDE_BIN;
    const withoutBin = fakeQuery();
    const h2 = options(withoutBin.factory, {});
    const opts2 = withoutBin.params()?.options as Record<string, unknown>;
    assert.equal(Object.hasOwn(opts2, "pathToClaudeCodeExecutable"), false);
    h2.close();
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = previous;
  }
});

test("effort override reaches SDK and default stays omitted", () => {
  for (const effort of [undefined, "low", "max"] as const) {
    const fake = fakeQuery();
    const handle = options(fake.factory, effort ? { effort } : {});
    assert.equal(fake.params()?.options?.effort, effort);
    assert.equal(Object.hasOwn(fake.params()?.options ?? {}, "effort"), effort !== undefined);
    handle.close();
  }
});

test("auto and explicit classifier env reach SDK without policy rewrites", () => {
  const keys = ["CLAUDE_CODE_AUTO_MODE_SERVER", "CLAUDE_CODE_AUTO_MODE_MODEL", "CLAUDE_BIN"];
  const previous = keys.map((key) => process.env[key]);
  try {
    process.env.CLAUDE_CODE_AUTO_MODE_SERVER = "0";
    process.env.CLAUDE_CODE_AUTO_MODE_MODEL = "example-classifier";
    process.env.CLAUDE_BIN = "  /opt/bin/claude  ";
    const fake = fakeQuery();
    const handle = options(fake.factory, { permissionMode: "auto" });
    assert.equal(fake.params()?.options?.permissionMode, "auto");
    assert.equal(fake.params()?.options?.env?.CLAUDE_CODE_AUTO_MODE_SERVER, "0");
    assert.equal(fake.params()?.options?.env?.CLAUDE_CODE_AUTO_MODE_MODEL, "example-classifier");
    assert.equal(fake.params()?.options?.pathToClaudeCodeExecutable, configuredClaudeExecutable());
    assert.equal(configuredClaudeExecutable(), "/opt/bin/claude");
    handle.close();
    process.env.CLAUDE_BIN = " ";
    assert.equal(configuredClaudeExecutable(), undefined);
  } finally {
    keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
  }
});

test("only an explicit bypassPermissions turn enables the SDK bypass option", () => {
  for (const mode of [undefined, "default", "auto", "acceptEdits", "plan", "bypassPermissions"] as const) {
    const fake = fakeQuery();
    const handle = options(fake.factory, mode === undefined ? {} : { permissionMode: mode });
    assert.equal(fake.params()?.options?.allowDangerouslySkipPermissions, mode === "bypassPermissions" ? true : undefined);
    handle.close();
  }
  const side = fakeQuery();
  startSdkQuery({
    cwd: "/tmp", signal: new AbortController().signal, canUseTool: async () => ({ behavior: "deny", message: "test" }),
    readOnlySideChat: true, permissionMode: "bypassPermissions",
  }, side.factory).close();
  assert.equal(side.params()?.options?.permissionMode, "dontAsk");
  assert.equal(side.params()?.options?.enableFileCheckpointing, false);
  assert.equal(side.params()?.options?.allowDangerouslySkipPermissions, undefined);
});

test("stopTask forwards task ID to the original live Query and rejects closed or unsupported control", async () => {
  const calls: string[] = [];
  const handle = options(fakeQuery({ stopTask: async (id) => { calls.push(id); } }).factory);
  await handle.stopTask("agent-1");
  handle.close();
  await assert.rejects(handle.stopTask("agent-1"), { code: "task_stop_unavailable" });
  assert.deepEqual(calls, ["agent-1"]);

  const legacy = options(fakeQuery().factory);
  await assert.rejects(legacy.stopTask("agent-1"), { code: "task_stop_unavailable" });
  legacy.close();

  const missing = options(fakeQuery({ stopTask: async (id) => { throw new Error(`No task found with ID: ${id}`); } }).factory);
  await assert.rejects(missing.stopTask("agent-1"), { code: "task_inactive" });
  missing.close();

  const unsupported = options(fakeQuery({ stopTask: async () => { throw new Error("Unsupported control request subtype: stop_task"); } }).factory);
  await assert.rejects(unsupported.stopTask("agent-1"), { code: "task_stop_unavailable" });
  unsupported.close();
});

test("file controls use a non-persisted resume, no prompt, and forward native rewind options", async () => {
  const calls: Array<Parameters<SdkQuery["rewindFiles"]>> = [];
  const fake = fakeQuery({
    rewindFiles: async (...args) => {
      calls.push(args);
      return { canRewind: true, filesChanged: ["notes.txt"], insertions: 2, deletions: 1 };
    },
  });
  const resume = "/tmp/project/session.jsonl";
  const checkpoint = "11111111-1111-4111-8111-111111111111";
  const handle = startSdkQuery({
    cwd: "/tmp/project", resume, rewindControl: true, signal: new AbortController().signal,
    canUseTool: async () => ({ behavior: "deny", message: "test" }),
  }, fake.factory);
  const launch = fake.params()?.options;
  assert.equal(launch?.resume, resume);
  assert.equal(launch?.enableFileCheckpointing, true);
  assert.equal(launch?.persistSession, false);
  assert.equal(launch?.permissionMode, "dontAsk");
  assert.equal(launch?.strictMcpConfig, true);
  assert.deepEqual(launch?.tools, []);
  assert.deepEqual(launch?.skills, []);
  assert.deepEqual(launch?.mcpServers, {});
  assert.deepEqual(launch?.settingSources, []);
  assert.deepEqual(launch?.settings, { disableAllHooks: true });
  const input = fake.params()?.prompt;
  assert.ok(input && typeof input !== "string");
  const first = input[Symbol.asyncIterator]().next();
  await assert.rejects(handle.steer("unexpected input"));
  assert.deepEqual(await handle.rewindFiles(checkpoint, { dryRun: true }), {
    canRewind: true, filesChanged: ["notes.txt"], insertions: 2, deletions: 1,
  });
  await handle.rewindFiles(checkpoint, { dryRun: false });
  assert.deepEqual(calls, [[checkpoint, { dryRun: true }], [checkpoint, { dryRun: false }]]);
  await handle.closeAndWait();
  assert.equal((await first).done, true);
});

test("SDK keeps string prompts and encodes image and PDF as ordered native content blocks", async () => {
  const uuid = "11111111-1111-4111-8111-111111111111";
  const attachments = [
    { mediaType: "image/png", data: "aW1hZ2U=" },
    { mediaType: "application/pdf", data: "cGRm", title: "notes.pdf" },
  ] as const;
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } };
  const document = { type: "document", title: "notes.pdf", source: { type: "base64", media_type: "application/pdf", data: "cGRm" } };
  for (const input of [
    { prompt: "legacy", attachments: [], expected: "legacy" },
    { prompt: "  compare  ", attachments, expected: [{ type: "text", text: "  compare  " }, image, document] },
    { prompt: " \n", attachments, expected: [image, document] },
  ]) {
    const fake = fakeQuery();
    const handle = startSdkQuery({
      cwd: "/tmp/project", prompt: input.prompt, attachments: input.attachments, clientMessageId: uuid,
      canUseTool: async () => ({ behavior: "deny", message: "test" }), signal: new AbortController().signal,
    }, fake.factory);
    try {
      const prompt = fake.params()?.prompt;
      assert.ok(prompt && typeof prompt !== "string");
      const iterator = prompt[Symbol.asyncIterator]();
      const first = await iterator.next();
      assert.deepEqual(first.value, {
        type: "user", uuid, message: { role: "user", content: input.expected }, parent_tool_use_id: null, origin: { kind: "human" },
      });
      await handle.steer("continue", uuid);
      assert.deepEqual((await iterator.next()).value.message.content, "continue");
    } finally {
      handle.close();
    }
  }
});

test("extension controls target the same SDK query and elicitation defaults to cancel", async () => {
  const calls: string[] = [];
  const snapshot = { plugins: [], commands: [], agents: [], mcpServers: [], error_count: 0 };
  const fake = fakeQuery({ reconnectMcpServer: async (name) => { calls.push(name); }, reloadPlugins: async () => snapshot });
  const handle = options(fake.factory);
  await handle.reconnectMcpServer("example");
  assert.deepEqual(calls, ["example"]);
  assert.equal(await handle.reloadPlugins(), snapshot);
  assert.deepEqual(await fake.params()?.options?.onElicitation?.({ serverName: "example", message: "input" },
    { signal: new AbortController().signal }), { action: "cancel" });
  handle.close();
});

test("session-only MCP toggle never invokes the persistent SDK control", async (t) => {
  const toggleMcpServer = t.mock.fn(async () => {});
  const fake = fakeQuery({ toggleMcpServer });
  const handle = options(fake.factory);
  t.after(() => handle.close());
  await assert.rejects(handle.toggleMcpServer("fixture", false), SessionToggleUnsupportedError);
  assert.equal(toggleMcpServer.mock.callCount(), 0);
});
