import assert from "node:assert/strict";
import { appendFile, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { parseTranscriptLine, readBefore, readSubagentMessages, readSubagentSummary, readTail, readTranscriptCheckpoints, readTranscriptMedia, readTranscriptUsage, stripWrapperTags } from "../src/transcript/reader.js";

const fixturesDir = fileURLToPath(new URL("./fixtures/projects", import.meta.url));
const basicFile = join(fixturesDir, "-home-alice-projA", "11111111-aaaa-4aaa-8aaa-111111111111.jsonl");
const toolsFile = join(fixturesDir, "-home-alice-projA", "22222222-bbbb-4bbb-8bbb-222222222222.jsonl");
const forkFile = join(fixturesDir, "-home-bob-projB", "33333333-cccc-4ccc-8ccc-333333333333.jsonl");
const emptyFile = join(fixturesDir, "-home-bob-projB", "44444444-dddd-4ddd-8ddd-444444444444.jsonl");
const metaOnlyFile = join(fixturesDir, "-home-bob-projB", "55555555-eeee-4eee-8eee-555555555555.jsonl");

test("readTail returns the full main chain of a plain multi-turn session", async () => {
  const page = await readTail(basicFile, 100);
  assert.deepEqual(page.messages.map((m) => m.seq), [2, 3, 4, 5]);
  assert.deepEqual(page.messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(page.messages.every((m) => m.kind === "text"), true);
  assert.equal(page.messages[0]?.text, "帮我看看这个项目的结构，重点是入口文件");
  assert.equal(page.messages[0]?.parentUuid, null);
  assert.equal(page.messages[0]?.timestamp, "2026-07-18T08:00:01.000Z");
  assert.equal(page.firstSeq, 2);
  assert.equal(page.hasMore, false);
  assert.equal(page.totalLines, 5);
  assert.equal(page.badLines, 0);
});

test("readTail pagination window and readBefore join up without gaps", async () => {
  const tail = await readTail(basicFile, 2);
  assert.deepEqual(tail.messages.map((m) => m.seq), [4, 5]);
  assert.equal(tail.firstSeq, 4);
  assert.equal(tail.hasMore, true);

  const previous = await readBefore(basicFile, tail.firstSeq ?? 0, 2);
  assert.deepEqual(previous.messages.map((m) => m.seq), [2, 3]);
  assert.equal(previous.hasMore, false);

  const beforeStart = await readBefore(basicFile, 2, 10);
  assert.deepEqual(beforeStart.messages, []);
  assert.equal(beforeStart.firstSeq, null);
  assert.equal(beforeStart.hasMore, false);
});

test("assistant blocks split into thinking/text/tool_use with stable blockIndex", async () => {
  const page = await readTail(toolsFile, 100);
  const line2 = page.messages.filter((m) => m.seq === 2);
  assert.deepEqual(
    line2.map((m) => [m.blockIndex, m.kind]),
    [[0, "thinking"], [1, "text"], [2, "tool_use"], [3, "tool_use"]],
  );
  assert.equal(line2[0]?.text, "用户要看文件列表，用 ls 即可。");
  assert.equal(line2[2]?.toolName, "Bash");
  assert.deepEqual(line2[2]?.toolInput, { command: "ls" });
  assert.equal(line2[2]?.toolUseId, "tu-1");
  assert.equal(line2.every((m) => m.role === "assistant"), true);
});

test("user tool_result blocks keep role user and carry isError", async () => {
  const page = await readTail(toolsFile, 100);
  const line3 = page.messages.filter((m) => m.seq === 3);
  assert.deepEqual(line3.map((m) => [m.blockIndex, m.kind, m.role]), [
    [0, "tool_result", "user"],
    [1, "tool_result", "user"],
  ]);
  assert.equal(line3[0]?.text, "file1.ts\nfile2.ts");
  assert.equal(line3[0]?.isError, false);
  assert.equal(line3[0]?.toolUseId, "tu-1");
  assert.equal(line3[1]?.text, "读取失败：文件不存在");
  assert.equal(line3[1]?.isError, true);
});

test("main chain excludes abandoned fork branch and sidechain lines", async () => {
  const page = await readTail(forkFile, 100);
  assert.deepEqual(page.messages.map((m) => m.seq), [2, 3, 6, 10, 11]);
  const allText = page.messages.map((m) => m.text ?? "").join("|");
  assert.equal(allText.includes("旧分支"), false);
  assert.equal(allText.includes("子代理"), false);
  assert.equal(page.totalLines, 12);
  assert.equal(page.badLines, 1);
});

test("subagent pages share RenderMessage parsing and preserve disconnected dispatch rows", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cr-subagent-reader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "agent-fixture.jsonl");
  const rows = [
    { type: "user", uuid: "dispatch", parentUuid: "external-parent", message: { content: "Investigate fixture" } },
    { type: "assistant", uuid: "step", parentUuid: "dispatch", timestamp: "2026-11-01T00:00:01Z",
      message: { id: "api-step", model: "claude-haiku-fixture", usage: { input_tokens: 12 }, content: [
        { type: "thinking", thinking: "Check input" },
        { type: "text", text: "Checking fixture." },
        { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "fixture.txt" } },
      ] } },
    { type: "user", uuid: "result", parentUuid: "step",
      message: { content: [{ type: "tool_result", tool_use_id: "read-1", content: [{ type: "text", text: "Missing" }], is_error: true }] } },
    { type: "assistant", uuid: "other-root", parentUuid: null, message: { content: "Finished" } },
  ];
  const rowNumbers = [1, 3, 4, 5];
  const lines = rows.map((row) => JSON.stringify({ ...row, isSidechain: true }));
  await writeFile(file, [lines[0], "{incomplete", ...lines.slice(1)].join("\r\n"));
  const expected = rows.flatMap((row, index) => parseTranscriptLine(JSON.stringify(row), rowNumbers[index]!));
  for (const line of lines) assert.deepEqual(parseTranscriptLine(line, 1), []);
  assert.deepEqual((await readTail(file, 100)).messages, []);

  const handle = await open(file, "r");
  try {
    assert.deepEqual(await readSubagentSummary(handle), {
      firstPrompt: "Investigate fixture", messageCount: 6, toolUseCount: 1, model: "claude-haiku-fixture",
    });
    assert.deepEqual(await readSubagentMessages(handle, undefined, 100), {
      messages: expected, total: 6, hasMore: false, model: "claude-haiku-fixture",
    });
    assert.deepEqual(await readSubagentMessages(handle, undefined, 2), {
      messages: expected.slice(4), total: 6, hasMore: true, model: "claude-haiku-fixture",
    });
    assert.deepEqual(await readSubagentMessages(handle, 4, 2), {
      messages: expected.slice(0, 4), total: 6, hasMore: false, model: "claude-haiku-fixture",
    });
    assert.deepEqual(await readSubagentMessages(handle, 1, 2), {
      messages: [], total: 6, hasMore: false, model: "claude-haiku-fixture",
    });
  } finally {
    await handle.close();
  }
});

test("unknown line type with message structure renders as kind meta with rawType", async () => {
  const page = await readTail(forkFile, 100);
  const meta = page.messages.find((m) => m.seq === 10);
  assert.equal(meta?.kind, "meta");
  assert.equal(meta?.rawType, "future-widget");
  assert.equal(meta?.role, "assistant");
  assert.equal(meta?.text, "来自未来版本的未知行");
});

test("paging across a chain that passes through skipped lines stays consistent", async () => {
  const tail = await readTail(forkFile, 3);
  assert.deepEqual(tail.messages.map((m) => m.seq), [6, 10, 11]);
  assert.equal(tail.firstSeq, 6);
  assert.equal(tail.hasMore, true);

  const previous = await readBefore(forkFile, tail.firstSeq ?? 0, 100);
  assert.deepEqual(previous.messages.map((m) => m.seq), [2, 3]);
  assert.equal(previous.hasMore, false);
});

test("empty and metadata-only files yield empty pages without errors", async () => {
  const empty = await readTail(emptyFile, 50);
  assert.deepEqual(empty, { messages: [], firstSeq: null, hasMore: false, totalLines: 0, badLines: 0 });

  const metaOnly = await readTail(metaOnlyFile, 50);
  assert.deepEqual(metaOnly.messages, []);
  assert.equal(metaOnly.firstSeq, null);
  assert.equal(metaOnly.hasMore, false);
  assert.equal(metaOnly.totalLines, 2);
});

test("parseTranscriptLine tolerates hostile input", () => {
  assert.deepEqual(parseTranscriptLine("{not json", 1), []);
  assert.deepEqual(parseTranscriptLine("123", 2), []);
  assert.deepEqual(parseTranscriptLine(JSON.stringify({ type: "user" }), 3), []);
  // 未知 type 但没有 uuid：无法参与链，跳过
  assert.deepEqual(
    parseTranscriptLine(JSON.stringify({ type: "odd", message: { role: "user", content: "x" } }), 4),
    [],
  );
  // 剥掉包裹标签后为空的 user 行不产出
  const caveat = {
    type: "user",
    uuid: "u-c",
    parentUuid: null,
    message: { role: "user", content: "<local-command-caveat>内部提示</local-command-caveat>" },
  };
  assert.deepEqual(parseTranscriptLine(JSON.stringify(caveat), 5), []);
  // isMeta / sidechain 行不产出
  assert.deepEqual(
    parseTranscriptLine(JSON.stringify({ ...caveat, message: { role: "user", content: "正文" }, isMeta: true }), 6),
    [],
  );
  assert.deepEqual(
    parseTranscriptLine(JSON.stringify({ ...caveat, message: { role: "user", content: "正文" }, isSidechain: true }), 7),
    [],
  );
});

test("stripWrapperTags removes known CLI wrapper tags but keeps user text", () => {
  const mixed = "<command-name>/clear</command-name>\n<command-message>clear</command-message>";
  assert.equal(stripWrapperTags(mixed).trim(), "");
  const withText = "<system-reminder>背景</system-reminder>请帮我修这个 bug";
  assert.equal(stripWrapperTags(withText).trim(), "请帮我修这个 bug");
  assert.equal(stripWrapperTags("普通 <b>加粗</b> 文本").trim(), "普通 <b>加粗</b> 文本");
});

test("task-notification 不产生用户消息，混排时保留真正的用户文本", () => {
  const notification = "<task-notification>\n<task-id>task-1</task-id>\n<summary>Task stopped</summary>\n</task-notification>";
  const line = (content: unknown) => JSON.stringify({ type: "user", uuid: "notification", message: { role: "user", content } });
  assert.deepEqual(parseTranscriptLine(line(notification), 1), []);
  assert.deepEqual(parseTranscriptLine(line([{ type: "text", text: notification }]), 2), []);
  const mixed = `之前\n${notification}\n之后`;
  assert.equal(stripWrapperTags(mixed), "之前\n\n之后");
  assert.deepEqual(parseTranscriptLine(line(mixed), 3).map((message) => message.text), ["之前\n\n之后"]);
  assert.deepEqual(parseTranscriptLine(line([
    { type: "text", text: notification }, { type: "text", text: "实际提问" },
  ]), 4).map((message) => [message.blockIndex, message.text]), [[1, "实际提问"]]);
});

test("assistant upstream message id survives parsing with original block indexes", () => {
  const messages = parseTranscriptLine(JSON.stringify({
    type: "assistant", uuid: "row-id", parentUuid: "user-id",
    message: { id: "msg_upstream", content: [
      { type: "thinking", thinking: "thinking" },
      { type: "text", text: "好的" },
      { type: "text", text: "好的" },
    ] },
  }), 2);
  assert.deepEqual(messages.map((m) => [m.apiMessageId, m.blockIndex]), [
    ["msg_upstream", 0], ["msg_upstream", 1], ["msg_upstream", 2],
  ]);
  assert.equal(messages[0]?.uuid, "row-id");
});

test("P1 native and legacy command results survive history pagination without leaking reminders", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cr-p1-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "fixture.jsonl");
  const assistant = { role: "assistant", id: "api-1", content: [{ type: "text", text: "reply" }],
    usage: { input_tokens: 12, output_tokens: 1, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 } };
  const lines = [
    { type: "user", uuid: "u", parentUuid: null, message: { role: "user", content: "hello" } },
    { type: "assistant", uuid: "a1", parentUuid: "u", message: assistant },
    { type: "assistant", uuid: "a2", parentUuid: "a1", message: assistant },
    { type: "assistant", uuid: "side", parentUuid: "a2", isSidechain: true, message: { ...assistant, id: "api-side" } },
    { type: "user", uuid: "old", parentUuid: "a2", message: { role: "user", content: [
      { type: "text", text: "<task-notification><local-command-stdout>hidden</local-command-stdout></task-notification>real user" },
      { type: "text", text: "<local-command-stdout>one\ntwo<system-reminder>hidden</system-reminder></local-command-stdout>\n<local-command-stderr>notice</local-command-stderr>" },
    ] } },
    { type: "system", subtype: "local_command", uuid: "native", parentUuid: "old", isMeta: true,
      content: "<local-command-stdout>native output</local-command-stdout>" },
    { type: "system", subtype: "compact_boundary", uuid: "boundary", parentUuid: "native",
      compactMetadata: { trigger: "manual", preTokens: 400, postTokens: 100, durationMs: 30 } },
    { type: "cost-state", sessionId: "fixture", totalCostUSD: 0.2, modelUsage: { sonnet: { inputTokens: 12 } } },
    { type: "cost-state", sessionId: "fixture", totalCostUSD: 0.3, modelUsage: { sonnet: { inputTokens: 24 } } },
    { type: "cost-state", sessionId: "different", totalCostUSD: 9 },
  ];
  await writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");

  const tail = await readTail(file, 2);
  assert.deepEqual(tail.messages.map(({ kind }) => kind), ["command_output", "compact_boundary"]);
  assert.equal(tail.messages[0]?.text, "native output");
  assert.deepEqual(tail.messages[1]?.compactMetadata, { trigger: "manual", pre_tokens: 400, post_tokens: 100, duration_ms: 30 });
  const previous = await readBefore(file, tail.firstSeq!, 10);
  assert.equal(previous.messages.find(({ uuid }) => uuid === "a2")?.usage?.input_tokens, 12);
  assert.deepEqual(previous.messages.filter(({ uuid }) => uuid === "old").map(({ role, text, output }) => ({ role, text, output })), [
    { role: "user", text: "real user", output: undefined },
    { role: "assistant", text: "one\ntwo\nnotice", output: [{ stream: "stdout", text: "one\ntwo" }, { stream: "stderr", text: "notice" }] },
  ]);
  await appendFile(file, JSON.stringify({ type: "user", uuid: "after", parentUuid: "native",
    message: { role: "user", content: "after compact" } }) + "\n");
  assert.deepEqual((await readTail(file, 2)).messages.map(({ kind }) => kind), ["compact_boundary", "text"]);
  assert.deepEqual(await readTranscriptUsage(file, "fixture"), {
    mainAgent: { source: "transcript", apiResponses: 1,
      usage: { input_tokens: 12, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 } },
    sdkSession: { source: "sdk_estimate", scope: "session", total_cost_usd: 0.3, modelUsage: { sonnet: { inputTokens: 24 } } },
  });
});

test("checkpoint snapshots and their deltas only join to main-chain user prompts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "transcript-checkpoints-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "session.jsonl");
  const sessionId = "11111111-aaaa-4aaa-8aaa-111111111111";
  const [first, tool, discarded, sidechain, current, mismatched, meta] = Array.from({ length: 7 }, (_, i) =>
    `22222222-bbbb-4bbb-8bbb-22222222222${i}`) as [string, string, string, string, string, string, string];
  const prompt = (uuid: string, parentUuid: string | null, content: unknown, extra = {}) =>
    ({ type: "user", uuid, parentUuid, sessionId, message: { role: "user", content }, ...extra });
  const snapshotTime = "2026-11-25T00:00:00.000Z";
  const snapshot = (messageId: string, paths = {}, extra = {}) => ({
    type: "file-history-snapshot", messageId, ...extra,
    snapshot: { messageId, trackedFileBackups: paths, timestamp: snapshotTime },
  });
  const backup = { backupFileName: "opaque@v1", version: 1, backupTime: snapshotTime };
  const newFile = { ...backup, backupFileName: null };
  const delta = (snapshotMessageId: string, trackingPath: string, value = backup) => ({
    type: "file-history-delta", messageId: tool, snapshotMessageId, trackingPath, backup: value,
  });
  const messageTime = "2026-11-25T00:00:01.000Z";
  const rows = [
    snapshot(first, { "original.txt": backup }),
    prompt(first, null, "<system-reminder>ignore</system-reminder>  Change\nfiles ", { timestamp: messageTime }),
    snapshot(first, { "updated.txt": backup, "bad.txt": { backupFileName: 0 } }, { isSnapshotUpdate: true }),
    delta(first, "created.txt"),
    { ...delta(first, "created.txt"), backup: newFile },
    delta(first, "\0bad.txt"),
    snapshot(tool), prompt(tool, first, [{ type: "tool_result", tool_use_id: "toolu_1" }]),
    snapshot(discarded), prompt(discarded, tool, "old branch"),
    snapshot(sidechain), prompt(sidechain, tool, "child", { isSidechain: true }),
    snapshot(meta), prompt(meta, tool, "synthetic", { isMeta: true }),
    { ...snapshot(mismatched), messageId: first },
    snapshot(current), prompt(current, meta, [{ type: "text", text: "🙂".repeat(121) }]),
  ];
  await writeFile(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n{bad\n`);
  assert.deepEqual(await readTranscriptCheckpoints(file, sessionId), [
    { userMessageId: current, timestamp: snapshotTime, preview: `${"🙂".repeat(120)}…`, trackedFiles: [] },
    { userMessageId: first, timestamp: messageTime, preview: "Change files", trackedFiles: ["created.txt", "updated.txt"] },
  ]);
  assert.deepEqual(await readTranscriptCheckpoints(file, "different-session"), []);
});

function mediaLine(content: unknown[], extra = {}) {
  return JSON.stringify({ type: "user", uuid: "test", message: { content }, ...extra });
}

test("historical tool media keeps original indexes, text and physical byte lookup", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cr-history-media-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "session.jsonl");
  const image = { type: "image", source: { type: "base64", data: "AQI=", media_type: "image/png" } };
  const doc = { type: "document", title: "note", source: { type: "content", content: [
    { type: "text", text: " hé" }, { type: "text", text: "\n文 " },
  ] } };
  const blocks = [{ type: "tool_result", content: [{ type: "text", text: " x\n" }, null, image,
    { type: "text", text: " y " }, doc] }, image, { type: "future", data: "secret" }];
  const target = mediaLine(blocks);
  const messages = parseTranscriptLine(target, 5);
  assert.equal(messages[0]?.text, " x\n y ");
  assert.deepEqual(messages[0]?.media?.map((m) => [m.partIndex, m.category, m.status]),
    [[1, "unsupported", "unsupported"], [2, "image", "available"], [4, "document", "available"]]);
  assert.deepEqual(messages.map((m) => [m.kind, m.blockIndex]), [["tool_result", 0], ["media", 1], ["media", 2]]);
  assert.deepEqual(messages[1]?.media, [{ category: "image", sourceType: "base64", mediaType: "image/png", byteLength: 2, status: "available" }]);
  assert.doesNotMatch(JSON.stringify(messages), /AQI=|secret|hé/);
  await writeFile(file, ["!".repeat(700_000), mediaLine(blocks, { isMeta: true }), mediaLine(blocks, { isSidechain: true }), "", target].join("\n"));
  for (const seq of [1, 2, 3, 4, 6]) assert.deepEqual(await readTranscriptMedia(file, seq, 1), { status: "missing" });
  assert.deepEqual(await readTranscriptMedia(file, 5, 0, 4), { status: "available", mediaType: "text/plain", bytes: Buffer.from(" hé\n文 ") });
  assert.deepEqual(await readTranscriptMedia(file, 5, 1), { status: "available", mediaType: "image/png", bytes: Buffer.from([1, 2]) });
  assert.deepEqual(await readTranscriptMedia(file, 5, 0, 1), { status: "unsupported" });
  assert.deepEqual(await readTranscriptMedia(file, 5, 1, 0), { status: "missing" });
});

test("historical descriptors validate base64, source format, URL and size", () => {
  const descriptor = (type: string, source: unknown) => parseTranscriptLine(mediaLine([{ type, source }]), 1)[0]?.media?.[0];
  const image = (data: string, media_type = "image/jpeg") => descriptor("image", { type: "base64", media_type, data });
  for (const data of ["A", "AAA?", "AZ==", "AAD=", "=AAA", "----", "AA\n="]) assert.equal(image(data)?.status, "unsupported");
  assert.equal(image("")?.status, "missing");
  assert.equal(image("AAAA", "image/svg+xml")?.status, "unsupported");
  assert.equal(image("AAAA", "application/pdf")?.status, "unsupported");
  const large = image("AAAA".repeat(Math.ceil((25 * 1024 ** 2 + 1) / 3)));
  assert.equal(large?.status, "too_large");
  assert.ok((large?.byteLength ?? 0) > 25 * 1024 ** 2);
  assert.equal(descriptor("document", { type: "content", content: [{ type: "image" }] })?.status, "unsupported");
  assert.equal(descriptor("document", { type: "text", media_type: "text/markdown", data: "文" })?.byteLength, 3);
  assert.equal(descriptor("image", { type: "future" })?.sourceType, undefined);
  const url = "https://example.com/attachment";
  assert.deepEqual(descriptor("image", { type: "url", url }), { category: "image", sourceType: "url", status: "missing", url });
  for (const unsafe of ["javascript:alert(1)", "https://user:pass@example.com/", url + "x".repeat(5000)]) {
    assert.equal(descriptor("document", { type: "url", url: unsafe })?.url, undefined);
  }
});

function syntheticNoResponseRow(uuid: string, parentUuid: string | null, overrides: Record<string, unknown> = {}) {
  return {
    type: "assistant",
    uuid,
    parentUuid,
    isSidechain: false,
    isApiErrorMessage: false,
    message: {
      id: "synthetic-id",
      type: "message",
      role: "assistant",
      model: "<synthetic>",
      stop_reason: "stop_sequence",
      stop_sequence: "",
      content: [{ type: "text", text: "No response requested." }],
    },
    ...overrides,
  };
}

test("synthetic 'No response requested.' placeholder is hidden without hiding API errors or real replies", () => {
  const placeholder = syntheticNoResponseRow("syn-1", "u-stop");
  assert.deepEqual(parseTranscriptLine(JSON.stringify(placeholder), 1), []);

  // Same text + <synthetic> but isApiErrorMessage: true (e.g. rate-limit fallback) must stay visible
  const rateLimit = syntheticNoResponseRow("syn-err", "u-stop", { isApiErrorMessage: true, error: "rate_limit" });
  assert.equal(parseTranscriptLine(JSON.stringify(rateLimit), 2)[0]?.text, "No response requested.");

  // Missing isApiErrorMessage or unexpected error field fails closed (stays visible)
  const missingFlag = { ...placeholder };
  delete (missingFlag as { isApiErrorMessage?: boolean }).isApiErrorMessage;
  assert.equal(parseTranscriptLine(JSON.stringify(missingFlag), 3)[0]?.text, "No response requested.");
  assert.equal(parseTranscriptLine(JSON.stringify(syntheticNoResponseRow("syn-e", "u-stop", { error: "unknown" })), 4)[0]?.text, "No response requested.");

  // Real model replying the exact same text must stay visible
  const realReply = syntheticNoResponseRow("real-1", "u-stop", {
    message: { ...placeholder.message, model: "claude-sonnet-4-6" },
  });
  assert.equal(parseTranscriptLine(JSON.stringify(realReply), 5)[0]?.text, "No response requested.");

  // Multi-block, different stop_reason, or local_command_source must stay visible
  const multiBlock = syntheticNoResponseRow("multi-1", "u-stop", {
    message: { ...placeholder.message, content: [{ type: "text", text: "No response requested." }, { type: "text", text: "extra" }] },
  });
  assert.equal(parseTranscriptLine(JSON.stringify(multiBlock), 6).length, 2);
  const diffStop = syntheticNoResponseRow("stop-1", "u-stop", {
    message: { ...placeholder.message, stop_reason: "end_turn" },
  });
  assert.equal(parseTranscriptLine(JSON.stringify(diffStop), 7)[0]?.text, "No response requested.");
  const localCmd = syntheticNoResponseRow("cmd-1", "u-stop", {
    local_command_source: "<local-command-stdout>ok</local-command-stdout>",
  });
  assert.equal(parseTranscriptLine(JSON.stringify(localCmd), 8)[0]?.kind, "command_output");
});

test("paging skips synthetic 'No response requested.' placeholders while keeping main-chain links", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cr-synthetic-paging-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "session.jsonl");
  const rows = [
    { type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "第一问" } },
    { type: "user", uuid: "u-stop", parentUuid: "u1", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
    syntheticNoResponseRow("syn-1", "u-stop"),
    { type: "user", uuid: "u2", parentUuid: "syn-1", message: { role: "user", content: "第二问" } },
    { type: "assistant", uuid: "a2", parentUuid: "u2", message: { role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "第二答" }] } },
    { type: "user", uuid: "u-stop-2", parentUuid: "a2", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
    syntheticNoResponseRow("syn-2", "u-stop-2"),
  ];
  await writeFile(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);

  // Trailing synthetic placeholder must neither return an empty page nor consume limit
  const tail1 = await readTail(file, 1);
  assert.deepEqual(tail1.messages.map((m) => m.seq), [6]);
  assert.equal(tail1.firstSeq, 6);
  assert.equal(tail1.hasMore, true);

  // Middle synthetic placeholder must neither appear nor consume limit, and chain must traverse through syn-1
  const mid = await readBefore(file, 6, 3);
  assert.deepEqual(mid.messages.map((m) => m.seq), [2, 4, 5]);
  assert.equal(mid.firstSeq, 2);
  assert.equal(mid.hasMore, true);

  const head = await readBefore(file, 2, 10);
  assert.deepEqual(head.messages.map((m) => m.seq), [1]);
  assert.equal(head.hasMore, false);

  // Full tail never includes synthetic text
  const all = await readTail(file, 100);
  assert.deepEqual(all.messages.map((m) => m.seq), [1, 2, 4, 5, 6]);
  assert.equal(all.messages.some((m) => m.text === "No response requested."), false);
});

test("subagent summary and messages ignore synthetic 'No response requested.' placeholder and preserve model", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "cr-subagent-synthetic-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "agent-syn.jsonl");
  const rows = [
    { type: "user", uuid: "d1", parentUuid: null, isSidechain: true, message: { role: "user", content: "task" } },
    { type: "assistant", uuid: "a1", parentUuid: "d1", isSidechain: true, message: { role: "assistant", model: "claude-haiku-fixture", content: [{ type: "text", text: "working" }] } },
    syntheticNoResponseRow("syn-sub", "a1", { isSidechain: true }),
  ];
  await writeFile(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  const handle = await open(file, "r");
  try {
    assert.deepEqual(await readSubagentSummary(handle), {
      firstPrompt: "task", messageCount: 2, toolUseCount: 0, model: "claude-haiku-fixture",
    });
    const page = await readSubagentMessages(handle, undefined, 10);
    assert.equal(page.total, 2);
    assert.equal(page.model, "claude-haiku-fixture");
    assert.deepEqual(page.messages.map((m) => m.text), ["task", "working"]);
  } finally {
    await handle.close();
  }
});
