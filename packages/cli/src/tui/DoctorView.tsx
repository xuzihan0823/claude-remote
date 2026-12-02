import { Box, Text, useInput } from "ink";
import { useEffect, useState, type ReactNode } from "react";
import wrapAnsi from "wrap-ansi";

import { fit, formatUptime } from "../format.js";
import { snapshotRelayLine } from "../relay.js";
import { ActionBar } from "./ActionBar.js";
import type { DaemonSnapshot, TuiDeps } from "./deps.js";
import { theme } from "./theme.js";
import { Hint, Rule, errorText, plainText, spinnerAt, useClock } from "./ui.js";

type Tone = "ok" | "warn" | "error" | "neutral";
type Check = { tone: Tone; text: string };
type Diagnosis = {
  daemon?: Check;
  claude?: Check;
  admin?: Check;
  bases: string[];
  relaySnapshot?: Check;
  report: string[];
  relayCode?: number;
};
const empty: Diagnosis = { bases: [], report: [] };
const marks = { ok: "✓", warn: "!", error: "✗", neutral: "·" };
const colors = { ok: theme.online, warn: theme.warning, error: theme.error, neutral: theme.muted };

function relayCheck(snap: DaemonSnapshot): Check {
  const states = snap.connect?.relays ?? [];
  const text = snapshotRelayLine(snap, { configured: false, enabled: false, relays: [] });
  if (snap.relayConfigError || states.some((relay) => relay.state === "error")) return { tone: "error", text };
  if (snap.relayFile?.enabled && (!snap.reachable || states.some((relay) => relay.state === "connecting"))) return { tone: "warn", text };
  const file = snap.relayFile;
  const connected = snap.reachable && !snap.unauthorized && file?.enabled && file.relays.length > 0
    && file.relays.every((entry) => entry.base && states.some((relay) => relay.base === entry.base && relay.state === "connected"));
  return { tone: connected ? "ok" : "neutral", text };
}

export function DoctorView({ deps, width, rows, logs, active, toggleLogs, close, commands, popover }: {
  deps: TuiDeps; width: number; rows: number; logs: boolean; active: boolean;
  toggleLogs: () => void; close: () => void; commands: () => void; popover?: ReactNode;
}): React.JSX.Element {
  const [result, setResult] = useState<Diagnosis>(empty);
  const [cycle, setCycle] = useState(0);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [offset, setOffset] = useState<number>();
  const complete = [result.daemon, result.claude, result.admin, result.relayCode].filter((v) => v !== undefined).length;
  const time = useClock(!logs && complete < 4, 80);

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
      const setVersion = (claude: Check): void => update((r) => ({ ...r, claude }));
      if (!deps.claudeVersion) { setVersion({ tone: "warn", text: "版本不可用" }); return; }
      void deps.claudeVersion(signal).then((v) => setVersion({ tone: "ok", text: `${v} · 本机 CLI` }),
        (error: unknown) => setVersion({ tone: "warn", text: `无法读取本机版本 · ${errorText(error)}` }));
    };
    void deps.snapshot(signal, false).then((snap) => {
      const mode = snap.launchd.loaded || snap.hosting === "launchd" ? "launchd 托管"
        : snap.hosting === "attached" ? "随 cr 运行" : "非 launchd 托管";
      const status = snap.unauthorized ? "认证失败" : snap.reachable ? "可达" : "离线";
      const uptime = snap.uptimeMs === undefined ? "时长未知" : formatUptime(snap.uptimeMs);
      update((r) => ({ ...r, relaySnapshot: relayCheck(snap), daemon: { tone: snap.reachable && !snap.unauthorized ? "ok" : "error",
        text: [status, snap.version ?? "版本未知", uptime, mode, snap.error].filter(Boolean).join(" · ") } }));
      const version = snap.claudeCliVersion;
      if (version && version !== "unknown") update((r) => ({ ...r, claude: { tone: "ok", text: version } }));
      else checkLocalClaude();
    }, (error: unknown) => { update((r) => ({ ...r, daemon: { tone: "error", text: errorText(error) } })); checkLocalClaude(); });
    const probeChannels = deps.localChannels ? deps.localChannels(signal) : deps.pair(signal).then((pair) => pair?.bases ?? []);
    void probeChannels.then((bases) => update((r) => ({ ...r, bases, admin: { tone: bases.length ? "ok" : "warn",
      text: bases.length ? `可用 · ${bases.length} 个地址` : "可用 · 无候选地址" } })),
      (error: unknown) => update((r) => ({ ...r, admin: { tone: "error", text: errorText(error) } })));
    const report = (line: string): void => update((r) => ({ ...r, report: [...r.report, ...plainText(line).split("\n")] }));
    void deps.relay(["status"], report, signal).then(
      (relayCode) => update((r) => ({ ...r, relayCode })),
      (error: unknown) => { report(errorText(error)); update((r) => ({ ...r, relayCode: 1 })); },
    );
    return () => controller.abort();
  }, [cycle, deps, logs]);

  const relay: Check | undefined = result.relayCode === undefined ? undefined : result.relayCode !== 0
    ? { tone: "error", text: "诊断失败" } : result.relaySnapshot ?? { tone: "neutral", text: "诊断已完成" };
  const checks: [string, Check | undefined][] = [["Daemon", result.daemon], ["Claude CLI", result.claude], ["Admin Socket", result.admin], ["Relay", relay]];
  const attention = checks.filter(([, check]) => check?.tone === "warn" || check?.tone === "error").length;
  const lines: { text: string; color?: string; bold?: boolean }[] = [];
  const append = (raw: string, color?: string, bold?: boolean): void => {
    for (const text of wrapAnsi(plainText(raw), Math.max(1, width), { hard: true, trim: false }).split("\n")) {
      lines.push({ text, ...(color ? { color } : {}), ...(bold ? { bold } : {}) });
    }
  };
  if (logs) {
    for (const line of logLines) append(line, /error|fail|错误|✗/i.test(line) ? theme.error : theme.text);
    if (!logLines.length) append("（日志为空）", theme.muted);
  } else {
    for (const [label, check] of checks) {
      const mark = check ? marks[check.tone] : spinnerAt(time);
      const title = width >= 55 ? fit(label, 13) : label;
      append(`${mark}  ${title}  ${check?.text ?? "检测中…"}`, check ? colors[check.tone] : theme.muted);
    }
    if (result.bases.length) {
      append("");
      append("本机候选地址", theme.text, true);
      for (const base of result.bases) append(base);
    }
    append("");
    append("Relay · 公网/进程 → 鉴权 → Mac WS", theme.text, true);
    for (const line of result.report) append(line, theme.muted);
  }
  const height = Math.max(1, rows - (popover ? 14 : 5));
  const end = Math.max(0, lines.length - height);
  const start = Math.min(offset ?? (logs ? end : 0), end);
  const scroll = (delta: number): void => {
    const next = Math.min(end, Math.max(0, start + delta * height));
    setOffset(logs && next === end ? undefined : next);
  };
  const switchView = (): void => { setOffset(undefined); toggleLogs(); };
  useInput((input, key) => {
    if (key.escape) close();
    else if (input === "/" || (key.shift && key.tab)) commands();
    else if (key.pageUp) scroll(-1);
    else if (key.pageDown) scroll(1);
  }, { isActive: active });
  const actions = [
    ...(logs ? [{ label: "返回检测", run: switchView }] : [
      { label: "重新检测", run: () => { setOffset(undefined); setCycle((n) => n + 1); } },
      { label: "查看日志", run: switchView },
    ]),
    { label: "返回", run: close },
    ...(end > 0 ? [{ label: "上一页", run: () => scroll(-1) }, { label: "下一页", run: () => scroll(1) }] : []),
  ];
  return (
    <Box flexDirection="column" width={width}>
      <Box justifyContent="space-between">
        <Text bold color={theme.highlight}>{logs ? "daemon 日志" : "连接检测"}</Text>
        <Text color={!logs && attention ? theme.warning : theme.muted}>{logs ? "每秒刷新"
          : `${complete < 4 ? "检测中" : attention ? `${attention} 项需留意` : "已完成"} ${complete}/4`}</Text>
      </Box>
      <Rule width={width} />
      <Box flexDirection="column" minHeight={Math.min(height, 7)}>
        {lines.slice(start, start + height).map((line, i) => <Text key={i} color={line.color ?? theme.text} bold={line.bold === true}>{line.text || " "}</Text>)}
      </Box>
      {popover ?? <>
        <Rule width={width} />
        <ActionBar key={logs ? "logs" : "doctor"} actions={actions} width={width} active={active} />
        <Hint>方向键选择 · Enter 确认{end > 0 && ` · ${start + 1}–${Math.min(lines.length, start + height)}/${lines.length}`}</Hint>
      </>}
    </Box>
  );
}
