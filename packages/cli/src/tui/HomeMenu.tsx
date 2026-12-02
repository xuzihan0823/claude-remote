import { Box, Text, useInput } from "ink";
import { useState, type ReactNode } from "react";

import { fit, formatUptime } from "../format.js";
import { snapshotRelayLine } from "../relay.js";
import type { DaemonSnapshot } from "./deps.js";
import { PixelLogo } from "./PixelLogo.js";
import { Hint, Rule, Selection, spinnerAt, useClock } from "./ui.js";
import { theme } from "./theme.js";

const menu = [
  { id: "chat", title: "进入聊天接管", description: "向任意会话发消息，实时查看回复与工具调用", short: "实时聊天、工具调用与审批" },
  { id: "settings", title: "配置设置", description: "配置 Tailscale、Relay 节点和 daemon" },
  { id: "pair", title: "手机配对", description: "查看二维码、地址和令牌" },
  { id: "doctor", title: "检测", description: "检查本机连接、Claude CLI 与 Relay" },
  { id: "restart", title: "重启", description: "原地重启本机 daemon" },
  { id: "quit", title: "退出", description: "关闭控制台" },
  { id: "actions", title: "更多操作", description: "待审批、启动或停止 daemon、使用帮助" },
] as const;
export type HomeAction = (typeof menu)[number]["id"];

export function HomeMenu({ snap, connected, pending, columns, rows, active, busy, popover, act }: {
  snap: DaemonSnapshot | undefined;
  connected: boolean;
  pending: number;
  columns: number;
  rows: number;
  active: boolean;
  busy: string | undefined;
  popover: ReactNode;
  act: (action: HomeAction) => void;
}): React.JSX.Element {
  const [selection, setSelection] = useState(0);
  const time = useClock(busy !== undefined, 80);
  const width = Math.max(1, columns - 4);
  const logoColumns = rows < 16 ? Math.min(columns, 51) : columns;
  const logoRows = logoColumns >= 88 ? 3 : logoColumns >= 52 ? 7 : 1;
  const compact = rows < logoRows + menu.length * 2 + 6 || popover !== undefined;
  const capacity = Math.max(1, rows - logoRows - 4);
  const start = Math.max(0, selection - capacity + 1);
  const online = snap?.reachable === true && !snap.unauthorized;
  const status = snap === undefined ? "连接中…" : snap.unauthorized ? "● token 不匹配" : online ? "● 运行中" : "○ 离线";
  const relay = snapshotRelayLine(snap, { configured: false, enabled: false, relays: [] }).split(/[（；]/, 1)[0];
  useInput((input, key) => {
    if (key.ctrl || key.meta || key.super) return;
    if (busy === undefined) {
      if (key.upArrow) setSelection((i) => (i + menu.length - 1) % menu.length);
      else if (key.downArrow) setSelection((i) => (i + 1) % menu.length);
      else if (key.return && key.eventType !== "repeat") act(menu[selection]!.id);
      else if (/^[1-9]$/.test(input) && Number(input) <= menu.length) setSelection(Number(input) - 1);
      else if (input === "/" || (key.tab && key.shift)) act("actions");
    }
  }, { isActive: active });
  return (
    <Box flexDirection="column" paddingX={columns >= 24 ? 2 : 1}>
      <PixelLogo columns={logoColumns} width={width} />
      <Box flexDirection="column" marginTop={compact ? 0 : 1}>
        <Text wrap="truncate-end">
          <Text color={online ? theme.online : snap?.unauthorized ? theme.error : theme.muted}>daemon {status}</Text>
          {snap?.uptimeMs === undefined ? "" : `  ${formatUptime(snap.uptimeMs)}`}
          {online && !connected ? " · 实时通道断开" : ""}
          {busy === undefined ? "" : <Text color={theme.accent}>  {spinnerAt(time)} {busy}…</Text>}
        </Text>
        <Hint>claude {snap?.claudeCliVersion ?? "—"} · Relay {relay}</Hint>
      </Box>
      <Rule width={width} />
      {popover ?? <>
        <Box flexDirection="column" width={Math.min(width, 77)}>
          {menu.slice(start, start + capacity).map((item, i) => {
            const number = start + i + 1;
            const focused = selection === number - 1;
            return (
              <Selection key={item.id} active={focused}>
                <Text color={focused ? theme.highlight : theme.text} bold={focused} wrap="truncate-end">{number}  {item.title}
                  {item.id === "actions" && pending > 0 && <Text color={theme.warning}> · {pending} 个待审批</Text>}
                  {compact && width >= 55 && <Text color={theme.muted}>  {item.description}</Text>}
                </Text>
                {!compact && <Hint>{fit(width < 48 && "short" in item ? item.short : item.description, width - 4, false)}</Hint>}
              </Selection>
            );
          })}
        </Box>
        <Hint>{width < 42 ? "↑↓ 或数字选择 · Enter 打开" : "↑↓ 选择 · 数字定位 · Enter 打开"}</Hint>
      </>}
    </Box>
  );
}
