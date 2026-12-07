import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fixture, ptySkip, test } from "./fixtures/install-fixture.js";

test("安装器 PTY：父进程忽略 SIGINT 时，一次 Ctrl-C 仍运行取消 trap 并保持零变更", { skip: ptySkip }, (t) => {
  const f = fixture(t, { realTty: true });
  const result = f.pipe(["relay.example.com\n", "\u0003"], [], {
    TEST_BUSY_PORT: "443",
    TEST_PTY_IGNORE_SIGINT: "1",
  });
  assert.equal(result.timedOut, false, result.output);
  assert.equal(result.sent, 2, result.output);
  assert.equal(result.status, 130, result.output);
  assert.match(result.output, /HTTPS 端口选择/);
  assert.match(result.output, /安装已中断；修正当前阶段的问题后可重新执行/);
  assert.ok(!existsSync(f.installDir), result.output);
  assert.doesNotMatch(f.calls(), /^(systemctl|install|mkdir|mktemp|cp|chmod|mv|rm|od|python3)$/m);
  const dockerCalls = Array.from(f.calls().matchAll(/^docker\n(.+)$/gm), ([, args]) => args);
  for (const args of dockerCalls) {
    assert.match(args ?? "", /^(context inspect --format |ps --no-trunc --format )/);
  }
  assert.doesNotMatch(result.output, /PIPE_SCRIPT_FINISHED|a{64}|服务器端已就绪|Mac 尚需接入/);
});
