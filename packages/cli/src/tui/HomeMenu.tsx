import { Box, Text, useInput } from "ink";
import { useState, type ReactNode } from "react";

import { displayWidth, fit } from "../format.js";
import type { OverviewData, OverviewRow } from "./overview.js";
import { spinnerAt, useClock } from "./ui.js";

const palette = {
  bg: "#171719",
  card: "#222225",
  line: "#333339",
  brand: "#D98A72",
  selectedBg: "#372725",
  selectedFg: "#E6AA96",
  text: "#EDEDEF",
  secondary: "#B5B5BD",
  muted: "#90909A",
  green: "#91C6A0",
  amber: "#D9B67D",
  error: "#E06C75",
} as const;

const toneColor: Record<OverviewRow["tone"], string> = {
  online: palette.green,
  warning: palette.amber,
  muted: palette.muted,
  error: palette.error,
};

type NavId = "overview" | "chat" | "approvals" | "doctor" | "pair" | "logs" | "settings";
type NavItem = { id: NavId; label: string; icon: string };

const navigation: readonly NavItem[] = [
  { id: "overview", label: "Overview", icon: "⌂" },
  { id: "chat", label: "Sessions", icon: "▢" },
  { id: "approvals", label: "Approvals", icon: "◌" },
  { id: "doctor", label: "Connections", icon: "⇄" },
  { id: "pair", label: "Pair device", icon: "◎" },
  { id: "logs", label: "Live logs", icon: "≡" },
  { id: "settings", label: "Settings", icon: "⚙︎" },
];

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

function RuleLine({ width }: { width: number }): React.JSX.Element {
  return <Text color={palette.line} wrap="truncate-end">{"─".repeat(Math.max(0, width))}</Text>;
}

function isNonZero(value: string): boolean {
  const digits = value.replace(/[^0-9]/g, "");
  return digits.length > 0 && Number(digits) > 0;
}

function NavRow({ item, focused, width, showLabel, roomy }: {
  item: NavItem;
  focused: boolean;
  width: number;
  showLabel: boolean;
  roomy: boolean;
}): React.JSX.Element {
  const labelWidth = Math.max(0, width - (roomy ? 5 : 4));
  const fg = focused ? palette.selectedFg : palette.muted;
  return (
    <Box width={width} height={1} flexShrink={0} flexDirection="row" backgroundColor={focused ? palette.selectedBg : undefined}>
      <Text color={fg}>{focused ? "▎ " : "  "}</Text>
      <Text color={fg}>{item.icon}</Text>
      {showLabel && labelWidth > 0 && (
        <Text color={focused ? palette.selectedFg : palette.secondary} bold={focused} wrap="truncate-end">
          {(roomy ? "  " : " ") + fit(item.label, labelWidth, false)}
        </Text>
      )}
    </Box>
  );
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

function FooterRow({ width }: { width: number }): React.JSX.Element {
  const tokens: readonly (readonly [string, string])[] = [
    ["↑↓", "Navigate"], ["Enter", "Select"], ["/", "Commands"], ["?", "Help"],
  ];
  const separator = "    ";
  const fullWidth = tokens.reduce((sum, [key, label]) => sum + displayWidth(key) + 1 + displayWidth(label), 0)
    + displayWidth(separator) * (tokens.length - 1);
  const leftWidth = Math.max(0, width - 4);
  const keys = leftWidth >= fullWidth
    ? tokens.map(([key, label], index) => (
      <Text key={key}>
        <Text color={palette.secondary}>{key}</Text>
        <Text color={palette.muted}>{` ${label}${index < tokens.length - 1 ? separator : ""}`}</Text>
      </Text>
    ))
    : <Text color={palette.muted}>{fit(leftWidth >= 31 ? "↑↓ Navigate  Enter Select  /  ?" : "↑↓ Enter / ?", leftWidth, false)}</Text>;
  return (
    <Box width={width} height={1} flexDirection="row" justifyContent="space-between">
      <Text wrap="truncate-end">{keys}</Text>
      <Text color={palette.brand} bold>cr</Text>
    </Box>
  );
}

function leftLayout(mainHeight: number, showLabels: boolean, selectedIndex: number): {
  showWorkspace: boolean;
  hostLines: number;
  itemGap: number;
  labelGap: number;
  navStart: number;
  navCount: number;
} {
  const showWorkspace = showLabels && mainHeight >= 10;
  const hostLines = showLabels ? (mainHeight >= 14 ? 2 : mainHeight >= 11 ? 1 : 0) : 0;
  let itemGap = mainHeight >= 24 ? 2 : mainHeight >= 13 ? 1 : 0;
  let labelGap = showWorkspace ? 1 : 0;
  const cost = (): number => (showWorkspace ? 1 : 0) + labelGap + hostLines
    + navigation.length + itemGap * (navigation.length - 1);
  if (cost() > mainHeight) labelGap = 0;
  while (cost() > mainHeight && itemGap > 0) itemGap -= 1;
  const available = mainHeight - (showWorkspace ? 1 : 0) - labelGap - hostLines;
  const navCount = Math.max(1, Math.min(navigation.length, available));
  if (navCount < navigation.length) itemGap = 0;
  const navStart = Math.min(Math.max(0, selectedIndex - navCount + 1), navigation.length - navCount);
  return { showWorkspace, hostLines, itemGap, labelGap, navStart, navCount };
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
  const hasPopover = popover !== undefined && popover !== null && popover !== false;
  const screenColumns = Math.max(1, columns);
  const screenRows = Math.max(1, rows);

  const narrow = screenColumns < 64;
  const margin = narrow ? 1 : Math.min(4, Math.max(2, Math.round(screenColumns * 0.035)));
  const rightMargin = narrow ? 1 : Math.min(6, Math.max(2, Math.round(screenColumns * 0.05)));
  const contentWidth = Math.max(1, screenColumns - margin - rightMargin);

  const topPad = hasPopover ? 0 : screenRows >= 36 ? 2 : screenRows >= 20 ? 1 : 0;
  const headerGap = hasPopover ? 0 : screenRows >= 18 ? 1 : 0;
  const bottomPad = hasPopover ? 0 : screenRows >= 28 ? 1 : 0;
  const mainHeight = Math.max(0, screenRows - (topPad + headerGap + 2) - (2 + bottomPad));

  const leftWidth = narrow ? Math.min(4, Math.max(1, screenColumns - 8)) : Math.max(15, Math.round(screenColumns * 0.21));
  const gapLeft = narrow ? 1 : Math.max(1, Math.round(screenColumns * 0.26) - margin - leftWidth);
  const dividerX = margin + leftWidth + gapLeft;
  const rightStart = narrow
    ? dividerX + 2
    : Math.max(dividerX + 3, Math.round(screenColumns * 0.29));
  const rightWidth = Math.max(1, screenColumns - rightMargin - rightStart);
  const showLabels = !narrow;
  const roomyNav = leftWidth >= 16;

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

  const brand = "claude remote";
  const control = "CONTROL CENTER";
  const statusText = overview.online ? "Online" : "Offline";
  const statusColor = overview.online ? palette.green : palette.amber;
  const headerLeftWidth = Math.max(0, contentWidth - displayWidth(`● ${statusText}`) - 1);
  const brandWidth = displayWidth(brand);
  const selectedWidth = displayWidth(current.label);
  let headerLeft: ReactNode;
  if (!showLabels) {
    if (headerLeftWidth >= brandWidth + selectedWidth) {
      const gap = headerLeftWidth >= brandWidth + 1 + selectedWidth ? " " : "";
      headerLeft = (
        <Text wrap="truncate-end">
          <Text color={palette.brand} bold>{brand}</Text>
          <Text color={palette.selectedFg} bold>{`${gap}${current.label}`}</Text>
        </Text>
      );
    } else if (headerLeftWidth >= selectedWidth) {
      headerLeft = <Text color={palette.selectedFg} bold wrap="truncate-end">{current.label}</Text>;
    } else {
      headerLeft = <Text color={palette.brand} bold wrap="truncate-end">{fit(brand, headerLeftWidth, false)}</Text>;
    }
  } else {
    const controlWidth = displayWidth(control);
    const gap = Math.max(1, Math.min(headerLeftWidth - brandWidth - controlWidth,
      Math.round(screenColumns * 0.28) - margin - brandWidth));
    headerLeft = (
      <Text wrap="truncate-end">
        <Text color={palette.brand} bold>{brand}</Text>
        <Text color={palette.muted}>{`${" ".repeat(gap)}${control}`}</Text>
      </Text>
    );
  }

  const panel = panelLayout(mainHeight, overview.channels.length, overview.recent.length);
  const left = leftLayout(mainHeight, showLabels, selectedIndex);
  const visibleNav = navigation.slice(left.navStart, left.navStart + left.navCount);
  const divider = Array.from({ length: Math.max(0, mainHeight) }, () => "│").join("\n");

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
  const hostValue = overview.host.trim() || "—";

  return (
    <Box flexDirection="column" width={screenColumns} height={screenRows} backgroundColor={palette.bg}>
      <Space lines={topPad} />
      <Box marginLeft={margin} width={contentWidth} height={1} flexShrink={0} flexDirection="row" justifyContent="space-between">
        {headerLeft}
        <Text wrap="truncate-end">
          <Text color={statusColor}>●</Text>
          <Text color={palette.secondary}>{` ${statusText}`}</Text>
        </Text>
      </Box>
      <Space lines={headerGap} />
      <Box marginLeft={margin} width={contentWidth} height={1} flexShrink={0}>
        <RuleLine width={contentWidth} />
      </Box>

      {mainHeight > 0 && (hasPopover ? (
        <Box width={screenColumns} height={mainHeight} paddingX={2} flexShrink={0} flexDirection="column" overflow="hidden">
          {popover}
        </Box>
      ) : (
        <Box width={screenColumns} height={mainHeight} flexShrink={0} flexDirection="row">
          <Box width={margin} flexShrink={0} />
          <Box width={leftWidth} height={mainHeight} flexShrink={0} flexDirection="column">
            {left.showWorkspace && (
              <Text color={palette.muted} wrap="truncate-end">{fit("WORKSPACE", leftWidth, false)}</Text>
            )}
            <Space lines={left.labelGap} />
            <Box flexDirection="column" rowGap={left.itemGap} flexShrink={0}>
              {visibleNav.map((item) => (
                <NavRow key={item.id} item={item} focused={item.id === current.id} width={leftWidth}
                  showLabel={showLabels} roomy={roomyNav} />
              ))}
            </Box>
            <Box flexGrow={1} />
            {left.hostLines === 2 && (
              <>
                <Text color={palette.muted} wrap="truncate-end">{fit("HOST", leftWidth, false)}</Text>
                <Text color={palette.secondary} wrap="truncate-end">{fit(hostValue, leftWidth, false)}</Text>
              </>
            )}
            {left.hostLines === 1 && (
              <Text wrap="truncate-end">
                <Text color={palette.muted}>HOST </Text>
                <Text color={palette.secondary}>{fit(hostValue, Math.max(1, leftWidth - 5), false)}</Text>
              </Text>
            )}
          </Box>
          <Box width={gapLeft} flexShrink={0} />
          <Box width={1} height={mainHeight} flexShrink={0} flexDirection="column">
            <Text color={palette.line}>{divider}</Text>
          </Box>
          <Box width={Math.max(0, rightStart - dividerX - 1)} flexShrink={0} />
          <Box width={rightWidth} height={mainHeight} flexShrink={0} flexDirection="column">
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
          </Box>
          <Box width={rightMargin} flexShrink={0} />
        </Box>
      ))}

      <Box marginLeft={margin} width={contentWidth} height={1} flexShrink={0}>
        <RuleLine width={contentWidth} />
      </Box>
      <Box marginLeft={margin} width={contentWidth} height={1} flexShrink={0}>
        <FooterRow width={contentWidth} />
      </Box>
      <Space lines={bottomPad} />
    </Box>
  );
}
