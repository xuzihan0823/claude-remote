import { Box, Text, useInput } from "ink";
import { useEffect, useState, type ReactNode } from "react";
import wrapAnsi from "wrap-ansi";

import type { ApprovalCard, Decision } from "../api.js";
import { summarizeInput } from "../format.js";
import { ActionBar } from "./ActionBar.js";
import { theme } from "./theme.js";
import { Hint, Selection, noticeLine, plainText, useClock } from "./ui.js";

export type Decide = (card: ApprovalCard, decision: Decision) => void;

// The caller keys this panel by interaction ID. Its focus and partial answers belong only to that request.
export function ApprovalPanel({ card, width, rows, editing, active, decisionEnabled, decide, back }: {
  card: ApprovalCard; width: number; rows: number; editing: boolean; active: boolean;
  decisionEnabled: boolean; decide: Decide; back: () => void;
}): React.JSX.Element {
  const time = useClock(true, 1000);
  const seconds = Math.max(0, Math.ceil((card.expiresAt - Math.max(time, Date.now())) / 1000));
  const ready = decisionEnabled && seconds > 0;
  const [index, setIndex] = useState(0);
  const [focus, setFocus] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<number[]>([]);
  const question = card.kind === "question" ? card.questions?.[index] : undefined;
  const choose = (decision: Decision): void => {
    if (ready && active && editing && card.expiresAt > Date.now()) decide(card, decision);
  };
  const answer = (value: string): void => {
    if (!question || !ready) return;
    const next = { ...answers, [question.question]: value };
    if (index + 1 === card.questions?.length) choose({ type: "answer", answers: next });
    else { setAnswers(next); setSelected([]); setFocus(0); setIndex(index + 1); }
  };
  const options = (question?.options ?? []).map((option, i) => ({
    label: `${i + 1}  ${question?.multiSelect ? selected.includes(i) ? "[✓] " : "[ ] " : ""}${plainText(option.label)}`,
    description: option.description,
    run: () => {
      if (!question?.multiSelect) answer(option.label);
      else setSelected((current) => current.includes(i) ? current.filter((n) => n !== i) : [...current, i]);
    },
  }));
  if (question?.multiSelect && selected.length) options.push({
    label: "提交选择",
    description: undefined,
    run: () => answer(selected.map((i) => question.options[i]!.label).join(", ")),
  });
  options.push({ label: "返回", description: undefined, run: back });
  const current = Math.min(focus, options.length - 1);
  const capacity = Math.max(1, rows - 4);
  const start = Math.max(0, current - capacity + 1);

  useInput((input, key) => {
    if (key.ctrl || key.meta || key.super || key.eventType === "repeat" || card.expiresAt <= Date.now()) return;
    if (key.upArrow) setFocus(Math.max(0, current - 1));
    else if (key.downArrow) setFocus(Math.min(options.length - 1, current + 1));
    else if (/^[1-9]$/.test(input)) {
      const optionIndex = Number(input) - 1;
      if (optionIndex < (question?.options.length ?? 0)) {
        setFocus(optionIndex);
        options[optionIndex]?.run();
      }
    } else if (key.return) options[current]?.run();
  }, { isActive: active && editing && ready && !!question });

  const countdown = seconds === 0 ? "已超时，自动拒绝" : !decisionEnabled ? "等待实时连接" : `${seconds}s 后自动拒绝`;
  return (
    <Box flexDirection="column">
      <Text color={theme.warning} bold wrap="truncate-end">▎ {card.kind === "question" ? "提问" : "待审批"} · {noticeLine(card.toolName, width - 10)}</Text>
      <Text wrap="truncate-end">
        {noticeLine(question?.question ?? card.prompt, width)}
        {question && (card.questions?.length ?? 0) > 1 && ` (${index + 1}/${card.questions?.length})`}
      </Text>
      {editing && question && ready ? options.slice(start, start + capacity).map((option, i) => (
        <Selection key={start + i} active={active && start + i === current}>
          <Text wrap="truncate-end">{option.label}{option.description && <Text color={theme.muted}> · {plainText(option.description)}</Text>}</Text>
        </Selection>
      )) : !question && (
        <Text color={theme.muted}>
          {wrapAnsi(plainText(editing ? JSON.stringify(card.input, null, 2) : summarizeInput(card.input)), Math.max(1, width), { hard: true })
            .split("\n").slice(0, editing ? Math.max(1, rows - 5) : 1).join("\n")}
        </Text>
      )}
      {editing && (!question || !ready) && (
        <ActionBar
          active={active}
          width={width}
          actions={[
            { label: "返回", run: back },
            ...(ready && card.kind === "approval" ? [
              { label: "拒绝", run: () => choose({ type: "deny", message: "在终端拒绝" }) },
              { label: "允许一次", run: () => choose({ type: "allow_once" }) },
            ] : []),
          ]}
        />
      )}
      <Hint>{!editing && ready ? `${countdown} · 按 Ctrl+P 处理` : countdown}</Hint>
    </Box>
  );
}

export function ApprovalsView({ pending, width, rows, active, decisionEnabled, decide, close, commands, help, popover, onSidebar }: {
  onSidebar?: () => void;
  pending: ApprovalCard[]; width: number; rows: number; active: boolean; decisionEnabled: boolean;
  decide: Decide; close: () => void; commands: () => void; help: () => void; popover?: ReactNode;
}): React.JSX.Element {
  const [index, setIndex] = useState(0);
  const [editingId, setEditingId] = useState<string>();
  const current = Math.min(index, pending.length);
  const card = pending[current];
  const editing = !!card && editingId === card.interactionId && decisionEnabled;
  useEffect(() => { if (!editing) setEditingId(undefined); }, [editing]);
  const options = [
    ...pending.map((item) => ({ id: item.interactionId, label: `${item.toolName} · ${summarizeInput(item.input)}` })),
    { id: "back", label: "返回" },
  ];
  const capacity = Math.max(1, Math.min(6, rows - 9));
  const start = Math.max(0, current - capacity + 1);
  const back = (): void => setEditingId(undefined);

  useInput((input, key) => {
    if (key.escape) { if (editing) back(); else close(); return; }
    if (editing) return;
    if (key.leftArrow && !key.ctrl && !key.meta && !key.shift && key.eventType !== "repeat" && key.eventType !== "release") {
      onSidebar?.();
      return;
    }
    if (input === "/" || (key.shift && key.tab)) commands();
    else if (input === "?") help();
    else if (key.upArrow) setIndex(Math.max(0, current - 1));
    else if (key.downArrow) setIndex(Math.min(options.length - 1, current + 1));
    else if (key.return && !key.ctrl && !key.meta && key.eventType !== "repeat") {
      if (!card) close();
      else if (decisionEnabled) setEditingId(card.interactionId);
    }
  }, { isActive: active });

  const hintText = editing
    ? card?.kind === "question"
      ? "↑↓ 或 1-9 选择 · Enter 确认 · Esc 返回列表"
      : "←→ 选按钮 · Enter 确认 · Esc 返回列表"
    : "↑↓ 选择 · Enter 处理 · ? 帮助 · Esc 返回";

  return (
    <Box flexDirection="column">
      <Text bold color={theme.highlight}>待审批{pending.length > 0 && ` · ${pending.length}`}</Text>
      {pending.length === 0 && <Hint>没有待审批的操作</Hint>}
      {!editing && options.slice(start, start + capacity).map((option, i) => (
        <Selection key={option.id} active={active && i + start === current}>
          <Text wrap="truncate-end">{noticeLine(option.label, width - 4)}</Text>
        </Selection>
      ))}
      {card && (
        <ApprovalPanel
          key={`${card.interactionId}-${editing}`}
          card={card}
          width={width}
          rows={rows - 3}
          editing={editing}
          active={active}
          decisionEnabled={decisionEnabled}
          decide={decide}
          back={back}
        />
      )}
      {popover ?? <Hint>{hintText}</Hint>}
    </Box>
  );
}
