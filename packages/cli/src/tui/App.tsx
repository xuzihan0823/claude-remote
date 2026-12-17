import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import type {
  ApprovalCard,
  EffortLevel,
  EventStream,
  PermissionMode,
  ServerFrame,
  SessionStatus,
  SessionSummary,
} from "../api.js";
import { shortId } from "../format.js";
import { ApprovalsTab } from "./ApprovalsTab.js";
import { DaemonTab } from "./DaemonTab.js";
import type { DaemonSnapshot, TuiDeps } from "./deps.js";
import { MouseScrollContext, type ScrollSource } from "./mouse-scroll.js";
import { NetworkTab } from "./NetworkTab.js";
import { cleanSingleLine, GlobalShortcutLockContext, PALETTE, useTerminalSize } from "./palette.js";
import { Overview } from "./Overview.js";
import { SessionsTab } from "./SessionsTab.js";
import { SessionWorkbench } from "./SessionWorkbench.js";
import {
  deriveDaemonHealth,
  deriveEmbeddedTailscale,
  deriveRelayDetails,
} from "./telemetry.js";
import { NAVIGATION, TopBar, type ConsoleTab } from "./TopBar.js";

export type View = ConsoleTab | "chat" | "settings" | "doctor";

export type TuiExit =
  | { kind: "quit" }
  | { kind: "reload"; then: View }
  | { kind: "open"; session: SessionSummary };

function mapInitialView(view: View): ConsoleTab {
  if (view === "chat") return "sessions";
  if (view === "doctor") return "network";
  if (view === "settings") return "daemon";
  return view;
}

export function App({
  deps,
  initialView = "home",
  initialNotice = "",
  onScroll,
  onExit,
}: {
  deps: TuiDeps;
  initialView?: View;
  initialNotice?: string;
  onScroll?: ScrollSource;
  onExit: (result: TuiExit) => void;
}): React.JSX.Element {
  const { columns, rows } = useTerminalSize();
  const { exit } = useApp();
  const finish = useCallback(
    (result: TuiExit) => {
      onExit(result);
      exit();
    },
    [exit, onExit],
  );

  const [activeTab, setActiveTab] = useState<ConsoleTab>(mapInitialView(initialView));
  // 数字快捷键和命令直接进入操作区。由侧栏展开时，Esc 回到同一栏。
  const [focus, setFocus] = useState<"sidebar" | "content" | "direct">(activeTab === "home" ? "sidebar" : "direct");
  const sidebar = focus === "sidebar";
  const navigate = (tab: ConsoleTab) => {
    setActiveTab(tab);
    setFocus(tab === "home" ? "sidebar" : "direct");
  };
  const [notice, setNotice] = useState(initialNotice);
  const checking = useRef<{ controller: AbortController; sessionId: string } | undefined>(undefined);
  useEffect(() => () => checking.current?.controller.abort(), []);
  const [attachedSession, setAttachedSession] = useState<{
    session: SessionSummary;
    turnOpts?: { model?: string; effort?: EffortLevel; permissionMode?: PermissionMode };
  } | null>(null);

  const [snap, setSnap] = useState<DaemonSnapshot | undefined>(undefined);
  const [wsConnected, setWsConnected] = useState(false);
  const [statusOverrides, setStatusOverrides] = useState<Map<string, SessionStatus>>(() => new Map());
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalCard[]>([]);
  const [refreshTick, setRefreshTick] = useState(0);
  const [lockedModals, setLockedModals] = useState<ReadonlySet<string>>(() => new Set());

  const lockContextValue = useMemo(
    () => ({
      acquire: (id: string) => {
        setLockedModals((prev) => {
          if (prev.has(id)) return prev;
          const next = new Set(prev);
          next.add(id);
          return next;
        });
      },
      release: (id: string) => {
        setLockedModals((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      },
    }),
    [],
  );

  const streamRef = useRef<EventStream | undefined>(undefined);
  const frameListenersRef = useRef<Set<(frame: ServerFrame) => void>>(new Set());

  const triggerSnapshotRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  // 快照请求期间抵达的实时事件比该轮列表更新优先。
  const liveChanges = useRef({ statuses: new Set<string>(), approvals: new Map<string, ApprovalCard | null>() });
  useEffect(() => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    const poll = async (): Promise<void> => {
      const changes = { statuses: new Set<string>(), approvals: new Map<string, ApprovalCard | null>() };
      liveChanges.current = changes;
      try {
        const latest = await deps.snapshot(controller.signal, true);
        if (controller.signal.aborted) return;
        setSnap({ ...latest });
        if (latest.reachable && !latest.unauthorized) {
          const pending = new Map(latest.pending.map((card) => [card.interactionId, card]));
          for (const [id, card] of changes.approvals) {
            if (card) pending.set(id, card);
            else pending.delete(id);
          }
          setPendingApprovals(latest.pendingUnavailable ? [] : [...pending.values()]);
          setStatusOverrides((prev) => {
            if (prev.size === 0) return prev;
            const next = new Map(prev);
            for (const s of latest.sessions) if (!changes.statuses.has(s.sessionId)) next.delete(s.sessionId);
            return next;
          });
        } else {
          setPendingApprovals([]);
          setStatusOverrides(new Map());
        }
      } catch {
        if (controller.signal.aborted) return;
        setSnap({ launchd: { loaded: false, installed: false }, reachable: false, unauthorized: false,
          sessions: [], pending: [], error: "状态读取失败" });
        setPendingApprovals([]);
        setStatusOverrides(new Map());
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 4000);
      }
    };

    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [deps, refreshTick]);

  // WebSocket 实时流（含 E2EE v1）
  useEffect(() => {
    if (!deps.connect) return;
    let reconnecting = false;
    const stream = deps.connect({
      onConnection: (up) => {
        setWsConnected(up);
        if (up && reconnecting) triggerSnapshotRefresh();
        reconnecting = !up;
      },
      onFrame: (frame) => {
        const check = checking.current;
        if (check && (
          ((frame.type === "status" || frame.type === "session-state") && frame.sessionId === check.sessionId && frame.status !== "idle") ||
          (frame.type === "approval" && frame.interaction.sessionId === check.sessionId)
        )) {
          check.controller.abort();
          setNotice("会话状态已变化，请确认空闲后再续接");
        }
        if (frame.type === "status" || frame.type === "session-state") {
          liveChanges.current.statuses.add(frame.sessionId);
          setStatusOverrides((prev) => {
            const next = new Map(prev);
            next.set(frame.sessionId, frame.status);
            return next;
          });
        } else if (frame.type === "channels") {
          triggerSnapshotRefresh();
        } else if (frame.type === "approval") {
          liveChanges.current.approvals.set(frame.interaction.interactionId, frame.interaction);
          setPendingApprovals((prev) =>
            prev.some((c) => c.interactionId === frame.interaction.interactionId)
              ? prev
              : [...prev, frame.interaction],
          );
        } else if (frame.type === "approval.resolved") {
          liveChanges.current.approvals.set(frame.interactionId, null);
          setPendingApprovals((prev) => prev.filter((c) => c.interactionId !== frame.interactionId));
        }

        for (const listener of [...frameListenersRef.current]) {
          listener(frame);
        }
      },
    });
    streamRef.current = stream;
    return () => {
      streamRef.current = undefined;
      stream.close();
    };
  }, [deps, triggerSnapshotRefresh]);

  const subscribeFrames = useCallback((handler: (frame: ServerFrame) => void) => {
    frameListenersRef.current.add(handler);
    return () => {
      frameListenersRef.current.delete(handler);
    };
  }, []);

  const subscribeWsSession = useCallback((sessionId: string) => {
    streamRef.current?.subscribe(sessionId);
  }, []);

  const unsubscribeWsSession = useCallback((sessionId: string) => {
    streamRef.current?.unsubscribe(sessionId);
  }, []);

  const removeResolvedApproval = useCallback((interactionId: string) => {
    liveChanges.current.approvals.set(interactionId, null);
    setPendingApprovals((prev) => prev.filter((a) => a.interactionId !== interactionId));
  }, []);

  // 顶部与各页共享的状态派生
  const daemonHealth = useMemo(
    () =>
      deriveDaemonHealth({
        snap,
        baseUrl: deps.baseUrl,
        ...(deps.listenHost ? { listenHost: deps.listenHost } : {}),
        wsConnected,
        ...(deps.e2eeEnabled !== undefined ? { e2eeEnabled: deps.e2eeEnabled } : {}),
        ...(deps.ownsDaemon ? { ownsDaemon: deps.ownsDaemon() } : {}),
      }),
    [deps, snap, wsConnected],
  );

  const relayInspection = useMemo(
    () => (deps.inspectRelays ? deps.inspectRelays() : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [deps, snap, refreshTick],
  );

  const relayOverview = useMemo(
    () =>
      deriveRelayDetails({
        ...(relayInspection ? { inspection: relayInspection } : {}),
        snap,
      }),
    [relayInspection, snap],
  );

  const embeddedOverview = useMemo(
    () =>
      deriveEmbeddedTailscale({
        supported: Boolean(deps.embedded),
        snap,
      }),
    [deps.embedded, snap],
  );

  const daemonOnline = daemonHealth.state === "running";
  const sessions = daemonOnline ? (snap?.sessions ?? []) : [];
  const sessionTotal = daemonOnline ? snap?.totalSessions : undefined;
  const approvalsAvailable = daemonOnline && !snap?.pendingUnavailable;

  // 列表、搜索结果和工作台的会话状态都可能过期，交出终端前重新确认。
  const openInTerminal = async (session: SessionSummary): Promise<void> => {
    if (checking.current && !checking.current.controller.signal.aborted) return;
    const { api } = deps;
    if (!daemonOnline || !api?.sessionState) {
      setNotice("无法确认会话状态，请检查 Daemon 连接和版本");
      return;
    }
    const { sessionId } = session;
    const controller = new AbortController();
    checking.current = { controller, sessionId };
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
    setNotice("正在确认会话是否空闲…");
    try {
      const [state, pending] = await Promise.all([api.sessionState(sessionId, signal), api.pending(signal)]);
      signal.throwIfAborted();
      if (pending.some((card) => card.sessionId === sessionId)) {
        setNotice("会话有待审批请求，请先处理审批");
      } else if (state.sessionId !== sessionId || state.status !== "idle" || state.activeRunId !== null) {
        setNotice("会话正在运行或已被占用，请等到空闲后再续接");
      } else {
        finish({ kind: "open", session: { ...session, status: "idle" } });
      }
    } catch {
      if (!controller.signal.aborted) setNotice("无法确认会话或审批状态，已取消续接，请刷新后重试");
    } finally {
      controller.abort();
      if (checking.current?.controller === controller) checking.current = undefined;
    }
  };

  useInput((input, key) => {
    if (!key.return && input !== "o") {
      checking.current?.controller.abort();
      setNotice("");
    }
    if (key.ctrl && input === "c") {
      finish({ kind: "quit" });
      return;
    }

    // 在 SDK 会话工作台内部或子页打开了输入弹窗时，数字与字母全部留给当前输入框
    if (attachedSession !== null || lockedModals.size > 0) return;

    if (key.escape) {
      if (focus === "content") setFocus("sidebar");
      else if (!sidebar) navigate("home");
      return;
    }
    if (key.tab) {
      const idx = NAVIGATION.findIndex((item) => item.tab === activeTab);
      const next = NAVIGATION[(idx + (key.shift ? -1 : 1) + NAVIGATION.length) % NAVIGATION.length];
      if (next) navigate(next.tab);
      return;
    }

    if (!key.ctrl && !key.meta) {
      const target = NAVIGATION.find((item) => item.key === input);
      if (target) navigate(target.tab);
      if (input === "q") {
        finish({ kind: "quit" });
      }
    }
  });

  const renderTab = (columns: number, rows: number) => {
    const panel = { columns, rows, isActive: !sidebar, deps, onRefreshSnapshot: triggerSnapshotRefresh };
    switch (activeTab) {
      case "home": return null;
      case "sessions":
        if (sessionTotal === undefined) {
          return <Text color={PALETTE.warn}>  会话列表暂不可用 · {daemonHealth.alert ?? daemonHealth.badge}</Text>;
        }
        return (
          <SessionsTab {...panel} sessions={sessions} statusOverrides={statusOverrides} pending={pendingApprovals}
            daemonOnline={daemonOnline} onOpenInTerminal={openInTerminal}
            onAttachSession={(session, turnOpts) => setAttachedSession(turnOpts ? { session, turnOpts } : { session })} />
        );
      case "network":
      case "pair":
        return <NetworkTab {...panel} key={activeTab} snap={snap} relays={relayOverview}
          initialSection={activeTab === "pair" ? "pair" : "relays"} />;
      case "daemon":
      case "logs":
        return <DaemonTab {...panel} key={activeTab} snap={snap} daemon={daemonHealth}
          initialPane={activeTab === "logs" ? "logs" : "config"}
          onReloadCli={() => finish({ kind: "reload", then: "daemon" })} />;
      case "approvals":
        if (!approvalsAvailable) {
          return <Text color={PALETTE.warn}>  暂时无法获取审批队列，请检查 Daemon 连接</Text>;
        }
        return (
          <ApprovalsTab deps={deps} isActive={!sidebar} pending={pendingApprovals} sessions={sessions}
            onOpenSession={(sessionId) => {
              const found = sessions.find((s) => s.sessionId === sessionId) ?? {
                sessionId,
                cwd: "",
                projectDirName: "",
                title: shortId(sessionId),
                lastPreview: "",
                lastActiveAt: Date.now(),
                sizeBytes: 0,
                status: "daemon-driving" as const,
              };
              setAttachedSession({ session: found });
            }}
            onResolved={removeResolvedApproval} />
        );
    }
  };

  return (
    <GlobalShortcutLockContext.Provider value={lockContextValue}>
      <MouseScrollContext.Provider value={onScroll}>
      <Box flexDirection="column" width={columns} minHeight={rows - 1} backgroundColor={PALETTE.background}>
        {notice && <Text color={PALETTE.warn} wrap="truncate-end">  {cleanSingleLine(notice)}</Text>}
        {attachedSession !== null ? (
          <SessionWorkbench
            deps={deps}
            initialSession={attachedSession.session}
            {...(attachedSession.turnOpts ? { initialTurnOpts: attachedSession.turnOpts } : {})}
            pendingApprovals={pendingApprovals}
            subscribeFrames={subscribeFrames}
            subscribeWsSession={subscribeWsSession}
            unsubscribeWsSession={unsubscribeWsSession}
            columns={columns}
            rows={rows}
            onBack={() => {
              setAttachedSession(null);
              triggerSnapshotRefresh();
            }}
            onOpenInTerminal={openInTerminal}
            onApprovalResolved={removeResolvedApproval}
            onRefreshSnapshot={triggerSnapshotRefresh}
          />
        ) : (
          <>
            <TopBar activeTab={activeTab} daemon={daemonHealth} columns={columns}
              spacious={sidebar && rows >= 30} returnToSidebar={focus === "content"} />
            {sidebar ? (
              <Overview columns={columns} rows={rows} daemon={daemonHealth} embedded={embeddedOverview}
                relays={relayOverview} sessions={sessions} total={sessionTotal} statuses={statusOverrides}
                pending={approvalsAvailable ? pendingApprovals : undefined} navigate={navigate} refresh={triggerSnapshotRefresh}
                activeTab={activeTab} setActiveTab={setActiveTab} enterTab={() => setFocus("content")} renderTab={renderTab} />
            ) : renderTab(columns, rows)}
          </>
        )}
      </Box>
      </MouseScrollContext.Provider>
    </GlobalShortcutLockContext.Provider>
  );
}
