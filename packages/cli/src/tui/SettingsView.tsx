import { Box, Text, useInput } from "ink";
import TextInput from "ink-text-input";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import wrapAnsi from "wrap-ansi";

import { displayWidth, fit } from "../format.js";
import { snapshotRelayLine } from "../relay.js";
import type { TuiExit } from "./App.js";
import { ActionBar, type MenuAction } from "./ActionBar.js";
import type { ConfigValue, DaemonSnapshot, PairingDetails, TuiDeps } from "./deps.js";
import { RelayForm } from "./RelayForm.js";
import { theme } from "./theme.js";
import { Hint, Rule, Selection, errorText, noticeLine, plainText, spinnerAt, useClock } from "./ui.js";

const tabs = [
  { id: "settings", label: "Daemon 配置" },
  { id: "pair", label: "手机配对" },
  { id: "relay", label: "Relay 节点" },
] as const;
export type SettingsTab = (typeof tabs)[number]["id"];
export type RelayAction = "status" | "on" | "off" | "add" | "remove";

type SettingsControls = {
  deps: TuiDeps;
  snap: DaemonSnapshot | undefined;
  width: number;
  rows: number;
  active: boolean;
  close: () => void;
  commands: () => void;
  switchTab: (delta: number) => void;
  flash: (message: string) => void;
  popover?: ReactNode;
};

export function SettingsView({ tab, relayAction, selectTab, finish, refresh, ...props }: Omit<SettingsControls, "switchTab"> & {
  tab: SettingsTab;
  relayAction: RelayAction | undefined;
  selectTab: (tab: SettingsTab) => void;
  finish: (exit: TuiExit) => void;
  refresh: () => void;
}): React.JSX.Element {
  const selected = tabs.findIndex(({ id }) => id === tab);
  const switchTab = (delta: number): void => selectTab(tabs[(selected + delta + tabs.length) % tabs.length]!.id);
  const controls = { ...props, switchTab };
  return (
    <Box flexDirection="column">
      <Box gap={props.width < 48 ? 1 : 3}>
        {tabs.map(({ id, label }) => (
          <Text key={id} bold={id === tab} color={id === tab ? theme.highlight : theme.muted} wrap="truncate-end">
            {id === tab ? "▎ " : ""}{label}
          </Text>
        ))}
      </Box>
      <Rule width={props.width} />
      {tab === "settings" && <ConfigTab {...controls} finish={finish} refresh={refresh} />}
      {tab === "pair" && <PairTab {...controls} />}
      {tab === "relay" && <RelayTab {...controls} initialAction={relayAction} refresh={refresh} />}
      {props.popover}
    </Box>
  );
}

const connectionActions = [
  { action: "tailscale", label: "一键配置 Tailscale", hint: "为本机创建或复用 Tailscale 私有 HTTPS 地址" },
  { action: "relay", label: "添加 Relay 节点", hint: "输入 Relay 地址和密钥，检查连接并保存" },
] as const;
const resetToken = { action: "token", label: "重置 token", hint: "生成新的访问凭据" } as const;

function ConfigTab(props: SettingsControls & {
  finish: (exit: TuiExit) => void;
  refresh: () => void;
}): React.JSX.Element {
  const { deps, snap, width, rows, active, close, commands, switchTab, flash, finish, refresh, popover } = props;
  const [values, setValues] = useState(deps.config.read);
  const [index, setIndex] = useState(0);
  const [connection, setConnection] = useState<(typeof connectionActions)[number]["action"]>();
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
  const fields = values.flatMap((value) => [value, ...(value.value === undefined ? [] : [
    { action: "default" as const, label: `恢复${value.field.label}默认值`, hint: `默认值为 ${value.field.fallback}`, value },
  ])]);
  const items = [...connectionActions, ...fields, resetToken, { action: "back" as const, label: "返回首页", hint: "返回控制台首页" }];
  const selectedIndex = Math.min(index, items.length - 1);
  const selected = items[selectedIndex]!;
  const entry = "field" in selected ? selected : undefined;
  const back = (): void => setConnection(undefined);
  const tailscaleReady = useCallback(() => {
    setConnection(undefined);
    refresh();
    flash("已接入 Tailscale · Tab 查看手机配对");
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
      else flash(ready ? `${message}，daemon 已重启` : `${message}，重启后未检测到 daemon · 检测 → 查看日志`);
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
      else void apply(`${value.field.label} ${raw.trim() === "" ? "已恢复默认" : "已保存"}`, value.field.affectsCli ? "settings" : undefined);
    } catch (error) {
      flash(errorText(error));
    }
  }

  useInput((input, key) => {
    if (applying.current) return;
    if (confirm) { if (key.escape) setConfirm(false); return; }
    if (editing !== undefined) {
      if (key.escape) setEditing(undefined);
      return;
    }
    if (key.escape) close();
    else if (input === "/") commands();
    else if (key.tab) switchTab(key.shift ? -1 : 1);
    else if (key.rightArrow) switchTab(1);
    else if (key.leftArrow) switchTab(-1);
    else if (key.upArrow) setIndex(Math.max(0, selectedIndex - 1));
    else if (key.downArrow) setIndex(Math.min(items.length - 1, selectedIndex + 1));
    else if (key.return && !key.ctrl && !key.meta && key.eventType !== "repeat") {
      if ("action" in selected) {
        if (selected.action === "token") setConfirm(true);
        else if (selected.action === "back") close();
        else if (selected.action === "default") { setIndex(selectedIndex - 1); save(selected.value, ""); }
        else setConnection(selected.action);
      } else if (selected.field.hosting) save(selected, (selected.value ?? selected.field.fallback) === "on" ? "off" : "on");
      else setEditing(selected.value ?? "");
    }
  }, { isActive: active && connection === undefined });
  if (connection === "tailscale") return <TailscaleSetup {...props} close={back} complete={tailscaleReady} />;
  if (connection === "relay") return <RelayTab {...props} close={back} initialAction="add" addOnly />;
  if (confirm) return (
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
      <Hint>方向键选择 · Enter 确认</Hint>
    </Box>
  );
  const maxRows = Math.max(1, rows - (popover ? 14 : 7));
  const start = Math.max(0, selectedIndex - maxRows + 1);
  const labelWidth = Math.min(22, Math.floor(width * 0.45));
  return (
    <Box flexDirection="column">
      {items.slice(start, start + maxRows).map((row, i) => {
        const current = i + start === selectedIndex;
        const item = "field" in row ? row : undefined;
        return (
          <Selection key={"action" in row ? row.label : row.field.key} active={current}>
            <Box>
              <Text color={current ? theme.highlight : theme.text} wrap="truncate-end">{"action" in row ? row.label : fit(row.field.label, labelWidth)}</Text>
              {item && (current && editing !== undefined
                ? <Box height={1} overflow="hidden" minWidth={0}>
                    <TextInput value={editing} focus={active} onChange={setEditing}
                      placeholder={`留空恢复默认（${item.field.fallback}）`} onSubmit={(raw) => save(item, raw)} />
                  </Box>
                : <Text color={item.value === undefined ? theme.muted : theme.text} wrap="truncate-end">
                    {noticeLine(item.value ?? `${item.field.fallback}  默认`, width - labelWidth - 4)}
                  </Text>)}
            </Box>
          </Selection>
        );
      })}
      <Hint>relay  {snapshotRelayLine(snap, { configured: false, enabled: false, relays: [] })}</Hint>
      <Text color={theme.muted} wrap="truncate-end">
        {noticeLine("action" in selected ? selected.hint : selected.field.hint, width)}
      </Text>
      {busy ? <Text color={theme.accent}>{spinnerAt(time)} 重启中…</Text>
        : <Hint>{editing !== undefined ? "Enter 保存 · Esc 取消"
          : entry ? "↑↓ 选择 · Enter 修改 · Tab 切换 · Esc 返回" : "↑↓ 选择 · Enter 打开 · Tab 切换 · Esc 返回"}</Hint>}
    </Box>
  );
}

function PairTab(props: SettingsControls): React.JSX.Element {
  const [settingUp, setSettingUp] = useState(false);
  const { flash } = props;
  const complete = useCallback(() => {
    setSettingUp(false);
    flash("已接入 Tailscale");
  }, [flash]);
  return settingUp
    ? <TailscaleSetup {...props} close={() => setSettingUp(false)} complete={complete} />
    : <PairInfoView {...props} configure={() => setSettingUp(true)} />;
}

function TailscaleSetup({ deps, width, rows, active, close, commands, switchTab, popover, complete }: SettingsControls & {
  complete: () => void;
}): React.JSX.Element {
  const [attempt, setAttempt] = useState(0);
  const [output, setOutput] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setOutput([]);
    setError(undefined);
    setOffset(0);
    const report = (line: string): void => {
      const text = plainText(line).trim();
      if (!signal.aborted && text) setOutput((lines) => [...lines.slice(-63), text]);
    };
    void deps.configureTailscale(report, signal).then(({ base, refreshed }) => {
      if (signal.aborted) return;
      if (refreshed) complete();
      else {
        setError("地址已保存，但未能通知 daemon。请重试，或在手机上用此地址和原令牌配对。");
        setOutput([base]);
        setOffset(0);
      }
    }, (reason: unknown) => {
      if (!signal.aborted) { setError(errorText(reason)); setOffset(0); }
    });
    return () => controller.abort();
  }, [attempt, deps, complete]);

  const height = Math.max(1, rows - (popover ? 15 : 5));
  const body = [error, ...output].filter(Boolean).join("\n") || "首次启用时，请在浏览器打开 Tailscale 提供的授权链接。";
  const lines = wrapAnsi(body, width, { hard: true, trim: false }).split("\n");
  const maxStart = Math.max(0, lines.length - height);
  const start = Math.min(offset, maxStart);
  useInput((input, key) => {
    if (key.escape) close();
    else if (input === "/") commands();
    else if (key.tab) switchTab(key.shift ? -1 : 1);
    else if (key.pageUp) setOffset(Math.max(0, start - height));
    else if (key.pageDown) setOffset(Math.min(maxStart, start + height));
  }, { isActive: active });
  return (
    <Box flexDirection="column">
      <Text color={error ? theme.warning : theme.accent}>{error ? "接入 Tailscale" : "正在接入 Tailscale…"}</Text>
      <Text>{lines.slice(start, start + height).join("\n")}</Text>
      <ActionBar key={error ? "retry" : "waiting"} active={active} width={width} actions={[
        ...(error ? [{ label: "重试", run: () => setAttempt((value) => value + 1) }] : []),
        { label: error ? "返回" : "取消接入", run: close },
        ...(maxStart ? [{ label: "上一页", run: () => setOffset(Math.max(0, start - height)) },
          { label: "下一页", run: () => setOffset(Math.min(maxStart, start + height)) }] : []),
      ]} />
      <Hint>←→ 选择 · Enter 确认 · Tab 切换</Hint>
    </Box>
  );
}

function PairInfoView({ deps, width, rows, active, close, commands, switchTab, popover, configure }: SettingsControls & {
  configure: () => void;
}): React.JSX.Element {
  const [state, setState] = useState<{ details?: PairingDetails; error?: string }>();
  const [cycle, setCycle] = useState(0);
  const [offset, setOffset] = useState(0);
  const [qrOnly, setQrOnly] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setState(undefined);
    setOffset(0);
    setQrOnly(false);
    void deps.pair(controller.signal).then(
      (data) => { if (!controller.signal.aborted) setState(data ? { details: data } : {}); },
      (error: unknown) => { if (!controller.signal.aborted) setState({ error: errorText(error) }); },
    );
    return () => controller.abort();
  }, [cycle, deps]);
  const details = state?.details;
  const qr = details?.qr?.trimEnd();
  const qrLines = qr?.split("\n") ?? [];
  const height = Math.max(1, rows - (popover ? 15 : 5));
  const manual = details ? ["令牌（Token）", plainText(details.token), "地址", ...details.bases.map(plainText)].join("\n") : "";
  const lines = wrapAnsi(manual, width, { hard: true, trim: false }).split("\n");
  const qrFits = qrLines.length > 0 && qrLines.length <= height && qrLines.every((line) => displayWidth(plainText(line)) <= width);
  const bothFit = qrFits && qrLines.length + lines.length <= height;
  const canToggle = qrFits && !bothFit;
  const showQrOnly = canToggle && qrOnly;
  const showQr = bothFit || showQrOnly;
  const maxStart = Math.max(0, lines.length - height);
  const start = Math.min(offset, maxStart);
  let pairingHint = "用地址和令牌手动配对";
  if (showQr) pairingHint = "用手机相机扫码 · 二维码含访问凭据";
  else if (!qr) pairingHint = "二维码生成失败，可用地址和令牌配对";
  else if (!qrFits) pairingHint = "可手动配对，放大终端可扫码";
  useInput((input, key) => {
    if (key.escape) close();
    else if (input === "/") commands();
    else if (key.tab) switchTab(key.shift ? -1 : 1);
    else if (key.pageUp) setOffset(Math.max(0, start - height));
    else if (key.pageDown) setOffset(Math.min(maxStart, start + height));
  }, { isActive: active });
  return (
    <Box flexDirection="column">
      {state === undefined ? <Hint>正在读取配对信息…</Hint>
        : !details ? <Text color={theme.warning} wrap="truncate-end">{state.error ?? "没有可配对的地址，请检查本机通道或添加 Relay"}</Text>
          : <>
              {showQr && <Text>{qr}</Text>}
              {!showQrOnly && <Text>{lines.slice(start, start + height).join("\n")}</Text>}
              <Hint>{pairingHint}</Hint>
            </>}
      <ActionBar width={width} active={active} actions={[
        { label: "刷新", run: () => setCycle((value) => value + 1) },
        ...(canToggle ? [{ id: "display", label: showQrOnly ? "查看地址和令牌" : "查看二维码", run: () => setQrOnly((value) => !value) }] : []),
        { label: "接入 Tailscale", run: configure },
        { label: "返回", run: close },
        ...(maxStart && !showQrOnly ? [{ label: "上一页", run: () => setOffset(Math.max(0, start - height)) },
          { label: "下一页", run: () => setOffset(Math.min(maxStart, start + height)) }] : []),
      ]} />
      <Hint>←→ 选择 · Enter 确认 · Tab 切换</Hint>
    </Box>
  );
}

function RelayTab({ deps, snap, width, rows, active, close, commands, switchTab, refresh, popover, initialAction, addOnly = false }: SettingsControls & {
  initialAction: RelayAction | undefined;
  refresh: () => void;
  addOnly?: boolean;
}): React.JSX.Element {
  const [form, setForm] = useState(initialAction === "add");
  const [confirm, setConfirm] = useState<string>();
  const [index, setIndex] = useState(0);
  const [output, setOutput] = useState<{ action: RelayAction; lines: string[]; code?: number }>();
  const [offset, setOffset] = useState<number | undefined>();
  const request = useRef<AbortController | undefined>(undefined);
  const time = useClock(output?.code === undefined && output !== undefined, 80);
  const entries = addOnly ? [] : snap?.relayFile?.relays ?? [];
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
  // Commands mount a fresh panel. Cleanup invalidates callbacks from its previous request.
  useEffect(() => {
    if (initialAction && initialAction !== "add" && initialAction !== "remove") run(initialAction);
    return () => { request.current?.abort(); request.current = undefined; };
  }, [deps, initialAction]);

  const actions: MenuAction[] = [
    { label: "添加 Relay 节点", run: () => setForm(true) },
    { label: "诊断节点", run: () => run("status") },
    { label: snap?.relayFile?.enabled ? "停用 Relay" : "启用 Relay", run: () => run(snap?.relayFile?.enabled ? "off" : "on") },
    ...entries.map((entry) => {
      const state = snap?.connect?.relays.find((relay) => entry.base !== undefined && relay.base === entry.base)?.state;
      const status = state === "connected" ? "已连接" : state === "connecting" ? "连接中" : state === "error" ? "连接异常" : "";
      return { id: entry.url, label: `移除节点  ${plainText(entry.url)}${status ? ` · ${status}` : ""}`, run: () => setConfirm(entry.url) };
    }),
    { label: "返回", run: close },
  ];
  const selected = Math.min(index, actions.length - 1);
  const capacity = addOnly ? 0 : Math.max(1, Math.min(actions.length, Math.floor((rows - 5) / 2)));
  const first = Math.max(0, selected - capacity + 1);
  const height = Math.max(1, rows - capacity - (popover ? 16 : 8));
  const end = Math.max(0, (output?.lines.length ?? 0) - height);
  const start = Math.min(offset ?? end, end);
  useInput((input, key) => {
    if (confirm !== undefined) { if (key.escape) setConfirm(undefined); return; }
    if (key.escape) {
      if (form && !addOnly) setForm(false);
      else close();
      return;
    }
    if (form) return;
    if (input === "/") commands();
    else if (key.tab) switchTab(key.shift ? -1 : 1);
    else if (!addOnly && key.rightArrow) switchTab(1);
    else if (!addOnly && key.leftArrow) switchTab(-1);
    else if (key.pageUp) setOffset(Math.max(0, start - height));
    else if (key.pageDown) setOffset(start + height >= end ? undefined : start + height);
    else if (!addOnly && !request.current) {
      if (key.upArrow) setIndex((selected + actions.length - 1) % actions.length);
      else if (key.downArrow) setIndex((selected + 1) % actions.length);
      else if (key.return && !key.ctrl && !key.meta && key.eventType !== "repeat") actions[selected]?.run();
    }
  }, { isActive: active });
  if (form) return <RelayForm width={width} active={active} save={(url, secret) => run("add", url, secret)} />;
  if (confirm !== undefined) return (
    <Box flexDirection="column">
      <Text bold color={theme.warning}>移除 Relay 节点</Text>
      <Text>{plainText(confirm)}</Text>
      <ActionBar width={width} active={active} actions={[
        { label: "取消", run: () => setConfirm(undefined) },
        { label: "确认移除", run: () => {
          setConfirm(undefined);
          if (entries.some((entry) => entry.url === confirm)) run("remove", confirm);
        } },
      ]} />
      <Hint>方向键选择 · Enter 确认</Hint>
    </Box>
  );
  return (
    <Box flexDirection="column">
      {addOnly ? <Text bold>添加 Relay 节点</Text> : <>
        <Hint>Relay {snapshotRelayLine(snap, { configured: false, enabled: false, relays: [] })}</Hint>
        {actions.slice(first, first + capacity).map((action, i) => (
          <Selection key={action.id ?? action.label} active={active && !request.current && selected === first + i}>
            <Text wrap="truncate-end">{action.label}</Text>
          </Selection>
        ))}
      </>}
      {output && <>
        {output.lines.slice(start, start + height).map((line, i) => (
          <Text key={i} color={line.startsWith("✗") ? theme.error : theme.text} wrap="truncate-end">{noticeLine(line, width)}</Text>
        ))}
        {output.code === undefined && <Text color={theme.accent}>{spinnerAt(time)} 处理中…</Text>}
      </>}
      {addOnly && <ActionBar width={width} active={active} actions={[
        ...(output?.code !== undefined && output.code !== 0 ? [{ label: "重试", run: () => setForm(true) }] : []),
        { label: output?.code === undefined ? "取消" : "返回配置", run: close },
      ]} />}
      <Hint>↑↓ 选择 · Enter 确认 · Tab 切换{end > 0 ? " · PgUp/PgDn 翻页" : ""}</Hint>
    </Box>
  );
}
