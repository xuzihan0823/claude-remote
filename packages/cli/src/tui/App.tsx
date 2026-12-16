import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, useApp, useInput } from "ink";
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
import { NetworkTab, type NetworkFocusSection } from "./NetworkTab.js";
import { GlobalShortcutLockContext, useTerminalSize } from "./palette.js";
import { SessionsTab } from "./SessionsTab.js";
import { SessionWorkbench } from "./SessionWorkbench.js";
import {
  deriveDaemonHealth,
  deriveEmbeddedTailscale,
  deriveRelayDetails,
} from "./telemetry.js";
import { TopBar, type ConsoleTab } from "./TopBar.js";

export type View =
  | "home"
  | "sessions"
  | "chat"
  | "network"
  | "pair"
  | "daemon"
  | "settings"
  | "approvals"
  | "doctor";

export type TuiExit =
  | { kind: "quit" }
  | { kind: "reload"; then: View }
  | { kind: "open"; session: SessionSummary };

function mapInitialView(view: View | undefined): { tab: ConsoleTab; networkSection: NetworkFocusSection } {
  switch (view) {
    case "pair":
      return { tab: "network", networkSection: "pair" };
    case "network":
    case "doctor":
      return { tab: "network", networkSection: "relays" };
    case "settings":
    case "daemon":
      return { tab: "daemon", networkSection: "relays" };
    case "approvals":
      return { tab: "approvals", networkSection: "relays" };
    case "home":
    case "sessions":
    case "chat":
    default:
      return { tab: "sessions", networkSection: "relays" };
  }
}

const TAB_ORDER: ConsoleTab[] = ["sessions", "network", "daemon", "approvals"];

export function App({
  deps,
  initialView = "home",
  onScroll,
  onExit,
}: {
  deps: TuiDeps;
  initialView?: View;
  onScroll?: ScrollSource;
  onExit: (result: TuiExit) => void;
}): React.JSX.Element {
  const initial = mapInitialView(initialView);
  const { columns, rows } = useTerminalSize();
  const { exit } = useApp();
  const finish = useCallback(
    (result: TuiExit) => {
      onExit(result);
      exit();
    },
    [exit, onExit],
  );

  const [activeTab, setActiveTab] = useState<ConsoleTab>(initial.tab);
  const [networkSection, setNetworkSection] = useState<NetworkFocusSection>(initial.networkSection);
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

  // 定期与按需拉取 Daemon 快照
  useEffect(() => {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    const poll = async (): Promise<void> => {
      try {
        const latest = await deps.snapshot(controller.signal, true);
        if (controller.signal.aborted) return;
        setSnap({ ...latest });
        if (latest.reachable && !latest.unauthorized) {
          if (!latest.pendingUnavailable) {
            setPendingApprovals(latest.pending);
          }
          setStatusOverrides((prev) => {
            if (prev.size === 0) return prev;
            const next = new Map(prev);
            for (const s of latest.sessions) next.delete(s.sessionId);
            return next;
          });
        } else {
          setPendingApprovals([]);
        }
      } catch {
        // 已取消或单次探测超时
      }
    };

    void poll();
    timer = setInterval(() => {
      void poll();
    }, 4000);

    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [deps, refreshTick]);

  // WebSocket 实时流（含 E2EE v1）
  useEffect(() => {
    if (!deps.connect) return;
    const stream = deps.connect({
      onConnection: (up) => {
        setWsConnected(up);
        if (up) triggerSnapshotRefresh();
      },
      onFrame: (frame) => {
        if (frame.type === "status") {
          setStatusOverrides((prev) => {
            const next = new Map(prev);
            next.set(frame.sessionId, frame.status);
            return next;
          });
        } else if (frame.type === "session-state") {
          setStatusOverrides((prev) => {
            const next = new Map(prev);
            next.set(frame.sessionId, frame.status);
            return next;
          });
        } else if (frame.type === "channels") {
          triggerSnapshotRefresh();
        } else if (frame.type === "approval") {
          setPendingApprovals((prev) =>
            prev.some((c) => c.interactionId === frame.interaction.interactionId)
              ? prev
              : [...prev, frame.interaction],
          );
        } else if (frame.type === "approval.resolved") {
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

  // 顶层快捷键：Ctrl+C 退出；在控制台顶层（未进入具体会话工作台）时 1/2/3/4 或 Tab 切页签，q 退出
  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      finish({ kind: "quit" });
      return;
    }

    // 在 SDK 会话工作台内部或子页打开了输入弹窗时，数字与字母全部留给当前输入框
    if (attachedSession !== null || lockedModals.size > 0) return;

    if (key.tab) {
      const idx = TAB_ORDER.indexOf(activeTab);
      const next = key.shift
        ? TAB_ORDER[(idx - 1 + TAB_ORDER.length) % TAB_ORDER.length]
        : TAB_ORDER[(idx + 1) % TAB_ORDER.length];
      if (next) setActiveTab(next);
      return;
    }

    if (!key.ctrl && !key.meta) {
      if (input === "1") {
        setActiveTab("sessions");
        return;
      }
      if (input === "2") {
        setNetworkSection("relays");
        setActiveTab("network");
        return;
      }
      if (input === "3") {
        setActiveTab("daemon");
        return;
      }
      if (input === "4") {
        setActiveTab("approvals");
        return;
      }
      if (input === "q") {
        finish({ kind: "quit" });
      }
    }
  });

  const daemonOnline = daemonHealth.state === "running";
  const sessions = daemonOnline ? (snap?.sessions ?? []) : [];
  const sessionTotal = daemonOnline ? snap?.totalSessions : undefined;
  const pendingCount = !daemonOnline || snap?.pendingUnavailable ? undefined : pendingApprovals.length;

  return (
    <GlobalShortcutLockContext.Provider value={lockContextValue}>
      <MouseScrollContext.Provider value={onScroll}>
      <Box flexDirection="column" width={columns} minHeight={Math.max(20, rows - 1)}>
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
            onOpenInTerminal={(sess) => finish({ kind: "open", session: sess })}
            onApprovalResolved={removeResolvedApproval}
            onRefreshSnapshot={triggerSnapshotRefresh}
          />
        ) : (
          <>
            <TopBar
              activeTab={activeTab}
              daemon={daemonHealth}
              relays={relayOverview}
              embedded={embeddedOverview}
              sessionTotal={sessionTotal}
              pendingCount={pendingCount}
            />

            {activeTab === "sessions" ? (
              <SessionsTab
                deps={deps}
                sessions={sessions}
                statusOverrides={statusOverrides}
                pending={pendingApprovals}
                daemonOnline={daemonOnline}
                columns={columns}
                rows={rows}
                onAttachSession={(session, turnOpts) =>
                  setAttachedSession(turnOpts ? { session, turnOpts } : { session })
                }
                onOpenInTerminal={(session) => finish({ kind: "open", session })}
                onRefreshSnapshot={triggerSnapshotRefresh}
              />
            ) : null}

            {activeTab === "network" ? (
              <NetworkTab
                deps={deps}
                snap={snap}
                relays={relayOverview}
                initialSection={networkSection}
                columns={columns}
                onRefreshSnapshot={triggerSnapshotRefresh}
              />
            ) : null}

            {activeTab === "daemon" ? (
              <DaemonTab
                deps={deps}
                snap={snap}
                daemon={daemonHealth}
                columns={columns}
                rows={rows}
                onRefreshSnapshot={triggerSnapshotRefresh}
                onReloadCli={() => finish({ kind: "reload", then: "daemon" })}
              />
            ) : null}

            {activeTab === "approvals" ? (
              <ApprovalsTab
                deps={deps}
                pending={pendingApprovals}
                sessions={sessions}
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
                onResolved={removeResolvedApproval}
              />
            ) : null}
          </>
        )}
      </Box>
      </MouseScrollContext.Provider>
    </GlobalShortcutLockContext.Provider>
  );
}
