import { Box, Text, useInput } from "ink";
import { useState, type ReactNode } from "react";

import { fit, formatUptime } from "../format.js";
import { snapshotRelayLine } from "../relay.js";
import type { DaemonSnapshot } from "./deps.js";
import { PixelLogo } from "./PixelLogo.js";
import { Hint, Rule, Selection, spinnerAt, useClock } from "./ui.js";
import { theme } from "./theme.js";

const menu = [
  { id: "chat", key: "1", title: "进入聊天接管", description: "向任意会话发消息，实时查看回复与工具调用", short: "实时聊天、工具调用与审批" },
  { id: "settings", key: "2", title: "配置设置", description: "管理 daemon 和 Relay 节点" },
  { id: "pair", key: "p", title: "手机配对", description: "查看二维码、地址和令牌，或接入 Tailscale" },
  { id: "doctor", key: "3", title: "检测", description: "检查本机连接、Claude CLI 与 Relay" },
  { id: "restart", key: "4", title: "重启", description: "原地重启本机 daemon" },
  { id: "quit", key: "5", title: "退出", description: "关闭控制台" },
] as const;
export type HomeAction = (typeof menu)[number]["id"];

export function HomeMenu({ snap, connected, pending, columns, rows, active, busy, popover, act, shortcuts }: {
  snap: DaemonSnapshot | undefined;
  connected: boolean;
  pending: number;
  columns: number;
  rows: number;
  active: boolean;
  busy: string | undefined;
  popover: ReactNode;
  act: (action: HomeAction) => void;
  shortcuts: (input: string) => void;
}): React.JSX.Element {
  const [selection, setSelection] = useState(0);
  const time = useClock(busy !== undefined, 80);
  const width = Math.max(1, columns - 4);
  const compact = rows < 25 || popover !== undefined;
  const online = snap?.reachable === true && !snap.unauthorized;
  const status = snap === undefined ? "连接中…" : snap.unauthorized ? "● token 不匹配" : online ? "● 运行中" : "○ 离线";
  const relay = snapshotRelayLine(snap, { configured: false, enabled: false, relays: [] }).split(/[（；]/, 1)[0];
  useInput((input, key) => {
    if (key.ctrl || key.meta || key.super) return;
    if (busy === undefined) {
      if (key.upArrow || input === "k") setSelection((i) => (i + menu.length - 1) % menu.length);
      else if (key.downArrow || input === "j") setSelection((i) => (i + 1) % menu.length);
      else if (key.return) act(menu[selection]!.id);
      else {
        const item = menu.find((entry) => entry.key === input);
        if (item) act(item.id);
        else shortcuts(input);
      }
    }
  }, { isActive: active });
  return (
    <Box flexDirection="column" paddingX={columns >= 24 ? 2 : 1}>
      <PixelLogo columns={columns} width={width} />
      <Box flexDirection="column" marginTop={compact ? 0 : 1}>
        <Text wrap="truncate-end">
          <Text color={online ? theme.online : snap?.unauthorized ? theme.error : theme.muted}>daemon {status}</Text>
          {snap?.uptimeMs === undefined ? "" : `  ${formatUptime(snap.uptimeMs)}`}
          {online && !connected ? " · 实时通道断开" : ""}
          {busy === undefined ? "" : <Text color={theme.accent}>  {spinnerAt(time)} {busy}…</Text>}
        </Text>
        <Hint>claude {snap?.claudeCliVersion ?? "—"} · Relay {relay} {pending > 0 ? <Text color={theme.warning}> · {pending} 个待审批</Text> : ""}</Hint>
        {pending > 0 && <Text color={theme.warning} wrap="truncate-end">▎ {pending} 个待审批 · a 处理</Text>}
      </Box>
      <Rule width={width} />
      <Box flexDirection="column" width={Math.min(width, 77)}>
        {menu.map((item, i) => (
          <Selection key={item.id} active={selection === i}>
            <Text color={selection === i ? theme.highlight : theme.text} bold={selection === i} wrap="truncate-end">{item.key}  {item.title}
              {compact && width >= 55 ? <Text color={theme.muted}>  {item.description}</Text> : ""}
            </Text>
            {!compact && <Hint>{fit(width < 48 && "short" in item ? item.short : item.description, width - 4, false)}</Hint>}
          </Selection>
        ))}
      </Box>
      {popover ?? <Hint>{width < 48 ? "↑↓ / Enter" : "↑↓ 选择 · Enter 打开"} · / 命令 · a 审批{snap && !online ? " · s 启动" : ""}</Hint>}
    </Box>
  );
}
