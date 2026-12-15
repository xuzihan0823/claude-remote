import { isIPv4 } from "node:net";

import { Box, Text, useInput } from "ink";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import wrapAnsi from "wrap-ansi";

import type { RelayStatus } from "../api.js";
import { displayWidth } from "../format.js";
import { describeRelayError, relayUrlForBase } from "../relay.js";
import type { TuiExit } from "./App.js";
import { ActionBar, type MenuAction } from "./ActionBar.js";
import { sortChannels } from "./channels.js";
import { EmbeddedSetup } from "./EmbeddedSetup.js";
import type { ConfigValue, DaemonSnapshot, PairingDetails, TuiDeps } from "./deps.js";
import { useLanguage, type Language } from "./language.js";
import { useMouseScroll } from "./mouse-scroll.js";
import { RelayForm } from "./RelayForm.js";
import { SettingsPanel, settingsItems, settingsText } from "./SettingsPanel.js";
import { theme } from "./theme.js";
import { Hint, Rule, Selection, errorText, noticeLine, plainText, spinnerAt, useClock } from "./ui.js";

export type SettingsTab = "settings" | "connect" | "pair" | "relay";
export type RelayAction = "status" | "on" | "off" | "add" | "remove";

const titles: Record<SettingsTab, string> = {
  settings: "Settings",
  connect: "连接 iPhone",
  pair: "手机配对",
  relay: "Relay 节点",
};

type SettingsControls = {
  columns: number;
  deps: TuiDeps;
  openPair: (base?: string, embedded?: true) => void;
  requireEmbedded: boolean;
  done: () => void;
  diagnose: () => void;
  chooseConnection: () => void;
  tailscaleBase: string | undefined;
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
  onSidebar?: (() => void) | undefined;
};

export function SettingsView({ tab, relayAction, finish, refresh, ...props }: SettingsControls & {
  tab: SettingsTab;
  relayAction: RelayAction | undefined;
  finish: (exit: TuiExit) => void;
  refresh: () => void;
}): React.JSX.Element {
  if (tab === "settings") return <ConfigTab {...props} guided={false} finish={finish} refresh={refresh} />;
  return (
    <Box flexDirection="column">
      <Text bold color={theme.highlight} wrap="truncate-end">{titles[tab]}</Text>
      <Rule width={props.width} />
      {tab === "connect" && <ConfigTab {...props} guided finish={finish} refresh={refresh} />}
      {tab === "pair" && <PairInfoView {...props} />}
      {tab === "relay" && <RelayTab {...props} initialAction={relayAction} refresh={refresh} />}
      {props.popover}
    </Box>
  );
}

const guidedActions = [
  { action: "tailscale", label: "外出使用 · Tailscale", hint: "手机与主机加入同一 Tailscale 网络" },
  { action: "lan", label: "同一局域网", hint: "连接同一 Wi-Fi，设置主机监听地址" },
  { action: "relay", label: "自建中转 · Relay", hint: "添加或管理自己的 Relay 服务器" },
] as const;
const builtIn = { action: "embedded" as const, label: "内置 Tailscale", hint: "Mac 无需安装客户端，授权后扫码" };
const systemClient = { action: "tailscale" as const, label: "系统 Tailscale", hint: "使用已安装的客户端，自动检测直连或 HTTPS Serve" };

function ConfigTab(props: SettingsControls & {
  guided: boolean;
  finish: (exit: TuiExit) => void;
  refresh: () => void;
}): React.JSX.Element {
  const { guided, deps, snap, width, rows, active, close, commands, help, registerCtrlC, flash, finish, refresh, popover, onSidebar } = props;
  const language = useLanguage();
  const t = settingsText(language);
  const [values, setValues] = useState(deps.config.read);
  const [index, setIndex] = useState(0);
  const [connection, setConnection] = useState<"embedded" | "tailscale" | "relay" | "lan">();
  const [editing, setEditing] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const applying = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; applying.current?.abort(); };
  }, []);
  const node = snap?.embedded;
  const note = node?.helperMissing ? "未安装助手" : node?.base ? "已就绪" : node?.enabled ? "已启用" : node ? "推荐" : "";
  const embedded = { ...builtIn, label: note ? builtIn.label + "  ·  " + note : builtIn.label,
    hint: node?.helperMissing ? "当前安装包缺少节点助手，可使用系统客户端" : node?.enabled ? "查看节点、扫码或关闭" : builtIn.hint };
  const routes = deps.embedded ? [embedded, systemClient, ...guidedActions.slice(1)] : guidedActions;
  const settings = guided ? [] : settingsItems(values, snap, !!deps.embedded, language);
  const items = guided ? routes : settings;
  const selectedIndex = Math.min(index, items.length - 1);
  const selected = items[selectedIndex]!;
  const entry = "entry" in selected ? selected.entry : undefined;
  const back = (): void => setConnection(undefined);

  const apply = async (message: string, reloadTo?: SettingsTab): Promise<void> => {
    setValues(deps.config.read());
    if (!deps.control.available || !snap?.reachable) {
      if (reloadTo) finish({ kind: "reload", then: reloadTo });
      else flash(t(`${message} · 下次启动 daemon 时生效`, `${message} · Applies on next daemon start`));
      return;
    }
    const controller = new AbortController();
    applying.current = controller;
    setBusy(true);
    try {
      const restart = reloadTo && deps.control.restartConfigured ? deps.control.restartConfigured : deps.control.restart;
      const ready = await restart(controller.signal);
      if (controller.signal.aborted) return;
      if (reloadTo) finish({ kind: "reload", then: !ready && reloadTo === "pair" ? "doctor" : reloadTo });
      else flash(ready ? t(`${message} · daemon 已重启`, `${message} · daemon restarted`) : t(`${message} · 重启后 daemon 不可用，请检查实时日志。`, `${message} · Daemon unavailable after restart. Check Live logs.`));
    } catch (error) {
      if (!controller.signal.aborted) flash(guided ? `${message}，重启失败：${errorText(error)}` : t(`${message} · 重启失败：${errorText(error)}`, `${message} · Restart failed. ${errorText(error)}`));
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
      else void apply(raw.trim() === "" ? t("已恢复默认值", "Default restored") : t("已保存", "Saved"), value.field.affectsCli ? "settings" : undefined);
    } catch (error) {
      flash(settingsError(error, language));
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
    if (applying.current || key.eventType === "release") return;
    if (confirm) { if (key.escape) setConfirm(false); return; }
    if (editing !== undefined) {
      if (key.escape) setEditing(undefined);
      return;
    }
    if (key.leftArrow) {
      if (!key.ctrl && !key.meta && !key.shift && key.eventType !== "repeat" && !busy && popover === undefined) onSidebar?.();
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
      } else if (selected.entry.field.hosting) {
        save(selected.entry, (selected.entry.value ?? selected.entry.field.fallback) === "on" ? "off" : "on");
      } else {
        setEditing(selected.entry.value ?? "");
      }
    }
  }, { isActive: active && connection === undefined });

  if (connection === "lan") {
    const host = values.find((value) => value.field.key === "BRIDGE_HOST");
    const lan = sortChannels(snap?.connect?.bases ?? []).find((entry) => entry.kind === "lan" && isIPv4(new URL(entry.url).hostname));
    const address = lan ? new URL(lan.url).hostname : "0.0.0.0";
    const ready = deps.listenHost === address || deps.listenHost === "0.0.0.0" || deps.listenHost === "::";
    return (
      <LanSetup {...props} close={back} busy={busy} ready={ready} address={address} save={() => {
        if (applying.current) return;
        if (!host) { flash("当前无法修改监听地址"); return; }
        try {
          deps.config.set(host.field, address);
          void apply("已保存监听地址", "pair");
        } catch (error) { flash(errorText(error)); }
      }} />
    );
  }
  // The connection assistants also serve the standalone phone setup flow.
  const assistant = (content: ReactNode): React.JSX.Element => guided ? <>{content}</> : (
    <Box flexDirection="column" paddingX={2}>
      <Text bold color={theme.highlight}>{t("设置", "Settings")}</Text>
      <Rule width={width} />
      {content}
      {popover}
    </Box>
  );
  if (connection === "embedded" && deps.embedded) return assistant(<EmbeddedSetup {...props} node={deps.embedded} close={back} />);
  if (connection === "tailscale") return assistant(<TailscaleSetup {...props} close={back} />);
  if (connection === "relay") return assistant(<RelayTab {...props} close={back} guided={guided} initialAction={undefined} refresh={refresh} />);
  if (guided) {
    const capacity = Math.max(1, rows - (popover ? 14 : 7));
    const start = Math.max(0, selectedIndex - capacity + 1);
    return (
      <Box flexDirection="column">
        <Text bold color={theme.accent}>── 选择连接方式</Text>
        {routes.slice(start, start + capacity).map((item, i) => {
          const current = start + i === selectedIndex;
          return (
            <Box key={item.action} marginTop={rows >= 17 && !popover ? 1 : 0} flexDirection="column">
              <Selection active={current && active}>
                <Text bold={current} {...(current ? { color: theme.highlight } : {})} wrap="truncate-end">{item.label}</Text>
                {rows >= 14 && !popover && <Hint>{item.hint}</Hint>}
              </Selection>
            </Box>
          );
        })}
        <Text color={theme.muted} wrap="truncate-end">{rows >= 14 ? "手机已配置过？按 / 搜索「手机配对」" : selected.hint}</Text>
        <Hint>↑↓ 选择 · Enter 打开 · Esc 返回</Hint>
      </Box>
    );
  }
  return (
    <SettingsPanel columns={props.columns} rows={rows} snap={snap} items={settings} index={selectedIndex}
      active={active} busy={busy} popover={popover} editing={editing} change={setEditing} save={save}
      confirm={confirm} cancel={() => setConfirm(false)} reset={() => {
        setConfirm(false);
        try { deps.config.rotateToken(); void apply(t("令牌已重置", "Token reset"), "pair"); }
        catch (error) { flash(errorText(error)); }
      }} language={language} />
  );
}

function settingsError(error: unknown, language: Language): string {
  const message = errorText(error);
  if (language === "zh") return message;
  const reason = message.split("：").at(-1) ?? "";
  const messages: Record<string, string> = {
    "需要 IP 地址或主机名": "Enter an IP address or hostname.",
    "需要 1–65535 的整数": "Enter a port in the range 1–65535.",
    "需要正整数": "Enter a positive number of whole seconds.",
    "需要 http(s):// 开头的地址": "Enter an HTTP or HTTPS URL.",
    "不是合法的 URL": "Enter a valid URL.",
    "需要绝对路径": "Enter an absolute path.",
    "需要绝对路径（daemon 不展开 ~）": "Enter an absolute path without ~.",
    "文件不存在": "File not found.",
  };
  return messages[reason] ?? message;
}

function LanSetup({ deps, snap, width, active, close, ready, busy, address, save, openPair, registerCtrlC }: SettingsControls & {
  ready: boolean; busy: boolean; address: string; save: () => void;
}): React.JSX.Element {
  useEffect(() => registerCtrlC(() => {
    if (!busy) close();
    return true;
  }), [busy, close, registerCtrlC]);
  useInput((_, key) => {
    if (key.escape && !busy) close();
  }, { isActive: active });
  if (!ready && (!snap?.reachable || snap.unauthorized || snap.hosting === "external" || !deps.control.available)) {
    return (
      <Box flexDirection="column">
        <Text color={theme.warning}>{snap?.hosting === "external"
          ? "本机服务由其他进程管理，请在启动它的控制台设置监听地址。"
          : "当前无法管理本机服务，请先检查连接。"}</Text>
        <ActionBar width={width} active={active} actions={[{ label: "返回", run: close }]} />
      </Box>
    );
  }
  const scope = address === "0.0.0.0" ? "所有 IPv4 网络接口" : "局域网地址";
  return (
    <Box flexDirection="column">
      <Text bold>同一局域网</Text>
      {ready ? <Text>已配置局域网监听。请将手机连到同一网络。</Text> : (
        <>
          <Text>将在{scope}上监听（{address}）。请只在可信网络使用。</Text>
          <Text color={theme.warning}>保存会重启本机服务并断开现有连接，待审批请求会被拒绝。</Text>
        </>
      )}
      <ActionBar key={address} width={width} active={active && !busy} actions={ready
        ? [{ label: "手机配对", run: () => openPair() }, { label: "返回", run: close }]
        : [{ label: "取消", run: close }, { label: "保存并重启", run: save }]} />
      <Hint>{busy ? "正在重启…" : "←→ 选择 · Enter 确认 · Esc 返回"}</Hint>
    </Box>
  );
}

function TailscaleSetup({ deps, width, rows, active, close, commands, help, popover, openPair }: SettingsControls): React.JSX.Element {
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

  useEffect(() => {
    if (active && result) openPair(result);
  }, [active, result, openPair]);
  const height = Math.max(1, rows - (popover ? 15 : 6));
  const body = [error, ...output].filter(Boolean).join("\n") || "正在检测本机 Tailscale 直连地址。需要授权时将显示浏览器链接。";
  const lines = wrapAnsi(body, width, { hard: true, trim: false }).split("\n");
  const maxStart = Math.max(0, lines.length - height);
  const start = Math.min(offset, maxStart);
  const scrollBy = (delta: number): void => setOffset((current) => Math.min(maxStart, Math.max(0, Math.min(current, maxStart) + delta)));

  useMouseScroll((event) => scrollBy(event.direction === "up" ? -event.lines : event.lines), active && maxStart > 0);

  useInput((input, key) => {
    if (key.escape) close();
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
        { label: result || error ? "返回" : "取消接入", run: close },
      ]} />
      <Hint>←→ 选按钮 · Enter 确认{maxStart > 0 ? " · ↑↓/滚轮 滚动" : ""} · Esc 返回</Hint>
    </Box>
  );
}

function PairInfoView({ deps, snap, width, rows, active, close, commands, help, flash, popover,
  tailscaleBase, requireEmbedded, done, diagnose, chooseConnection, onSidebar }: SettingsControls): React.JSX.Element {
  const [state, setState] = useState<{ details?: PairingDetails; error?: string }>();
  const [cycle, setCycle] = useState(0);
  const [offset, setOffset] = useState(0);
  const [manualMode, setManualMode] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const loaded = useRef<{ deps: TuiDeps; cycle: number; channels: string } | undefined>(undefined);
  const channelBases = JSON.stringify([snap?.connect?.bases ?? [], snap?.embedded?.base]);
  useEffect(() => {
    // 管理端点可能先于状态快照返回。地址相同时保留手动配对，显式刷新始终重新读取。
    if (loaded.current?.deps === deps && loaded.current.cycle === cycle && loaded.current.channels === channelBases) return;
    loaded.current = undefined;
    setOffset(0);
    setManualMode(false);
    setRevealed(false);
    const controller = new AbortController();
    setState(undefined);
    void deps.pair(controller.signal).then(
      (data) => {
        if (controller.signal.aborted) return;
        if (data) loaded.current = { deps, cycle, channels: JSON.stringify([data.bases, data.embeddedTailscaleBase]) };
        setState(data ? { details: data } : {});
      },
      (error: unknown) => { if (!controller.signal.aborted) setState({ error: errorText(error) }); },
    );
    return () => controller.abort();
  }, [cycle, deps, channelBases]);

  const embeddedBase = state?.details?.embeddedTailscaleBase;
  const stale = requireEmbedded && !!state?.details && (!embeddedBase || !state.details.bases.includes(embeddedBase));
  const details = stale ? undefined : state?.details;
  const qr = details?.qr?.trimEnd();
  const qrLines = qr?.split("\n") ?? [];
  const height = Math.max(1, rows - 6);
  const relayBases = useMemo(
    () => new Set((snap?.connect?.relays ?? []).flatMap((relay) => (relay.base ? [relay.base] : []))),
    [snap?.connect?.relays],
  );
  const sortedBases = useMemo(
    () => (details ? sortChannels(details.bases, relayBases, embeddedBase) : []),
    [details, relayBases, embeddedBase],
  );
  const qrWidth = Math.max(0, ...qrLines.map((line) => displayWidth(plainText(line))));
  const qrFits = qrLines.length > 0 && qrLines.length <= height && qrWidth <= width;
  const showQr = qrFits && !manualMode;
  const showManual = !showQr && !!details;
  const addresses = sortedBases.map((entry) => `[${entry.badge}] ${plainText(entry.url)}`);
  const description = [
    ...(requireEmbedded && embeddedBase ? ["内置 Tailscale 已就绪"] : tailscaleBase && details?.bases.includes(tailscaleBase)
      ? [`已接入 Tailscale · ${tailscaleBase.startsWith("https:") ? "HTTPS Serve" : "Tailscale IP 直连"}`] : []),
    `端到端加密：${deps.e2eeEnabled ? "已启用" : "未启用"}`,
    ...(showManual ? [revealed && details ? "访问令牌（Token）" : "访问令牌  ••••••••", ...(revealed && details ? [plainText(details.token)] : [])] : []),
    ...addresses,
  ];
  const lines = wrapAnsi(description.join("\n"), width, { hard: true, trim: false }).split("\n");
  const maxStart = showManual ? Math.max(0, lines.length - height) : 0;
  const start = Math.min(offset, maxStart);
  const scrollBy = (delta: number): void => setOffset((current) => Math.min(maxStart, Math.max(0, Math.min(current, maxStart) + delta)));
  const pairingHint = showQr ? "用 iPhone 扫码 · 配对码含访问凭据，请勿分享"
    : !qr ? "二维码生成失败，可手动配对"
      : !qrFits ? `扫码至少需 ${qrWidth + 4} 列 × ${qrLines.length + 6} 行，或手动配对` : "仅在自己的手机上输入地址和令牌";
  const toggleMode = (): void => {
    setManualMode(!manualMode);
    setRevealed(false);
    setOffset(0);
  };
  useEffect(() => {
    if (!active || !showManual) setRevealed(false);
  }, [active, showManual]);
  useMouseScroll((event) => scrollBy(event.direction === "up" ? -event.lines : event.lines), active && maxStart > 0);

  useInput((input, key) => {
    if (key.escape) close();
    else if (input === "/") commands();
    else if (input === "?") help();
    else if (maxStart > 0) {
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

  if (popover) return <></>;
  return (
    <Box flexDirection="column">
      {state === undefined ? <Hint>正在读取配对信息…</Hint>
        : !details ? <Text color={theme.warning} wrap="truncate-end">{stale ? "内置节点地址已失效，请刷新或更换方式" : state.error ?? "尚无配对地址，请先选择连接方式"}</Text>
          : (
            <>
              {showQr && <Text>{qr}</Text>}
              {showManual ? <Text>{lines.slice(start, start + height).join("\n")}</Text>
                : qrLines.length + lines.length <= height && <Text color={theme.muted}>{lines.join("\n")}</Text>}
              <Hint>{pairingHint}{maxStart > 0 ? ` · ${start + 1}–${Math.min(lines.length, start + height)}/${lines.length}` : ""}</Hint>
            </>
          )}
      <ActionBar key={showQr ? "qr" : showManual ? "manual" : "empty"} width={width} active={active} onLeftEdge={onSidebar} actions={[
        ...(showQr ? [
          { label: "完成", run: done },
          { label: "手动配对", run: toggleMode },
        ] : []),
        ...(showManual && details ? [
          { id: "reveal", label: revealed ? "隐藏令牌" : "显示令牌", run: () => { setRevealed(!revealed); setOffset(0); } },
          { label: "复制令牌", run: () => copy("访问令牌", details.token) },
          { label: "复制地址", run: () => copy("连接地址", sortedBases.map((entry) => entry.url).join("\n")) },
          ...(qrFits ? [{ label: "查看二维码", run: toggleMode }] : []),
        ] : []),
        { label: "刷新", run: () => setCycle((value) => value + 1) },
        { label: "连接不上", run: diagnose },
        { label: "更换方式", run: chooseConnection },
        ...(!showQr ? [{ label: details ? "完成" : "返回", run: details ? done : close }] : []),
      ]} />
      <Hint>←→ 选按钮 · Enter 确认{maxStart > 0 ? " · ↑↓/滚轮 滚动" : ""} · Esc 返回</Hint>
    </Box>
  );
}

const relayStateLabels: Record<RelayStatus["state"], string> = {
  connected: "已连接",
  connecting: "连接中",
  error: "连接异常",
  disabled: "已停用",
};

function RelayTab({ deps, snap, width, rows, active, close, commands, help, registerCtrlC, refresh, popover, initialAction, openPair, guided }: SettingsControls & {
  guided?: boolean;
  initialAction: RelayAction | undefined;
  refresh: () => void;
}): React.JSX.Element {
  const [form, setForm] = useState(initialAction === "add");
  const [confirm, setConfirm] = useState<string>();
  const [selection, setSelection] = useState<string>();
  const [output, setOutput] = useState<{ action: RelayAction; target?: string; lines: string[]; code?: number }>();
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
    setOutput({ action, lines: [], ...(action === "add" && args[0] ? { target: args[0] } : {}) });
    const report = (line: string): void => {
      if (!controller.signal.aborted) setOutput((value) => value && { ...value, lines: [...value.lines, ...line.split("\n")] });
    };
    const complete = (code: number): void => {
      if (controller.signal.aborted) return;
      request.current = undefined;
      setOutput((value) => value && { ...value, code });
      if (code === 0 && (action === "add" || action === "on")) setSelection("pair");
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

  // Saving a Relay configuration can succeed before the running daemon loads it.
  const pairReady = output?.code === 0 && (output.action === "add" || output.action === "on")
    && nodes.some((node) => node.live?.state === "connected" && (!output.target || node.url === output.target));
  useEffect(() => {
    if (guided && active && pairReady && selection === "pair" && !form && !confirm) openPair();
  }, [guided, active, pairReady, selection, form, confirm, openPair]);

  const actions: (MenuAction & { id: string })[] = [
    ...nodes.map(({ url, state, configured: inConfig }) => ({
      id: url,
      label: `[${state}] ${plainText(url)}${inConfig ? "" : " · 仅 daemon 报告"}`,
      run: () => setConfirm(url),
    })),
    ...(pairReady
      ? [{ id: "pair", label: "手机配对", run: () => openPair() }] : []),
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
