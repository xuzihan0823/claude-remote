import { Box, Text, useInput } from "ink";
import { useEffect, useState, type ReactNode } from "react";
import wrapAnsi from "wrap-ansi";

import { fit, formatUptime } from "../format.js";
import { snapshotRelayLine } from "../relay.js";
import { ActionBar } from "./ActionBar.js";
import { summarizeChannels } from "./channels.js";
import type { DaemonSnapshot, TuiDeps } from "./deps.js";
import { useMouseScroll } from "./mouse-scroll.js";
import { theme } from "./theme.js";
import { Hint, Rule, errorText, noticeLine, plainText, spinnerAt, useClock } from "./ui.js";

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
  snapshot?: DaemonSnapshot;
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

export function DoctorView({ deps, width, rows, logs, active, toggleLogs, close, commands, help, popover, chooseConnection, pair, settings, onSidebar, start: startService }: {
  onSidebar?: () => void;
  start: (() => void) | undefined;
  chooseConnection: () => void; pair: () => void; settings: () => void;
  deps: TuiDeps; width: number; rows: number; logs: boolean; active: boolean;
  toggleLogs: () => void; close: () => void; commands: () => void; help: () => void; popover?: ReactNode;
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
      update((r) => ({
        ...r,
        relaySnapshot: relayCheck(snap),
        snapshot: snap,
        daemon: {
          tone: snap.reachable && !snap.unauthorized ? "ok" : "error",
          text: [status, snap.version ?? "版本未知", uptime, mode, snap.error].filter(Boolean).join(" · "),
        },
      }));
      const version = snap.claudeCliVersion;
      if (version && version !== "unknown") update((r) => ({ ...r, claude: { tone: "ok", text: version } }));
      else checkLocalClaude();
    }, (error: unknown) => { update((r) => ({ ...r, daemon: { tone: "error", text: errorText(error) } })); checkLocalClaude(); });
    const probeChannels = deps.localChannels ? deps.localChannels(signal) : deps.pair(signal).then((pair) => pair?.bases ?? []);
    void probeChannels.then((bases) => update((r) => ({
      ...r,
      bases,
      admin: {
        tone: bases.length ? "ok" : "warn",
        text: bases.length ? `可用 · ${bases.length} 个地址` : "可用 · 无候选地址",
      },
    })), (error: unknown) => update((r) => ({ ...r, admin: { tone: "error", text: errorText(error) } })));
    const report = (line: string): void => update((r) => ({ ...r, report: [...r.report, ...plainText(line).split("\n")] }));
    void deps.relay(["status"], report, signal).then(
      (relayCode) => update((r) => ({ ...r, relayCode })),
      (error: unknown) => { report(errorText(error)); update((r) => ({ ...r, relayCode: 1 })); },
    );
    return () => controller.abort();
  }, [cycle, deps, logs]);

  const relay: Check | undefined = result.relayCode === undefined ? undefined : result.relayCode !== 0
    ? { tone: "error", text: "诊断失败" } : result.relaySnapshot ?? { tone: "neutral", text: "诊断已完成" };
  const checks: [string, Check | undefined][] = [
    ["本机服务（Daemon）", result.daemon],
    ["Claude CLI", result.claude],
    ["本机配对通道", result.admin],
    ["Relay 转发", relay],
  ];
  const errorCount = checks.filter(([, check]) => check?.tone === "error").length;
  const warnCount = checks.filter(([, check]) => check?.tone === "warn").length;
  const attention = errorCount + warnCount;

  const channels = summarizeChannels(result.snapshot, deps.listenHost, result.admin?.tone === "ok" ? result.bases : undefined);
  const classifiedBases = result.admin?.tone === "ok" ? channels.entries : [];
  let verdict = `正在检测本机服务与手机通道 (${complete}/4)…`;
  let verdictColor: string = theme.accent;
  if (errorCount > 0) {
    verdict = result.snapshot && !result.snapshot.reachable ? "✗ 本机服务离线，请确认服务已启动"
      : result.snapshot?.unauthorized ? "✗ 访问令牌不匹配，请检查本机配置"
        : relay?.tone === "error" ? "✗ Relay 异常，可重新检测或更换连接方式"
          : `✗ 发现 ${errorCount} 项异常，请查看下方详情或日志`;
    verdictColor = theme.error;
  } else if (complete === 4) {
    if (!channels.hasMobileRoute) {
      verdict = result.snapshot?.embedded?.enabled ? "! " + channels.summary + " · 请在设置中检查节点"
        : "! 服务已运行，但尚无手机远程通道（请配置 Tailscale、Relay 或局域网监听）";
      verdictColor = theme.warning;
    } else {
      verdict = `${attention ? "!" : "✓"} ${channels.summary} · 请在手机上确认连接`;
      verdictColor = attention ? theme.warning : theme.online;
    }
  }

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
    append(verdict, verdictColor, true);
    append("");
    for (const [label, check] of checks) {
      const mark = check ? marks[check.tone] : spinnerAt(time);
      const title = width >= 55 ? fit(label, 19) : label;
      append(`${mark}  ${title}  ${check?.text ?? "检测中…"}`, check ? colors[check.tone] : theme.muted);
    }
    append(`本机地址  ${deps.baseUrl} · WebSocket 加密${deps.e2eeEnabled ? "已启用" : "未启用"}`, theme.muted);
    if (classifiedBases.length) {
      append("");
      append("手机候选地址", theme.text, true);
      for (const entry of classifiedBases) append(`[${entry.badge}] ${entry.url}`);
    }
    append("");
    append("Relay 详细诊断（公网/进程 → 鉴权 → Mac WS）", theme.text, true);
    for (const line of result.report) append(line, theme.muted);
  }
  const height = Math.max(1, rows - (popover ? 14 : 5));
  const end = Math.max(0, lines.length - height);
  const start = Math.min(offset ?? (logs ? end : 0), end);
  const scrollLines = (deltaLines: number): void => {
    const next = Math.min(end, Math.max(0, start + deltaLines));
    setOffset(logs && next === end ? undefined : next);
  };
  const switchView = (): void => { setOffset(undefined); toggleLogs(); };

  useMouseScroll((event) => scrollLines(event.direction === "up" ? -event.lines : event.lines), active && end > 0);

  useInput((input, key) => {
    if (key.escape) close();
    else if (input === "/") commands();
    else if (input === "?") help();
    else if (key.upArrow) scrollLines(-1);
    else if (key.downArrow) scrollLines(1);
    else if (key.pageUp) scrollLines(-height);
    else if (key.pageDown) scrollLines(height);
    else if (key.home) setOffset(0);
    else if (key.end) setOffset(logs ? undefined : end);
  }, { isActive: active });

  const actions = [
    ...(logs ? [{ label: "返回检测", run: switchView }] : [
      { label: "重新检测", run: () => { setOffset(undefined); setCycle((n) => n + 1); } },
      ...(result.daemon?.tone === "error" ? [
        ...(result.snapshot && !result.snapshot.reachable && startService ? [{ label: "启动服务", run: startService }] : []),
        { label: "检查设置", run: settings },
      ]
        : complete === 4 ? [
          ...(channels.hasMobileRoute && result.admin?.tone === "ok" ? [{ label: "手机配对", run: pair }] : []),
          { label: relay?.tone === "error" || channels.hasMobileRoute ? "更换连接方式" : "选择连接方式", run: chooseConnection },
        ] : []),
      { label: "查看日志", run: switchView },
    ]),
    { label: "返回", run: close },
  ];
  return (
    <Box flexDirection="column" width={width}>
      <Box justifyContent="space-between">
        <Text bold color={theme.highlight}>{logs ? "daemon 日志" : "连接检测"}</Text>
        <Text color={!logs && attention ? theme.warning : theme.muted}>
          {logs ? "每秒刷新" : `${complete < 4 ? "检测中" : attention ? `${attention} 项需留意` : "已完成"} ${complete}/4`}
        </Text>
      </Box>
      <Rule width={width} />
      <Box flexDirection="column" minHeight={Math.min(height, 7)}>
        {lines.slice(start, start + height).map((line, i) => (
          <Text key={i} color={line.color ?? theme.text} bold={line.bold === true}>{line.text || " "}</Text>
        ))}
      </Box>
      {popover ?? (
        <>
          <Rule width={width} />
          <ActionBar key={logs ? "logs" : "doctor"} actions={actions} width={width} active={active} onLeftEdge={onSidebar} />
          <Hint>
            {noticeLine(
              `←→ 选按钮 · Enter 确认${end > 0 ? ` · ↑↓/滚轮 滚动 (${start + 1}–${Math.min(lines.length, start + height)}/${lines.length})` : ""} · Esc 返回`,
              width,
            )}
          </Hint>
        </>
      )}
    </Box>
  );
}
