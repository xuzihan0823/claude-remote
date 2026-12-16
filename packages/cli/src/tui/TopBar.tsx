import React from "react";
import { Box, Text } from "ink";
import {
  Badge,
  PALETTE,
  toneColor,
  type Tone,
} from "./palette.js";
import type {
  DaemonHealthView,
  EmbeddedTailscaleView,
  RelayOverviewModel,
} from "./telemetry.js";

export type ConsoleTab = "sessions" | "network" | "daemon" | "approvals";

export function TopBar({
  activeTab,
  daemon,
  relays,
  embedded,
  sessionTotal,
  pendingCount,
}: {
  activeTab: ConsoleTab;
  daemon: DaemonHealthView;
  relays: RelayOverviewModel;
  embedded: EmbeddedTailscaleView;
  sessionTotal: number | undefined;
  pendingCount: number | undefined;
}): React.JSX.Element {
  const tabs: Array<{ id: ConsoleTab; keyNum: string; title: string; badge?: string; alertTone?: Tone }> = [
    {
      id: "sessions",
      keyNum: "1",
      title: "会话中心",
      badge: sessionTotal !== undefined ? String(sessionTotal) : "--",
    },
    {
      id: "network",
      keyNum: "2",
      title: "网络与配对",
      badge:
        relays.totalCount > 0
          ? `Relay ${relays.connectedCount}/${relays.totalCount}`
          : embedded.state === "running"
            ? "TS 就绪"
            : "配对",
      ...(relays.summaryTone === "err" ? { alertTone: "err" as const } : {}),
    },
    {
      id: "daemon",
      keyNum: "3",
      title: "守护进程与配置",
      ...(daemon.state !== "running" ? { badge: "需关注", alertTone: daemon.tone } : {}),
    },
    {
      id: "approvals",
      keyNum: "4",
      title: "审批队列",
      badge: pendingCount === undefined ? "--" : String(pendingCount),
      ...(pendingCount && pendingCount > 0 ? { alertTone: "warn" as const } : {}),
    },
  ];

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={daemon.state === "running" ? PALETTE.borderIdle : toneColor(daemon.tone)}
      paddingX={1}
    >
      {/* 第一行：Daemon 核心生命体征 */}
      <Box justifyContent="space-between" flexWrap="wrap">
        <Box columnGap={1} flexWrap="wrap">
          <Text color={PALETTE.claude} bold>
            ◆ cr
          </Text>
          <Badge label={daemon.badge} tone={daemon.tone} />
          <Text color={PALETTE.subtext}>
            {daemon.versionText} · {daemon.hostingLabel} · {daemon.pidText}
            {daemon.uptimeText !== "--" ? ` (${daemon.uptimeText})` : ""}
          </Text>
        </Box>
        <Box columnGap={2} flexWrap="wrap">
          <Text color={PALETTE.subtext}>
            监听 <Text color={PALETTE.text}>{daemon.endpointText}</Text>
          </Text>
          <Badge label={daemon.adminSocketText} tone={daemon.adminSocketTone} bold={false} />
          <Badge label={daemon.wsText} tone={daemon.wsTone} bold={false} />
          <Text color={PALETTE.subtext}>
            Claude <Text color={PALETTE.text}>{daemon.claudeVersionText}</Text>
          </Text>
        </Box>
      </Box>

      {/* 第二行：内置 Tailscale + Relay 节点 + 待决审批 一眼总览 */}
      <Box columnGap={3} flexWrap="wrap">
        <Text>
          <Text color={PALETTE.subtext}>内置 Tailscale: </Text>
          <Text color={toneColor(embedded.tone)} bold={embedded.tone === "ok"}>
            {embedded.base ? `● ${embedded.base}` : embedded.badge}
          </Text>
        </Text>
        <Text>
          <Text color={PALETTE.subtext}>Relay 节点: </Text>
          <Text color={toneColor(relays.summaryTone)} bold={relays.summaryTone !== "muted"}>
            {relays.summaryText}
          </Text>
        </Text>
        <Text>
          <Text color={PALETTE.subtext}>待决审批: </Text>
          <Text color={pendingCount && pendingCount > 0 ? PALETTE.warn : PALETTE.subtext} bold={Boolean(pendingCount && pendingCount > 0)}>
            {pendingCount === undefined ? "--" : pendingCount > 0 ? `⚠ ${pendingCount} 条等待决策` : "0 条"}
          </Text>
        </Text>
      </Box>

      {/* 异常告警条（仅在 Daemon/配置异常时醒目提示） */}
      {daemon.alert ? (
        <Box>
          <Text color={toneColor(daemon.tone === "ok" ? "warn" : daemon.tone)} bold>
            ▸ {daemon.alert}
          </Text>
        </Box>
      ) : null}

      {/* 第三行：一级工作区页签栏 */}
      <Box marginTop={0} columnGap={2} flexWrap="wrap">
        {tabs.map((tab) => {
          const active = tab.id === activeTab;
          const labelColor = active
            ? PALETTE.accent
            : tab.alertTone
              ? toneColor(tab.alertTone)
              : PALETTE.subtext;
          return (
            <Box key={tab.id}>
              <Text
                color={labelColor}
                bold={active || Boolean(tab.alertTone)}
                underline={active}
              >
                [{tab.keyNum}] {tab.title}
                {tab.badge !== undefined ? ` (${tab.badge})` : ""}
              </Text>
            </Box>
          );
        })}
        <Text color={PALETTE.subtext} dimColor>
          │ Tab 切换页签 · q 退出
        </Text>
      </Box>
    </Box>
  );
}
