import { Box, Text, useInput } from "ink";
import type { ReactNode } from "react";

import { Hint, Rule } from "./ui.js";
import { theme } from "./theme.js";

export function HelpView({ width, active, close, commands, popover }: {
  width: number;
  active: boolean;
  close: () => void;
  commands: () => void;
  popover?: ReactNode;
}): React.JSX.Element {
  useInput((input, key) => {
    if (key.escape || input === "q") close();
    else if (input === "/") commands();
  }, { isActive: active });
  return (
    <Box flexDirection="column">
      <Text bold color={theme.highlight}>快捷键</Text>
      <Rule width={width} />
      <Text bold>首页</Text>
      <Hint>↑↓ / j k 选择 · Enter 打开 · 1–5 直达 · p 手机配对 · / 命令 · a 审批</Hint>
      <Text bold>聊天接管</Text>
      <Hint>↑↓ 选择 · Enter 打开或发送 · Tab 切换焦点 · f 筛选 · Esc 返回</Hint>
      <Hint>PgUp/PgDn 翻历史 · Ctrl+T 切换思考与工具详情</Hint>
      <Hint>Ctrl+C 中止当前轮次 · Ctrl+O 在本地接管空闲会话</Hint>
      <Hint>输入为空时按 / 打开命令 · a 或 Ctrl+A 查看审批</Hint>
      <Text bold>审批</Text>
      <Hint>y 允许一次 · n 拒绝 · 1–9 选择答案</Hint>
      <Text bold>命令行等价</Text>
      <Hint>cr ls / search / show / open · 列表、搜索、详情、接管</Hint>
      <Hint>cr pair / logs / status / relay · 配对、日志、状态、Relay</Hint>
      {popover ?? <Hint>Esc 返回 · / 命令</Hint>}
    </Box>
  );
}
