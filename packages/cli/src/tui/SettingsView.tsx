import { Box, Text, useInput } from "ink";
import TextInput from "ink-text-input";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import wrapAnsi from "wrap-ansi";

import { displayWidth, fit } from "../format.js";
import { snapshotRelayLine } from "../relay.js";
import type { TuiExit } from "./App.js";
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
  const items = [...connectionActions, ...values, resetToken];
  const selected = items[index]!;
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
      else flash(ready ? `${message}，daemon 已重启` : `${message}，重启后未检测到 daemon · /logs 查看日志`);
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
    if (confirm) {
      setConfirm(false);
      if (input !== "y" || key.ctrl || key.meta || key.eventType === "repeat") { flash("已取消"); return; }
      try {
        deps.config.rotateToken();
        void apply("已生成新 token", "pair");
      } catch (error) { flash(errorText(error)); }
      return;
    }
    if (editing !== undefined) {
      if (key.escape) setEditing(undefined);
      return;
    }
    if (key.escape || input === "q") close();
    else if (input === "/" || (key.shift && key.tab)) commands();
    else if (key.tab || key.rightArrow) switchTab(1);
    else if (key.leftArrow) switchTab(-1);
    else if (key.upArrow || input === "k") setIndex((i) => Math.max(0, i - 1));
    else if (key.downArrow || input === "j") setIndex((i) => Math.min(items.length - 1, i + 1));
    else if (key.return && !key.ctrl && !key.meta && key.eventType !== "repeat") {
      if ("action" in selected) {
        if (selected.action === "token") setConfirm(true);
        else setConnection(selected.action);
      } else if (selected.field.hosting) save(selected, (selected.value ?? selected.field.fallback) === "on" ? "off" : "on");
      else setEditing(selected.value ?? "");
    } else if (input === "d" && entry?.value !== undefined) save(entry, "");
  }, { isActive: active && connection === undefined });
  if (connection === "tailscale") return <TailscaleSetup {...props} close={back} complete={tailscaleReady} />;
  if (connection === "relay") return <RelayTab {...props} close={back} initialAction="add" addOnly />;
  const maxRows = Math.max(1, rows - (popover ? 14 : 7));
  const start = Math.max(0, index - maxRows + 1);
  const labelWidth = Math.min(22, Math.floor(width * 0.45));
  return (
    <Box flexDirection="column">
      {items.slice(start, start + maxRows).map((row, i) => {
        const current = i + start === index;
        const item = "field" in row ? row : undefined;
        return (
          <Selection key={"action" in row ? row.action : row.field.key} active={current}>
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
      <Text color={confirm ? theme.warning : theme.muted} wrap="truncate-end">
        {confirm ? "旧 token 会失效，手机需重新扫码。按 y 确认，其他键取消"
          : noticeLine("action" in selected ? selected.hint : selected.field.hint, width)}
      </Text>
      {busy ? <Text color={theme.accent}>{spinnerAt(time)} 重启中…</Text>
        : <Hint>{editing !== undefined ? "Enter 保存 · Esc 取消"
          : entry ? "↑↓ 选择 · Enter 修改 · d 恢复默认 · Tab 切换 · Esc 返回" : "↑↓ 选择 · Enter 打开 · Tab 切换 · Esc 返回"}</Hint>}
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

  const height = Math.max(1, rows - (popover ? 14 : 4));
  const body = [error, ...output].filter(Boolean).join("\n") || "首次启用时，请在浏览器打开 Tailscale 提供的授权链接。";
  const lines = wrapAnsi(body, width, { hard: true, trim: false }).split("\n");
  const maxStart = Math.max(0, lines.length - height);
  const start = Math.min(offset, maxStart);
  useInput((input, key) => {
    if (key.escape || input === "q") close();
    else if (input === "/" || (key.shift && key.tab)) commands();
    else if (key.tab || key.rightArrow) switchTab(1);
    else if (key.leftArrow) switchTab(-1);
    else if (key.pageUp) setOffset(Math.max(0, start - height));
    else if (key.pageDown) setOffset(Math.min(maxStart, start + height));
    else if ((key.return || input === "t") && error && !key.ctrl && !key.meta && key.eventType !== "repeat") setAttempt((value) => value + 1);
  }, { isActive: active });
  return (
    <Box flexDirection="column">
      <Text color={error ? theme.warning : theme.accent}>{error ? "接入 Tailscale" : "正在接入 Tailscale…"}</Text>
      <Text>{lines.slice(start, start + height).join("\n")}</Text>
      <Hint>{error ? "Enter 重试 · Esc 返回" : "Esc 取消"}{maxStart > 0 && " · PgUp/PgDn 翻页"}</Hint>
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
  const height = Math.max(1, rows - (popover ? 14 : 4));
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
    if (key.escape || input === "q") close();
    else if (input === "/" || (key.shift && key.tab)) commands();
    else if (key.tab || key.rightArrow) switchTab(1);
    else if (key.leftArrow) switchTab(-1);
    else if (input === "t" && !key.ctrl && !key.meta && key.eventType !== "repeat") configure();
    else if (input === "r") setCycle((value) => value + 1);
    else if (input === "m" && canToggle) setQrOnly((value) => !value);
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
      <Hint>
        {"t 接入 Tailscale · "}
        {canToggle && (showQrOnly ? "m 地址和令牌 · " : "m 二维码 · ")}
        {maxStart > 0 && !showQrOnly && "PgUp/PgDn 翻页 · "}
        r 刷新 · Tab 切换 · / 命令 · Esc 返回
      </Hint>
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
  const selected = Math.min(index, Math.max(0, entries.length - 1));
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

  const capacity = Math.max(1, Math.min(entries.length, Math.floor((rows - 9) / 2)));
  const first = Math.max(0, selected - capacity + 1);
  const height = Math.max(1, rows - Math.min(entries.length, capacity) - (popover ? 15 : 8));
  const end = Math.max(0, (output?.lines.length ?? 0) - height);
  const start = Math.min(offset ?? end, end);
  useInput((input, key) => {
    if (confirm !== undefined) {
      setConfirm(undefined);
      if (input === "y" && !key.ctrl && !key.meta && key.eventType !== "repeat") run("remove", confirm);
      return;
    }
    if (key.escape) {
      if (form && !addOnly) setForm(false);
      else close();
      return;
    }
    if (form) return;
    if (input === "/" || (key.shift && key.tab)) commands();
    else if (key.tab || key.rightArrow) switchTab(1);
    else if (key.leftArrow) switchTab(-1);
    else if (input === "q") close();
    else if (key.pageUp) setOffset(Math.max(0, start - height));
    else if (key.pageDown) setOffset(start + height >= end ? undefined : start + height);
    else if (addOnly) {
      if (key.return && key.eventType !== "repeat" && request.current === undefined && output?.code !== undefined) {
        if (output.code === 0) close();
        else setForm(true);
      }
    } else if (key.upArrow || input === "k") setIndex(Math.max(0, selected - 1));
    else if (key.downArrow || input === "j") setIndex(Math.min(entries.length - 1, selected + 1));
    else if (request.current === undefined) {
      if (input === "a") setForm(true);
      else if (input === "g" || key.return) run("status");
      else if (input === "e") run(snap?.relayFile?.enabled ? "off" : "on");
      else if (input === "d") setConfirm(entries[selected]?.url);
    }
  }, { isActive: active });
  if (form) return <RelayForm width={width} active={active} save={(url, secret) => run("add", url, secret)} />;
  return (
    <Box flexDirection="column">
      {addOnly && <Text bold>添加 Relay 节点</Text>}
      {entries.slice(first, first + capacity).map((entry, i) => {
        const state = snap?.connect?.relays.find((relay) => relay.base === entry.base && entry.base !== undefined)?.state;
        return (
          <Selection key={entry.url} active={i + first === selected}>
            <Text wrap="truncate-end"><Text color={state === "connected" ? theme.online : state === "error" ? theme.error : theme.muted}>
              {state === "connected" ? "●" : state === "connecting" ? "◐" : "○"}</Text> {plainText(entry.url)}</Text>
          </Selection>
        );
      })}
      <Hint>Relay {snapshotRelayLine(snap, { configured: false, enabled: false, relays: [] })}</Hint>
      {output && <>
        {output.lines.slice(start, start + height).map((line, i) => (
          <Text key={i} color={line.startsWith("✗") ? theme.error : theme.text} wrap="truncate-end">{noticeLine(line, width)}</Text>
        ))}
        {output.code === undefined && <Text color={theme.accent}>{spinnerAt(time)} 处理中…</Text>}
      </>}
      {addOnly ? <Hint>{output?.code === undefined ? "Esc 返回配置" : output.code === 0 ? "Enter 返回配置" : "Enter 重试 · Esc 返回配置"}</Hint>
        : confirm !== undefined ? <Text color={theme.warning} wrap="truncate-end">移除 {plainText(confirm)}？按 y 确认</Text>
        : <Hint>a 添加 · e 启用/停用 · d 移除 · g 诊断 · Tab 切换 · Esc 返回</Hint>}
    </Box>
  );
}
