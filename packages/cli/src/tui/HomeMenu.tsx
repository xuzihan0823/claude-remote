import { Box, Text, useInput } from "ink";
import { useEffect, useState, type ReactNode } from "react";

import { displayWidth, fit } from "../format.js";
import type { ApprovalCard, SessionStatus } from "../api.js";
import { ControlCenter, frameLayout, navigation, navLabel, palette, type NavId } from "./ControlCenter.js";
import type { DaemonSnapshot, TuiDeps } from "./deps.js";
import { useLanguage } from "./language.js";
import { sessionRow, type OverviewData, type OverviewRow } from "./overview.js";
import { SettingsList, settingsItems } from "./SettingsPanel.js";
import { plainText, spinnerAt, useClock } from "./ui.js";

const toneColor: Record<OverviewRow["tone"], string> = {
  online: palette.green,
  warning: palette.amber,
  muted: palette.muted,
  error: palette.error,
};

export type HomeAction =
  | "chat"
  | "settings"
  | "pair"
  | "doctor"
  | "approvals"
  | "connect"
  | "logs"
  | "quit";

function Space({ lines }: { lines: number }): React.JSX.Element | null {
  return lines > 0 ? <Box height={lines} flexShrink={0} /> : null;
}

function isNonZero(value: string): boolean {
  const digits = value.replace(/[^0-9]/g, "");
  return digits.length > 0 && Number(digits) > 0;
}

function StatCard({ label, value, valueColor, height, padX, padY, innerWidth, focused }: {
  focused: boolean;
  label: string;
  value: string;
  valueColor: string;
  height: number;
  padX: number;
  padY: number;
  innerWidth: number;
}): React.JSX.Element {
  return (
    <Box flexGrow={1} flexBasis={0} height={height} flexShrink={0} backgroundColor={focused ? palette.selectedBg : palette.card}
      flexDirection="column" justifyContent="space-between" paddingX={padX} paddingY={padY}>
      <Text color={focused ? palette.selectedFg : palette.muted} wrap="truncate-end">{fit((focused ? "❯ " : "") + label, innerWidth, false)}</Text>
      <Text color={valueColor} bold wrap="truncate-end">{fit(value, innerWidth, false)}</Text>
    </Box>
  );
}

function OverviewLine({ row, width, dot, focused = false }: {
  focused?: boolean;
  row: OverviewRow;
  width: number;
  dot: boolean;
}): React.JSX.Element {
  const status = fit(row.status, Math.max(1, Math.floor((width * 2) / 5)), false);
  const labelWidth = Math.max(1, width - displayWidth(status) - (dot || focused ? 4 : 1));
  const tone = toneColor[row.tone];
  return (
    <Box width={width} height={1} flexShrink={0} justifyContent="space-between" backgroundColor={focused ? palette.selectedBg : undefined}>
      <Box flexDirection="row" height={1}>
        {focused ? <Text color={palette.selectedFg}>❯ </Text> : dot && <Text color={tone}>{"● "}</Text>}
        <Text color={palette.text} wrap="truncate-end">{fit(row.label, labelWidth, false)}</Text>
      </Box>
      <Text color={row.tone === "muted" ? palette.muted : tone} wrap="truncate-end">{status}</Text>
    </Box>
  );
}

function panelLayout(mainHeight: number, channelCount: number, recentCount: number): {
  gapA: number;
  gapB: number;
  gapC: number;
  cardHeight: number;
  rowGap: number;
  showCards: boolean;
  showConnections: boolean;
  showRecent: boolean;
  channelRows: number;
  recentRows: number;
} {
  const cardHeight = mainHeight >= 24 ? 5 : mainHeight >= 17 ? 4 : mainHeight >= 11 ? 3 : 2;
  const rowGap = mainHeight >= 24 ? 1 : 0;
  let channelRows = Math.max(1, Math.min(3, channelCount));
  let recentRows = Math.max(1, Math.min(3, recentCount));
  const rowsHeight = (count: number): number => count + (rowGap > 0 && count > 1 ? count - 1 : 0);
  const fullCost = (): number => 4 + cardHeight + rowsHeight(channelRows) + rowsHeight(recentRows);
  while (fullCost() > mainHeight && (channelRows > 1 || recentRows > 1)) {
    if (recentRows >= channelRows && recentRows > 1) recentRows -= 1;
    else if (channelRows > 1) channelRows -= 1;
    else break;
  }
  let showRecent = true;
  let showConnections = true;
  let showCards = true;
  let used = fullCost();
  if (used > mainHeight) {
    showRecent = false;
    recentRows = 0;
    used = 3 + cardHeight + rowsHeight(channelRows);
  }
  if (used > mainHeight) {
    showConnections = false;
    channelRows = 0;
    used = 2 + cardHeight;
  }
  if (used > mainHeight) {
    showCards = false;
    used = 2;
  }
  let rest = Math.max(0, mainHeight - used);
  let gapA = Math.min(3, Math.ceil(rest / 3));
  rest -= gapA;
  let gapB = Math.min(3, Math.ceil(rest / 2));
  rest -= gapB;
  let gapC = Math.min(3, rest);
  if (!showConnections) {
    gapB = 0;
    gapC = 0;
  }
  if (!showRecent) {
    gapC = 0;
    gapA = 0;
    gapB = 0;
  }
  return { gapA, gapB, gapC, cardHeight, rowGap, showCards, showConnections, showRecent, channelRows, recentRows };
}

type PanelData = {
  overview: OverviewData;
  snap: DaemonSnapshot | undefined;
  deps: TuiDeps;
  pending: ApprovalCard[];
  statuses: ReadonlyMap<string, SessionStatus>;
};

function LogTail({ deps, width, limit }: { deps: TuiDeps; width: number; limit: number }): React.JSX.Element {
  const zh = useLanguage() === "zh";
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    const refresh = () => setLines(deps.readLogTail(limit).slice(-limit));
    refresh();
    const timer = setInterval(refresh, 1000);
    return () => clearInterval(timer);
  }, [deps, limit]);
  return <>{lines.length ? lines.map((line, i) => (
    <Text key={i} color={palette.secondary} wrap="truncate-end">{fit(plainText(line), width, false)}</Text>
  )) : <Text color={palette.muted}>{zh ? "暂无日志" : "No log entries"}</Text>}</>;
}

function SidePanel({ selected, overview, snap, deps, pending, statuses, width, height }: PanelData & {
  selected: Exclude<NavId, "overview">; width: number; height: number;
}): React.JSX.Element {
  const language = useLanguage();
  const zh = language === "zh";
  const [values] = useState(() => selected === "settings" ? deps.config.read() : []);
  if (selected === "settings") return <SettingsList items={settingsItems(values, snap, !!deps.embedded, language)}
    index={0} width={width} height={height} preview />;
  const capacity = Math.max(1, height - 4);
  let content: OverviewRow[] = [];
  let caption = "";
  let empty = zh ? "暂无数据" : "No data available";
  if (selected === "chat") {
    caption = overview.sessionCount;
    empty = overview.sessionCount === "--" ? (zh ? "会话列表暂不可用" : "Sessions unavailable") : (zh ? "暂无会话" : "No sessions");
    if (overview.online) content = (snap?.sessions ?? []).slice(0, capacity).map((s) => sessionRow(s, statuses, pending, language));
  } else if (selected === "approvals") {
    caption = overview.approvalCount;
    empty = overview.approvalCount === "--" ? (zh ? "审批列表暂不可用" : "Approvals unavailable") : (zh ? "暂无待审批请求" : "No pending approvals");
    if (overview.online) content = pending.slice(0, capacity).map((card) => ({
      label: plainText(card.toolName), status: zh ? "待审批" : "Waiting", tone: "warning",
    }));
  } else if (selected === "pair" || selected === "doctor") {
    content = overview.channels;
    caption = overview.daemon;
    empty = zh ? "尚无可用通道" : "No channels available";
  }
  const hint = selected === "pair" ? overview.setup ? (zh ? "选择连接方式" : "Choose a connection") : (zh ? "查看配对码" : "Show pairing code")
    : selected === "doctor" ? (zh ? "运行连接检测" : "Run diagnostics") : (zh ? "进入" : "Open");
  return (
    <Box flexDirection="column" height={height} overflow="hidden">
      <Text bold color={palette.text} wrap="truncate-end">{navLabel(selected, language)}{caption && ` · ${caption}`}</Text>
      <Space lines={height > 5 ? 1 : 0} />
      {selected === "logs" ? <LogTail deps={deps} limit={capacity} width={width} /> : content.length ?
        content.slice(0, capacity).map((row, i) => <OverviewLine key={i} row={row} width={width} dot={selected !== "chat"} />)
        : <Text color={palette.muted} wrap="truncate-end">{overview.online ? empty : overview.daemon}</Text>}
      <Box flexGrow={1} />
      <Text color={palette.selectedFg} wrap="truncate-end">→ {hint}</Text>
    </Box>
  );
}

type Target = { id: string; action: HomeAction; sessionId?: string };

export function HomeMenu({
  overview, columns, rows, active, busy, popover, commands, help, act, initialNav, toggleLanguage, ...data
}: PanelData & {
  initialNav: NavId;
  toggleLanguage: () => void;
  columns: number;
  rows: number;
  active: boolean;
  busy: string | undefined;
  popover: ReactNode;
  commands: () => void;
  help: () => void;
  act: (action: HomeAction, sessionId?: string) => void;
}): React.JSX.Element {
  const zh = useLanguage() === "zh";
  const [selected, setSelected] = useState(initialNav);
  const [focus, setFocus] = useState<string>();
  const panel = panelLayout(frameLayout(rows).mainHeight, overview.channels.length, overview.recent.length);
  const visibleChannels = overview.channels.slice(0, panel.channelRows);
  const visibleRecent = overview.recent.slice(0, panel.recentRows);
  const cards: Target[] = panel.showCards ? [
    { id: "daemon", action: "doctor" }, { id: "sessions", action: "chat" }, { id: "approvals", action: "approvals" },
  ] : [];
  const targets: Target[][] = [
    ...(cards.length ? [cards] : []),
    ...visibleChannels.map((_, index): Target[] => [{ id: `route-${index}`, action: "doctor" }]),
    ...visibleRecent.map((row): Target[] => [{ id: row.sessionId, action: "chat", sessionId: row.sessionId }]),
  ];
  const y = targets.findIndex((line) => line.some((target) => target.id === focus));
  const x = targets[y]?.findIndex((target) => target.id === focus) ?? -1;
  const target = targets[y]?.[x];
  const time = useClock(busy !== undefined, 80);

  const selectedIndex = Math.max(0, navigation.findIndex((item) => item.id === selected));
  const current = navigation[selectedIndex] ?? navigation[0]!;
  const openNav = (id: NavId): void => {
    if (id === "overview") act(overview.recent.length > 0 ? "chat" : overview.setup ? "connect" : "doctor");
    else if (id === "pair") act(overview.setup ? "connect" : "pair");
    else act(id);
  };
  const openShortcut = (digit: string): boolean => {
    if (digit === "1") act("chat");
    else if (digit === "2") act("settings");
    else if (digit === "3") act(overview.setup ? "connect" : "pair");
    else if (digit === "4") act("doctor");
    else if (digit === "5") act("approvals");
    else return false;
    return true;
  };

  useInput((input, key) => {
    if (key.eventType === "release") return;
    if (key.ctrl || key.meta || key.super || busy) return;
    if (input.toLowerCase() === "l" && key.eventType !== "repeat") { toggleLanguage(); return; }
    if (target) {
      if (key.escape || key.leftArrow) { setFocus(key.escape ? undefined : targets[y]?.[x - 1]?.id); return; }
      if (key.rightArrow) { setFocus(targets[y]?.[x + 1]?.id ?? focus); return; }
      if (key.upArrow || key.downArrow) {
        setFocus(targets[y + (key.upArrow ? -1 : 1)]?.[0]?.id ?? focus);
        return;
      }
      if (key.return && key.eventType !== "repeat") { act(target.action, target.sessionId); return; }
    }
    if (key.upArrow || key.downArrow) {
      const next = Math.max(0, Math.min(navigation.length - 1, selectedIndex + (key.upArrow ? -1 : 1)));
      setFocus(undefined);
      setSelected(navigation[next]!.id);
      return;
    }
    if (key.eventType === "repeat") return;
    if (key.rightArrow && selected === "overview") setFocus(targets[0]?.[0]?.id);
    else if (key.return || key.rightArrow) openNav(current.id);
    else if (key.escape) setSelected("overview");
    else if (openShortcut(input)) return;
    else if (input === "/") commands();
    else if (input === "?") help();
    else if (input === "q" || input === "7") act("quit");
  }, { isActive: active });

  return (
    <ControlCenter
      columns={columns}
      rows={rows}
      selected={selected}
      online={overview.online}
      host={overview.host}
      popover={popover}
      footer={!target ? undefined : columns < 48 ? "↑↓←→  Enter  Esc"
        : zh ? "↑↓←→ 移动    Enter 打开    Esc 返回侧栏" : "↑↓←→ Move    Enter Open    Esc Sidebar"}
    >
      {(rightWidth, mainHeight) => {
        if (selected !== "overview") return <SidePanel key={selected} selected={selected} overview={overview}
          {...data} width={rightWidth} height={mainHeight} />;
        const statGap = rightWidth >= 54 ? 2 : rightWidth >= 18 ? 1 : 0;
        const statWidth = Math.max(1, Math.floor((rightWidth - 2 * statGap) / 3));
        const statPadX = statWidth >= 14 ? 2 : statWidth >= 9 ? 1 : 0;
        const statPadY = panel.cardHeight >= 4 ? 1 : 0;
        const statInnerWidth = Math.max(1, statWidth - 2 * statPadX);

        const daemonValue = overview.daemon;
        const daemonColor = overview.online ? palette.green : palette.amber;
        const sessionValue = overview.sessionCount.trim() || "—";
        const approvalValue = overview.approvalCount.trim() || "—";
        const subtitle = busy
          ? `${spinnerAt(time)} ${busy}…${overview.notice ? `  ${overview.notice}` : ""}`
          : overview.notice || (zh ? "查看本机服务、连接和最近会话" : "Your remote workspace at a glance");
        const subtitleColor = overview.notice ? palette.amber : busy ? palette.selectedFg : palette.muted;
        const waiting = zh ? "等待本机服务" : "Waiting for daemon";
        const channelPlaceholder = overview.online ? (zh ? "暂无可用通道" : "No channels connected yet") : waiting;
        const recentPlaceholder = overview.online ? (zh ? "暂无最近会话" : "No recent sessions yet") : waiting;

        return (
          <>
            <Text color={palette.text} bold wrap="truncate-end">{zh ? "总览" : "Overview"}</Text>
            <Text color={subtitleColor} wrap="truncate-end">{fit(subtitle, rightWidth, false)}</Text>
            {panel.showCards && (
              <>
                <Space lines={panel.gapA} />
                <Box width={rightWidth} height={panel.cardHeight} flexShrink={0} flexDirection="row" columnGap={statGap}>
                  <StatCard label={zh ? "本机服务" : "DAEMON"} focused={focus === "daemon"} value={daemonValue} valueColor={daemonColor}
                    height={panel.cardHeight} padX={statPadX} padY={statPadY} innerWidth={statInnerWidth} />
                  <StatCard label={zh ? "会话" : "SESSIONS"} focused={focus === "sessions"} value={sessionValue} valueColor={palette.text}
                    height={panel.cardHeight} padX={statPadX} padY={statPadY} innerWidth={statInnerWidth} />
                  <StatCard label={zh ? "待审批" : "APPROVALS"} focused={focus === "approvals"} value={approvalValue}
                    valueColor={isNonZero(approvalValue) ? palette.amber : palette.text}
                    height={panel.cardHeight} padX={statPadX} padY={statPadY} innerWidth={statInnerWidth} />
                </Box>
              </>
            )}
            {panel.showConnections && (
              <>
                <Space lines={panel.gapB} />
                <Text color={palette.text} bold wrap="truncate-end">{zh ? "连接通道" : "Connections"}</Text>
                {visibleChannels.length === 0
                  ? panel.channelRows > 0 && (
                    <Box width={rightWidth} height={1} flexShrink={0}>
                      <Text color={palette.muted} wrap="truncate-end">{fit(`  ${channelPlaceholder}`, rightWidth, false)}</Text>
                    </Box>
                  )
                  : visibleChannels.map((row, index) => (
                    <Box key={`${row.label}-${index}`} flexShrink={0} flexDirection="column">
                      {index > 0 && <Space lines={panel.rowGap} />}
                      <OverviewLine row={row} width={rightWidth} dot focused={focus === `route-${index}`} />
                    </Box>
                  ))}
              </>
            )}
            {panel.showRecent && (
              <>
                <Space lines={panel.gapC} />
                <Text color={palette.text} bold wrap="truncate-end">{zh ? "最近会话" : "Recent sessions"}</Text>
                {visibleRecent.length === 0
                  ? panel.recentRows > 0 && (
                    <Box width={rightWidth} height={1} flexShrink={0}>
                      <Text color={palette.muted} wrap="truncate-end">{fit(recentPlaceholder, rightWidth, false)}</Text>
                    </Box>
                  )
                  : visibleRecent.map((row, index) => (
                    <Box key={`${row.label}-${index}`} flexShrink={0} flexDirection="column">
                      {index > 0 && <Space lines={panel.rowGap} />}
                      <OverviewLine row={row} width={rightWidth} dot={false} focused={focus === row.sessionId} />
                    </Box>
                  ))}
              </>
            )}
          </>
        );
      }}
    </ControlCenter>
  );
}
