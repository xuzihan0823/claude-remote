import { Box, Text, useInput } from "ink";
import type { ReactNode } from "react";

import { ActionBar } from "./ActionBar.js";
import { theme } from "./theme.js";
import { Hint, Rule } from "./ui.js";

export function HelpView({ width, active, close, commands, popover }: {
  width: number;
  active: boolean;
  close: () => void;
  commands: () => void;
  popover?: ReactNode;
}): React.JSX.Element {
  useInput((input, key) => {
    if (key.escape || input === "?") close();
    else if (input === "/") commands();
  }, { isActive: active });

  return (
    <Box flexDirection="column">
      <Text bold color={theme.highlight}>控制台快捷键说明</Text>
      <Rule width={width} />
      <Text bold>全局与首页</Text>
      <Hint>1-5 直接打开 · ↑↓ 选行 · / 命令 · ? 帮助 · q 退出</Hint>
      <Hint>1 会话 · 2 设置 · 3 手机配对 · 4 连接检测 · 5 待审批</Hint>
      <Hint>/restart 重启服务 · Ctrl+C 取消输入或退出 · Esc 返回</Hint>
      <Text bold>方向键与滚轮规范</Text>
      <Hint>侧栏 ↑↓ 切换页面 · → 进入 · ← 返回侧栏 · L 切换中英文</Hint>
      <Hint>触控板/鼠标滚轮只滚动聊天、检测、日志与配对说明正文，绝不误选菜单或按钮</Hint>
      <Text bold>会话与审批</Text>
      <Hint>Enter / → 进入对话 · f 筛选会话 · 空输入时 ↑↓ 或滚轮翻历史 · Tab 打开操作栏</Hint>
      <Hint>Ctrl+P 立即处理当前审批 · Ctrl+X 中止运行 · Ctrl+T 展开工具详情 · Ctrl+O 终端接管</Hint>
      <Hint>提问卡片支持 ↑↓ 或 1-9 直接选择 · 工具审批用 ←→ 选择「返回 / 拒绝 / 允许一次」</Hint>
      {popover ?? <ActionBar width={width} active={active} actions={[{ label: "返回", run: close }, { label: "更多操作", run: commands }]} />}
    </Box>
  );
}
