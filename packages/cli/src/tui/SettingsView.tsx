import { Box, Text, useInput } from "ink";
import TextInput from "ink-text-input";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import wrapAnsi from "wrap-ansi";

import type { RelayStatus } from "../api.js";
import { displayWidth, fit } from "../format.js";
import { describeRelayError, relayUrlForBase, snapshotRelayLine } from "../relay.js";
import type { TuiExit } from "./App.js";
import { ActionBar, type MenuAction } from "./ActionBar.js";
import { sortChannels } from "./channels.js";
import type { ConfigKey, ConfigValue, DaemonSnapshot, PairingDetails, TuiDeps } from "./deps.js";
import { useMouseScroll } from "./mouse-scroll.js";
import { RelayForm } from "./RelayForm.js";
import { theme } from "./theme.js";
import { Hint, Rule, Selection, errorText, noticeLine, plainText, spinnerAt, useClock } from "./ui.js";

export type SettingsTab = "settings" | "pair" | "relay";
export type RelayAction = "status" | "on" | "off" | "add" | "remove";

const titles: Record<SettingsTab, string> = {
  settings: "Daemon 配置",
  pair: "手机配对",
  relay: "Relay 节点",
};

type SettingsControls = {
  deps: TuiDeps;
  snap: DaemonSnapshot | undefined;
  width: number;
  rows: number;
  active: boolean;
  close: () => void;
  commands: () => void;
  help: () => void;
  registerCtrlC: (handler: () => boolean) => () => void;
  flash: (message: string) => void;
  popover?: ReactNode;
};

export function SettingsView({ tab, relayAction, finish, refresh, ...props }: SettingsControls & {
  tab: SettingsTab;
  relayAction: RelayAction | undefined;
  finish: (exit: TuiExit) => void;
  refresh: () => void;
}): React.JSX.Element {
  return (
    <Box flexDirection="column">
      <Text bold color={theme.highlight} wrap="truncate-end">{titles[tab]}</Text>
      <Rule width={props.width} />
      {tab === "settings" && <ConfigTab {...props} finish={finish} refresh={refresh} />}
      {tab === "pair" && <PairInfoView {...props} />}
      {tab === "relay" && <RelayTab {...props} initialAction={relayAction} refresh={refresh} />}
      {props.popover}
    </Box>
  );
}

const connectionActions = [
  { action: "tailscale" as const, label: "一键配置 Tailscale", hint: "自动检测可用的 Tailscale 直连地址，必要时配置 HTTPS Serve" },
  { action: "relay" as const, label: "管理 Relay 节点", hint: "添加、诊断、启停或移除自建 Relay 节点" },
];
const resetToken = { action: "token" as const, label: "重置 token", hint: "生成新的访问凭据；旧令牌会失效，已配对手机需重新扫码" };

type ConfigSelectable =
  | (typeof connectionActions)[number]
  | ConfigValue
  | typeof resetToken;

type ConfigRow =
  | { kind: "section"; title: string }
  | { kind: "item"; item: ConfigSelectable; itemIndex: number };

function formatConfigValue(item: ConfigValue): string {
  const raw = item.value ?? item.field.fallback;
  const suffix = item.value === undefined && !item.field.fallback.startsWith("（") ? "（默认）" : "";
  if (item.field.key === "BRIDGE_HOST") {
    if (raw === "127.0.0.1") return `127.0.0.1（仅本机，配合 Tailscale/Relay）${suffix}`;
    if (raw === "0.0.0.0") return `0.0.0.0（允许局域网直连）${suffix}`;
  }
  if (item.field.key === "AUTOSTART") {
    return `${raw === "on" ? "开启（launchd 开机自启）" : "关闭（随 cr 运行）"}${suffix}`;
  }
  return item.value === undefined ? `${item.field.fallback}${suffix}` : item.value;
}

const NETWORK_KEYS: ReadonlySet<ConfigKey> = new Set(["BRIDGE_HOST", "BRIDGE_PORT", "AUTOSTART"]);

function ConfigTab(props: SettingsControls & {
  finish: (exit: TuiExit) => void;
  refresh: () => void;
}): React.JSX.Element {
  const { deps, snap, width, rows, active, close, commands, help, registerCtrlC, flash, finish, refresh, popover } = props;
  const [values, setValues] = useState(deps.config.read);
  const [index, setIndex] = useState(0);
  const [connection, setConnection] = useState<"tailscale" | "relay">();
  const [editing, setEditing] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const applying = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; applying.current?.abort(); };
  }, []);
  const time = useClock(busy, 80);

  const { rowsList, items } = useMemo(() => {
    const byKey = new Map(values.map((v) => [v.field.key, v]));
    const network = (["BRIDGE_HOST", "BRIDGE_PORT", "AUTOSTART"] as const).flatMap((k) => {
      const v = byKey.get(k);
      return v ? [v] : [];
    });
    const other = values.filter((v) => !NETWORK_KEYS.has(v.field.key));

    const builtRows: ConfigRow[] = [];
    const selectables: ConfigSelectable[] = [];
    const pushSection = (title: string, entries: ConfigSelectable[]): void => {
      if (entries.length === 0) return;
      builtRows.push({ kind: "section", title });
      for (const entry of entries) {
        builtRows.push({ kind: "item", item: entry, itemIndex: selectables.length });
        selectables.push(entry);
      }
    };
    pushSection("远程连接", connectionActions);
    pushSection("服务与网络", network);
    pushSection("通知与运行", other);
    pushSection("安全", [resetToken]);
    return { rowsList: builtRows, items: selectables };
  }, [values]);

  const selectedIndex = Math.min(index, Math.max(0, items.length - 1));
  const selected = items[selectedIndex]!;
  const entry = "field" in selected ? selected : undefined;
  const back = (): void => setConnection(undefined);
  const tailscaleReady = useCallback(() => {
    setConnection(undefined);
    refresh();
    flash("已接入 Tailscale · 返回首页按 3 查看手机配对");
  }, [flash, refresh]);

  const apply = async (message: string, reloadTo?: SettingsTab): Promise<void> => {
    setValues(deps.config.read());
    if (!deps.control.available || !snap?.reachable) {
      if (reloadTo) finish({ kind: "reload", then: reloadTo });
      else flash(`${message}，daemon 下次启动时生效`);
      return;
    }
    const controller = new AbortController();
    applying.current = controller;
    setBusy(true);
    try {
      const restart = reloadTo && deps.control.restartConfigured ? deps.control.restartConfigured : deps.control.restart;
      const ready = await restart(controller.signal);
      if (controller.signal.aborted) return;
      if (reloadTo) finish({ kind: "reload", then: reloadTo });
      else flash(ready ? `${message}，daemon 已重启` : `${message}，重启后未检测到 daemon · 连接检测 → 查看日志`);
    } catch (error) {
      if (!controller.signal.aborted) flash(`${message}，重启失败：${errorText(error)}`);
    } finally {
      applying.current = undefined;
      if (!controller.signal.aborted && mounted.current) {
        setBusy(false);
        refresh();
      }
    }
  };

  function save(value: ConfigValue, raw: string): void {
    if (applying.current) return;
    try {
      deps.config.set(value.field, raw);
      setEditing(undefined);
      if (value.field.hosting) finish({ kind: "reload", then: "settings" });
      else void apply(`${value.field.label}${raw.trim() === "" ? "已恢复默认" : "已保存"}`, value.field.affectsCli ? "settings" : undefined);
    } catch (error) {
      flash(errorText(error));
    }
  }

  useEffect(() => {
    if (connection !== undefined) return;
    return registerCtrlC(() => {
      if (editing !== undefined) { setEditing(undefined); return true; }
      if (confirm) { setConfirm(false); return true; }
      return false;
    });
  }, [confirm, connection, editing, registerCtrlC]);

  useInput((input, key) => {
    if (applying.current) return;
    if (confirm) { if (key.escape) setConfirm(false); return; }
    if (editing !== undefined) {
      if (key.escape) setEditing(undefined);
      return;
    }
    if (key.escape) close();
    else if (input === "/") commands();
    else if (input === "?") help();
    else if (key.upArrow) setIndex(Math.max(0, selectedIndex - 1));
    else if (key.downArrow) setIndex(Math.min(items.length - 1, selectedIndex + 1));
    else if ((input === "r" || key.backspace || key.delete) && entry && entry.value !== undefined && !entry.field.hosting) {
      save(entry, "");
    } else if (key.return && !key.ctrl && !key.meta && key.eventType !== "repeat") {
      if ("action" in selected) {
        if (selected.action === "token") setConfirm(true);
        else setConnection(selected.action);
      } else if (selected.field.hosting) {
        save(selected, (selected.value ?? selected.field.fallback) === "on" ? "off" : "on");
      } else {
        setEditing(selected.value ?? "");
      }
    }
  }, { isActive: active && connection === undefined });

  if (connection === "tailscale") return <TailscaleSetup {...props} close={back} complete={tailscaleReady} />;
  if (connection === "relay") return <RelayTab {...props} close={back} initialAction={undefined} refresh={refresh} />;
  if (confirm) {
    return (
      <Box flexDirection="column">
        <Text bold color={theme.warning}>重置 token</Text>
        <Text>旧令牌会失效，已配对的手机需要重新扫码。</Text>
        <ActionBar width={width} active={active} actions={[
          { label: "取消", run: () => setConfirm(false) },
          { label: "确认重置", run: () => {
            setConfirm(false);
            try { deps.config.rotateToken(); void apply("已生成新 token", "pair"); }
            catch (error) { flash(errorText(error)); }
          } },
        ]} />
        <Hint>←→ 选按钮 · Enter 确认 · Esc 取消</Hint>
      </Box>
    );
  }

  const maxRows = Math.max(1, rows - (popover ? 14 : 7));
  const selectedRowIndex = Math.max(0, rowsList.findIndex((row) => row.kind === "item" && row.itemIndex === selectedIndex));
  let start = Math.max(0, selectedRowIndex - maxRows + 1);
  if (start === 1 && rowsList[0]?.kind === "section") start = 0;
  const labelWidth = Math.min(22, Math.floor(width * 0.42));
  const itemHint = "action" in selected
    ? selected.hint
    : `${selected.field.hint}${selected.field.hosting ? "" : "（保存后将自动重启 daemon）"}`;
  const relayStatus = snapshotRelayLine(snap, { configured: false, enabled: false, relays: [] });

  return (
    <Box flexDirection="column">
      {rowsList.slice(start, start + maxRows).map((row) => {
        if (row.kind === "section") {
          return <Text key={`section:${row.title}`} bold color={theme.accent}>── {row.title}</Text>;
        }
        const current = row.itemIndex === selectedIndex;
        const actionItem = "action" in row.item ? row.item : undefined;
        const item = actionItem ? undefined : (row.item as ConfigValue);
        const isRelayRow = actionItem?.action === "relay";
        return (
          <Selection key={actionItem ? actionItem.label : item!.field.key} active={current}>
            <Box>
              <Text color={current ? theme.highlight : theme.text} wrap="truncate-end">
                {item ? fit(item.field.label, labelWidth)
                  : isRelayRow ? fit(actionItem.label, labelWidth) : actionItem!.label}
              </Text>
              {isRelayRow && (
                <Text color={theme.muted} wrap="truncate-end">
                  {noticeLine(relayStatus, Math.max(1, width - labelWidth - 4))}
                </Text>
              )}
              {item && (current && editing !== undefined
                ? (
                  <Box height={1} overflow="hidden" minWidth={0}>
                    <TextInput
                      value={editing}
                      focus={active}
                      onChange={setEditing}
                      placeholder={`留空恢复默认（${item.field.fallback}）`}
                      onSubmit={(raw) => save(item, raw)}
                    />
                  </Box>
                )
                : (
                  <Text color={item.value === undefined ? theme.muted : theme.text} wrap="truncate-end">
                    {noticeLine(formatConfigValue(item), Math.max(1, width - labelWidth - 4))}
                  </Text>
                ))}
            </Box>
          </Selection>
        );
      })}
      <Text color={theme.muted} wrap="truncate-end">{noticeLine(itemHint, width)}</Text>
      {busy ? <Text color={theme.accent}>{spinnerAt(time)} 重启中…</Text>
        : (
          <Hint>
            {editing !== undefined
              ? "Enter 保存 · Esc / Ctrl+C 取消"
              : entry?.field.hosting
                ? "↑↓ 选择 · Enter 切换 · Esc 返回"
                : entry && entry.value !== undefined
                  ? "↑↓ 选择 · Enter 修改 · r 恢复默认 · Esc 返回"
                  : entry
                    ? "↑↓ 选择 · Enter 修改 · Esc 返回"
                    : "↑↓ 选择 · Enter 打开 · Esc 返回"}
          </Hint>
        )}
    </Box>
  );
}

function TailscaleSetup({ deps, width, rows, active, close, commands, help, popover, complete }: SettingsControls & {
  complete: () => void;
}): React.JSX.Element {
  const [attempt, setAttempt] = useState(0);
  const [output, setOutput] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<string>();
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setOutput([]);
    setError(undefined);
    setResult(undefined);
    setOffset(0);
    const report = (line: string): void => {
      const text = plainText(line).trim();
      if (!signal.aborted && text) setOutput((lines) => [...lines.slice(-63), text]);
    };
    void deps.configureTailscale(report, signal).then(({ base, refreshed }) => {
      if (signal.aborted) return;
      if (refreshed) {
        setResult(base);
        setOutput([]);
        setOffset(0);
      } else {
        setError("地址可用，但未能通知 daemon。请重试，或在手机上用此地址和原令牌配对。");
        setOutput([base]);
        setOffset(0);
      }
    }, (reason: unknown) => {
      if (!signal.aborted) { setError(errorText(reason)); setOffset(0); }
    });
    return () => controller.abort();
  }, [attempt, deps]);

  const leave = (): void => { if (result) complete(); else close(); };
  const height = Math.max(1, rows - (popover ? 15 : 6));
  const body = result
    ? `连接方式：${result.startsWith("https:") ? "HTTPS Serve" : "Tailscale IP 直连"}\n连接地址：\n${result}\n\n返回首页按 3 查看手机配对。`
    : [error, ...output].filter(Boolean).join("\n") || "正在检测本机 Tailscale 直连地址；若需配置 HTTPS Serve，将显示浏览器授权链接。";
  const lines = wrapAnsi(body, width, { hard: true, trim: false }).split("\n");
  const maxStart = Math.max(0, lines.length - height);
  const start = Math.min(offset, maxStart);
  const scrollBy = (delta: number): void => setOffset((current) => Math.min(maxStart, Math.max(0, Math.min(current, maxStart) + delta)));

  useMouseScroll((event) => scrollBy(event.direction === "up" ? -event.lines : event.lines), active && maxStart > 0);

  useInput((input, key) => {
    if (key.escape) leave();
    else if (input === "/") commands();
    else if (input === "?") help();
    else if (key.upArrow) scrollBy(-1);
    else if (key.downArrow) scrollBy(1);
    else if (key.pageUp) scrollBy(-height);
    else if (key.pageDown) scrollBy(height);
  }, { isActive: active });

  return (
    <Box flexDirection="column">
      <Text color={result ? theme.online : error ? theme.warning : theme.accent}>{result ? "已接入 Tailscale" : error ? "接入 Tailscale" : "正在接入 Tailscale…"}</Text>
      <Text>{lines.slice(start, start + height).join("\n")}</Text>
      <ActionBar key={result ? "ready" : error ? "retry" : "waiting"} active={active} width={width} actions={[
        ...(error ? [{ label: "重试", run: () => setAttempt((value) => value + 1) }] : []),
        { label: result || error ? "返回" : "取消接入", run: leave },
      ]} />
      <Hint>←→ 选按钮 · Enter 确认{maxStart > 0 ? " · ↑↓/滚轮 滚动" : ""} · Esc 返回</Hint>
    </Box>
  );
}

function PairInfoView({ deps, snap, width, rows, active, close, commands, help, flash, popover }: SettingsControls): React.JSX.Element {
  const [state, setState] = useState<{ details?: PairingDetails; error?: string }>();
  const [cycle, setCycle] = useState(0);
  const [offset, setOffset] = useState(0);
  const [qrOnly, setQrOnly] = useState(false);
  const channelBases = JSON.stringify(snap?.connect?.bases ?? []);
  useEffect(() => {
    setOffset(0);
    setQrOnly(false);
  }, [cycle, deps]);
  useEffect(() => {
    const controller = new AbortController();
    setState(undefined);
    void deps.pair(controller.signal).then(
      (data) => { if (!controller.signal.aborted) setState(data ? { details: data } : {}); },
      (error: unknown) => { if (!controller.signal.aborted) setState({ error: errorText(error) }); },
    );
    return () => controller.abort();
  }, [cycle, deps, channelBases]);

  const details = state?.details;
  const qr = details?.qr?.trimEnd();
  const qrLines = qr?.split("\n") ?? [];
  const height = Math.max(1, rows - (popover ? 16 : 6));
  const relayBases = useMemo(
    () => new Set((snap?.connect?.relays ?? []).flatMap((relay) => (relay.base ? [relay.base] : []))),
    [snap?.connect?.relays],
  );
  const sortedBases = useMemo(
    () => (details ? sortChannels(details.bases, relayBases) : []),
    [details, relayBases],
  );
  const e2eeLine = `端到端加密：${deps.e2eeEnabled ? "已启用" : "未启用"}`;
  const manual = details
    ? [
        e2eeLine,
        "访问令牌（Token）",
        plainText(details.token),
        "可用连接地址（按推荐排序）",
        ...sortedBases.map((entry) => `[${entry.badge}] ${plainText(entry.url)}`),
      ].join("\n")
    : "";
  const lines = wrapAnsi(manual, width, { hard: true, trim: false }).split("\n");
  const qrFits = qrLines.length > 0 && qrLines.length <= height && qrLines.every((line) => displayWidth(plainText(line)) <= width);
  const bothFit = qrFits && qrLines.length + lines.length <= height;
  const canToggle = qrFits && !bothFit;
  const showQrOnly = canToggle && qrOnly;
  const showQr = bothFit || showQrOnly;
  const maxStart = showQrOnly ? 0 : Math.max(0, lines.length - height);
  const start = Math.min(offset, maxStart);
  const scrollBy = (delta: number): void => setOffset((current) => Math.min(maxStart, Math.max(0, Math.min(current, maxStart) + delta)));

  let pairingHint = "请用下方地址和令牌手动配对";
  if (showQr) pairingHint = "用手机相机或 App 扫码 · 二维码含访问凭据";
  else if (!qr) pairingHint = "二维码生成失败，可用下方地址和令牌配对";
  else if (!qrFits) pairingHint = "窗口较窄已切换为文本，放大终端可显示二维码";

  useMouseScroll((event) => scrollBy(event.direction === "up" ? -event.lines : event.lines), active && maxStart > 0 && !showQrOnly);

  useInput((input, key) => {
    if (key.escape) close();
    else if (input === "/") commands();
    else if (input === "?") help();
    else if (!showQrOnly && maxStart > 0) {
      if (key.upArrow) scrollBy(-1);
      else if (key.downArrow) scrollBy(1);
      else if (key.pageUp) scrollBy(-height);
      else if (key.pageDown) scrollBy(height);
      else if (key.home) setOffset(0);
      else if (key.end) setOffset(maxStart);
    }
  }, { isActive: active });

  const copy = (label: string, value: string): void => {
    if (!deps.copyToClipboard) { flash("当前环境不支持剪贴板"); return; }
    void deps.copyToClipboard(value).then(
      () => flash(`已复制${label}`),
      (error: unknown) => flash(`复制失败：${errorText(error)}`),
    );
  };

  return (
    <Box flexDirection="column">
      {state === undefined ? <Hint>正在读取配对信息…</Hint>
        : !details ? <Text color={theme.warning} wrap="truncate-end">{state.error ?? "没有可配对的地址，请先在「配置设置」启用 Tailscale、Relay 或局域网监听"}</Text>
          : (
            <>
              {showQr && <Text>{qr}</Text>}
              {!showQrOnly && <Text>{lines.slice(start, start + height).join("\n")}</Text>}
              <Hint>{pairingHint}{maxStart > 0 && !showQrOnly ? ` · ${start + 1}–${Math.min(lines.length, start + height)}/${lines.length}` : ""}</Hint>
            </>
          )}
      <ActionBar width={width} active={active} actions={[
        { id: "refresh", label: "刷新", run: () => setCycle((value) => value + 1) },
        ...(details ? [{ id: "copy-token", label: "复制令牌", run: () => copy("访问令牌", details.token) }] : []),
        ...(details && sortedBases.length > 0 ? [{ id: "copy-bases", label: "复制地址", run: () => copy("连接地址", sortedBases.map((entry) => entry.url).join("\n")) }] : []),
        ...(canToggle ? [{ id: "display", label: showQrOnly ? "查看地址和令牌" : "查看二维码", run: () => setQrOnly((value) => !value) }] : []),
        { id: "back", label: "返回", run: close },
      ]} />
      <Hint>←→ 选按钮 · Enter 确认{maxStart > 0 && !showQrOnly ? " · ↑↓/滚轮 滚动" : ""} · Esc 返回</Hint>
    </Box>
  );
}

const relayStateLabels: Record<RelayStatus["state"], string> = {
  connected: "已连接",
  connecting: "连接中",
  error: "连接异常",
  disabled: "已停用",
};

function RelayTab({ deps, snap, width, rows, active, close, commands, help, registerCtrlC, refresh, popover, initialAction }: SettingsControls & {
  initialAction: RelayAction | undefined;
  refresh: () => void;
}): React.JSX.Element {
  const [form, setForm] = useState(initialAction === "add");
  const [confirm, setConfirm] = useState<string>();
  const [selection, setSelection] = useState<string>();
  const [output, setOutput] = useState<{ action: RelayAction; lines: string[]; code?: number }>();
  const [offset, setOffset] = useState<number | undefined>();
  const request = useRef<AbortController | undefined>(undefined);
  const busy = output !== undefined && output.code === undefined;
  const time = useClock(busy, 80);
  const file = snap?.relayFile;
  const statuses = snap?.reachable && !snap.unauthorized ? snap.connect?.relays : undefined;
  const liveNodes = new Map<string, RelayStatus>();
  for (const status of statuses ?? []) {
    if (status.base !== undefined) liveNodes.set(relayUrlForBase(status.base), status);
  }
  const configured = new Set(file?.relays.map(({ url }) => url));
  const nodes = [...new Set([...configured, ...liveNodes.keys()])].map((url) => {
    const live = liveNodes.get(url);
    const state = live ? relayStateLabels[live.state]
      : !file?.enabled ? "已停用" : statuses === undefined ? "状态未知" : "尚未加载";
    return { url, state, live, configured: configured.has(url) };
  });
  const run = (action: RelayAction, ...args: string[]): void => {
    if (request.current !== undefined) return;
    const controller = new AbortController();
    request.current = controller;
    setForm(false);
    setOffset(undefined);
    setOutput({ action, lines: [] });
    const report = (line: string): void => {
      if (!controller.signal.aborted) setOutput((value) => value && { ...value, lines: [...value.lines, ...line.split("\n")] });
    };
    const complete = (code: number): void => {
      if (controller.signal.aborted) return;
      request.current = undefined;
      setOutput((value) => value && { ...value, code });
      refresh();
    };
    void deps.relay([action, ...args], report, controller.signal).then(complete, (error: unknown) => {
      report(`✗ ${errorText(error)}`);
      complete(1);
    });
  };

  useEffect(() => {
    if (initialAction && initialAction !== "add" && initialAction !== "remove") run(initialAction);
    return () => { request.current?.abort(); request.current = undefined; };
  }, [deps, initialAction]);

  const actions: (MenuAction & { id: string })[] = [
    ...nodes.map(({ url, state, configured: inConfig }) => ({
      id: url,
      label: `[${state}] ${plainText(url)}${inConfig ? "" : " · 仅 daemon 报告"}`,
      run: () => setConfirm(url),
    })),
    { id: "add", label: "添加 Relay 节点", run: () => setForm(true) },
    { id: "status", label: "诊断节点", run: () => run("status") },
    ...(file?.configured ? [{ id: "toggle", label: file.enabled ? "停用 Relay" : "启用 Relay", run: () => run(file.enabled ? "off" : "on") }] : []),
    { id: "back", label: "返回", run: close },
  ];
  const selected = Math.max(0, actions.findIndex((action) => action.id === selection));
  const available = Math.max(2, rows - (popover ? 16 : 6) - Number(busy));
  const reservedForMenu = Math.min(actions.length, Math.ceil(available / 2));
  const height = Math.min(output?.lines.length ?? 0, available - reservedForMenu);
  const capacity = Math.min(actions.length, available - height);
  const first = Math.max(0, selected - capacity + 1);
  const select = (index: number): void => setSelection(actions[Math.min(actions.length - 1, Math.max(0, index))]?.id);
  const end = Math.max(0, (output?.lines.length ?? 0) - height);
  const start = Math.min(offset ?? end, end);
  const scrollOutput = (delta: number): void => {
    const next = Math.min(end, Math.max(0, start + delta));
    setOffset(next >= end ? undefined : next);
  };

  useEffect(() => {
    return registerCtrlC(() => {
      if (confirm !== undefined) { setConfirm(undefined); return true; }
      if (form) { setForm(false); return true; }
      return false;
    });
  }, [confirm, form, registerCtrlC]);

  useMouseScroll((event) => scrollOutput(event.direction === "up" ? -event.lines : event.lines), active && end > 0 && !form && confirm === undefined);

  useInput((input, key) => {
    if (confirm !== undefined) { if (key.escape) setConfirm(undefined); return; }
    if (key.escape) {
      if (form) setForm(false);
      else close();
      return;
    }
    if (form) return;
    if (input === "/") commands();
    else if (input === "?") help();
    else if (end > 0 && key.pageUp) scrollOutput(-height);
    else if (end > 0 && key.pageDown) scrollOutput(height);
    else if (!request.current) {
      if (key.upArrow) select(selected - 1);
      else if (key.downArrow) select(selected + 1);
      else if (key.pageUp) select(selected - capacity);
      else if (key.pageDown) select(selected + capacity);
      else if (key.home) select(0);
      else if (key.end) select(actions.length - 1);
      else if (key.return && !key.ctrl && !key.meta && key.eventType !== "repeat") actions[selected]?.run();
    }
  }, { isActive: active });

  if (form) return <RelayForm width={width} active={active} save={(url, secret) => run("add", url, secret)} />;
  if (confirm !== undefined) {
    const node = nodes.find(({ url }) => url === confirm);
    const canRemove = node?.configured === true;
    return (
      <Box flexDirection="column">
        <Text bold color={canRemove ? theme.warning : theme.highlight}>{canRemove ? "移除 Relay 节点" : "Relay 节点详情"}</Text>
        <Text>{wrapAnsi(plainText(confirm), Math.max(1, width), { hard: true })}</Text>
        {node && <Text>{node.state}{node.live?.state === "error" ? ` · ${plainText(describeRelayError(node.live.error))}` : ""}</Text>}
        {!canRemove && (node ? (
          <>
            <Text color={theme.muted}>仅由 daemon 报告</Text>
            <Text color={theme.muted}>请检查 daemon 的配置文件或启动环境。</Text>
          </>
        ) : <Text color={theme.muted}>该节点已离开当前列表。</Text>)}
        <ActionBar width={width} active={active} actions={[
          { label: canRemove ? "取消" : "返回", run: () => setConfirm(undefined) },
          ...(canRemove ? [{ label: "确认移除", run: () => {
            setConfirm(undefined);
            run("remove", confirm);
          } }] : []),
        ]} />
        <Hint>{canRemove ? "←→ 选按钮 · Enter 确认 · Esc 取消" : "Enter / Esc 返回"}</Hint>
      </Box>
    );
  }
  const lastVisibleNode = Math.min(nodes.length, first + capacity);
  const range = nodes.length > capacity && first < lastVisibleNode ? ` · ${first + 1}–${lastVisibleNode}` : "";
  const summary = nodes.length > 0 ? `${nodes.length} 个节点${range}${file?.configured && !file.enabled ? " · 配置已停用" : ""}`
    : snap?.relayConfigError ? "Relay 配置无效" : snap === undefined ? "正在读取 Relay 节点…" : "暂无 Relay 节点";
  return (
    <Box flexDirection="column">
      <Hint>{summary}</Hint>
      {snap?.relayConfigError && nodes.length > 0 && <Hint>Relay 配置无效 · 当前显示 daemon 报告的节点</Hint>}
      {actions.slice(first, first + capacity).map((action, i) => (
        <Selection key={action.id} active={active && !busy && selected === first + i}>
          <Text wrap="truncate-end">{action.label}</Text>
        </Selection>
      ))}
      {output && (
        <>
          {output.lines.slice(start, start + height).map((line, i) => (
            <Text key={i} color={line.startsWith("✗") ? theme.error : theme.text} wrap="truncate-end">{noticeLine(line, width)}</Text>
          ))}
          {output.code === undefined && <Text color={theme.accent}>{spinnerAt(time)} 处理中…</Text>}
        </>
      )}
      <Hint>↑↓ 选择 · Enter {selected < nodes.length ? (nodes[selected]?.configured ? "移除" : "详情") : "确认"} · Esc 返回</Hint>
      {end > 0 ? <Hint>PgUp/PgDn/滚轮 查看输出</Hint> : actions.length > capacity && <Hint>PgUp/PgDn 翻页</Hint>}
    </Box>
  );
}
