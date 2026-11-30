import { Box, Text, useInput } from "ink";
import { useEffect, useState, type ReactNode } from "react";

import { formatUptime } from "../format.js";
import type { TuiDeps } from "./deps.js";
import { theme } from "./theme.js";
import { Hint, Rule, errorText, noticeLine, spinnerAt, useClock } from "./ui.js";

type Diagnosis = {
  daemon?: string;
  claude?: string;
  channels?: string[];
  channelError?: string;
  relay: string[];
  relayCode?: number;
};
const empty: Diagnosis = { relay: [] };

export function DoctorView({ deps, width, rows, logs, active, toggleLogs, close, commands, popover }: {
  deps: TuiDeps;
  width: number;
  rows: number;
  logs: boolean;
  active: boolean;
  toggleLogs: () => void;
  close: () => void;
  commands: () => void;
  popover?: ReactNode;
}): React.JSX.Element {
  const [result, setResult] = useState<Diagnosis>(empty);
  const [cycle, setCycle] = useState(0);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [offset, setOffset] = useState<number | undefined>();
  const time = useClock(!logs && (result.relayCode === undefined || result.daemon === undefined
    || result.claude === undefined || (result.channels === undefined && result.channelError === undefined)), 80);

  useEffect(() => {
    if (logs) {
      const load = (): void => setLogLines(deps.readLogTail(500));
      load();
      const timer = setInterval(load, 1000);
      return () => clearInterval(timer);
    }
    const controller = new AbortController();
    const { signal } = controller;
    setResult(empty);
    const update = (apply: (previous: Diagnosis) => Diagnosis): void => {
      if (!signal.aborted) setResult(apply);
    };
    const checkLocalClaude = (): void => {
      if (signal.aborted) return;
      const setVersion = (claude: string): void => update((r) => ({ ...r, claude }));
      if (!deps.claudeVersion) { setVersion("版本不可用"); return; }
      void deps.claudeVersion(signal).then((version) => setVersion(`${version} · 本机 CLI`),
        () => setVersion("无法读取本机版本"));
    };
    void deps.snapshot(signal, false).then((snap) => {
      const mode = snap.launchd.loaded || snap.hosting === "launchd" ? "launchd 托管"
        : snap.hosting === "attached" ? "随 cr 运行" : "非 launchd 托管";
      const status = snap.unauthorized ? "认证失败" : snap.reachable ? "可达" : "离线";
      const uptime = snap.uptimeMs === undefined ? "时长未知" : formatUptime(snap.uptimeMs);
      update((r) => ({ ...r, daemon: `${status} · ${snap.version ?? "版本未知"} · ${uptime} · ${mode}${snap.error ? ` · ${snap.error}` : ""}` }));
      const version = snap.claudeCliVersion;
      if (version && version !== "unknown") {
        update((r) => ({ ...r, claude: version }));
      } else checkLocalClaude();
    }, (error: unknown) => { update((r) => ({ ...r, daemon: errorText(error) })); checkLocalClaude(); });
    const probeChannels = deps.localChannels ? deps.localChannels(signal) : deps.pair(signal).then((pair) => pair?.bases ?? []);
    void probeChannels.then((channels) => update((r) => ({ ...r, channels })),
      (error: unknown) => update((r) => ({ ...r, channelError: errorText(error) })));
    const report = (line: string): void => update((r) => ({ ...r, relay: [...r.relay, ...line.split("\n")] }));
    void deps.relay(["status"], report, signal).then(
      (relayCode) => update((r) => ({ ...r, relayCode })),
      (error: unknown) => { report(`✗ ${errorText(error)}`); update((r) => ({ ...r, relayCode: 1 })); },
    );
    return () => controller.abort();
  }, [cycle, deps, logs]);

  const channelPending = result.channels === undefined && result.channelError === undefined;
  const status = `${spinnerAt(time)} 检测中…`;
  const diagnosticLines = [
    `Daemon   ${result.daemon ?? status}`,
    `Claude   ${result.claude ?? status}`,
    `Admin Socket   ${result.channelError ?? (channelPending ? status : result.channels?.length ? "可用" : "可用 · 无候选地址")}`,
    ...(result.channels?.map((base) => `  ${base}`) ?? []),
    `Relay · 公网/进程 → 鉴权 → Mac WS`,
    ...result.relay,
    ...(result.relayCode === undefined ? [status] : result.relayCode === 0 ? [] : ["✗ Relay 诊断失败"]),
  ];
  const data = logs ? logLines : diagnosticLines;
  const height = Math.max(1, rows - (popover ? 11 : 4));
  const maxStart = Math.max(0, data.length - height);
  const start = Math.min(offset ?? (logs ? maxStart : 0), maxStart);
  useInput((input, key) => {
    if (key.escape || input === "q") close();
    else if (input === "/" || (key.shift && key.tab)) commands();
    else if (input === "l") { setOffset(undefined); toggleLogs(); }
    else if (input === "r") { setOffset(undefined); if (logs) toggleLogs(); else setCycle((n) => n + 1); }
    else if (key.pageUp) setOffset(Math.max(0, start - height));
    else if (key.pageDown) setOffset(start + height >= maxStart && logs ? undefined : Math.min(maxStart, start + height));
  }, { isActive: active });
  return (
    <Box flexDirection="column">
      <Text bold color={theme.highlight}>{logs ? "/logs · daemon 日志" : "检测"}</Text>
      <Rule width={width} />
      {data.length === 0 ? <Hint>（日志为空）</Hint> : data.slice(start, start + height).map((line, i) => (
        <Text key={i} color={/✗|error|fail|错误|离线|认证失败/i.test(line) ? theme.error : theme.text} wrap="truncate-end">{noticeLine(line, width)}</Text>
      ))}
      {popover ?? <Hint>{logs ? "l 返回检测 · 每秒刷新" : "r 重测 · l 日志"} · PgUp/PgDn 翻页 · Esc 返回</Hint>}
    </Box>
  );
}
