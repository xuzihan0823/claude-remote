import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import TextInput from "./SafeTextInput.js";
import type {
  ApprovalCard,
  EffortLevel,
  ModelOption,
  PermissionMode,
  ProjectSummary,
  RenderMessage,
  SearchResultItem,
  SessionStatus,
  SessionSummary,
} from "../api.js";
import { describeMessage, fit, projectName, relativeTime, shortId } from "../format.js";
import type { TuiDeps } from "./deps.js";
import { useMouseScroll } from "./mouse-scroll.js";
import {
  Badge,
  cleanSingleLine,
  KeyHintBar,
  KeyValueRow,
  PALETTE,
  Panel,
  toneColor,
  useLockGlobalShortcuts,
  type Tone,
} from "./palette.js";
import {
  PERMISSION_MODE_META,
  sessionDisplayTitle,
  sessionVisualBadge,
} from "./telemetry.js";

type StatusFilter = "all" | "active" | "approval" | "idle";

const STATUS_FILTER_ORDER: StatusFilter[] = ["all", "active", "approval", "idle"];
const STATUS_FILTER_LABEL: Record<StatusFilter, string> = {
  all: "全部",
  active: "活跃/占用",
  approval: "待审批",
  idle: "仅空闲",
};

type ModalState =
  | { kind: "none" }
  | { kind: "filter" }
  | { kind: "fullSearch" }
  | { kind: "rename"; session: SessionSummary; title: string }
  | { kind: "fork"; session: SessionSummary; title: string }
  | {
      kind: "newSession";
      step: "cwd" | "prompt";
      cwds: Array<{ cwd: string; label: string; count: number }>;
      cwdIndex: number;
      models: ModelOption[];
      modelIndex: number; // 0 = 跟随项目默认
      permIndex: number;
      effortIndex: number; // 0 = 默认
      prompt: string;
    };

const EFFORT_CHOICES: Array<EffortLevel | undefined> = [undefined, "low", "medium", "high", "xhigh", "max"];

export function SessionsTab({
  deps,
  sessions,
  statusOverrides,
  pending,
  daemonOnline,
  columns,
  rows,
  isActive,
  onAttachSession,
  onOpenInTerminal,
  onRefreshSnapshot,
}: {
  deps: TuiDeps;
  sessions: SessionSummary[];
  statusOverrides: ReadonlyMap<string, SessionStatus>;
  pending: ApprovalCard[];
  daemonOnline: boolean;
  columns: number;
  rows: number;
  isActive: boolean;
  onAttachSession: (
    session: SessionSummary,
    initialTurnOpts?: { model?: string; effort?: EffortLevel; permissionMode?: PermissionMode },
  ) => void;
  onOpenInTerminal: (session: SessionSummary) => void;
  onRefreshSnapshot: () => void;
}): React.JSX.Element {
  const [filterText, setFilterText] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [modal, setModal] = useState<ModalState>({ kind: "none" });
  const [fullQuery, setFullQuery] = useState("");
  const [fullResults, setFullResults] = useState<SearchResultItem[] | undefined>(undefined);
  const [searching, setSearching] = useState(false);

  const [previewMessages, setPreviewMessages] = useState<RenderMessage[]>([]);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; tone: Tone } | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useLockGlobalShortcuts(modal.kind !== "none");

  const pendingSessionIds = useMemo(() => new Set(pending.map((p) => p.sessionId)), [pending]);

  const effectiveSessions = useMemo(() => {
    const baseList: Array<SessionSummary & { snippet?: string }> =
      fullResults !== undefined
        ? fullResults.map((item) => ({
            ...item,
            status: statusOverrides.get(item.sessionId) ?? item.status,
            snippet: cleanSingleLine(item.match.snippet),
          }))
        : sessions.map((s) => ({
            ...s,
            status: statusOverrides.get(s.sessionId) ?? s.status,
          }));

    const q = filterText.trim().toLowerCase();
    return baseList.filter((item) => {
      const hasApproval = pendingSessionIds.has(item.sessionId);
      if (statusFilter === "active" && item.status === "idle" && !hasApproval) return false;
      if (statusFilter === "approval" && !hasApproval) return false;
      if (statusFilter === "idle" && (item.status !== "idle" || hasApproval)) return false;
      if (!q) return true;
      const haystack = `${item.title} ${item.cwd} ${item.projectDirName} ${item.sessionId} ${item.lastPreview}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [sessions, statusOverrides, fullResults, filterText, statusFilter, pendingSessionIds]);

  useEffect(() => {
    if (selectedIndex >= effectiveSessions.length) {
      setSelectedIndex(Math.max(0, effectiveSessions.length - 1));
    }
  }, [effectiveSessions.length, selectedIndex]);

  const selected = effectiveSessions[selectedIndex];

  // 右侧实时消息预览（带防抖与 AbortController 取消）
  useEffect(() => {
    const api = deps.api;
    if (!isActive || !daemonOnline || !api || !selected) {
      setPreviewMessages([]);
      setPreviewLoading(false);
      return;
    }
    const controller = new AbortController();
    setPreviewLoading(true);
    const timer = setTimeout(() => {
      api
        .messages(selected.sessionId, 8, { signal: controller.signal })
        .then((res) => {
          if (!controller.signal.aborted) {
            setPreviewMessages(res.messages.filter((m) => m.kind !== "thinking").slice(-6));
            setPreviewLoading(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setPreviewMessages([]);
            setPreviewLoading(false);
          }
        });
    }, 90);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [isActive, daemonOnline, deps.api, selected?.sessionId, selected?.lastActiveAt]);

  const listViewportRows = isActive ? Math.max(6, rows - 16) : Math.max(1, rows - 3);

  useMouseScroll(
    (ev) => {
      if (modal.kind !== "none") return;
      setSelectedIndex((idx) => {
        const delta = ev.direction === "up" ? -ev.lines : ev.lines;
        return Math.max(0, Math.min(Math.max(0, effectiveSessions.length - 1), idx + delta));
      });
    },
    isActive && modal.kind === "none",
  );

  const openNewSessionModal = async (): Promise<void> => {
    if (!deps.api || !daemonOnline) {
      setFeedback({ text: "Daemon 未就绪，无法创建新会话", tone: "err" });
      return;
    }
    setBusy(true);
    try {
      const [projRes, modelRes] = await Promise.all([
        deps.api.projects ? deps.api.projects() : Promise.resolve(undefined),
        deps.api.models ? deps.api.models().catch(() => ({ models: [] })) : Promise.resolve({ models: [] }),
      ]);
      const cwdMap = new Map<string, { cwd: string; label: string; count: number }>();
      if (projRes) {
        for (const p of projRes.projects as ProjectSummary[]) {
          for (const c of p.cwds) {
            if (!c) continue;
            cwdMap.set(c, { cwd: c, label: `${p.name} (${c})`, count: p.sessionCount });
          }
        }
        if (projRes.homeCwd && !cwdMap.has(projRes.homeCwd)) {
          cwdMap.set(projRes.homeCwd, { cwd: projRes.homeCwd, label: `主目录 (${projRes.homeCwd})`, count: 0 });
        }
      }
      for (const s of sessions) {
        if (s.cwd && !cwdMap.has(s.cwd)) {
          cwdMap.set(s.cwd, { cwd: s.cwd, label: `${projectName(s.cwd)} (${s.cwd})`, count: 1 });
        }
      }
      const cwds = [...cwdMap.values()];
      if (cwds.length === 0) {
        setFeedback({ text: "尚未发现已知工作目录，请先在终端使用一次 claude", tone: "warn" });
        return;
      }
      setModal({
        kind: "newSession",
        step: "cwd",
        cwds,
        cwdIndex: 0,
        models: modelRes.models,
        modelIndex: 0,
        permIndex: 0,
        effortIndex: 0,
        prompt: "",
      });
    } catch (error) {
      setFeedback({ text: `读取项目与模型目录失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const submitNewSession = async (): Promise<void> => {
    if (modal.kind !== "newSession" || !deps.api?.createSession) return;
    const chosenCwd = modal.cwds[modal.cwdIndex]?.cwd;
    const text = modal.prompt.trim();
    if (!chosenCwd || !text) {
      setFeedback({ text: "请输入首条消息后再发送", tone: "warn" });
      return;
    }
    const chosenModel = modal.modelIndex === 0 ? undefined : (modal.models[modal.modelIndex - 1]?.alias ?? modal.models[modal.modelIndex - 1]?.id);
    const chosenPerm = PERMISSION_MODE_META[modal.permIndex]?.mode;
    const chosenEffort = EFFORT_CHOICES[modal.effortIndex];

    setBusy(true);
    try {
      const created = await deps.api.createSession(chosenCwd, text, {
        ...(chosenModel ? { model: chosenModel } : {}),
        ...(chosenPerm && chosenPerm !== "default" ? { permissionMode: chosenPerm } : {}),
        ...(chosenEffort ? { effort: chosenEffort } : {}),
      });
      setModal({ kind: "none" });
      onRefreshSnapshot();
      onAttachSession(
        {
          sessionId: created.sessionId,
          cwd: chosenCwd,
          projectDirName: projectName(chosenCwd),
          title: text.slice(0, 60),
          lastPreview: text,
          lastActiveAt: Date.now(),
          sizeBytes: 0,
          status: "daemon-driving",
        },
        {
          ...(chosenModel ? { model: chosenModel } : {}),
          ...(chosenEffort ? { effort: chosenEffort } : {}),
          ...(chosenPerm ? { permissionMode: chosenPerm } : {}),
        },
      );
    } catch (error) {
      setFeedback({ text: `创建会话失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const executeFullSearch = async (query: string): Promise<void> => {
    const q = query.trim();
    setModal({ kind: "none" });
    if (!q) {
      setFullResults(undefined);
      return;
    }
    if (!deps.api) return;
    setSearching(true);
    try {
      const res = await deps.api.search(q, true, 50);
      setFullResults(res.results);
      setSelectedIndex(0);
      setFeedback({
        text: `全文检索 "${q}" 命中 ${res.results.length} 个会话${res.truncated ? "（部分截断）" : ""}，按 c 清除搜索`,
        tone: "info",
      });
    } catch (error) {
      setFeedback({ text: `搜索失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setSearching(false);
    }
  };

  const submitRename = async (session: SessionSummary, rawTitle: string): Promise<void> => {
    const title = rawTitle.trim();
    if (!title || !deps.api?.renameSession) {
      setModal({ kind: "none" });
      return;
    }
    setBusy(true);
    try {
      await deps.api.renameSession(session.sessionId, title);
      setModal({ kind: "none" });
      setFeedback({ text: `✓ 已重命名会话为 "${title}"`, tone: "ok" });
      onRefreshSnapshot();
    } catch (error) {
      setFeedback({ text: `重命名失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const submitFork = async (session: SessionSummary, rawTitle: string): Promise<void> => {
    if (!deps.api?.forkSession) {
      setModal({ kind: "none" });
      return;
    }
    setBusy(true);
    try {
      const forked = await deps.api.forkSession(session.sessionId, rawTitle.trim() || undefined);
      setModal({ kind: "none" });
      setFeedback({ text: `✓ 已创建分支会话 ${shortId(forked.sessionId)}`, tone: "ok" });
      onRefreshSnapshot();
      onAttachSession({
        ...session,
        sessionId: forked.sessionId,
        title: forked.title ?? `${sessionDisplayTitle(session)} (分支)`,
        status: "idle",
        lastActiveAt: Date.now(),
      });
    } catch (error) {
      setFeedback({ text: `分支会话失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const handleReleaseOrAbort = async (target: SessionSummary): Promise<void> => {
    if (!deps.api) return;
    setBusy(true);
    try {
      if (target.status === "daemon-driving") {
        await deps.api.abort(target.sessionId);
        setFeedback({ text: `已发送停止指令给会话 ${shortId(target.sessionId)}`, tone: "warn" });
      } else if (target.status === "terminal-driving" && deps.api.release) {
        const res = await deps.api.release(target.sessionId);
        setFeedback({ text: `会话 ${shortId(target.sessionId)} 占用状态：${res.status}`, tone: "ok" });
      } else {
        setFeedback({ text: "当前会话处于空闲状态，可直接按 Enter 续接", tone: "info" });
      }
      onRefreshSnapshot();
    } catch (error) {
      setFeedback({
        text: `操作未完成：${error instanceof Error ? error.message : String(error)}（若终端仍在运行 claude，请先在终端 /exit）`,
        tone: "err",
      });
    } finally {
      setBusy(false);
    }
  };

  useInput((input, key) => {
    if (busy) return;

    if (modal.kind === "filter" || modal.kind === "fullSearch" || modal.kind === "rename" || modal.kind === "fork") {
      if (key.escape) {
        setModal({ kind: "none" });
      }
      return;
    }

    if (modal.kind === "newSession") {
      if (key.escape) {
        if (modal.step === "prompt") {
          setModal({ ...modal, step: "cwd" });
        } else {
          setModal({ kind: "none" });
        }
        return;
      }
      if (modal.step === "cwd") {
        if (key.upArrow || input === "k") {
          setModal({ ...modal, cwdIndex: Math.max(0, modal.cwdIndex - 1) });
        } else if (key.downArrow || input === "j") {
          setModal({ ...modal, cwdIndex: Math.min(modal.cwds.length - 1, modal.cwdIndex + 1) });
        } else if (input === "m") {
          setModal({ ...modal, modelIndex: (modal.modelIndex + 1) % (modal.models.length + 1) });
        } else if (input === "p") {
          setModal({ ...modal, permIndex: (modal.permIndex + 1) % PERMISSION_MODE_META.length });
        } else if (input === "e") {
          setModal({ ...modal, effortIndex: (modal.effortIndex + 1) % EFFORT_CHOICES.length });
        } else if (key.return) {
          setModal({ ...modal, step: "prompt" });
        }
      }
      return;
    }

    // 常规列表态快捷键
    if (key.upArrow || input === "k") {
      setSelectedIndex((i) => Math.max(0, i - 1));
      return;
    }
    if (key.downArrow || input === "j") {
      setSelectedIndex((i) => Math.min(Math.max(0, effectiveSessions.length - 1), i + 1));
      return;
    }
    if (key.pageUp) {
      setSelectedIndex((i) => Math.max(0, i - listViewportRows));
      return;
    }
    if (key.pageDown) {
      setSelectedIndex((i) => Math.min(Math.max(0, effectiveSessions.length - 1), i + listViewportRows));
      return;
    }
    if (input === "/") {
      setModal({ kind: "filter" });
      return;
    }
    if (key.ctrl && input === "f") {
      setModal({ kind: "fullSearch" });
      return;
    }
    if (input === "c" && (filterText !== "" || fullResults !== undefined || statusFilter !== "all")) {
      setFilterText("");
      setFullResults(undefined);
      setStatusFilter("all");
      setFeedback({ text: "已清除筛选与搜索条件", tone: "info" });
      return;
    }
    if (input === "s") {
      const idx = STATUS_FILTER_ORDER.indexOf(statusFilter);
      const next = STATUS_FILTER_ORDER[(idx + 1) % STATUS_FILTER_ORDER.length] ?? "all";
      setStatusFilter(next);
      return;
    }
    if (input === "r") {
      onRefreshSnapshot();
      setFeedback({ text: "已刷新会话与 Daemon 状态", tone: "info" });
      return;
    }
    if (input === "n") {
      void openNewSessionModal();
      return;
    }
    if (input === "w" && selected) {
      onAttachSession(selected);
      return;
    }
    if ((key.return || input === "o") && selected) {
      onOpenInTerminal(selected);
      return;
    }
    if (input === "e" && selected) {
      setModal({ kind: "rename", session: selected, title: sessionDisplayTitle(selected) });
      return;
    }
    if (input === "f" && selected) {
      setModal({ kind: "fork", session: selected, title: "" });
      return;
    }
    if (input === "u" && selected) {
      void handleReleaseOrAbort(selected);
      return;
    }
  }, { isActive });

  const showSplitPreview = isActive && columns >= 88;
  const leftWidth = showSplitPreview ? Math.max(44, Math.floor(columns * 0.48)) : columns;

  // 计算滚动窗口
  const startRow = Math.max(
    0,
    Math.min(
      selectedIndex - Math.floor(listViewportRows / 2),
      Math.max(0, effectiveSessions.length - listViewportRows),
    ),
  );
  const visibleRows = effectiveSessions.slice(startRow, startRow + listViewportRows);

  const selectedPending = selected ? pending.filter((p) => p.sessionId === selected.sessionId) : [];

  return (
    <Box flexDirection="column" flexGrow={1}>
      {/* 弹窗：快速过滤 / 全文检索 / 改名 / 分支 / 新建 SDK 会话 */}
      {modal.kind === "filter" ? (
        <Panel title="快速筛选会话（匹配标题 / 项目 / 路径 / ID，Enter 确认，Esc 关闭）" focused>
          <Box>
            <Text color={PALETTE.accent}>/ </Text>
            <TextInput
              value={filterText}
              onChange={setFilterText}
              onSubmit={() => setModal({ kind: "none" })}
              placeholder="输入关键词实时过滤…"
            />
          </Box>
        </Panel>
      ) : null}

      {modal.kind === "fullSearch" ? (
        <Panel title="跨会话对话全文检索（服务端检索 JSONL 历史，Enter 执行，Esc 取消）" focused>
          <Box>
            <Text color={PALETTE.claude}>全文搜索 ▸ </Text>
            <TextInput
              value={fullQuery}
              onChange={setFullQuery}
              onSubmit={(val) => void executeFullSearch(val)}
              placeholder="输入要检索的代码片段、报错或对话词…"
            />
          </Box>
        </Panel>
      ) : null}

      {modal.kind === "rename" ? (
        <Panel title={`重命名会话 ${shortId(modal.session.sessionId)}（调用 Agent SDK renameSession，Esc 取消）`} focused>
          <Box>
            <Text color={PALETTE.accent}>新标题 ▸ </Text>
            <TextInput
              value={modal.title}
              onChange={(title) => setModal({ ...modal, title })}
              onSubmit={(title) => void submitRename(modal.session, title)}
            />
          </Box>
        </Panel>
      ) : null}

      {modal.kind === "fork" ? (
        <Panel title={`分支会话 ${shortId(modal.session.sessionId)}（调用 Agent SDK forkSession 复制历史，留空由 SDK 生成标题）`} focused>
          <Box>
            <Text color={PALETTE.accent}>分支标题(可选) ▸ </Text>
            <TextInput
              value={modal.title}
              onChange={(title) => setModal({ ...modal, title })}
              onSubmit={(title) => void submitFork(modal.session, title)}
              placeholder="直接按 Enter 自动生成标题并进入新分支…"
            />
          </Box>
        </Panel>
      ) : null}

      {modal.kind === "newSession" ? (
        <Panel title="新建 Claude SDK 会话（↑/↓ 选工作目录 · m 切模型 · p 切权限 · e 切思考强度 · Enter 下一步）" focused>
          <Box flexDirection="column" rowGap={0}>
            <Box columnGap={3} flexWrap="wrap">
              <Text>
                <Text color={PALETTE.subtext}>模型[m]: </Text>
                <Text color={PALETTE.accent} bold>
                  {modal.modelIndex === 0
                    ? "跟随项目默认"
                    : modal.models[modal.modelIndex - 1]?.displayName ?? modal.models[modal.modelIndex - 1]?.id}
                </Text>
              </Text>
              <Text>
                <Text color={PALETTE.subtext}>权限[p]: </Text>
                <Text color={PALETTE.claude} bold>
                  {PERMISSION_MODE_META[modal.permIndex]?.label}
                </Text>
              </Text>
              <Text>
                <Text color={PALETTE.subtext}>思考[e]: </Text>
                <Text color={PALETTE.ok} bold>
                  {EFFORT_CHOICES[modal.effortIndex] ?? "跟随默认"}
                </Text>
              </Text>
            </Box>
            {modal.step === "cwd" ? (
              <Box flexDirection="column" marginTop={0}>
                {modal.cwds.slice(0, 8).map((item, idx) => {
                  const active = idx === modal.cwdIndex;
                  return (
                    <Text key={item.cwd} color={active ? PALETTE.accent : PALETTE.text} bold={active}>
                      {active ? "❯ " : "  "}
                      {fit(item.label, Math.max(30, columns - 10), false)}
                    </Text>
                  );
                })}
              </Box>
            ) : (
              <Box flexDirection="column">
                <Text color={PALETTE.subtext}>
                  已选目录：<Text color={PALETTE.text}>{modal.cwds[modal.cwdIndex]?.cwd}</Text>
                </Text>
                <Box>
                  <Text color={PALETTE.accent} bold>
                    首条指令 ▸{" "}
                  </Text>
                  <TextInput
                    value={modal.prompt}
                    onChange={(prompt) => setModal({ ...modal, prompt })}
                    onSubmit={() => void submitNewSession()}
                    placeholder="输入任务描述后按 Enter 立即启动会话…"
                  />
                </Box>
              </Box>
            )}
          </Box>
        </Panel>
      ) : null}

      {/* 主体双栏：左侧快速会话列表，右侧实时上下文与消息预览 */}
      <Box flexDirection="row" flexGrow={1} columnGap={1}>
        <Panel
          title={`会话列表 (${effectiveSessions.length}/${sessions.length})`}
          right={
            [
              `筛选:${STATUS_FILTER_LABEL[statusFilter]}`,
              filterText ? `词:"${filterText}"` : "",
              fullResults !== undefined ? `全文:"${fullQuery}"` : "",
              searching ? "搜索中…" : "",
            ]
              .filter(Boolean)
              .join(" · ") || "Enter 原生续接"
          }
          focused={isActive && modal.kind === "none"}
          {...(showSplitPreview ? { width: leftWidth } : { flexGrow: 1 })}
        >
          {!daemonOnline ? (
            <Box flexDirection="column" paddingY={1}>
              <Text color={PALETTE.err} bold>
                Daemon 当前未运行或不可达
              </Text>
              <Text color={PALETTE.subtext}>
                请按 [3] 切换到「守护进程与配置」页，按 [u] 立即启动 Daemon 或检查日志。
              </Text>
            </Box>
          ) : effectiveSessions.length === 0 ? (
            <Box flexDirection="column" paddingY={1}>
              <Text color={PALETTE.subtext}>
                {filterText || fullResults !== undefined || statusFilter !== "all"
                  ? "没有命中当前筛选条件的会话（按 c 重置筛选）"
                  : "暂无 Claude Code 会话记录（按 n 直接新建 SDK 会话，或在终端运行 claude）"}
              </Text>
            </Box>
          ) : (
            <Box flexDirection="column">
              {visibleRows.map((item, offset) => {
                const index = startRow + offset;
                const active = index === selectedIndex;
                const hasApproval = pendingSessionIds.has(item.sessionId);
                const badge = sessionVisualBadge(item.status, hasApproval);
                const proj = fit(projectName(item.cwd), 13);
                const age = fit(relativeTime(item.lastActiveAt), 8, false);
                const titleBudget = Math.max(14, leftWidth - 34);
                const title = fit(sessionDisplayTitle(item), titleBudget);
                return (
                  <Box key={item.sessionId} flexDirection="column">
                    <Text wrap="truncate-end">
                      <Text color={active ? PALETTE.accent : PALETTE.subtext} bold={active}>
                        {active ? "❯ " : "  "}
                      </Text>
                      <Text color={toneColor(badge.tone)} bold={badge.tone !== "muted"}>
                        {badge.icon}{" "}
                      </Text>
                      <Text color={active ? PALETTE.accent : PALETTE.info} bold={active}>
                        {proj}
                      </Text>{" "}
                      <Text color={active ? PALETTE.text : PALETTE.subtext} bold={active}>
                        {title}
                      </Text>{" "}
                      <Text color={PALETTE.subtext} dimColor>
                        {age}
                      </Text>
                    </Text>
                    {active && item.snippet ? (
                      <Text color={PALETTE.claude} wrap="truncate-end">
                        {"    ↳ "}
                        {fit(item.snippet, Math.max(20, leftWidth - 10), false)}
                      </Text>
                    ) : null}
                  </Box>
                );
              })}
            </Box>
          )}
        </Panel>

        {showSplitPreview ? (
          <Panel
            title={selected ? `会话详情 · ${shortId(selected.sessionId)}` : "会话预览"}
            right={selected ? sessionVisualBadge(selected.status, selectedPending.length > 0).label : ""}
            flexGrow={1}
          >
            {!selected ? (
              <Text color={PALETTE.subtext}>选择会话预览最近对话，按 Enter 用 Claude CLI 续接，按 w 进入 SDK 工作台。</Text>
            ) : (
              <Box flexDirection="column">
                <Text color={PALETTE.text} bold wrap="truncate-end">
                  {sessionDisplayTitle(selected)}
                </Text>
                <KeyValueRow label="工作目录" value={selected.cwd || "(未知目录)"} labelWidth={10} />
                <KeyValueRow label="会话 ID" value={selected.sessionId} labelWidth={10} dimValue />
                <KeyValueRow
                  label="当前状态"
                  value={
                    selectedPending.length > 0
                      ? `⚠ 有 ${selectedPending.length} 条工具审批等待处理（按 w 进入工作台审批）`
                      : selected.status === "terminal-driving"
                        ? "◐ 终端 CLI 正在占用（终端退出 /exit 后可发消息，或按 u 尝试释放残留锁，也可进入发起 /btw 旁白提问）"
                        : selected.status === "daemon-driving"
                          ? "● SDK 轮次正在运行（按 w 查看实时流、补充指令或中止）"
                          : "○ 空闲就绪（按 Enter 用原生 Claude CLI 续接）"
                  }
                  labelWidth={10}
                  valueTone={sessionVisualBadge(selected.status, selectedPending.length > 0).tone}
                />

                <Box marginTop={1} flexDirection="column">
                  <Text color={PALETTE.subtext} bold>
                    ── 最近消息预览 {previewLoading ? "(加载中…)" : ""} ──
                  </Text>
                  {previewMessages.length === 0 && !previewLoading ? (
                    <Text color={PALETTE.subtext} dimColor>
                      （暂无可预览的文本消息，按 Enter 打开完整会话）
                    </Text>
                  ) : (
                    previewMessages.map((msg) => {
                      const { who, text } = describeMessage(msg);
                      const roleColor =
                        msg.role === "user"
                          ? PALETTE.accent
                          : msg.kind === "tool_use" || msg.kind === "tool_result"
                            ? PALETTE.warn
                            : PALETTE.claude;
                      return (
                        <Text key={`${msg.seq}:${msg.blockIndex}`} wrap="truncate-end">
                          <Text color={roleColor} bold>
                            {fit(who, 8)}
                          </Text>{" "}
                          <Text color={PALETTE.text}>{cleanSingleLine(text) || "(富媒体/空内容)"}</Text>
                        </Text>
                      );
                    })
                  )}
                </Box>

                <Box marginTop={1} flexDirection="column">
                  <Text color={PALETTE.subtext} bold>
                    ── 快速续接与 SDK 动作 ──
                  </Text>
                  <Text color={PALETTE.subtext}>
                    <Text color={PALETTE.ok} bold>[Enter / o]</Text> 原生 Claude CLI · claude --resume · 退出后返回 cr
                  </Text>
                  <Text color={PALETTE.subtext}>
                    <Text color={PALETTE.accent} bold>[w]</Text> SDK 工作台 ·{" "}
                    <Text color={PALETTE.accent} bold>[n]</Text> 新建会话 ·{" "}
                    <Text color={PALETTE.accent} bold>[f]</Text> SDK 分支 ·{" "}
                    <Text color={PALETTE.accent} bold>[e]</Text> 改名
                  </Text>
                </Box>
              </Box>
            )}
          </Panel>
        ) : null}
      </Box>

      {isActive && <KeyHintBar
        {...(feedback ? { status: feedback.text, statusTone: feedback.tone } : {})}
        hints={[
          { key: "Enter", label: "Claude CLI 续接", tone: "ok" },
          { key: "w", label: "SDK 工作台" },
          { key: "n", label: "新建会话" },
          { key: "/", label: "快速过滤" },
          { key: "Ctrl+F", label: "全文搜索" },
          { key: "s", label: `状态(${STATUS_FILTER_LABEL[statusFilter]})` },
          { key: "f", label: "分支(Fork)" },
          { key: "e", label: "改名" },
          { key: "u", label: "释放/停止" },
        ]}
      />}
    </Box>
  );
}
