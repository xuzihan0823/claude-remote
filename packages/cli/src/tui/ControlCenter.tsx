import { Box, Text } from "ink";
import type { ReactNode } from "react";

import { displayWidth, fit } from "../format.js";
import { useLanguage, type Language } from "./language.js";

export const palette = {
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

export type NavId = "overview" | "chat" | "approvals" | "doctor" | "pair" | "logs" | "settings";
type NavItem = { id: NavId; label: string; icon: string };

export const navigation: readonly NavItem[] = [
  { id: "overview", label: "Overview", icon: "⌂" },
  { id: "chat", label: "Sessions", icon: "▢" },
  { id: "approvals", label: "Approvals", icon: "◌" },
  { id: "doctor", label: "Connections", icon: "⇄" },
  { id: "pair", label: "Pair device", icon: "◎" },
  { id: "logs", label: "Live logs", icon: "≡" },
  { id: "settings", label: "Settings", icon: "⚙︎" },
];

const zhNavLabels: Record<NavId, string> = {
  overview: "总览",
  chat: "会话",
  approvals: "待审批",
  doctor: "连接",
  pair: "设备配对",
  logs: "实时日志",
  settings: "设置",
};

export function navLabel(id: NavId, language: Language): string {
  if (language === "zh") return zhNavLabels[id];
  return navigation.find((item) => item.id === id)?.label ?? id;
}

function Space({ lines }: { lines: number }): React.JSX.Element | null {
  return lines > 0 ? <Box height={lines} flexShrink={0} /> : null;
}

function RuleLine({ width }: { width: number }): React.JSX.Element {
  return <Text color={palette.line} wrap="truncate-end">{"─".repeat(Math.max(0, width))}</Text>;
}

function NavRow({ item, focused, width, showLabel, roomy, language }: {
  item: NavItem;
  focused: boolean;
  width: number;
  showLabel: boolean;
  roomy: boolean;
  language: Language;
}): React.JSX.Element {
  const label = navLabel(item.id, language);
  const labelWidth = Math.max(0, width - (roomy ? 5 : 4));
  const fg = focused ? palette.selectedFg : palette.muted;
  return (
    <Box width={width} height={1} flexShrink={0} flexDirection="row" backgroundColor={focused ? palette.selectedBg : undefined}>
      <Text color={fg}>{focused ? "▎ " : "  "}</Text>
      <Text color={fg}>{item.icon}</Text>
      {showLabel && labelWidth > 0 && (
        <Text color={focused ? palette.selectedFg : palette.secondary} bold={focused} wrap="truncate-end">
          {(roomy ? "  " : " ") + fit(label, labelWidth, false)}
        </Text>
      )}
    </Box>
  );
}

type FooterToken = readonly [key: string, label: string];

function tokensWidth(tokens: readonly FooterToken[], separator: string): number {
  const separatorWidth = displayWidth(separator);
  return tokens.reduce((sum, [key, label]) => sum + displayWidth(key) + 1 + displayWidth(label), 0)
    + separatorWidth * Math.max(0, tokens.length - 1);
}

function FooterRow({ width, footer, language }: {
  width: number;
  footer?: string | undefined;
  language: Language;
}): React.JSX.Element {
  if (footer !== undefined) {
    return (
      <Box width={width} height={1} justifyContent="space-between">
        <Box width={Math.max(1, width - 4)}><Text color={palette.secondary} wrap="truncate-end">{footer}</Text></Box>
        <Text color={palette.brand} bold>cr</Text>
      </Box>
    );
  }
  const leftWidth = Math.max(0, width - 4);
  const zh = language === "zh";
  const separator = zh ? "   " : "    ";
  const base: readonly FooterToken[] = zh
    ? [["↑↓", "切换"], ["→", "进入"], ["/", "命令"], ["?", "帮助"]]
    : [["↑↓", "Navigate"], ["Enter", "Select"], ["/", "Commands"], ["?", "Help"]];
  const extras: readonly FooterToken[] = zh
    ? [["L", "English"]]
    : [["→", "Open"], ["L", "中文"]];
  let tokens: readonly FooterToken[] = base;
  let fullWidth = tokensWidth(tokens, separator);
  const separatorWidth = displayWidth(separator);
  for (const extra of extras) {
    const added = separatorWidth + displayWidth(extra[0]) + 1 + displayWidth(extra[1]);
    if (leftWidth >= fullWidth + added) {
      tokens = [...tokens, extra];
      fullWidth += added;
    }
  }
  let keys: ReactNode;
  if (leftWidth >= fullWidth) {
    keys = tokens.map(([key, label], index) => (
      <Text key={`${key}-${index}`}>
        <Text color={palette.secondary}>{key}</Text>
        <Text color={palette.muted}>{` ${label}${index < tokens.length - 1 ? separator : ""}`}</Text>
      </Text>
    ));
  } else {
    const compact = zh
      ? (leftWidth >= displayWidth("↑↓ 切换  → 进入  /  ?") ? "↑↓ 切换  → 进入  /  ?" : "↑↓ → / ?")
      : (leftWidth >= 31 ? "↑↓ Navigate  Enter Select  /  ?" : "↑↓ Enter / ?");
    keys = <Text color={palette.muted}>{fit(compact, leftWidth, false)}</Text>;
  }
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

export function frameLayout(rows: number, hasPopover = false) {
  const topPad = hasPopover ? 0 : rows >= 36 ? 2 : rows >= 20 ? 1 : 0;
  const headerGap = hasPopover ? 0 : rows >= 18 ? 1 : 0;
  const bottomPad = hasPopover ? 0 : rows >= 28 ? 1 : 0;
  const mainHeight = Math.max(0, rows - topPad - headerGap - bottomPad - 4);
  return { topPad, headerGap, bottomPad, mainHeight };
}

export function ControlCenter({ columns, rows, selected, online, host, popover, footer, children }: {
  columns: number;
  rows: number;
  selected: NavId;
  online: boolean;
  host: string;
  popover?: ReactNode;
  footer?: string | undefined;
  children: (width: number, height: number) => ReactNode;
}): React.JSX.Element {
  const language = useLanguage();
  const zh = language === "zh";
  const hasPopover = popover !== undefined && popover !== null && popover !== false;
  const screenColumns = Math.max(1, columns);
  const screenRows = Math.max(1, rows);

  const narrow = screenColumns < 64;
  const margin = narrow ? 1 : Math.min(4, Math.max(2, Math.round(screenColumns * 0.035)));
  const rightMargin = narrow ? 1 : Math.min(6, Math.max(2, Math.round(screenColumns * 0.05)));
  const contentWidth = Math.max(1, screenColumns - margin - rightMargin);

  const { topPad, headerGap, bottomPad, mainHeight } = frameLayout(screenRows, hasPopover);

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
  const currentLabel = navLabel(current.id, language);
  const brand = "claude remote";
  const control = zh ? "控制中心" : "CONTROL CENTER";
  const workspaceLabel = zh ? "工作区" : "WORKSPACE";
  const hostLabel = zh ? "主机" : "HOST";
  const statusText = zh ? (online ? "在线" : "离线") : (online ? "Online" : "Offline");
  const statusColor = online ? palette.green : palette.amber;
  const headerLeftWidth = Math.max(0, contentWidth - displayWidth(`● ${statusText}`) - 1);
  const brandWidth = displayWidth(brand);
  const selectedWidth = displayWidth(currentLabel);
  let headerLeft: ReactNode;
  if (!showLabels) {
    if (headerLeftWidth >= brandWidth + selectedWidth) {
      const gap = headerLeftWidth >= brandWidth + 1 + selectedWidth ? " " : "";
      headerLeft = (
        <Text wrap="truncate-end">
          <Text color={palette.brand} bold>{brand}</Text>
          <Text color={palette.selectedFg} bold>{`${gap}${currentLabel}`}</Text>
        </Text>
      );
    } else if (headerLeftWidth >= selectedWidth) {
      headerLeft = <Text color={palette.selectedFg} bold wrap="truncate-end">{currentLabel}</Text>;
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

  const left = leftLayout(mainHeight, showLabels, selectedIndex);
  const visibleNav = navigation.slice(left.navStart, left.navStart + left.navCount);
  const divider = Array.from({ length: Math.max(0, mainHeight) }, () => "│").join("\n");
  const hostValue = host.trim() || "—";
  const hostInlineWidth = Math.max(1, leftWidth - displayWidth(hostLabel) - 1);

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
              <Text color={palette.muted} wrap="truncate-end">{fit(workspaceLabel, leftWidth, false)}</Text>
            )}
            <Space lines={left.labelGap} />
            <Box flexDirection="column" rowGap={left.itemGap} flexShrink={0}>
              {visibleNav.map((item) => (
                <NavRow key={item.id} item={item} focused={item.id === current.id} width={leftWidth}
                  showLabel={showLabels} roomy={roomyNav} language={language} />
              ))}
            </Box>
            <Box flexGrow={1} />
            {left.hostLines === 2 && (
              <>
                <Text color={palette.muted} wrap="truncate-end">{fit(hostLabel, leftWidth, false)}</Text>
                <Text color={palette.secondary} wrap="truncate-end">{fit(hostValue, leftWidth, false)}</Text>
              </>
            )}
            {left.hostLines === 1 && (
              <Text wrap="truncate-end">
                <Text color={palette.muted}>{`${hostLabel} `}</Text>
                <Text color={palette.secondary}>{fit(hostValue, hostInlineWidth, false)}</Text>
              </Text>
            )}
          </Box>
          <Box width={gapLeft} flexShrink={0} />
          <Box width={1} height={mainHeight} flexShrink={0} flexDirection="column">
            <Text color={palette.line}>{divider}</Text>
          </Box>
          <Box width={Math.max(0, rightStart - dividerX - 1)} flexShrink={0} />
          <Box width={rightWidth} height={mainHeight} flexShrink={0} flexDirection="column">
            {children(rightWidth, mainHeight)}
          </Box>
          <Box width={rightMargin} flexShrink={0} />
        </Box>
      ))}

      <Box marginLeft={margin} width={contentWidth} height={1} flexShrink={0}>
        <RuleLine width={contentWidth} />
      </Box>
      <Box marginLeft={margin} width={contentWidth} height={1} flexShrink={0}>
        <FooterRow width={contentWidth} footer={footer} language={language} />
      </Box>
      <Space lines={bottomPad} />
    </Box>
  );
}
