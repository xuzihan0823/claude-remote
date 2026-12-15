import { Box, Text, useInput } from "ink";
import { useState, type ReactNode } from "react";

import { displayWidth, fit } from "../format.js";
import { ControlCenter, navigation, palette, type NavId } from "./ControlCenter.js";
import type { OverviewData, OverviewRow } from "./overview.js";
import { spinnerAt, useClock } from "./ui.js";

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

function StatCard({ label, value, valueColor, height, padX, padY, innerWidth }: {
  label: string;
  value: string;
  valueColor: string;
  height: number;
  padX: number;
  padY: number;
  innerWidth: number;
}): React.JSX.Element {
  return (
    <Box flexGrow={1} flexBasis={0} height={height} flexShrink={0} backgroundColor={palette.card}
      flexDirection="column" justifyContent="space-between" paddingX={padX} paddingY={padY}>
      <Text color={palette.muted} wrap="truncate-end">{fit(label, innerWidth, false)}</Text>
      <Text color={valueColor} bold wrap="truncate-end">{fit(value, innerWidth, false)}</Text>
    </Box>
  );
}

function OverviewLine({ row, width, dot }: {
  row: OverviewRow;
  width: number;
  dot: boolean;
}): React.JSX.Element {
  const status = fit(row.status, Math.max(1, Math.floor((width * 2) / 5)), false);
  const labelWidth = Math.max(1, width - displayWidth(status) - (dot ? 4 : 1));
  const tone = toneColor[row.tone];
  return (
    <Box width={width} height={1} flexShrink={0} flexDirection="row" justifyContent="space-between">
      <Box flexDirection="row" height={1}>
        {dot && <Text color={tone}>{"● "}</Text>}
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

export function HomeMenu({
  overview, columns, rows, active, busy, popover, commands, help, act,
}: {
  overview: OverviewData;
  columns: number;
  rows: number;
  active: boolean;
  busy: string | undefined;
  popover: ReactNode;
  commands: () => void;
  help: () => void;
  act: (action: HomeAction) => void;
}): React.JSX.Element {
  const [selected, setSelected] = useState<NavId>("overview");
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
    if (key.upArrow || key.downArrow) {
      const next = Math.max(0, Math.min(navigation.length - 1, selectedIndex + (key.upArrow ? -1 : 1)));
      setSelected(navigation[next]!.id);
      return;
    }
    if (key.eventType === "repeat") return;
    if (key.return) openNav(current.id);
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
    >
      {(rightWidth, mainHeight) => {
        const panel = panelLayout(mainHeight, overview.channels.length, overview.recent.length);
        const statGap = rightWidth >= 54 ? 2 : rightWidth >= 18 ? 1 : 0;
        const statWidth = Math.max(1, Math.floor((rightWidth - 2 * statGap) / 3));
        const statPadX = statWidth >= 14 ? 2 : statWidth >= 9 ? 1 : 0;
        const statPadY = panel.cardHeight >= 4 ? 1 : 0;
        const statInnerWidth = Math.max(1, statWidth - 2 * statPadX);

        const daemonValue = overview.online ? "Running" : overview.daemon.trim() || "Offline";
        const daemonColor = overview.online ? palette.green : palette.amber;
        const sessionValue = overview.sessionCount.trim() || "—";
        const approvalValue = overview.approvalCount.trim() || "—";
        const subtitle = busy
          ? `${spinnerAt(time)} ${busy}…${overview.notice ? `  ${overview.notice}` : ""}`
          : overview.notice || "Your remote workspace at a glance";
        const subtitleColor = overview.notice ? palette.amber : busy ? palette.selectedFg : palette.muted;
        const channelPlaceholder = overview.online ? "No channels connected yet" : "Waiting for daemon";
        const recentPlaceholder = overview.online ? "No recent sessions yet" : "Waiting for daemon";
        const visibleChannels = overview.channels.slice(0, panel.channelRows);
        const visibleRecent = overview.recent.slice(0, panel.recentRows);

        return (
          <>
            <Text color={palette.text} bold wrap="truncate-end">{fit("Overview", rightWidth, false)}</Text>
            <Text color={subtitleColor} wrap="truncate-end">{fit(subtitle, rightWidth, false)}</Text>
            {panel.showCards && (
              <>
                <Space lines={panel.gapA} />
                <Box width={rightWidth} height={panel.cardHeight} flexShrink={0} flexDirection="row" columnGap={statGap}>
                  <StatCard label="DAEMON" value={daemonValue} valueColor={daemonColor}
                    height={panel.cardHeight} padX={statPadX} padY={statPadY} innerWidth={statInnerWidth} />
                  <StatCard label="SESSIONS" value={sessionValue} valueColor={palette.text}
                    height={panel.cardHeight} padX={statPadX} padY={statPadY} innerWidth={statInnerWidth} />
                  <StatCard label="APPROVALS" value={approvalValue}
                    valueColor={isNonZero(approvalValue) ? palette.amber : palette.text}
                    height={panel.cardHeight} padX={statPadX} padY={statPadY} innerWidth={statInnerWidth} />
                </Box>
              </>
            )}
            {panel.showConnections && (
              <>
                <Space lines={panel.gapB} />
                <Text color={palette.text} bold wrap="truncate-end">{fit("Connections", rightWidth, false)}</Text>
                {visibleChannels.length === 0
                  ? panel.channelRows > 0 && (
                    <Box width={rightWidth} height={1} flexShrink={0}>
                      <Text color={palette.muted} wrap="truncate-end">{fit(`  ${channelPlaceholder}`, rightWidth, false)}</Text>
                    </Box>
                  )
                  : visibleChannels.map((row, index) => (
                    <Box key={`${row.label}-${index}`} flexShrink={0} flexDirection="column">
                      {index > 0 && <Space lines={panel.rowGap} />}
                      <OverviewLine row={row} width={rightWidth} dot />
                    </Box>
                  ))}
              </>
            )}
            {panel.showRecent && (
              <>
                <Space lines={panel.gapC} />
                <Text color={palette.text} bold wrap="truncate-end">{fit("Recent sessions", rightWidth, false)}</Text>
                {visibleRecent.length === 0
                  ? panel.recentRows > 0 && (
                    <Box width={rightWidth} height={1} flexShrink={0}>
                      <Text color={palette.muted} wrap="truncate-end">{fit(recentPlaceholder, rightWidth, false)}</Text>
                    </Box>
                  )
                  : visibleRecent.map((row, index) => (
                    <Box key={`${row.label}-${index}`} flexShrink={0} flexDirection="column">
                      {index > 0 && <Space lines={panel.rowGap} />}
                      <OverviewLine row={row} width={rightWidth} dot={false} />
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
