import { randomUUID } from "node:crypto";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import wrapAnsi from "wrap-ansi";
import type {
  ApprovalCard,
  CommandItem,
  ContextDetails,
  EffortLevel,
  ElicitationCard,
  PermissionMode,
  ServerFrame,
  SessionSummary,
} from "../api.js";
import { describeMessage, fit, projectName, shortId, summarizeInput } from "../format.js";
import type { TuiDeps } from "./deps.js";
import { useMouseScroll } from "./mouse-scroll.js";
import {
  Badge,
  cleanMultiLine,
  cleanSingleLine,
  KeyHintBar,
  MeterBar,
  PALETTE,
  Panel,
  toneColor,
  type Tone,
} from "./palette.js";
import TextInput from "./SafeTextInput.js";
import { SdkDrawer, type SdkDrawerKind, type SdkTurnConfig } from "./SdkDrawers.js";
import {
  applySessionFrame,
  applyStateSnapshot,
  createInitialFeedState,
  mergeTranscriptMessages,
  PERMISSION_MODE_META,
  sessionDisplayTitle,
  sessionVisualBadge,
  type SessionFeedState,
} from "./telemetry.js";

interface SlashEntry {
  name: string;
  source: "local" | "sdk";
  hint?: string;
  description: string;
}

const LOCAL_SLASH_COMMANDS: SlashEntry[] = [
  { name: "model", source: "local", hint: "[模型名|default]", description: "切换 Claude 主模型 (Ctrl+M)" },
  { name: "effort", source: "local", hint: "[low|medium|high|xhigh|max|default]", description: "切换思考强度 Effort (Ctrl+E)" },
  { name: "perm", source: "local", hint: "[default|acceptEdits|plan|auto|bypassPermissions]", description: "切换权限模式 (Ctrl+P / Shift+Tab)" },
  { name: "subagents", source: "local", description: "配置子代理角色模型 & 管理后台任务 (Ctrl+G)" },
  { name: "context", source: "local", description: "查看上下文 Token 占用与执行手动压缩 (Ctrl+K)" },
  { name: "compact", source: "local", hint: "[保留重点]", description: "立即压缩当前会话上下文" },
  { name: "usage", source: "local", description: "查看会话 Token、USD 费用估算与订阅额度" },
  { name: "rewind", source: "local", description: "浏览 SDK 文件检查点并预览/执行文件回退" },
  { name: "btw", source: "local", hint: "<只读问题>", description: "发起旁白只读问答（不写转录、不中断运行）" },
  { name: "mcp", source: "local", description: "查看工作区 Git 状态、重连 MCP、重载插件" },
  { name: "workspace", source: "local", description: "查看当前会话 Git 分支与变更文件" },
  { name: "fork", source: "local", hint: "[分支标题]", description: "基于当前历史创建 SDK 分支会话并切入" },
  { name: "rename", source: "local", hint: "<新标题>", description: "调用 SDK 重命名当前会话标题" },
  { name: "abort", source: "local", description: "停止当前运行中的 SDK 轮次 (Ctrl+X)" },
  { name: "release", source: "local", description: "释放已退出的残留终端占用锁" },
  { name: "older", source: "local", description: "向前加载更早的历史转录消息" },
  { name: "cli", source: "local", description: "切换到原生终端 claude --resume 接管 (Ctrl+O)" },
];

export function SessionWorkbench({
  deps,
  initialSession,
  initialTurnOpts,
  pendingApprovals,
  subscribeFrames,
  subscribeWsSession,
  unsubscribeWsSession,
  columns,
  rows,
  onBack,
  onOpenInTerminal,
  onApprovalResolved,
  onRefreshSnapshot,
}: {
  deps: TuiDeps;
  initialSession: SessionSummary;
  initialTurnOpts?: { model?: string; effort?: EffortLevel; permissionMode?: PermissionMode };
  pendingApprovals: ApprovalCard[];
  subscribeFrames: (handler: (frame: ServerFrame) => void) => () => void;
  subscribeWsSession: (sessionId: string) => void;
  unsubscribeWsSession: (sessionId: string) => void;
  columns: number;
  rows: number;
  onBack: () => void;
  onOpenInTerminal: (session: SessionSummary) => void;
  onApprovalResolved: (interactionId: string) => void;
  onRefreshSnapshot: () => void;
}): React.JSX.Element {
  const [session, setSession] = useState<SessionSummary>(initialSession);
  const [feed, setFeed] = useState<SessionFeedState>(() =>
    createInitialFeedState(initialSession.sessionId, initialSession.status),
  );
  const [sdkConfig, setSdkConfig] = useState<SdkTurnConfig>(() => ({
    model: initialTurnOpts?.model,
    effort: initialTurnOpts?.effort,
    permissionMode: initialTurnOpts?.permissionMode ?? "default",
    subagentModel: undefined,
    subagentRoleModels: {},
  }));

  const [contextSummary, setContextSummary] = useState<ContextDetails | undefined>(undefined);
  const [costUsd, setCostUsd] = useState<number | undefined>(undefined);
  const [draft, setDraft] = useState("");
  const [slashIdx, setSlashIdx] = useState(0);
  const [showThinking, setShowThinking] = useState(false);
  const [scrollFromBottom, setScrollFromBottom] = useState(0);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sending, setSending] = useState(false);
  const [drawer, setDrawer] = useState<{ kind: SdkDrawerKind; arg?: string } | undefined>(undefined);
  const [feedback, setFeedback] = useState<{ text: string; tone: Tone } | undefined>(undefined);

  // 审批与 MCP Elicitation 交互状态
  const [dockOverrideFocus, setDockOverrideFocus] = useState<"auto" | "dock" | "input">("auto");
  const [suggestionCursor, setSuggestionCursor] = useState(0);
  const [questionIdx, setQuestionIdx] = useState(0);
  const [optionIdx, setOptionIdx] = useState(0);
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, string>>({});
  const [denyReasonDraft, setDenyReasonDraft] = useState<string | undefined>(undefined);
  const [elicitFieldIdx, setElicitFieldIdx] = useState(0);
  const [elicitValues, setElicitValues] = useState<Record<string, unknown>>({});
  const [elicitDraft, setElicitDraft] = useState("");

  const sessionApprovals = useMemo(
    () => pendingApprovals.filter((a) => a.sessionId === session.sessionId),
    [pendingApprovals, session.sessionId],
  );
  const activeApproval = sessionApprovals[0];
  const activeElicitation: ElicitationCard | undefined = feed.elicitations[0];
  const hasInteractiveCard = Boolean(activeApproval || activeElicitation);

  // 有待审批且输入框为空时自动聚焦审批卡，按 Tab 可随时切回输入框
  const dockFocused =
    drawer === undefined &&
    hasInteractiveCard &&
    (dockOverrideFocus === "dock" || (dockOverrideFocus === "auto" && draft === ""));

  useEffect(() => {
    setSuggestionCursor(0);
    setQuestionIdx(0);
    setOptionIdx(0);
    setQuestionAnswers({});
    setDenyReasonDraft(undefined);
    setElicitFieldIdx(0);
    setElicitValues({});
    setElicitDraft("");
    if (!hasInteractiveCard) setDockOverrideFocus("auto");
  }, [activeApproval?.interactionId, activeElicitation?.interactionId, hasInteractiveCard]);

  const reloadMessagesAndMeta = useCallback(
    async (targetSessionId: string, signal: AbortSignal) => {
      const api = deps.api;
      if (!api) return;
      setLoadingMessages(true);
      try {
        // 新建会话可能尚未落盘，遇到 404 短暂退避重试两次
        let msgRes: Awaited<ReturnType<typeof api.messages>> | undefined;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            msgRes = await api.messages(targetSessionId, 60, { signal });
            break;
          } catch (err) {
            if (attempt < 2 && err instanceof Error && /404|session_not_found/.test(err.message)) {
              await new Promise((r) => setTimeout(r, 350));
              continue;
            }
            throw err;
          }
        }
        if (signal.aborted) return;
        if (msgRes) {
          setFeed((prev) =>
            prev.sessionId !== targetSessionId
              ? prev
              : {
                  ...prev,
                  messages: mergeTranscriptMessages(prev.messages, msgRes.messages),
                  hasMoreHistory: msgRes.hasMore,
                  firstSeq: msgRes.firstSeq ?? msgRes.messages[0]?.seq ?? null,
                },
          );
        }

        const [stRes, cmdRes, ctxRes, usgRes] = await Promise.all([
          api.sessionState ? api.sessionState(targetSessionId, signal).catch(() => undefined) : undefined,
          api.commands ? api.commands({ sessionId: targetSessionId }, signal).catch(() => undefined) : undefined,
          api.context ? api.context(targetSessionId, signal).catch(() => undefined) : undefined,
          api.usage ? api.usage(targetSessionId, signal).catch(() => undefined) : undefined,
        ]);
        if (signal.aborted) return;

        setFeed((prev) => {
          if (prev.sessionId !== targetSessionId) return prev;
          let next = stRes ? applyStateSnapshot(prev, stRes) : prev;
          if (cmdRes && cmdRes.status === "available") {
            next = { ...next, commands: cmdRes.commands, commandsSource: cmdRes.source };
          }
          return next;
        });
        if (ctxRes && ctxRes.status === "available") {
          setContextSummary(ctxRes.context);
        }
        const cost = usgRes?.latestTurn?.sdkTotals?.total_cost_usd ?? usgRes?.sdkSession?.total_cost_usd;
        if (cost !== undefined) setCostUsd(cost);
      } catch (err) {
        if (!signal.aborted) {
          setFeedback({
            text: `读取会话数据异常：${err instanceof Error ? err.message : String(err)}`,
            tone: "warn",
          });
        }
      } finally {
        if (!signal.aborted) setLoadingMessages(false);
      }
    },
    [deps.api],
  );

  // 订阅指定会话 WS 与初始拉取
  const resyncControllerRef = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const sid = session.sessionId;
    setFeed(createInitialFeedState(sid, session.status));
    setContextSummary(undefined);
    setCostUsd(undefined);
    setScrollFromBottom(0);

    subscribeWsSession(sid);
    const controller = new AbortController();
    void reloadMessagesAndMeta(sid, controller.signal);

    const unsub = subscribeFrames((frame) => {
      if (frame.type === "resync" && frame.sessionId === sid) {
        resyncControllerRef.current?.abort();
        const rc = new AbortController();
        resyncControllerRef.current = rc;
        setFeed((prev) => (prev.sessionId === sid ? { ...prev, messages: [], streams: {} } : prev));
        void reloadMessagesAndMeta(sid, rc.signal);
        return;
      }
      if (frame.type === "run-usage" && frame.sessionId === sid) {
        const nextCost = frame.turn.sdkTotals?.total_cost_usd;
        if (nextCost !== undefined) setCostUsd(nextCost);
      }
      if (frame.type === "run" && frame.sessionId === sid && (frame.state === "done" || frame.state === "error")) {
        // 轮次结束后刷新一次上下文窗口统计
        deps.api?.context?.(sid).then((rep) => {
          if (rep.status === "available") setContextSummary(rep.context);
        }).catch(() => {});
      }
      setFeed((prev) => applySessionFrame(prev, frame));
    });

    return () => {
      controller.abort();
      resyncControllerRef.current?.abort();
      unsub();
      unsubscribeWsSession(sid);
    };
  }, [
    deps.api,
    reloadMessagesAndMeta,
    session.sessionId,
    subscribeFrames,
    subscribeWsSession,
    unsubscribeWsSession,
  ]);

  // 合并本地 SDK 控制斜杠命令 + 服务端动态发现的 Commands & Skills
  const allSlashCommands = useMemo<SlashEntry[]>(() => {
    const seen = new Set(LOCAL_SLASH_COMMANDS.map((c) => c.name));
    const sdkEntries: SlashEntry[] = feed.commands
      .filter((c: CommandItem) => c.availability === "available" && !seen.has(c.name))
      .map((c: CommandItem) => ({
        name: c.name,
        source: "sdk" as const,
        ...(c.argumentHint ? { hint: c.argumentHint } : {}),
        description: c.description ?? (c.kind === "skill" ? "项目/用户 Skill" : "Claude SDK 命令"),
      }));
    return [...LOCAL_SLASH_COMMANDS, ...sdkEntries];
  }, [feed.commands]);

  const slashSuggestions = useMemo<SlashEntry[]>(() => {
    if (!draft.startsWith("/") || drawer !== undefined || dockFocused) return [];
    const firstPart = draft.slice(1);
    if (firstPart.includes(" ")) return [];
    const q = firstPart.toLowerCase();
    return allSlashCommands.filter((c) => c.name.toLowerCase().startsWith(q)).slice(0, 7);
  }, [allSlashCommands, dockFocused, draft, drawer]);

  useEffect(() => {
    if (slashIdx >= slashSuggestions.length) setSlashIdx(0);
  }, [slashIdx, slashSuggestions.length]);

  // 将转录消息 + 实时流草稿 + 近期提示格式化为终端自动折行行数组
  const contentWidth = Math.max(30, columns - 6);
  const renderedLines = useMemo(() => {
    const out: Array<{ key: string; text: string; color?: string; bold?: boolean; dim?: boolean }> = [];
    if (feed.hasMoreHistory) {
      out.push({
        key: "more-hint",
        text: "── 顶部还有更早的历史消息（输入 /older 或按 Ctrl+L 向前加载） ──",
        color: PALETTE.subtext,
        dim: true,
      });
    }

    for (const msg of feed.messages) {
      if (msg.kind === "thinking" && !showThinking) continue;
      if (msg.kind === "compact_boundary") {
        const pre = msg.compactMetadata?.pre_tokens;
        const post = msg.compactMetadata?.post_tokens;
        out.push({
          key: `m:${msg.seq}:${msg.blockIndex}`,
          text: `══ 上下文已压缩 (${msg.compactMetadata?.trigger ?? "auto"}${
            pre !== undefined ? `: ${pre.toLocaleString()} → ${post?.toLocaleString() ?? "?"} tokens` : ""
          }) ══`,
          color: PALETTE.info,
          bold: true,
        });
        continue;
      }

      if (msg.kind === "command_output") {
        const txt = cleanMultiLine(msg.text ?? msg.output?.map((o) => o.text).join("\n") ?? "").trim();
        for (const [idx, line] of wrapAnsi(`⚙ 命令输出: ${txt}`, contentWidth, { hard: true }).split("\n").entries()) {
          out.push({ key: `m:${msg.seq}:${msg.blockIndex}:${idx}`, text: line, color: PALETTE.info });
        }
        continue;
      }

      if (msg.kind === "media") {
        const desc = (msg.media ?? [])
          .map((m) => `[${m.category}:${m.title ?? m.mediaType ?? m.status}]`)
          .join(" ");
        out.push({
          key: `m:${msg.seq}:${msg.blockIndex}`,
          text: `📎 附件 ${desc}`,
          color: PALETTE.purple,
        });
        continue;
      }

      const { who, text } = describeMessage(msg);
      const headerColor =
        msg.role === "user"
          ? PALETTE.accent
          : msg.kind === "tool_use"
            ? PALETTE.warn
            : msg.kind === "tool_result"
              ? msg.isError
                ? PALETTE.err
                : PALETTE.subtext
              : msg.kind === "thinking"
                ? PALETTE.purple
                : PALETTE.claude;

      const body =
        msg.kind === "tool_result"
          ? fit(cleanSingleLine(text), Math.max(24, contentWidth - 12), false)
          : cleanMultiLine(text).trim();

      if (msg.kind === "tool_use" || msg.kind === "tool_result") {
        const oneLine = `${msg.kind === "tool_use" ? "🔧" : msg.isError ? "✗" : "↳"} ${who}: ${cleanSingleLine(body)}`;
        for (const [idx, line] of wrapAnsi(oneLine, contentWidth, { hard: true }).split("\n").entries()) {
          out.push({
            key: `m:${msg.seq}:${msg.blockIndex}:${idx}`,
            text: line,
            color: headerColor,
            dim: msg.kind === "tool_result" && !msg.isError,
          });
        }
      } else {
        out.push({
          key: `mh:${msg.seq}:${msg.blockIndex}`,
          text: msg.role === "user" ? `❯ 你` : msg.kind === "thinking" ? `💭 思考过程` : `◆ Claude`,
          color: headerColor,
          bold: true,
        });
        const wrapped = wrapAnsi(body || "(空)", contentWidth - 2, { hard: true }).split("\n");
        for (const [idx, line] of wrapped.entries()) {
          out.push({
            key: `mb:${msg.seq}:${msg.blockIndex}:${idx}`,
            text: `  ${line}`,
            color: msg.kind === "thinking" ? PALETTE.subtext : PALETTE.text,
            dim: msg.kind === "thinking",
          });
        }
      }
    }

    // 活跃流式草稿
    const streamBlocks = Object.values(feed.streams).filter((s) => s.text.trim() !== "");
    if (streamBlocks.length > 0) {
      out.push({ key: "stream-hdr", text: "◆ Claude (实时生成中…)", color: PALETTE.claude, bold: true });
      for (const block of streamBlocks) {
        const wrapped = wrapAnsi(cleanMultiLine(block.text), contentWidth - 2, { hard: true }).split("\n");
        for (const [idx, line] of wrapped.entries()) {
          out.push({ key: `st:${block.key}:${idx}`, text: `  ${line}`, color: PALETTE.text });
        }
      }
    }

    // 近期权限拒绝 / SDK 提示
    for (const notice of feed.notices.slice(-4)) {
      out.push({
        key: `nt:${notice.id}`,
        text: `⚡ [${notice.title}] ${cleanSingleLine(notice.detail)}`,
        color: toneColor(notice.tone),
      });
    }

    return out;
  }, [contentWidth, feed.hasMoreHistory, feed.messages, feed.notices, feed.streams, showThinking]);

  // 动态计算留给消息流的行数预算
  const extraChrome =
    (drawer ? 11 : 0) +
    (hasInteractiveCard ? 10 : 0) +
    (slashSuggestions.length > 0 ? slashSuggestions.length + 2 : 0) +
    (feed.steering.some((s) => s.state === "queued" || s.state === "delivered") ? 3 : 0);
  const viewportHeight = Math.max(5, rows - 13 - extraChrome);
  const maxScroll = Math.max(0, renderedLines.length - viewportHeight);
  const clampedScroll = Math.min(scrollFromBottom, maxScroll);
  const sliceEnd = renderedLines.length - clampedScroll;
  const sliceStart = Math.max(0, sliceEnd - viewportHeight);
  const visibleLines = renderedLines.slice(sliceStart, sliceEnd);

  useMouseScroll(
    (ev) => {
      if (drawer !== undefined) return;
      setScrollFromBottom((cur) =>
        ev.direction === "up" ? Math.min(maxScroll, cur + ev.lines) : Math.max(0, cur - ev.lines),
      );
    },
    drawer === undefined,
  );

  const loadOlderHistory = async (): Promise<void> => {
    if (!deps.api || !feed.hasMoreHistory || feed.firstSeq === null || loadingMessages) return;
    setLoadingMessages(true);
    try {
      const res = await deps.api.messages(session.sessionId, 50, { beforeSeq: feed.firstSeq });
      setFeed((prev) => ({
        ...prev,
        messages: mergeTranscriptMessages(res.messages, prev.messages),
        hasMoreHistory: res.hasMore,
        firstSeq: res.firstSeq ?? res.messages[0]?.seq ?? prev.firstSeq,
      }));
      setFeedback({ text: `✓ 已加载更早的 ${res.messages.length} 条消息`, tone: "info" });
    } catch (err) {
      setFeedback({ text: `加载历史失败：${err instanceof Error ? err.message : String(err)}`, tone: "err" });
    } finally {
      setLoadingMessages(false);
    }
  };

  const abortCurrentRun = async (): Promise<void> => {
    if (!deps.api) return;
    try {
      await deps.api.abort(session.sessionId, {
        ...(feed.activeRunId ? { runId: feed.activeRunId } : {}),
      });
      setFeedback({ text: "已向 Daemon 发送停止本轮运行请求", tone: "warn" });
    } catch (err) {
      setFeedback({ text: `停止失败：${err instanceof Error ? err.message : String(err)}`, tone: "err" });
    }
  };

  const releaseTerminalLock = async (): Promise<void> => {
    if (!deps.api?.release) return;
    try {
      const res = await deps.api.release(session.sessionId);
      setFeedback({ text: `✓ 终端占用释放结果：${res.status}`, tone: "ok" });
      onRefreshSnapshot();
    } catch (err) {
      setFeedback({
        text: `无法释放占用：${err instanceof Error ? err.message : String(err)}（若终端 claude 仍存活，请先在终端 /exit）`,
        tone: "err",
      });
    }
  };

  const cyclePermissionMode = (): void => {
    const idx = PERMISSION_MODE_META.findIndex((p) => p.mode === sdkConfig.permissionMode);
    const next = PERMISSION_MODE_META[(idx + 1) % PERMISSION_MODE_META.length];
    if (next) {
      setSdkConfig((prev) => ({ ...prev, permissionMode: next.mode }));
      setFeedback({ text: `✓ 下一轮权限模式已切换为：${next.label}`, tone: "info" });
    }
  };

  const sendPromptOrSteer = async (rawText: string): Promise<void> => {
    const text = rawText.trim();
    if (!text || !deps.api || sending) return;

    // 拦截本地控制台 SDK 斜杠命令
    if (text.startsWith("/")) {
      const match = /^\/([A-Za-z0-9_-]+)(?:\s+(.*))?$/.exec(text);
      const cmdName = match?.[1]?.toLowerCase() ?? "";
      const arg = (match?.[2] ?? "").trim();

      if (cmdName === "model") {
        setDraft("");
        if (arg) {
          const nextModel = arg === "default" || arg === "reset" ? undefined : arg;
          setSdkConfig((prev) => ({ ...prev, model: nextModel }));
          setFeedback({ text: `✓ 下一轮主模型已设为：${nextModel ?? "跟随项目默认"}`, tone: "ok" });
        } else {
          setDrawer({ kind: "model" });
        }
        return;
      }
      if (cmdName === "effort") {
        setDraft("");
        if (arg === "default" || arg === "reset") {
          setSdkConfig((prev) => ({ ...prev, effort: undefined }));
          setFeedback({ text: "✓ 思考档位已恢复跟随默认", tone: "ok" });
        } else if (["low", "medium", "high", "xhigh", "max"].includes(arg)) {
          setSdkConfig((prev) => ({ ...prev, effort: arg as EffortLevel }));
          setFeedback({ text: `✓ 下一轮思考档位已设为：${arg}`, tone: "ok" });
        } else {
          setDrawer({ kind: "effort" });
        }
        return;
      }
      if (cmdName === "perm" || cmdName === "permission") {
        setDraft("");
        const hit = PERMISSION_MODE_META.find((p) => p.mode.toLowerCase() === arg.toLowerCase());
        if (hit) {
          setSdkConfig((prev) => ({ ...prev, permissionMode: hit.mode }));
          setFeedback({ text: `✓ 下一轮权限模式已设为：${hit.label}`, tone: "ok" });
        } else {
          setDrawer({ kind: "perm" });
        }
        return;
      }
      if (cmdName === "subagents" || cmdName === "agents" || cmdName === "tasks") {
        setDraft("");
        setDrawer({ kind: "subagents" });
        return;
      }
      if (cmdName === "context") {
        setDraft("");
        setDrawer({ kind: "context" });
        return;
      }
      if (cmdName === "compact") {
        setDraft("");
        if (arg && deps.api.compact) {
          setSending(true);
          try {
            const res = await deps.api.compact(session.sessionId, arg);
            setFeedback({ text: `✓ 已启动带重点说明的上下文压缩 (${shortId(res.runId)})`, tone: "ok" });
          } catch (err) {
            setFeedback({ text: `压缩失败：${err instanceof Error ? err.message : String(err)}`, tone: "err" });
          } finally {
            setSending(false);
          }
        } else {
          setDrawer({ kind: "context" });
        }
        return;
      }
      if (cmdName === "usage" || cmdName === "cost") {
        setDraft("");
        setDrawer({ kind: "usage" });
        return;
      }
      if (cmdName === "rewind" || cmdName === "checkpoints") {
        setDraft("");
        setDrawer({ kind: "rewind" });
        return;
      }
      if (cmdName === "btw") {
        setDraft("");
        setDrawer({ kind: "btw", arg });
        return;
      }
      if (cmdName === "mcp" || cmdName === "workspace" || cmdName === "plugins") {
        setDraft("");
        setDrawer({ kind: "extensions" });
        return;
      }
      if (cmdName === "fork") {
        setDraft("");
        setDrawer({ kind: "fork", arg });
        return;
      }
      if (cmdName === "rename") {
        setDraft("");
        setDrawer({ kind: "rename", arg });
        return;
      }
      if (cmdName === "abort" || cmdName === "stop") {
        setDraft("");
        void abortCurrentRun();
        return;
      }
      if (cmdName === "release") {
        setDraft("");
        void releaseTerminalLock();
        return;
      }
      if (cmdName === "older") {
        setDraft("");
        void loadOlderHistory();
        return;
      }
      if (cmdName === "cli") {
        setDraft("");
        onOpenInTerminal(session);
        return;
      }
      // 其余 /<skill 或 sdk 命令> 按原生协议透传给 Claude SDK！
    }

    setSending(true);
    setDraft("");
    setScrollFromBottom(0);

    try {
      if (feed.status === "daemon-driving" && deps.api.steer) {
        const receipt = await deps.api.steer(session.sessionId, text, {
          ...(feed.activeRunId ? { runId: feed.activeRunId } : {}),
          clientMessageId: randomUUID(),
        });
        setFeed((prev) => ({
          ...prev,
          steering: [...prev.steering.filter((s) => s.clientMessageId !== receipt.clientMessageId), receipt],
        }));
        setFeedback({
          text: "✓ 已加入运行中补充指令队列 (Steer) · 按 Ctrl+S 可立即插队中断当前轮次发送",
          tone: "info",
        });
      } else {
        const res = await deps.api.send(session.sessionId, text, {
          clientMessageId: randomUUID(),
          ...(sdkConfig.model ? { model: sdkConfig.model } : {}),
          ...(sdkConfig.effort ? { effort: sdkConfig.effort } : {}),
          ...(sdkConfig.permissionMode !== "default" ? { permissionMode: sdkConfig.permissionMode } : {}),
          ...(sdkConfig.subagentModel ? { subagentModel: sdkConfig.subagentModel } : {}),
          ...(Object.keys(sdkConfig.subagentRoleModels).length > 0
            ? { subagentRoleModels: sdkConfig.subagentRoleModels }
            : {}),
        });
        setFeed((prev) => ({ ...prev, status: "daemon-driving", activeRunId: res.runId }));
        setFeedback({ text: `✓ 已发送 (run ${shortId(res.runId)})`, tone: "ok" });
      }
    } catch (err) {
      // 发送失败时恢复草稿，绝不吞掉用户输入
      setDraft(text);
      setFeedback({ text: `发送失败：${err instanceof Error ? err.message : String(err)}`, tone: "err" });
    } finally {
      setSending(false);
    }
  };

  // 处理审批 / 问答 / MCP Elicitation 提交
  const resolveApprovalAllow = async (card: ApprovalCard, suggestionIds?: string[]): Promise<void> => {
    if (!deps.api) return;
    try {
      await deps.api.decide(card.interactionId, {
        decision: "allow_once",
        ...(suggestionIds && suggestionIds.length > 0 ? { applySuggestionIds: suggestionIds } : {}),
      });
      onApprovalResolved(card.interactionId);
      setFeedback({ text: `✓ 已批准 ${card.toolName}`, tone: "ok" });
    } catch (err) {
      setFeedback({ text: `审批提交失败：${err instanceof Error ? err.message : String(err)}`, tone: "err" });
    }
  };

  const resolveApprovalDeny = async (interactionId: string, message?: string): Promise<void> => {
    if (!deps.api) return;
    try {
      await deps.api.decide(interactionId, {
        decision: "deny",
        ...(message?.trim() ? { message: message.trim() } : {}),
      });
      setDenyReasonDraft(undefined);
      onApprovalResolved(interactionId);
      setFeedback({ text: "✗ 已拒绝该调用请求", tone: "warn" });
    } catch (err) {
      setFeedback({ text: `拒绝失败：${err instanceof Error ? err.message : String(err)}`, tone: "err" });
    }
  };

  const resolveElicitation = async (
    card: ElicitationCard,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ): Promise<void> => {
    if (!deps.api) return;
    try {
      await deps.api.decide(card.interactionId, {
        decision: "elicitation",
        action,
        ...(action === "accept" && content ? { content } : {}),
      });
      setFeed((prev) => ({
        ...prev,
        elicitations: prev.elicitations.filter((e) => e.interactionId !== card.interactionId),
      }));
      setFeedback({ text: `✓ MCP 交互 (${card.serverName}) 已响应：${action}`, tone: "ok" });
    } catch (err) {
      setFeedback({ text: `MCP 交互提交失败：${err instanceof Error ? err.message : String(err)}`, tone: "err" });
    }
  };

  const queuedSteers = feed.steering.filter((s) => s.state === "queued");

  useInput((input, key) => {
    // 抽屉打开时完全交给 SdkDrawer
    if (drawer !== undefined) return;

    // Tab / Shift+Tab 行为
    if (key.tab) {
      if (key.shift) {
        cyclePermissionMode();
        return;
      }
      if (slashSuggestions.length > 0) {
        const chosen = slashSuggestions[slashIdx];
        if (chosen) setDraft(`/${chosen.name}${chosen.hint ? " " : ""}`);
        return;
      }
      if (hasInteractiveCard) {
        setDockOverrideFocus(dockFocused ? "input" : "dock");
        return;
      }
    }

    // 审批/提问/Elicitation 聚焦时的键盘控制
    if (dockFocused) {
      if (denyReasonDraft !== undefined) {
        if (key.escape) setDenyReasonDraft(undefined);
        return;
      }
      if (key.escape) {
        if (activeElicitation) {
          void resolveElicitation(activeElicitation, "cancel");
        } else {
          setDockOverrideFocus("input");
        }
        return;
      }
      if (activeApproval) {
        if (activeApproval.kind === "question" && activeApproval.questions?.length) {
          const q = activeApproval.questions[questionIdx];
          if (!q) return;
          if (key.upArrow || input === "k") setOptionIdx((i) => Math.max(0, i - 1));
          else if (key.downArrow || input === "j") setOptionIdx((i) => Math.min(Math.max(0, q.options.length - 1), i + 1));
          else if (key.return) {
            const label = q.options[optionIdx]?.label ?? "";
            const nextAns = { ...questionAnswers, [q.question]: label };
            if (questionIdx + 1 < activeApproval.questions.length) {
              setQuestionAnswers(nextAns);
              setQuestionIdx((i) => i + 1);
              setOptionIdx(0);
            } else if (deps.api) {
              void deps.api
                .decide(activeApproval.interactionId, { decision: "answer", answers: nextAns })
                .then(() => {
                  onApprovalResolved(activeApproval.interactionId);
                  setFeedback({ text: "✓ 已提交回答", tone: "ok" });
                })
                .catch((err) => setFeedback({ text: String(err), tone: "err" }));
            }
          } else if (input === "n") {
            void resolveApprovalDeny(activeApproval.interactionId);
          }
          return;
        }

        if ((key.leftArrow || key.rightArrow) && activeApproval.suggestions?.length) {
          const len = activeApproval.suggestions.length;
          setSuggestionCursor((i) => (key.rightArrow ? (i + 1) % len : (i - 1 + len) % len));
          return;
        }
        if (input === "y" || key.return) {
          void resolveApprovalAllow(activeApproval);
          return;
        }
        if (input === "a" && activeApproval.suggestions?.length) {
          const sug = activeApproval.suggestions[suggestionCursor];
          if (sug) void resolveApprovalAllow(activeApproval, [sug.id]);
          return;
        }
        if (input === "n") {
          void resolveApprovalDeny(activeApproval.interactionId);
          return;
        }
        if (input === "N") {
          setDenyReasonDraft("");
          return;
        }
        return;
      }

      if (activeElicitation) {
        if (activeElicitation.mode === "url") {
          if (input === "y" || key.return) void resolveElicitation(activeElicitation, "accept");
          else if (input === "n") void resolveElicitation(activeElicitation, "decline");
          return;
        }
        // form 模式交给内部 SafeTextInput 的 onSubmit 逐步采集，但支持 Ctrl+D 拒绝
        if (key.ctrl && input === "d") {
          void resolveElicitation(activeElicitation, "decline");
        }
        return;
      }
    }

    // 返回会话列表
    if (key.escape) {
      if (draft !== "") {
        setDraft("");
        return;
      }
      onBack();
      return;
    }

    // 斜杠自动补全菜单上下导航
    if (slashSuggestions.length > 0) {
      if (key.upArrow) {
        setSlashIdx((i) => (i - 1 + slashSuggestions.length) % slashSuggestions.length);
        return;
      }
      if (key.downArrow) {
        setSlashIdx((i) => (i + 1) % slashSuggestions.length);
        return;
      }
    }

    // 历史消息翻页滚动
    if (key.pageUp || (slashSuggestions.length === 0 && key.upArrow && draft === "")) {
      const step = key.pageUp ? Math.max(3, viewportHeight - 2) : 2;
      setScrollFromBottom((cur) => Math.min(maxScroll, cur + step));
      return;
    }
    if (key.pageDown || (slashSuggestions.length === 0 && key.downArrow && draft === "")) {
      const step = key.pageDown ? Math.max(3, viewportHeight - 2) : 2;
      setScrollFromBottom((cur) => Math.max(0, cur - step));
      return;
    }

    // 全局 Ctrl+* SDK 快捷键（SafeTextInput 已屏蔽 Ctrl+* 不会漏字！）
    if (key.ctrl) {
      if (input === "m") {
        // 注意：部分终端把 Ctrl+M 映射为回车 key.return，仅在非 key.return 时触发
        if (!key.return) setDrawer({ kind: "model" });
        return;
      }
      if (input === "e") {
        setDrawer({ kind: "effort" });
        return;
      }
      if (input === "p") {
        setDrawer({ kind: "perm" });
        return;
      }
      if (input === "g") {
        setDrawer({ kind: "subagents" });
        return;
      }
      if (input === "k") {
        setDrawer({ kind: "context" });
        return;
      }
      if (input === "t") {
        setShowThinking((v) => !v);
        setFeedback({ text: !showThinking ? "已展开 Claude 思考块" : "已折叠 Claude 思考块", tone: "info" });
        return;
      }
      if (input === "l") {
        void loadOlderHistory();
        return;
      }
      if (input === "x") {
        void abortCurrentRun();
        return;
      }
      if (input === "o") {
        onOpenInTerminal(session);
        return;
      }
      if (input === "s" && queuedSteers[0] && deps.api?.sendSteerNow) {
        const first = queuedSteers[0];
        void deps.api
          .sendSteerNow(session.sessionId, first.clientMessageId, first.runId)
          .then(() => setFeedback({ text: "⚡ 已将首条 Steer 立即插队并中断当前轮次续跑", tone: "ok" }))
          .catch((err) => setFeedback({ text: `插队发送失败：${err instanceof Error ? err.message : String(err)}`, tone: "err" }));
        return;
      }
      if (input === "z" && queuedSteers.length > 0 && deps.api?.cancelSteer) {
        const last = queuedSteers[queuedSteers.length - 1]!;
        void deps.api
          .cancelSteer(session.sessionId, last.clientMessageId, last.runId)
          .then(() => setFeedback({ text: "已撤回最后一条排队中的 Steer 补充指令", tone: "info" }))
          .catch((err) => setFeedback({ text: `撤回失败：${err instanceof Error ? err.message : String(err)}`, tone: "err" }));
      }
    }
  });

  const badge = sessionVisualBadge(feed.status, sessionApprovals.length > 0);
  const runningTasksCount = feed.tasks.filter((t) => t.status === "running").length;
  const roleOverrideCount = Object.keys(sdkConfig.subagentRoleModels).length;

  return (
    <Box flexDirection="column" flexGrow={1}>
      {/* 顶部会话状态与 Claude SDK 实时参数控制栏 */}
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={badge.tone === "warn" ? PALETTE.warn : PALETTE.accent}
        paddingX={1}
      >
        <Box justifyContent="space-between" flexWrap="wrap">
          <Box columnGap={1} flexWrap="wrap">
            <Text color={PALETTE.subtext}>[Esc 列表]</Text>
            <Badge label={`${badge.icon} ${badge.label}`} tone={badge.tone} />
            <Text color={PALETTE.info} bold>
              {projectName(session.cwd)}
            </Text>
            <Text color={PALETTE.text} bold>
              · {fit(sessionDisplayTitle(session), Math.max(20, columns - 52), false)}
            </Text>
          </Box>
          <Text color={PALETTE.subtext}>
            {shortId(session.sessionId)} · {fit(session.cwd, 32, false)}
          </Text>
        </Box>

        {/* SDK 核心能力实时指示条 */}
        <Box columnGap={2} flexWrap="wrap">
          <Text>
            <Text color={PALETTE.subtext}>模型: </Text>
            <Text color={PALETTE.accent} bold>
              {sdkConfig.model ?? "项目默认"}
            </Text>
          </Text>
          <Text>
            <Text color={PALETTE.subtext}>思考[Ctrl+E]: </Text>
            <Text color={PALETTE.ok} bold>
              {sdkConfig.effort ?? "默认"}
            </Text>
          </Text>
          <Text>
            <Text color={PALETTE.subtext}>权限[Shift+Tab]: </Text>
            <Text color={PALETTE.claude} bold>
              {sdkConfig.permissionMode}
            </Text>
            {feed.effectivePermissionMode && feed.effectivePermissionMode !== sdkConfig.permissionMode ? (
              <Text color={PALETTE.warn}> (实际:{feed.effectivePermissionMode})</Text>
            ) : null}
          </Text>
          <Text>
            <Text color={PALETTE.subtext}>子代理[Ctrl+G]: </Text>
            <Text color={runningTasksCount > 0 ? PALETTE.ok : PALETTE.text}>
              {sdkConfig.subagentModel ?? "默认"}
              {roleOverrideCount > 0 ? `+${roleOverrideCount}角色` : ""}
              {runningTasksCount > 0 ? ` (${runningTasksCount}运行中)` : ""}
            </Text>
          </Text>
          {contextSummary ? (
            <Box columnGap={1}>
              <Text color={PALETTE.subtext}>上下文[Ctrl+K]:</Text>
              <MeterBar ratio={contextSummary.percentage / 100} width={8} />
              <Text color={PALETTE.text}>{Math.round(contextSummary.percentage)}%</Text>
            </Box>
          ) : null}
          {costUsd !== undefined ? (
            <Text color={PALETTE.subtext}>
              费用: <Text color={PALETTE.ok}>${costUsd.toFixed(3)}</Text>
            </Text>
          ) : null}
        </Box>
      </Box>

      {/* 对话与实时生成流视口 */}
      <Panel
        title={
          loadingMessages
            ? "对话记录 (正在同步…)"
            : clampedScroll > 0
              ? `对话记录 (向上回看 ${clampedScroll} 行 · PgDn 回到底部)`
              : "对话记录 (实时加密流)"
        }
        right={`思考块[Ctrl+T]:${showThinking ? "显示" : "折叠"} · 输入 / 打开全部 SDK 功能`}
        flexGrow={1}
      >
        {visibleLines.length === 0 ? (
          <Text color={PALETTE.subtext}>
            {loadingMessages ? "正在读取转录文件…" : "暂无消息，在下方输入框发送指令或输入 / 调出 Claude SDK 功能面板。"}
          </Text>
        ) : (
          <Box flexDirection="column">
            {visibleLines.map((line) => (
              <Text
                key={line.key}
                {...(line.color ? { color: line.color } : {})}
                bold={Boolean(line.bold)}
                dimColor={Boolean(line.dim)}
                wrap="truncate-end"
              >
                {line.text}
              </Text>
            ))}
          </Box>
        )}
      </Panel>

      {/* SDK 专项抽屉（切模型 / 思考 / 权限 / 子代理 / 上下文压缩 / 用量 / 检查点回退 / 旁白 / MCP） */}
      {drawer ? (
        <SdkDrawer
          kind={drawer.kind}
          api={deps.api}
          sessionId={session.sessionId}
          sessionTitle={sessionDisplayTitle(session)}
          activeRunId={feed.activeRunId}
          config={sdkConfig}
          tasks={feed.tasks}
          {...(drawer.arg !== undefined ? { initialArg: drawer.arg } : {})}
          onUpdateConfig={(patch) => setSdkConfig((prev) => ({ ...prev, ...patch }))}
          onClose={() => setDrawer(undefined)}
          onStatusMessage={(text, tone) => setFeedback({ text, tone })}
          onSessionRenamed={(newTitle) => {
            setSession((prev) => ({ ...prev, title: newTitle }));
            onRefreshSnapshot();
          }}
          onSessionForked={(newSessionId, forkedTitle) => {
            onRefreshSnapshot();
            setSession((prev) => ({
              ...prev,
              sessionId: newSessionId,
              title: forkedTitle ?? `${sessionDisplayTitle(prev)} (分支)`,
              status: "idle",
            }));
          }}
          onContextLoaded={(rep) => {
            if (rep.status === "available") setContextSummary(rep.context);
          }}
        />
      ) : null}

      {/* 会话内实时审批 / 问答 / MCP Elicitation 停靠卡 */}
      {drawer === undefined && activeApproval ? (
        <Panel
          title={`${activeApproval.kind === "question" ? "Claude 提问" : "工具审批"} · ${activeApproval.toolName}`}
          right="Tab 切换输入框焦点"
          focused={dockFocused}
          tone="warn"
        >
          <Text color={PALETTE.text}>{activeApproval.prompt}</Text>
          {activeApproval.kind === "question" && activeApproval.questions?.length ? (
            (() => {
              const q = activeApproval.questions[questionIdx];
              if (!q) return null;
              return (
                <Box flexDirection="column">
                  <Text color={PALETTE.accent} bold>
                    ({questionIdx + 1}/{activeApproval.questions.length}) {q.question}
                  </Text>
                  {q.options.map((opt, idx) => (
                    <Text key={opt.label} color={idx === optionIdx ? PALETTE.ok : PALETTE.text} bold={idx === optionIdx}>
                      {idx === optionIdx ? "❯ " : "  "}
                      {opt.label}
                      {opt.description ? ` — ${opt.description}` : ""}
                    </Text>
                  ))}
                </Box>
              );
            })()
          ) : denyReasonDraft !== undefined ? (
            <Box>
              <Text color={PALETTE.warn}>拒绝反馈 ▸ </Text>
              <TextInput
                value={denyReasonDraft}
                onChange={setDenyReasonDraft}
                onSubmit={(val) => void resolveApprovalDeny(activeApproval.interactionId, val)}
                placeholder="输入给 Claude 的修改意见后按 Enter…"
              />
            </Box>
          ) : (
            <Box flexDirection="column">
              <Text color={PALETTE.subtext}>参数：{fit(summarizeInput(activeApproval.input), columns - 14, false)}</Text>
              {activeApproval.plan?.text ? (
                <Text color={PALETTE.claude}>
                  方案摘要：{fit(cleanSingleLine(activeApproval.plan.text), columns - 16, false)}
                </Text>
              ) : null}
              {activeApproval.suggestions && activeApproval.suggestions.length > 0 ? (
                <Text color={PALETTE.info}>
                  规则建议(←/→选, [a]应用): [{activeApproval.suggestions[suggestionCursor]?.destination}]{" "}
                  {activeApproval.suggestions[suggestionCursor]?.description}
                </Text>
              ) : null}
              <Text color={PALETTE.warn} bold>
                [y / Enter] 批准本次{" "}
                {activeApproval.suggestions?.length ? "· [a] 批准并写入建议规则 " : ""}
                · [n] 拒绝 · [N] 附说明拒绝
              </Text>
            </Box>
          )}
        </Panel>
      ) : null}

      {drawer === undefined && !activeApproval && activeElicitation ? (
        <Panel
          title={`MCP 服务交互请求 · ${activeElicitation.serverName} (${activeElicitation.mode})`}
          right="Tab 切输入框 · Esc 取消"
          focused={dockFocused}
          tone="info"
        >
          <Text color={PALETTE.text}>{activeElicitation.message}</Text>
          {activeElicitation.mode === "url" ? (
            <Box flexDirection="column">
              {activeElicitation.url ? <Text color={PALETTE.accent}>{activeElicitation.url}</Text> : null}
              <Text color={PALETTE.ok}>[y / Enter] 已完成授权并确认 · [n] 拒绝 · [Esc] 取消</Text>
            </Box>
          ) : (
            (() => {
              const propEntries = Object.entries(activeElicitation.requestedSchema?.properties ?? {});
              const currentField = propEntries[elicitFieldIdx];
              if (!currentField) {
                return (
                  <Text color={PALETTE.ok}>
                    无额外字段，按 Enter 提交确认（Ctrl+D 拒绝）
                  </Text>
                );
              }
              const [fieldName, schema] = currentField;
              return (
                <Box>
                  <Text color={PALETTE.accent}>
                    ({elicitFieldIdx + 1}/{propEntries.length}) {fieldName}
                    {schema.type ? ` [${schema.type}]` : ""} ▸{" "}
                  </Text>
                  <TextInput
                    value={elicitDraft}
                    focus={dockFocused}
                    onChange={setElicitDraft}
                    placeholder={schema.description ?? "输入字段值后按 Enter…"}
                    onSubmit={(rawVal) => {
                      let parsed: unknown = rawVal;
                      if (schema.type === "number" || schema.type === "integer") parsed = Number(rawVal);
                      else if (schema.type === "boolean") parsed = rawVal.trim().toLowerCase() === "true";
                      const nextContent = { ...elicitValues, [fieldName]: parsed };
                      if (elicitFieldIdx + 1 < propEntries.length) {
                        setElicitValues(nextContent);
                        setElicitFieldIdx((i) => i + 1);
                        setElicitDraft("");
                      } else {
                        void resolveElicitation(activeElicitation, "accept", nextContent);
                      }
                    }}
                  />
                </Box>
              );
            })()
          )}
        </Panel>
      ) : null}

      {/* 运行中 Steer 补充指令队列条 */}
      {queuedSteers.length > 0 ? (
        <Box borderStyle="single" borderColor={PALETTE.info} paddingX={1} flexDirection="column">
          <Text color={PALETTE.info} bold>
            排队中的补充指令 ({queuedSteers.length}) · [Ctrl+S] 首条立即插队续跑 · [Ctrl+Z] 撤回末条
          </Text>
          {queuedSteers.slice(0, 2).map((st, i) => (
            <Text key={st.clientMessageId} color={PALETTE.text} wrap="truncate-end">
              {"  "}#{i + 1} [{st.state}] {cleanSingleLine(st.text)}
            </Text>
          ))}
        </Box>
      ) : null}

      {/* 斜杠命令与项目 Skills 实时补全浮层 */}
      {slashSuggestions.length > 0 ? (
        <Box borderStyle="round" borderColor={PALETTE.accent} paddingX={1} flexDirection="column">
          <Text color={PALETTE.subtext}>
            SDK 命令与 Skills 补全（↑/↓ 选择 · Tab 补全 · Enter 执行）
          </Text>
          {slashSuggestions.map((cmd, idx) => {
            const active = idx === slashIdx;
            return (
              <Text key={`${cmd.source}:${cmd.name}`} wrap="truncate-end">
                <Text color={active ? PALETTE.accent : PALETTE.subtext} bold={active}>
                  {active ? "❯ " : "  "}/{cmd.name}
                </Text>
                {cmd.hint ? <Text color={PALETTE.info}> {cmd.hint}</Text> : null}{" "}
                <Text color={PALETTE.subtext}>
                  — {cmd.description} {cmd.source === "sdk" ? "[SDK]" : ""}
                </Text>
              </Text>
            );
          })}
        </Box>
      ) : null}

      {/* 底部消息/命令输入栏 */}
      <Box
        borderStyle="round"
        borderColor={!dockFocused && drawer === undefined ? PALETTE.borderFocused : PALETTE.borderIdle}
        paddingX={1}
      >
        <Text color={feed.status === "daemon-driving" ? PALETTE.info : PALETTE.accent} bold>
          {feed.status === "daemon-driving"
            ? "Steer补充 ▸ "
            : feed.status === "terminal-driving"
              ? "终端占用(可用 /btw) ▸ "
              : "发送 ▸ "}
        </Text>
        <TextInput
          value={draft}
          onChange={setDraft}
          focus={drawer === undefined && !dockFocused}
          placeholder="输入消息，或输入 /model /effort /perm /subagents /compact /rewind /btw /mcp /fork…"
          onSubmit={(val) => {
            // 若刚输入了半截 /前导词且补全浮层高亮了本地无参命令，自动按高亮项展开执行
            if (slashSuggestions.length > 0 && !val.includes(" ")) {
              const chosen = slashSuggestions[slashIdx];
              if (chosen && `/${chosen.name}` !== val.trim() && chosen.source === "local" && !chosen.hint) {
                void sendPromptOrSteer(`/${chosen.name}`);
                return;
              }
            }
            void sendPromptOrSteer(val);
          }}
        />
      </Box>

      <KeyHintBar
        {...(feedback ? { status: feedback.text, statusTone: feedback.tone } : {})}
        hints={[
          { key: "/", label: "全部 SDK 命令/Skills", tone: "ok" },
          { key: "Shift+Tab", label: "轮换权限" },
          { key: "Ctrl+E", label: "思考档位" },
          { key: "Ctrl+P", label: "权限面板" },
          { key: "Ctrl+G", label: "子代理/任务" },
          { key: "Ctrl+K", label: "上下文/压缩" },
          ...(feed.status === "daemon-driving"
            ? [{ key: "Ctrl+X", label: "停止运行", tone: "warn" as const }]
            : []),
          { key: "Ctrl+O", label: "终端接管" },
          { key: "Esc", label: "返回列表" },
        ]}
      />
    </Box>
  );
}
