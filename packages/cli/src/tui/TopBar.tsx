import React from "react";
import { Box, Text } from "ink";
import { Badge, PALETTE } from "./palette.js";
import type { DaemonHealthView } from "./telemetry.js";

export const NAVIGATION = [
  { tab: "home", label: "总览", icon: "◫", key: "0" },
  { tab: "sessions", label: "会话", icon: "◱", key: "1" },
  { tab: "approvals", label: "审批", icon: "◇", key: "4" },
  { tab: "network", label: "连接", icon: "⌘", key: "2" },
  { tab: "pair", label: "设备", icon: "▯", key: "5" },
  { tab: "logs", label: "日志", icon: "▤", key: "6" },
  { tab: "daemon", label: "设置", icon: "⚙", key: "3" },
] as const;

export type ConsoleTab = (typeof NAVIGATION)[number]["tab"];

export function TopBar({ activeTab, daemon, columns, spacious, returnToSidebar }: {
  activeTab: ConsoleTab;
  daemon: DaemonHealthView;
  columns: number;
  spacious: boolean;
  returnToSidebar: boolean;
}): React.JSX.Element {
  const title = NAVIGATION.find((item) => item.tab === activeTab)?.label;
  return (
    <Box flexDirection="column" paddingX={2} flexShrink={0}>
      <Box justifyContent="space-between" paddingY={spacious ? 1 : 0}>
        <Text wrap="truncate-end">
          <Text bold color={PALETTE.claude}>cr.</Text>
          {columns >= (activeTab === "home" ? 50 : 64) && <Text bold color={PALETTE.text}>  Claude Remote</Text>}
          {activeTab !== "home" && <Text color={PALETTE.subtext}>  /  {title}   Esc {returnToSidebar ? "侧栏" : "总览"}</Text>}
        </Text>
        <Badge label={daemon.badge} tone={daemon.tone} />
      </Box>
      <Text color={PALETTE.line}>{"─".repeat(columns - 4)}</Text>
    </Box>
  );
}
