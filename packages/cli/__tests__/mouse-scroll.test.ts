import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

import { createMouseScrollStdin, extractMouseSequences, type ScrollEvent, type StdinLike } from "../src/tui/mouse-scroll.js";

class FakeStdin extends EventEmitter implements StdinLike {
  isTTY = true;
  rawModes: boolean[] = [];
  paused = 0;

  setRawMode(mode: boolean): this {
    this.rawModes.push(mode);
    return this;
  }

  pause(): this {
    this.paused += 1;
    return this;
  }
}

test("重新打开控制台时恢复上一次退出暂停的输入流", async (t) => {
  const source = new PassThrough();
  t.after(() => source.destroy());
  const first = createMouseScrollStdin(source);
  const firstChunks: string[] = [];
  first.stdin.on("data", (chunk: Buffer) => firstChunks.push(chunk.toString()));
  source.write("first");
  await setImmediate();
  assert.equal(firstChunks.join(""), "first");
  first.dispose();

  const second = createMouseScrollStdin(source);
  t.after(() => second.dispose());
  const secondChunks: string[] = [];
  second.stdin.on("data", (chunk: Buffer) => secondChunks.push(chunk.toString()));
  source.write("second");
  await setImmediate();
  assert.equal(secondChunks.join(""), "second");
});

test("extractMouseSequences：解析 SGR 上下滚轮并吞掉点击/水平滚轮", () => {
  const res = extractMouseSequences("a\x1b[<64;10;5M\x1b[<65;10;5M\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<66;10;5M\x1b[<67;10;5Mb");
  assert.equal(res.output, "ab");
  assert.equal(res.carry, "");
  assert.deepEqual(res.scrolls, [
    { direction: "up", lines: 3 },
    { direction: "down", lines: 3 },
  ]);
});

test("extractMouseSequences：支持 X10 鼠标序列并吞掉非滚轮点击", () => {
  const wheelUp = `\x1b[M${String.fromCharCode(64 + 32)}!!`;
  const wheelDown = `\x1b[M${String.fromCharCode(65 + 32)}!!`;
  const leftClick = `\x1b[M${String.fromCharCode(0 + 32)}!!`;
  const res = extractMouseSequences(`x${wheelUp}${leftClick}${wheelDown}y`);
  assert.equal(res.output, "xy");
  assert.equal(res.carry, "");
  assert.deepEqual(res.scrolls, [
    { direction: "up", lines: 3 },
    { direction: "down", lines: 3 },
  ]);
});

test("extractMouseSequences：拆包 SGR/X10 可跨块拼接，但裸 Esc 绝不延迟", () => {
  const bareEsc = extractMouseSequences("\x1b");
  assert.equal(bareEsc.output, "\x1b");
  assert.equal(bareEsc.carry, "");
  assert.deepEqual(bareEsc.scrolls, []);

  const part1 = extractMouseSequences("hi\x1b[<64;1");
  assert.equal(part1.output, "hi");
  assert.equal(part1.carry, "\x1b[<64;1");
  assert.deepEqual(part1.scrolls, []);

  const part2 = extractMouseSequences("2;3M!");
  const merged = extractMouseSequences("2;3M!", part1.carry);
  assert.equal(part2.output, "2;3M!");
  assert.equal(merged.output, "!");
  assert.equal(merged.carry, "");
  assert.deepEqual(merged.scrolls, [{ direction: "up", lines: 3 }]);

  const x10Part1 = extractMouseSequences("\x1b[Ma");
  assert.equal(x10Part1.output, "");
  assert.equal(x10Part1.carry, "\x1b[Ma");
  const x10Part2 = extractMouseSequences("!!z", x10Part1.carry);
  assert.equal(x10Part2.output, "z");
  assert.equal(x10Part2.carry, "");
  assert.deepEqual(x10Part2.scrolls, [{ direction: "down", lines: 3 }]);
});

test("extractMouseSequences：普通方向键原样透传", () => {
  const res = extractMouseSequences("\x1b[A\x1b[B\x1b[C\x1b[D");
  assert.equal(res.output, "\x1b[A\x1b[B\x1b[C\x1b[D");
  assert.deepEqual(res.scrolls, []);
});

test("createMouseScrollStdin：透传按键、单独派发滚轮并在 dispose 后彻底解绑", () => {
  const source = new FakeStdin();
  const { stdin, onScroll, dispose } = createMouseScrollStdin(source);
  const chunks: string[] = [];
  const scrolls: ScrollEvent[] = [];
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => chunks.push(chunk));
  const off = onScroll((event) => scrolls.push(event));

  source.emit("data", Buffer.from("\x1b[<64;5;5Mhello\x1b[<65;5;5M"));
  assert.equal(chunks.join(""), "hello");
  assert.deepEqual(scrolls, [
    { direction: "up", lines: 3 },
    { direction: "down", lines: 3 },
  ]);

  off();
  dispose();
  assert.equal(source.listenerCount("data"), 0);
  assert.equal(source.paused, 1);

  source.emit("data", Buffer.from("\x1b[<64;5;5Mworld"));
  assert.equal(chunks.join(""), "hello");
  assert.equal(scrolls.length, 2);
});
