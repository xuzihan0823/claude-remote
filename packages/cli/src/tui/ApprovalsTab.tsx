import React, { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import TextInput from "./SafeTextInput.js";
import type { ApprovalCard, SessionSummary } from "../api.js";
import { fit, projectName, shortId, summarizeInput } from "../format.js";
import type { TuiDeps } from "./deps.js";
import {
  Badge,
  cleanMultiLine,
  KeyHintBar,
  KeyValueRow,
  PALETTE,
  Panel,
  useLockGlobalShortcuts,
  type Tone,
} from "./palette.js";
import { sessionDisplayTitle } from "./telemetry.js";

export function ApprovalsTab({
  deps,
  isActive,
  pending,
  sessions,
  onOpenSession,
  onResolved,
}: {
  deps: TuiDeps;
  isActive: boolean;
  pending: ApprovalCard[];
  sessions: SessionSummary[];
  onOpenSession: (sessionId: string) => void;
  onResolved: (interactionId: string) => void;
}): React.JSX.Element {
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [suggestionIdx, setSuggestionIdx] = useState(0);
  const [denyMode, setDenyMode] = useState<{ interactionId: string; reason: string } | undefined>(undefined);
  const [questionCursor, setQuestionCursor] = useState(0);
  const [optionCursor, setOptionCursor] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [feedback, setFeedback] = useState<{ text: string; tone: Tone } | undefined>(undefined);

  useLockGlobalShortcuts(denyMode !== undefined);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (selectedIdx >= pending.length) {
      setSelectedIdx(Math.max(0, pending.length - 1));
    }
    setSuggestionIdx(0);
    setQuestionCursor(0);
    setOptionCursor(0);
    setAnswers({});
  }, [pending.length, selectedIdx]);

  const current = pending[selectedIdx];
  const matchedSession = current ? sessions.find((s) => s.sessionId === current.sessionId) : undefined;

  const submitApprove = async (card: ApprovalCard, suggestionIds?: string[]): Promise<void> => {
    if (!deps.api) return;
    setBusy(true);
    try {
      await deps.api.decide(card.interactionId, {
        decision: "allow_once",
        ...(suggestionIds && suggestionIds.length > 0 ? { applySuggestionIds: suggestionIds } : {}),
      });
      onResolved(card.interactionId);
      setFeedback({
        text: `✓ 已批准 ${card.toolName}${suggestionIds?.length ? "（并应用所选权限建议）" : ""}`,
        tone: "ok",
      });
    } catch (error) {
      setFeedback({ text: `审批提交失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const submitDeny = async (interactionId: string, message?: string): Promise<void> => {
    if (!deps.api) return;
    setBusy(true);
    try {
      await deps.api.decide(interactionId, {
        decision: "deny",
        ...(message?.trim() ? { message: message.trim() } : {}),
      });
      setDenyMode(undefined);
      onResolved(interactionId);
      setFeedback({ text: "✗ 已拒绝该操作请求", tone: "warn" });
    } catch (error) {
      setFeedback({ text: `拒绝请求失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const submitQuestionAnswers = async (card: ApprovalCard, finalAnswers: Record<string, string>): Promise<void> => {
    if (!deps.api) return;
    setBusy(true);
    try {
      await deps.api.decide(card.interactionId, {
        decision: "answer",
        answers: finalAnswers,
      });
      onResolved(card.interactionId);
      setFeedback({ text: "✓ 已提交回答给 Claude", tone: "ok" });
    } catch (error) {
      setFeedback({ text: `提交回答失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  useInput((input, key) => {
    if (busy) return;
    if (denyMode) {
      if (key.escape) setDenyMode(undefined);
      return;
    }
    if (!current) return;

    if (current.kind === "question" && current.questions && current.questions.length > 0) {
      const q = current.questions[questionCursor];
      if (!q) return;
      if (key.upArrow || input === "k") {
        setOptionCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (key.downArrow || input === "j") {
        setOptionCursor((c) => Math.min(Math.max(0, q.options.length - 1), c + 1));
        return;
      }
      if (key.return) {
        const chosen = q.options[optionCursor]?.label ?? "";
        const nextAnswers = { ...answers, [q.question]: chosen };
        if (questionCursor + 1 < current.questions.length) {
          setAnswers(nextAnswers);
          setQuestionCursor((idx) => idx + 1);
          setOptionCursor(0);
        } else {
          void submitQuestionAnswers(current, nextAnswers);
        }
        return;
      }
      if (input === "n") {
        void submitDeny(current.interactionId);
        return;
      }
      if (input === "g") {
        onOpenSession(current.sessionId);
        return;
      }
      return;
    }

    if (key.upArrow || input === "k") {
      setSelectedIdx((i) => Math.max(0, i - 1));
      return;
    }
    if (key.downArrow || input === "j") {
      setSelectedIdx((i) => Math.min(Math.max(0, pending.length - 1), i + 1));
      return;
    }
    if ((key.leftArrow || key.rightArrow) && current.suggestions && current.suggestions.length > 0) {
      setSuggestionIdx((i) =>
        key.rightArrow
          ? (i + 1) % current.suggestions!.length
          : (i - 1 + current.suggestions!.length) % current.suggestions!.length,
      );
      return;
    }
    if (input === "y") {
      void submitApprove(current);
      return;
    }
    if (input === "a" && current.suggestions && current.suggestions.length > 0) {
      const sug = current.suggestions[suggestionIdx];
      if (sug) void submitApprove(current, [sug.id]);
      return;
    }
    if (input === "n") {
      void submitDeny(current.interactionId);
      return;
    }
    if (input === "N") {
      setDenyMode({ interactionId: current.interactionId, reason: "" });
      return;
    }
    if (key.return || input === "g") {
      onOpenSession(current.sessionId);
    }
  }, { isActive });

  if (pending.length === 0) {
    return (
      <Box flexDirection="column" flexGrow={1}>
        <Panel title="全局待决审批与问答队列 (0)" focused={isActive} flexGrow={1}>
          <Text color={PALETTE.ok}>✓ 当前没有任何待审批的工具调用或问题。</Text>
          <Text color={PALETTE.subtext}>
            当会话触发工具权限确认、ExitPlanMode 规划确认或 AskUserQuestion 时，这里和对应会话工作台内都会实时弹出交互卡。
          </Text>
          <Text color={PALETTE.subtext}>
            安全边界：超时、断线或 Daemon 重启一律按拒绝 (Fail-Closed) 处理，绝不自动放行。
          </Text>
        </Panel>
        {isActive && <KeyHintBar hints={[{ key: "1", label: "返回会话中心" }]} />}
      </Box>
    );
  }

  const remainingSec = current ? Math.max(0, Math.ceil((current.expiresAt - now) / 1000)) : 0;

  return (
    <Box flexDirection="column" flexGrow={1}>
      {denyMode ? (
        <Panel title="拒绝并附带反馈说明给 Claude（留空直接拒绝 · Esc 取消）" tone="warn" focused>
          <Box>
            <Text color={PALETTE.warn}>拒绝原因 ▸ </Text>
            <TextInput
              value={denyMode.reason}
              onChange={(reason) => setDenyMode({ ...denyMode, reason })}
              onSubmit={(reason) => void submitDeny(denyMode.interactionId, reason)}
              placeholder="如：请改用只读命令，或先修改方案…"
            />
          </Box>
        </Panel>
      ) : null}

      <Box flexDirection="row" flexGrow={1} columnGap={1}>
        <Panel title={`待处理队列 (${pending.length})`} focused={isActive && !denyMode} width={isActive ? 38 : "100%"}>
          <Box flexDirection="column">
            {pending.map((item, idx) => {
              const active = idx === selectedIdx;
              const sess = sessions.find((s) => s.sessionId === item.sessionId);
              const leftSec = Math.max(0, Math.ceil((item.expiresAt - now) / 1000));
              return (
                <Text key={item.interactionId} wrap="truncate-end">
                  <Text color={active ? PALETTE.accent : PALETTE.subtext} bold={active}>
                    {active ? "❯ " : "  "}
                  </Text>
                  <Text color={PALETTE.warn} bold>
                    {item.kind === "question" ? "?" : "!"} {fit(item.toolName, 11)}
                  </Text>{" "}
                  <Text color={PALETTE.text}>
                    {fit(sess ? projectName(sess.cwd) : shortId(item.sessionId), 12)}
                  </Text>{" "}
                  <Text color={leftSec <= 30 ? PALETTE.err : PALETTE.subtext}>{leftSec}s</Text>
                </Text>
              );
            })}
          </Box>
        </Panel>

        {isActive && current ? (
          <Panel
            title={`${current.kind === "question" ? "Claude 提问" : "工具权限审批"} · ${current.toolName}`}
            right={`剩余 ${remainingSec} 秒超时自动拒绝`}
            tone="warn"
            flexGrow={1}
          >
            <KeyValueRow
              label="所属会话"
              value={
                matchedSession
                  ? `${sessionDisplayTitle(matchedSession)} (${matchedSession.cwd})`
                  : current.sessionId
              }
              labelWidth={11}
            />
            <KeyValueRow label="请求说明" value={current.prompt} labelWidth={11} valueTone="warn" />
            {current.decisionReason ? (
              <KeyValueRow label="触发原因" value={current.decisionReason} labelWidth={11} />
            ) : null}
            {current.blockedPath ? (
              <KeyValueRow label="受限路径" value={current.blockedPath} labelWidth={11} valueTone="warn" />
            ) : null}

            {current.kind === "question" && current.questions && current.questions.length > 0 ? (
              <Box flexDirection="column" marginTop={1}>
                {(() => {
                  const q = current.questions[questionCursor];
                  if (!q) return null;
                  return (
                    <Box flexDirection="column">
                      <Text color={PALETTE.accent} bold>
                        问题 ({questionCursor + 1}/{current.questions.length})：{q.question}
                      </Text>
                      {q.options.map((opt, oIdx) => {
                        const active = oIdx === optionCursor;
                        return (
                          <Text key={opt.label} color={active ? PALETTE.ok : PALETTE.text} bold={active}>
                            {active ? "❯ " : "  "}
                            {opt.label}
                            {opt.description ? ` — ${opt.description}` : ""}
                          </Text>
                        );
                      })}
                    </Box>
                  );
                })()}
              </Box>
            ) : (
              <Box flexDirection="column" marginTop={1}>
                <Text color={PALETTE.subtext} bold>
                  ── 调用参数摘要 ──
                </Text>
                <Text color={PALETTE.text}>{summarizeInput(current.input)}</Text>

                {current.plan?.text ? (
                  <Box flexDirection="column" marginTop={1}>
                    <Text color={PALETTE.claude} bold>
                      ── ExitPlanMode 规划正文预览 ──
                    </Text>
                    {cleanMultiLine(current.plan.text)
                      .split("\n")
                      .slice(0, 12)
                      .map((line, i) => (
                        <Text key={`${i}:${line.slice(0, 16)}`} color={PALETTE.text} wrap="truncate-end">
                          {line}
                        </Text>
                      ))}
                  </Box>
                ) : null}

                {current.suggestions && current.suggestions.length > 0 ? (
                  <Box flexDirection="column" marginTop={1}>
                    <Text color={PALETTE.info} bold>
                      ── SDK 权限规则建议 (←/→ 选择，按 [a] 批准并写入对应作用域) ──
                    </Text>
                    {current.suggestions.map((sug, sIdx) => {
                      const active = sIdx === suggestionIdx;
                      return (
                        <Text key={sug.id} color={active ? PALETTE.accent : PALETTE.subtext} bold={active}>
                          {active ? "❯ " : "  "}[{sug.destination}] {sug.description} ({sug.type})
                        </Text>
                      );
                    })}
                  </Box>
                ) : null}
              </Box>
            )}
          </Panel>
        ) : null}
      </Box>

      {isActive && <KeyHintBar
        {...(feedback ? { status: feedback.text, statusTone: feedback.tone } : {})}
        hints={
          current?.kind === "question"
            ? [
                { key: "↑/↓", label: "选择答案" },
                { key: "Enter", label: "提交回答", tone: "ok" },
                { key: "n", label: "拒绝提问", tone: "warn" },
                { key: "g", label: "打开会话上下文" },
              ]
            : [
                { key: "y", label: "批准本次 (Allow Once)", tone: "ok" },
                ...(current?.suggestions?.length ? [{ key: "a", label: "批准并应用建议规则", tone: "info" as const }] : []),
                { key: "n", label: "拒绝 (Deny)", tone: "err" },
                { key: "N", label: "附说明拒绝" },
                { key: "Enter / g", label: "进入该会话查看上下文" },
              ]
        }
      />}
    </Box>
  );
}
