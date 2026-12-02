import assert from "node:assert/strict";
import test from "node:test";

import { BUNDLED_CLAUDE_VERSION } from "@claude-remote/agent-bridge";

import { probeClaudeCliVersion } from "../src/cli-version.js";

test("未配置 CLAUDE_BIN 时直接报告 SDK 内置版本", () => {
  const results: string[] = [];
  probeClaudeCliVersion((version) => results.push(version), {
    configuredClaudeExecutable: () => undefined,
    execFile: () => assert.fail("不应启动 CLI"),
  });
  assert.deepEqual(results, [BUNDLED_CLAUDE_VERSION]);
});

test("配置了 CLAUDE_BIN 时探测指定程序并去掉版本首尾空白", () => {
  const executable = "/opt/bin/claude";
  const results: string[] = [];
  probeClaudeCliVersion((version) => results.push(version), {
    configuredClaudeExecutable: () => executable,
    execFile(file, args, options, callback) {
      assert.equal(file, executable);
      assert.deepEqual(args, ["--version"]);
      assert.deepEqual(options, { timeout: 10_000 });
      callback(null, "  2.1.330 (Claude Code)\n");
    },
  });
  assert.deepEqual(results, ["2.1.330 (Claude Code)"]);
});

for (const [scenario, error, stdout] of [
  ["命令报错", new Error("probe failed"), "2.1.330"],
  ["输出全为空白", null, " \t\n"],
] as const) {
  test(`配置了 CLAUDE_BIN 但${scenario}时不报告版本`, () => {
    probeClaudeCliVersion(() => assert.fail("不应报告版本"), {
      configuredClaudeExecutable: () => "/opt/bin/claude",
      execFile: (_file, _args, _options, callback) => callback(error, stdout),
    });
  });
}
