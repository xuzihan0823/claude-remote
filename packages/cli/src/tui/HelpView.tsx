import { Box, Text, useInput } from "ink";
import type { ReactNode } from "react";

import { ActionBar } from "./ActionBar.js";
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
    if (key.escape) close();
    else if (input === "/") commands();
  }, { isActive: active });
  return (
    <Box flexDirection="column">
      <Text bold color={theme.highlight}>控制台使用帮助</Text>
      <Rule width={width} />
      <Text bold>首页</Text>
      <Hint>↑↓ 或数字定位，Enter 打开所选项目。</Hint>
      <Hint>3 手机配对 · 4 检测 · 7 更多操作</Hint>
      <Text bold>聊天接管</Text>
      <Hint>Enter 打开会话或发送消息，PgUp/PgDn 翻历史。</Hint>
      <Hint>Tab 选择筛选、工具详情、本地接管等会话操作。</Hint>
      <Text bold>审批</Text>
      <Hint>选中待审批请求，再选择「拒绝」或「允许一次」。</Hint>
      {popover ?? <ActionBar width={width} active={active} actions={[{ label: "返回", run: close }, { label: "更多操作", run: commands }]} />}
    </Box>
  );
}
