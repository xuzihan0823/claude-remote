import { Box, Text, useApp, useInput, useStdout } from "ink";
import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, type ApprovalCard, type EventStream, type ServerFrame, type SessionStatus, type SessionSummary } from "../api.js";
import { ActionBar } from "./ActionBar.js";
import { ApprovalsView, type Decide } from "./ApprovalsView.js";
import { CHAT_SIDEBAR, CHAT_SPLIT_AT, ChatView, type ChatActions, type ListenSession } from "./ChatView.js";
import { DoctorView } from "./DoctorView.js";
import { HelpView } from "./HelpView.js";
import { HomeMenu, type HomeAction } from "./HomeMenu.js";
import type { NavId } from "./ControlCenter.js";
import { consoleLanguage, LanguageContext, type Language } from "./language.js";
import { buildOverview } from "./overview.js";
import { MouseScrollContext, type ScrollSource } from "./mouse-scroll.js";
import { SettingsView, type RelayAction } from "./SettingsView.js";
import { SlashPopover, type SlashCommand } from "./SlashPopover.js";
import type { DaemonSnapshot, TuiDeps } from "./deps.js";
import { theme } from "./theme.js";
import { Hint, errorText, noticeLine } from "./ui.js";

export type View = "home" | "chat" | "main" | "session" | "approvals" | "pair" | "connect" | "doctor" | "logs" | "help" | "settings" | "relay";
export type TuiExit =
  | { kind: "quit" }
  | { kind: "resume"; session: SessionSummary }
  | { kind: "reload"; then: View };

type Route = {
  view: Exclude<View, "main" | "session">;
  sidebar?: NavId;
  sessionId?: string;
  extra?: "search" | "compose" | RelayAction;
  revision?: number;
  tailscaleBase?: string;
  requireEmbedded?: true;
};
type SessionListener = { id: string; frame: (frame: ServerFrame) => void; connection: (connected: boolean) => void };
const home: Route = { view: "home" };

function useTerminalSize(): { columns: number; rows: number } {
  const stdout = useStdout().stdout as NodeJS.WriteStream;
  const read = useCallback(() => ({ columns: stdout.columns || 100, rows: stdout.rows || 30 }), [stdout]);
  const [size, setSize] = useState(read);
  useEffect(() => {
    const resize = (): void => setSize(read());
    stdout.on("resize", resize);
    return () => { stdout.off("resize", resize); };
  }, [read, stdout]);
  return size;
}

function initialRoute(view: View): Route {
  if (view === "main") return { view: "chat" };
  if (view === "session") return { view: "chat", extra: "compose" };
  return { view };
}

export function App({ deps, onExit, initialView = "home", onScroll, initialLanguage }: {
  initialLanguage?: Language;
  deps: TuiDeps;
  onExit: (exit: TuiExit) => void;
  initialView?: View;
  onScroll?: ScrollSource;
}): React.JSX.Element {
  const { exit } = useApp();
  const { columns, rows } = useTerminalSize();
  const width = Math.max(1, columns - 4);
  const [route, setRoute] = useState(() => initialRoute(initialView));
  const [language, setLanguage] = useState(() => initialLanguage ?? consoleLanguage());
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [confirm, setConfirm] = useState<"restart" | "down" | "quit">();
  const [snap, setSnap] = useState<DaemonSnapshot>();
  const [connected, setConnected] = useState(false);
  const [statuses, setStatuses] = useState<Map<string, SessionStatus>>(new Map());
  const [pending, setPending] = useState<ApprovalCard[]>([]);
  const [toast, setToast] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [cycle, setCycle] = useState(0);
  const live = useRef(false);
  const exiting = useRef(false);
  const stream = useRef<EventStream | undefined>(undefined);
  const online = useRef(false);
  const listener = useRef<SessionListener | undefined>(undefined);
  const approvalRevision = useRef(0);
  const decisions = useRef(new Map<string, AbortController>());
  const action = useRef<AbortController | undefined>(undefined);
  const toastTimer = useRef<NodeJS.Timeout | undefined>(undefined);
  const returnTo = useRef<Route>(home);
  const chat = useRef<ChatActions | undefined>(undefined);
  const ctrlCHandler = useRef<(() => boolean) | undefined>(undefined);

  useEffect(() => {
    live.current = true;
    exiting.current = false;
    const requests = decisions.current;
    return () => {
      live.current = false;
      clearTimeout(toastTimer.current);
      action.current?.abort();
      for (const controller of requests.values()) controller.abort();
      requests.clear();
    };
  }, []);

  const flash = useCallback((message: string) => {
    if (!live.current || exiting.current) return;
    clearTimeout(toastTimer.current);
    setToast(message);
    toastTimer.current = setTimeout(() => setToast(undefined), 4000);
  }, []);
  const refresh = useCallback(() => {
    if (live.current && !exiting.current) setCycle((revision) => revision + 1);
  }, []);
  const wantSessions = route.view === "chat" || route.view === "home";
  const diagnosing = route.view === "doctor";
  useEffect(() => {
    if (diagnosing) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: NodeJS.Timeout | undefined;
    const poll = async (): Promise<void> => {
      const revision = approvalRevision.current;
      try {
        const next = await deps.snapshot(signal, wantSessions);
        if (signal.aborted) return;
        setSnap(next);
        if (revision === approvalRevision.current) setPending(next.pending);
      } catch (error) {
        if (!signal.aborted) flash(errorText(error));
      } finally {
        if (!signal.aborted) timer = setTimeout(() => void poll(), 5000);
      }
    };
    void poll();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [cycle, deps, diagnosing, flash, wantSessions]);

  const listen = useCallback<ListenSession>((id, frame, connection) => {
    const current = { id, frame, connection };
    listener.current = current;
    connection(online.current);
    stream.current?.subscribe(id);
    return () => {
      if (listener.current !== current) return;
      listener.current = undefined;
      stream.current?.unsubscribe(id);
    };
  }, []);
  useEffect(() => {
    if (!deps.connect) return;
    let active = true;
    const eventStream = deps.connect({
      onConnection: (up) => {
        if (!active) return;
        online.current = up;
        setConnected(up);
        if (!up) setStatuses(new Map());
        listener.current?.connection(up);
        if (up) refresh();
      },
      onFrame: (frame) => {
        if (!active || frame === null || typeof frame !== "object") return;
        if (frame.type === "status" || frame.type === "session-state") {
          setStatuses((old) => new Map(old).set(frame.sessionId, frame.status));
        } else if (frame.type === "approval") {
          approvalRevision.current += 1;
          setPending((cards) => [...cards.filter((card) => card.interactionId !== frame.interaction.interactionId), frame.interaction]);
        } else if (frame.type === "approval.resolved") {
          approvalRevision.current += 1;
          setPending((cards) => cards.filter((card) => card.interactionId !== frame.interactionId));
        } else if (frame.type === "channels") refresh();
        if ("sessionId" in frame && listener.current?.id === frame.sessionId) listener.current.frame(frame);
      },
    });
    stream.current = eventStream;
    if (listener.current) eventStream.subscribe(listener.current.id);
    return () => {
      active = false;
      online.current = false;
      stream.current = undefined;
      eventStream.close();
    };
  }, [deps.connect, refresh]);

  const go = (next: Route): void => {
    for (const controller of decisions.current.values()) controller.abort();
    decisions.current.clear();
    clearTimeout(toastTimer.current);
    setToast(undefined);
    setPaletteOpen(false);
    setConfirm(undefined);
    setRoute(next);
  };
  const goFromHere = (next: Route): void => {
    if (route.view !== next.view) returnTo.current = route.view === "relay" ? { view: "relay" } : route;
    go(next);
  };
  const close = (): void => {
    const previous = returnTo.current;
    returnTo.current = home;
    go(previous.view === route.view ? home : previous);
  };
  const finish = useCallback((result: TuiExit) => {
    if (exiting.current) return;
    exiting.current = true;
    onExit(result);
    exit();
  }, [exit, onExit]);
  const resume = useCallback((session: SessionSummary) => {
    if (session.status !== "idle") { flash("会话正在运行或被终端占用，空闲后可接管"); return; }
    finish({ kind: "resume", session });
  }, [finish, flash]);

  const decide: Decide = (card, decision) => {
    if (!deps.api || (deps.connect && !online.current) || decisions.current.has(card.interactionId) || card.expiresAt <= Date.now()) return;
    const controller = new AbortController();
    decisions.current.set(card.interactionId, controller);
    const forget = (): void => {
      approvalRevision.current += 1;
      setPending((cards) => cards.filter((old) => old.interactionId !== card.interactionId));
    };
    void deps.api.decide(card.interactionId, decision, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      forget();
      flash(result.status === "allowed" ? `已允许 ${card.toolName}` : result.status === "denied" ? `已拒绝 ${card.toolName}` : "已回答");
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
        forget();
        flash("这项审批已经结束");
      } else flash(errorText(error));
    }).finally(() => {
      if (decisions.current.get(card.interactionId) === controller) decisions.current.delete(card.interactionId);
    });
  };

  const control = async (operation: "restart" | "up" | "down"): Promise<void> => {
    if (!deps.control.available) { flash("当前环境无法控制 daemon"); return; }
    if (action.current) return;
    const label = operation === "restart" ? "重启" : operation === "up" ? "启动" : "停止";
    const controller = new AbortController();
    action.current = controller;
    setBusy(`${label}中`);
    try {
      const ready = await deps.control[operation](controller.signal);
      if (!controller.signal.aborted) flash(ready === false ? `${label}后未检测到 daemon · 连接检测 → 查看日志` : `daemon 已${label}`);
    } catch (error) {
      if (!controller.signal.aborted) flash(`${label}失败：${errorText(error)}`);
    } finally {
      action.current = undefined;
      if (live.current && !exiting.current) { setBusy(undefined); refresh(); }
    }
  };
  const goHome = (): void => { returnTo.current = home; go(home); };
  const request = (operation: "restart" | "down" | "quit"): void => {
    if (!action.current) setConfirm(operation);
  };
  const execute = (): void => {
    if (!confirm || action.current) return;
    if (confirm === "quit") { finish({ kind: "quit" }); return; }
    goHome();
    void control(confirm);
  };

  const openPalette = (): void => setPaletteOpen(true);
  const openHelp = (): void => goFromHere({ view: "help" });
  const openApprovals = (): void => goFromHere({ view: "approvals" });
  const openRelay = (extra?: RelayAction): void => go({
    view: "relay",
    ...(extra === undefined ? {} : { extra }),
    revision: (route.revision ?? 0) + 1,
  });
  const commands: SlashCommand[] = [
    { name: "approvals", label: `查看待审批${pending.length ? `（${pending.length}）` : ""}`, run: openApprovals },
    { name: "help", label: "使用帮助", run: openHelp },
    { name: "up", label: "启动 daemon", run: () => { goHome(); void control("up"); } },
    { name: "down", label: "停止本机服务", run: () => request("down") },
    { name: "refresh", label: "刷新状态", run: refresh },
    { name: "home", label: "返回首页", run: goHome },
    { name: "chat", label: "继续会话", run: () => { if (route.view !== "chat") go({ view: "chat" }); } },
    { name: "settings", aliases: ["config", "Daemon 配置"], label: "设置", run: () => go({ view: "settings" }) },
    { name: "pair", label: "手机配对", run: () => go({ view: "pair", revision: (route.revision ?? 0) + 1 }) },
    { name: "relay", label: "管理 Relay 节点", run: () => openRelay() },
    { name: "check", label: "检测本机与 Relay", run: () => goFromHere({ view: "doctor", revision: (route.revision ?? 0) + 1 }) },
    { name: "logs", label: "查看 daemon 日志", run: () => goFromHere({ view: "logs" }) },
    { name: "restart", label: "重启本机服务", run: () => request("restart") },
    { name: "abort", label: "中止当前轮次", run: () => { if (chat.current) chat.current.abort(); else flash("请先打开会话"); } },
    { name: "resume", label: "在本地终端接管", run: () => { if (chat.current) chat.current.resume(); else flash("请先打开会话"); } },
    { name: "quit", label: "退出控制台", run: () => request("quit") },
    { name: "search", label: "筛选会话", run: () => { if (chat.current) chat.current.search(); else go({ view: "chat", extra: "search" }); } },
    { name: "relay status", label: "诊断 Relay 节点", run: () => openRelay("status") },
    { name: "relay add", label: "添加 Relay 节点", run: () => openRelay("add") },
    { name: "relay on", label: "启用 Relay", run: () => openRelay("on") },
    { name: "relay off", label: "停用 Relay", run: () => openRelay("off") },
  ];
  const register = useCallback((actions: ChatActions) => {
    chat.current = actions;
    return () => { if (chat.current === actions) chat.current = undefined; };
  }, []);
  const registerCtrlC = useCallback((handler: () => boolean) => {
    ctrlCHandler.current = handler;
    return () => { if (ctrlCHandler.current === handler) ctrlCHandler.current = undefined; };
  }, []);

  const attached = deps.ownsDaemon?.() ?? (snap?.hosting === "attached");
  const unknownOwner = !snap || (!snap.hosting && !snap.launchd.loaded);
  useInput((input, key) => {
    if (confirm) {
      if (key.eventType !== "release" && (key.escape || (key.ctrl && input === "c"))) setConfirm(undefined);
      return;
    }
    if (key.ctrl && input === "c" && key.eventType !== "release") {
      if (paletteOpen) { setPaletteOpen(false); return; }
      if (ctrlCHandler.current?.() === true) return;
      if (attached || unknownOwner) request("quit");
      else if (!action.current) finish({ kind: "quit" });
    }
  });

  const homeAction = (choice: HomeAction, sessionId?: string): void => {
    if (choice === "quit") { request("quit"); return; }
    returnTo.current = home;
    go({ view: choice, sidebar: choice === "connect" ? "pair" : choice, ...(sessionId ? { sessionId, extra: "compose" } : {}) });
  };
  const onSidebar = (): void => {
    const view = route.view;
    if (view === "home" || view === "help" || view === "relay") return;
    returnTo.current = home;
    go({ view: "home", sidebar: view === "connect" ? "pair" : view });
  };
  const maxItems = Math.max(1, Math.min(7, rows - (route.view === "home" ? 7 : 15)));
  const popupWidth = route.view === "chat" && columns >= CHAT_SPLIT_AT && snap?.sessions.length ? width - CHAT_SIDEBAR - 3 : width;
  const confirmLabel = confirm === "restart" ? "确认重启" : confirm === "down" ? "确认停止"
    : attached ? "退出并停止服务" : unknownOwner ? "确认退出" : "仅退出控制台";
  const warning = confirm === "quit"
    ? attached ? "退出将停止本机服务，手机连接也会断开。"
      : unknownOwner ? "尚未确认运行方式，退出可能会停止本机服务。"
        : snap?.launchd.loaded || snap?.hosting === "launchd" ? "退出后服务继续在后台运行。" : "退出不影响其他进程管理的服务。"
    : `${confirm === "restart" ? "重启" : "停止"}将断开手机连接，待审批请求会被拒绝。`;
  const popover = confirm ? (
    <Box flexDirection="column" width={popupWidth}>
      <Text color={confirm === "quit" && !attached && !unknownOwner ? theme.muted : theme.warning}>{warning}</Text>
      <ActionBar key={confirmLabel} active width={popupWidth} actions={[
        { label: "取消", run: () => setConfirm(undefined) },
        { label: confirmLabel, run: execute },
      ]} />
      <Hint>←→ 选择 · Enter 确认 · Esc 取消</Hint>
    </Box>
  ) : paletteOpen ? <SlashPopover commands={commands} maxItems={maxItems} width={popupWidth}
    close={() => setPaletteOpen(false)} /> : undefined;
  const active = !paletteOpen && !confirm;
  const decisionEnabled = deps.api !== undefined && (!deps.connect || connected);
  const settings = route.view === "settings" || route.view === "pair" || route.view === "relay" || route.view === "connect" ? route.view : undefined;
  const screenRows = rows - Number(!!toast);
  const viewProps = { width, rows: screenRows, active, close, commands: openPalette, help: openHelp, popover };
  const logs = route.view === "logs";

  return (
    <LanguageContext.Provider value={language}>
    <MouseScrollContext.Provider value={onScroll}>
      <Box flexDirection="column" width={columns}>
        {route.view === "home" ? (
          <HomeMenu
            overview={buildOverview({ snap, statuses, pending, connected, listenHost: deps.listenHost, language })}
            deps={deps} snap={snap} statuses={statuses} pending={pending}
            initialNav={route.sidebar ?? "overview"}
            toggleLanguage={() => setLanguage((value) => value === "zh" ? "en" : "zh")}
            columns={columns}
            rows={screenRows}
            busy={busy}
            active={active}
            popover={popover}
            commands={openPalette}
            help={openHelp}
            act={homeAction}
          />
        ) : (
          <Box flexDirection="column" paddingX={settings === "settings" ? 0 : 2} width={columns}>
            {route.view === "chat" && (
              <ChatView
                {...viewProps}
                onSidebar={onSidebar} initialSessionId={route.sessionId}
                deps={deps}
                snap={snap}
                columns={columns}
                statuses={statuses}
                pending={pending}
                {...(route.extra === "search" || route.extra === "compose" ? { initialFocus: route.extra } : {})}
                approvals={openApprovals}
                resume={resume}
                register={register}
                registerCtrlC={registerCtrlC}
                listen={listen}
                flash={flash}
                decide={decide}
                decisionEnabled={decisionEnabled}
              />
            )}
            {settings && (
              <SettingsView
                key={`${settings}-${route.revision ?? 0}`}
                {...viewProps}
                onSidebar={settings === "pair" && route.sidebar !== "pair" ? undefined : onSidebar}
                columns={columns}
                deps={deps}
                snap={snap}
                tab={settings}
                done={goHome}
                tailscaleBase={route.tailscaleBase}
                requireEmbedded={route.requireEmbedded === true}
                openPair={(base, embedded) => {
                  goFromHere({ view: "pair", ...(base ? { tailscaleBase: base } : {}), ...(embedded ? { requireEmbedded: true } : {}) });
                  refresh();
                }}
                diagnose={() => goFromHere({ view: "doctor" })}
                chooseConnection={() => goFromHere({ view: "connect" })}
                relayAction={route.view === "relay" && route.extra !== "search" && route.extra !== "compose" ? route.extra : undefined}
                registerCtrlC={registerCtrlC}
                finish={finish}
                refresh={refresh}
                flash={flash}
              />
            )}
            {(route.view === "doctor" || logs) && (
              <DoctorView
                key={route.revision ?? 0}
                {...viewProps}
                onSidebar={onSidebar}
                deps={deps}
                logs={logs}
                chooseConnection={() => goFromHere({ view: "connect" })}
                pair={() => goFromHere({ view: "pair" })}
                settings={() => goFromHere({ view: "settings" })}
                start={deps.control.available && deps.api ? () => { goHome(); void control("up"); } : undefined}
                toggleLogs={() => go({ view: logs ? "doctor" : "logs" })}
              />
            )}
            {route.view === "approvals" && (
              <ApprovalsView {...viewProps} onSidebar={onSidebar} pending={pending} decide={decide} decisionEnabled={decisionEnabled} />
            )}
            {route.view === "help" && <HelpView {...viewProps} />}
          </Box>
        )}
        {toast && <Box paddingX={2}><Text color={theme.highlight} wrap="truncate-end">{noticeLine(toast, width)}</Text></Box>}
      </Box>
    </MouseScrollContext.Provider>
    </LanguageContext.Provider>
  );
}
