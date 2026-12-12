import { Box, Text, useInput } from "ink";
import { useState, type ReactNode } from "react";

import { fit } from "../format.js";
import { summarizeChannels } from "./channels.js";
import type { DaemonSnapshot } from "./deps.js";
import { PixelLogo } from "./PixelLogo.js";
import { theme } from "./theme.js";
import { Hint, Rule, Selection, noticeLine, spinnerAt, useClock } from "./ui.js";

const shortcuts = { chat: "1", settings: "2", pair: "3", doctor: "4", approvals: "5" };
type Item = { id: keyof typeof shortcuts; title: string; hint: string };
export type HomeAction = Item["id"] | "connect" | "quit";

export function HomeMenu({
  snap, listenHost, connected, pending, columns, rows, active, busy, popover, commands, help, act,
}: {
  snap: DaemonSnapshot | undefined;
  listenHost: string | undefined;
  connected: boolean;
  pending: number;
  columns: number;
  rows: number;
  active: boolean;
  busy: string | undefined;
  popover: ReactNode;
  commands: () => void;
  help: () => void;
  act: (action: HomeAction) => void;
}): React.JSX.Element {
  // Keep a deliberate selection across WS updates, even when the sections swap.
  const [chosen, setChosen] = useState<Item["id"]>();
  const time = useClock(busy !== undefined, 80);
  const width = Math.max(1, columns - 4);
  const channels = summarizeChannels(snap, listenHost);
  const online = snap?.reachable === true && !snap.unauthorized;
  const relayFailed = !!snap?.relayConfigError || snap?.connect?.relays.some((r) => r.state === "error");
  const diagnose = (snap !== undefined && (!online || !connected)) || (relayFailed && !channels.hasMobileRoute);
  // Legacy daemons may not report candidate addresses. Keep their admin pairing entry.
  const setup = online && !!snap.connect && !channels.hasMobileRoute;
  const status = !snap ? "连接中…" : snap.unauthorized ? "令牌不匹配" : !online ? "○ 本机离线" : "● 本机运行中";
  const hosting = !snap ? "正在读取服务状态…" : snap.hosting === "attached" ? "随 cr 运行 · 退出后停止服务"
    : snap.launchd.loaded || snap.hosting === "launchd" ? "后台运行 · 退出控制台后继续运行" : "外部服务 · 退出不影响服务";
  const phone: Item = { id: "pair", title: setup ? diagnose ? "更换连接方式" : "连接 iPhone" : "手机配对",
    hint: setup ? "选择连接方式，再扫码配对" : "查看配对码或手动连接" };
  const check: Item = { id: "doctor", title: online && relayFailed ? "检查 Relay" : "连接检测",
    hint: !online && snap ? "检查本机服务与认证" : "检查本机服务与手机通道" };
  const approvals: Item = { id: "approvals", title: pending ? "查看待审批" : "待审批",
    hint: pending ? `${pending} 条待审批` : online ? "暂无待处理请求" : "等待服务连接" };
  const chat: Item = { id: "chat", title: "继续会话", hint: "查看历史，在 cr 内续聊" };
  const settings: Item = { id: "settings", title: "设置", hint: "连接方式、后台运行与通知" };
  const mobile = { label: "手机连接", items: diagnose ? [check, phone] : [phone, check] };
  const daily = { label: "日常操作", items: pending ? [approvals, chat, settings] : [chat, approvals, settings] };
  const groups = diagnose || (setup && !pending) ? [mobile, daily] : [daily, mobile];
  const items = groups.flatMap((g) => g.items);
  const index = Math.max(0, items.findIndex((item) => item.id === chosen));
  const open = (id: Item["id"]): void => act(id === "pair" && setup ? "connect" : id);
  useInput((input, key) => {
    if (key.ctrl || key.meta || key.super || busy) return;
    if (key.upArrow || key.downArrow) {
      setChosen(items[Math.max(0, Math.min(items.length - 1, index + (key.upArrow ? -1 : 1)))]?.id);
      return;
    }
    if (key.eventType === "repeat") return;
    const shortcut = items.find((item) => shortcuts[item.id] === input);
    if (key.return) open(items[index]!.id);
    else if (shortcut) open(shortcut.id);
    else if (input === "/") commands();
    else if (input === "?") help();
    else if (input === "q" || input === "7") act("quit");
  }, { isActive: active });

  const compact = rows < 17 || width < 46 || !!popover;
  const roomy = !compact && rows >= 21;
  const minimal = rows < 13;
  const capacity = Math.max(1, rows - 4);
  const start = Math.max(0, index - capacity + 1);
  const visible = minimal ? items.slice(start, start + capacity) : items;
  const brief = snap?.hosting === "attached" ? "退出后停止服务" : hosting;
  const detail = busy ? `${spinnerAt(time)} ${busy}…`
    : online && !connected ? "实时通道断开 · " + brief : width < 28 ? brief : hosting;
  const keys = width < 30 ? "↑↓ Enter / ? q 退出" : width < 50
    ? "↑↓ Enter  / 命令  ? 帮助  q 退出"
    : "↑↓ 选择   Enter 打开   / 命令   ? 帮助   q 退出";
  return (
    <Box flexDirection="column" paddingX={2} width={columns}>
      <Box alignItems="center">
        {!compact && <PixelLogo />}
        <Box flexDirection="column" flexGrow={1} minWidth={0}>
          <Box justifyContent="space-between">
            <Text bold wrap="truncate-end">{width < 30 ? "cr" : "Claude Remote"}</Text>
            <Text color={online ? theme.online : theme.warning} wrap="truncate-end">{status}</Text>
          </Box>
          <Text color={busy ? theme.accent : online && !connected ? theme.warning : theme.muted} wrap="truncate-end">{detail}</Text>
        </Box>
      </Box>
      <Rule width={width} />
      {popover ?? (
        <>
          {groups.map((group) => (
            <Box key={group.label} flexDirection="column" marginTop={compact ? 0 : 1}>
              {!minimal && (
                <Box justifyContent="space-between">
                  <Text bold>{group.label}</Text>
                  {group === mobile && (
                    <Text color={!channels.hasMobileRoute || relayFailed ? theme.warning : theme.muted} wrap="truncate-end">
                      {noticeLine(channels.summary, width - 10)}
                    </Text>
                  )}
                </Box>
              )}
              {group.items.filter((item) => visible.includes(item)).map((item) => {
                const focused = item.id === items[index]?.id;
                const count = item === approvals && pending > 0;
                return (
                  <Box flexDirection="column" key={item.id} marginTop={roomy ? 1 : 0}>
                    <Selection active={focused}>
                      <Box justifyContent="space-between">
                        <Text {...(focused ? { color: theme.highlight } : {})} bold={focused} wrap="truncate-end">
                          {fit(item.title, width >= 46 ? 20 : Math.max(1, width - 8), width >= 46)}
                          {width >= 46 && <Text color={count ? theme.warning : theme.muted}>{fit(item.hint, width - 28, false)}</Text>}
                          {width < 46 && count && <Text color={theme.warning}> · {pending}</Text>}
                        </Text>
                        <Text color={focused ? theme.highlight : theme.muted}>[{shortcuts[item.id]}]</Text>
                      </Box>
                    </Selection>
                  </Box>
                );
              })}
            </Box>
          ))}
          {!minimal && <Box marginTop={compact ? 0 : 1}><Rule width={width} /></Box>}
          <Hint>{keys}</Hint>
        </>
      )}
    </Box>
  );
}
