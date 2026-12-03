import { Box, Text, useInput } from "ink";
import { useState, type ReactNode } from "react";

import type { SessionStatus } from "../api.js";
import { fit, formatUptime } from "../format.js";
import { summarizeChannels } from "./channels.js";
import type { DaemonSnapshot } from "./deps.js";
import { PixelLogo } from "./PixelLogo.js";
import { theme } from "./theme.js";
import { Hint, Rule, Selection, noticeLine, spinnerAt, useClock } from "./ui.js";

const menu = [
  { id: "chat", title: "进入聊天接管", description: "查看会话、发消息与处理实时工具调用", short: "实时聊天、工具调用与审批" },
  { id: "settings", title: "配置设置", description: "配置 Tailscale、Relay 节点与 daemon 参数" },
  { id: "pair", title: "手机配对", description: "查看二维码、分类地址与一键复制令牌" },
  { id: "doctor", title: "连接检测", description: "检查本机服务、手机通道、Claude CLI 与 Relay" },
  { id: "approvals", title: "待审批", description: "处理待授权工具调用与提问请求" },
  { id: "restart", title: "重启 daemon", description: "原地重启本机后台服务" },
  { id: "quit", title: "退出", description: "关闭控制台" },
] as const;
export type HomeAction = (typeof menu)[number]["id"];

export function HomeMenu({
  snap,
  baseUrl,
  e2eeEnabled,
  connected,
  pending,
  statuses,
  columns,
  rows,
  active,
  busy,
  popover,
  commands,
  help,
  act,
}: {
  snap: DaemonSnapshot | undefined;
  baseUrl: string;
  e2eeEnabled: boolean | undefined;
  connected: boolean;
  pending: number;
  statuses: ReadonlyMap<string, SessionStatus>;
  columns: number;
  rows: number;
  active: boolean;
  busy: string | undefined;
  popover: ReactNode;
  commands: () => void;
  help: () => void;
  act: (action: HomeAction) => void;
}): React.JSX.Element {
  const [selection, setSelection] = useState(0);
  const time = useClock(busy !== undefined, 80);
  const width = Math.max(1, columns - 4);
  const logoColumns = rows < 16 ? Math.min(columns, 51) : columns;
  const logoRows = logoColumns >= 88 ? 3 : logoColumns >= 52 ? 7 : 1;
  const compact = rows < logoRows + menu.length * 2 + 9 || popover !== undefined;
  const capacity = Math.max(1, rows - logoRows - (compact ? 6 : 8) - (pending > 0 ? 1 : 0));
  const start = Math.max(0, Math.min(selection - capacity + 1, menu.length - capacity));

  const online = snap?.reachable === true && !snap.unauthorized;
  const status = snap === undefined ? "连接中…" : snap.unauthorized ? "● token 不匹配" : online ? "● 运行中" : "○ 离线";
  const hosting = snap?.launchd.loaded || snap?.hosting === "launchd"
    ? "launchd 开机自启"
    : snap?.hosting === "attached" ? "随 cr 运行" : "外部进程";
  const channels = summarizeChannels(snap);
  const totalSessions = snap?.totalSessions ?? snap?.sessions.length ?? 0;
  const runningSessions = snap?.sessions.filter((item) => (statuses.get(item.sessionId) ?? item.status) === "daemon-driving").length ?? 0;
  const sessionNote = totalSessions > 0 || runningSessions > 0 ? ` · 运行中会话 ${runningSessions}/${Math.max(totalSessions, runningSessions)}` : "";

  useInput((input, key) => {
    if (key.ctrl || key.meta || key.super) return;
    if (busy !== undefined) return;
    if (key.upArrow) setSelection((i) => Math.max(0, i - 1));
    else if (key.downArrow) setSelection((i) => Math.min(menu.length - 1, i + 1));
    else if (key.return && key.eventType !== "repeat") act(menu[selection]!.id);
    else if (/^[1-9]$/.test(input) && Number(input) <= menu.length) {
      const index = Number(input) - 1;
      setSelection(index);
      act(menu[index]!.id);
    } else if (input === "/") commands();
    else if (input === "?") help();
    else if (input === "q") act("quit");
  }, { isActive: active });

  return (
    <Box flexDirection="column" paddingX={columns >= 24 ? 2 : 1}>
      <PixelLogo columns={logoColumns} width={width} />
      <Box flexDirection="column" marginTop={compact ? 0 : 1}>
        <Text wrap="truncate-end">
          <Text color={online ? theme.online : snap?.unauthorized ? theme.error : theme.muted}>daemon {status}</Text>
          {snap?.uptimeMs === undefined ? "" : `  ${formatUptime(snap.uptimeMs)}`}
          {snap ? ` · ${hosting}` : ""}
          {online && !connected ? " · 实时通道断开" : ""}
          {busy === undefined ? "" : <Text color={theme.accent}>  {spinnerAt(time)} {busy}…</Text>}
        </Text>
        <Hint>
          {noticeLine(
            `本机 ${baseUrl} · claude ${snap?.claudeCliVersion ?? "—"} · E2EE ${e2eeEnabled ? "已启用" : "未启用"}${sessionNote}`,
            width,
          )}
        </Hint>
        <Text color={channels.hasMobileRoute ? theme.online : online ? theme.warning : theme.muted} wrap="truncate-end">
          {noticeLine(`手机通道  ${channels.summary}`, width)}
        </Text>
        {pending > 0 && (
          <Text bold color={theme.warning} wrap="truncate-end">
            {noticeLine(`⚠ ${pending} 条待审批 · 按 5 立即处理`, width)}
          </Text>
        )}
      </Box>
      <Rule width={width} />
      {popover ?? (
        <>
          <Box flexDirection="column" width={Math.min(width, 78)}>
            {menu.slice(start, start + capacity).map((item, i) => {
              const number = start + i + 1;
              const focused = selection === number - 1;
              return (
                <Selection key={item.id} active={focused}>
                  <Text color={focused ? theme.highlight : theme.text} bold={focused} wrap="truncate-end">
                    {number}  {item.title}
                    {item.id === "approvals" && pending > 0 && (
                      <Text color={theme.warning}> · {pending} 条待处理</Text>
                    )}
                    {compact && width >= 55 && <Text color={theme.muted}>  {item.description}</Text>}
                  </Text>
                  {!compact && <Hint>{fit(width < 48 && "short" in item ? item.short : item.description, width - 4, false)}</Hint>}
                </Selection>
              );
            })}
          </Box>
          <Hint>
            {width < 48
              ? "↑↓/1-7 打开 · / 命令 · ? 帮助 · q 退出"
              : "↑↓ 选择 · Enter 或 1-7 打开 · / 命令 · ? 帮助 · q 退出"}
          </Hint>
        </>
      )}
    </Box>
  );
}
