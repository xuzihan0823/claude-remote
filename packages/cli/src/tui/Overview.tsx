import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { ApprovalCard, SessionStatus, SessionSummary } from "../api.js";
import { relativeTime } from "../format.js";
import { Badge, cleanSingleLine, PALETTE, toneColor, type Tone } from "./palette.js";
import { NAVIGATION, type ConsoleTab } from "./TopBar.js";
import { CommandPalette } from "./termcn/CommandPalette.js";
import { Card, KeyboardShortcuts } from "./termcn/primitives.js";
import { Sidebar } from "./termcn/Sidebar.js";
import {
  sessionDisplayTitle, sessionVisualBadge,
  type DaemonHealthView, type EmbeddedTailscaleView, type RelayOverviewModel,
} from "./telemetry.js";

const descriptions: Record<ConsoleTab, string> = {
  home: "同步最新状态",
  sessions: "用 Claude CLI 续接",
  approvals: "查看待处理请求",
  network: "检查 Relay 和 Tailscale",
  pair: "配对新设备",
  logs: "查看 Daemon 日志",
  daemon: "管理本机 Daemon",
};

const shortcuts = [
  { key: "↑↓ j/k", description: "切换栏目，Enter 或 → 进入操作" },
  { key: "/", description: "搜索命令，Esc 返回" },
  { key: "1", description: "会话 · Enter 续接，w SDK 工作台" },
  { key: "2", description: "连接 · ↑↓ 选 Relay，p 探测 HTTP" },
  { key: "3", description: "设置 · u 启动，R 重启，x 停止" },
  { key: "4 5 6", description: "审批 · 设备配对 · 日志" },
  { key: "r  q", description: "刷新总览 · 退出控制台" },
];

interface OverviewProps {
  columns: number;
  rows: number;
  daemon: DaemonHealthView;
  embedded: EmbeddedTailscaleView;
  relays: RelayOverviewModel;
  sessions: SessionSummary[];
  total: number | undefined;
  statuses: ReadonlyMap<string, SessionStatus>;
  pending: ApprovalCard[] | undefined;
  activeTab: ConsoleTab;
  setActiveTab: React.Dispatch<React.SetStateAction<ConsoleTab>>;
  enterTab: () => void;
  renderTab: (columns: number, rows: number) => React.ReactNode;
  navigate: (tab: ConsoleTab) => void;
  refresh: () => void;
}

function StatusLine({ label, value, tone, marker = "●" }: {
  label: string; value: string; tone: Tone; marker?: string;
}): React.JSX.Element {
  return (
    <Box justifyContent="space-between" columnGap={1}>
      <Box flexShrink={1}>
        <Text wrap="truncate-end" color={PALETTE.text}>
          <Text color={marker === "▌" ? PALETTE.claude : toneColor(tone)}>{marker} </Text>
          {cleanSingleLine(label)}
        </Text>
      </Box>
      <Box flexShrink={0} maxWidth={42}>
        <Badge label={cleanSingleLine(value)} tone={tone} bold={false} />
      </Box>
    </Box>
  );
}

export function Overview({ columns, rows, daemon, embedded, relays, sessions, total, statuses, pending,
  activeTab, setActiveTab, enterTab, renderTab, navigate, refresh }: OverviewProps): React.JSX.Element {
  const [mode, setMode] = useState<"home" | "commands" | "help">("home");
  const narrow = columns < 74;
  const sidebarWidth = narrow ? columns - 4 : Math.max(18, Math.min(22, Math.floor(columns * 0.23)));
  const contentWidth = columns - 4 - (narrow ? 0 : sidebarWidth + 2);
  const contentHeight = rows - 1 - (rows >= 30 ? 4 : 2) - (rows >= 22 ? 1 : 0);
  const menuRows = narrow ? 2 : 0;
  const spacious = rows >= 32 + menuRows;
  const gap = spacious ? 1 : 0;
  const panelHeight = Math.max(1, contentHeight - menuRows - 2 - gap);
  const framed = mode === "commands" || (!narrow && rows >= 26);
  const status = (s: SessionSummary) => statuses.get(s.sessionId) ?? s.status;
  const partial = total !== undefined && total > sessions.length;
  const running = total === undefined ? undefined : sessions.filter((s) => status(s) !== "idle").length;
  const metrics = [
    { title: "会话", count: total, color: PALETTE.text },
    { title: "运行中", count: running, color: PALETTE.ok },
    { title: "待审批", count: pending?.length, color: PALETTE.warn },
  ];
  // 先给两个节点和最近会话留出空间。统计卡边框和上下留白占用相同的两行。
  const available = contentHeight - (spacious ? 22 : framed ? 16 : 14) - menuRows;
  const recentLimit = Math.max(1, Math.min(4, available - 2));
  const relayLimit = Math.max(0, Math.min(5, available - Math.min(recentLimit, Math.max(1, sessions.length))));

  const items = NAVIGATION.map(({ tab, label, icon, key }) => ({
    key: tab, label, icon, shortcut: key,
    ...(tab === "approvals" && pending?.length ? { badge: pending.length } : {}),
  }));
  const commands = NAVIGATION.map(({ tab, label, key }) => ({
    id: tab, label: tab === "home" ? "刷新总览" : `打开${label}`, description: descriptions[tab],
    shortcut: tab === "home" ? "r" : key, onSelect: () => {
      navigate(tab);
      if (tab === "home") refresh();
    },
  }));
  useInput((input, key) => {
    if (key.escape && mode === "home") navigate("home");
    else if (key.escape) setMode("home");
    else if (input === "?") setMode(mode === "help" ? "home" : "help");
    else if (input === "/") setMode("commands");
    else if (input === "r") refresh();
  }, { isActive: mode !== "commands" });

  const showCommandStats = contentHeight >= commands.length + 12;
  const stats = (
    <Box columnGap={1}>
      {metrics.map(({ title, count, color }) => (
        <Card key={title} backgroundColor={PALETTE.card} flexBasis={0} flexGrow={1}
          bordered={framed} paddingY={framed ? 0 : gap}>
          <Text color={PALETTE.subtext}>{title}</Text>
          <Text bold color={count === undefined ? PALETTE.muted : color}>{count ?? "—"}</Text>
        </Card>
      ))}
    </Box>
  );

  return (
    <Box flexDirection="column" flexGrow={1} paddingX={2}>
      <Box flexGrow={1} marginTop={rows >= 22 ? 1 : 0} columnGap={2} flexDirection={narrow ? "column" : "row"}
        alignItems={narrow ? "stretch" : "flex-start"}>
        <Sidebar items={items} width={sidebarWidth} isActive={mode === "home"} collapsed={narrow}
          spaced={!narrow && contentHeight >= 20} selectedKey={activeTab} onChange={setActiveTab}
          onEnter={activeTab === "home" ? refresh : enterTab} />
        <Box flexGrow={1} flexDirection="column" {...(narrow ? {} : { flexBasis: 0 })}>
          {mode === "help" ? (
            <Box flexDirection="column" rowGap={1}>
              <Text bold color={PALETTE.text}>快捷键帮助</Text>
              <KeyboardShortcuts shortcuts={shortcuts} compact={contentHeight < 27 + gap || contentWidth < 59} />
            </Box>
          ) : mode === "commands" ? (
            <Box flexDirection="column" rowGap={1}>
              {showCommandStats && stats}
              <CommandPalette commands={commands} onClose={() => setMode("home")} width={contentWidth}
                height={contentHeight - (showCommandStats ? 5 : 0)} />
            </Box>
          ) : activeTab !== "home" ? (
            <Box flexDirection="column" marginTop={narrow ? 1 : 0} height={panelHeight} overflow="hidden">
              {renderTab(contentWidth, panelHeight)}
            </Box>
          ) : (
            <>
              <Box marginBottom={gap} marginTop={narrow ? 1 : 0} justifyContent="space-between">
                <Text bold color={PALETTE.text}>总览</Text>
                {partial && <Text color={PALETTE.subtext}>运行中仅统计最近 {sessions.length} 条</Text>}
              </Box>
              {stats}
              <Box marginTop={rows >= 22 ? 1 : 0} marginBottom={gap}><Text bold color={PALETTE.text}>连接</Text></Box>
              <StatusLine label="本机 Daemon" value={daemon.state === "running" ? `${daemon.pidText} · ${daemon.uptimeText}` : daemon.badge.slice(2)} tone={daemon.tone} />
              {daemon.alert ? (
                <Text color={PALETTE.err} wrap="truncate-end">  {cleanSingleLine(daemon.alert)}</Text>
              ) : daemon.state === "running" && (
                <Text color={PALETTE.subtext} wrap="truncate-end">  {daemon.versionText} · <Text color={toneColor(daemon.adminSocketTone)}>{daemon.adminSocketText}</Text> · <Text color={toneColor(daemon.wsTone)}>{daemon.wsText}</Text></Text>
              )}
              <Box marginY={gap} flexDirection="column">
                <StatusLine label="Tailscale" value={embedded.badge.replace(/^[●✖○⚠◐] /, "").split("（")[0] ?? embedded.badge} tone={embedded.tone} />
              </Box>
              <StatusLine label={relays.totalCount > relayLimit ? "Relay  [2] 全部" : "Relay"} value={relays.summaryText} tone={relays.summaryTone} />
              {relays.rows.slice(0, relayLimit).map((row) => (
                <StatusLine key={row.index} marker="  ·" label={`#${row.index} ${row.url.replace(/^https?:\/\//, "")}`}
                  value={row.liveState === "error" && row.configValid
                    ? (row.errorDetail ?? "连接失败").replace(/^relay /, "").replace(/（.*$/, "")
                    : row.liveLabel} tone={row.liveTone} />
              ))}
              <Box flexDirection="column" marginTop={rows >= 22 ? 1 : 0} marginBottom={gap} borderStyle="single" borderColor={PALETTE.line}
                borderBottom={false} borderLeft={false} borderRight={false}>
                <Text color={PALETTE.text} bold>最近会话</Text>
              </Box>
              {sessions.length === 0 && <Text color={PALETTE.subtext}>{total === undefined ? "会话列表暂不可用" : "暂无会话"}</Text>}
              {sessions.slice(0, recentLimit).map((s, i) => {
                const badge = sessionVisualBadge(status(s), !!pending?.some((card) => card.sessionId === s.sessionId));
                return (
                  <StatusLine key={s.sessionId} marker={i === 0 ? "▌" : "·"} label={sessionDisplayTitle(s)}
                    value={narrow ? badge.label : `${relativeTime(s.lastActiveAt)}  ${badge.label}`} tone={badge.tone} />
                );
              })}
            </>
          )}
        </Box>
      </Box>
      {mode !== "commands" && <Box justifyContent="space-between" borderStyle="single" borderColor={PALETTE.line} paddingTop={gap}
        borderBottom={false} borderLeft={false} borderRight={false}>
        <Text color={PALETTE.subtext} wrap="truncate-end">{mode === "help" ? "Esc 返回" : activeTab === "home" ? "↑↓ 切换  Enter 刷新" : "↑↓ 切换  Enter/→ 操作"}  / 命令  q 退出</Text>
        <Text color={PALETTE.subtext}>{mode === "home" ? "? 帮助" : "? 关闭"}</Text>
      </Box>}
    </Box>
  );
}
