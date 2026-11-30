import { Box, Text, useInput, type Key } from "ink";
import { useState, type ReactNode } from "react";
import wrapAnsi from "wrap-ansi";

import type { ApprovalCard, Decision } from "../api.js";
import { summarizeInput } from "../format.js";
import { theme } from "./theme.js";
import { Hint, Selection, noticeLine, plainText, useClock } from "./ui.js";

export type Decide = (card: ApprovalCard, decision: Decision) => void;

export function useApprovalInput(card: ApprovalCard | undefined, decide: Decide, enabled: boolean) {
  const [selection, setSelection] = useState<{ id: string; answers: Record<string, string>; index: number; options: number[] }>();
  const current = card && selection?.id === card.interactionId ? selection : undefined;
  const index = current?.index ?? 0;
  const question = card?.questions?.[index];
  const selected = current?.options ?? [];
  const handle = (input: string, key: Key): boolean => {
    if (!enabled || card === undefined || key.ctrl || key.meta || key.super || key.eventType === "repeat"
      || card.expiresAt <= Date.now()) return false;
    if (input === "n" && card.kind === "approval") {
      decide(card, { type: "deny", message: "在终端拒绝" });
      return true;
    }
    if (input === "y" && card.kind === "approval") {
      decide(card, { type: "allow_once" });
      return true;
    }
    if (card.kind !== "question" || question === undefined) return false;
    const answer = (labels: string): void => {
      const answers = { ...current?.answers, [question.question]: labels };
      if (index + 1 === card.questions?.length) decide(card, { type: "answer", answers });
      else setSelection({ id: card.interactionId, answers, index: index + 1, options: [] });
    };
    if (key.return && question.multiSelect && selected.length > 0) {
      answer(selected.map((i) => question.options[i]!.label).join(", "));
      return true;
    }
    if (!/^[1-9]$/.test(input)) return false;
    const optionIndex = Number(input) - 1;
    const option = question.options[optionIndex];
    if (option === undefined) return false;
    if (question.multiSelect) {
      setSelection({ id: card.interactionId, index, answers: current?.answers ?? {},
        options: selected.includes(optionIndex) ? selected.filter((i) => i !== optionIndex) : [...selected, optionIndex] });
    } else answer(option.label);
    return true;
  };
  return { handle, index, question, selected };
}

export function ApprovalPanel({ card, controls, width, optionLimit = 9, detailRows = 0, decisionEnabled, keyboardReady = true }: {
  card: ApprovalCard;
  controls: ReturnType<typeof useApprovalInput>;
  width: number;
  optionLimit?: number;
  detailRows?: number;
  decisionEnabled: boolean;
  keyboardReady?: boolean;
}): React.JSX.Element {
  const time = useClock(true, 1000);
  const seconds = Math.max(0, Math.ceil((card.expiresAt - Math.max(time, Date.now())) / 1000));
  const { question, index, selected } = controls;
  const hint = seconds === 0 ? "已超时，自动拒绝"
    : !decisionEnabled ? "等待实时连接"
    : !keyboardReady ? `${seconds}s 后自动拒绝 · 清空输入后可处理`
    : `${seconds}s 后自动拒绝 · ${card.kind === "question" ? (question?.multiSelect ? "1–9 选择 · Enter 确认" : "1–9 回答") : "y 允许一次 · n 拒绝"}`;
  return (
    <Box flexDirection="column">
      <Text color={theme.warning} bold wrap="truncate-end">▎ {card.kind === "question" ? "提问" : "待审批"} · {noticeLine(card.toolName, width - 10)}</Text>
      <Text color={theme.text} wrap="truncate-end">  {noticeLine(question?.question ?? card.prompt, width - 2)}
        {question && (card.questions?.length ?? 0) > 1 ? ` (${index + 1}/${card.questions?.length})` : ""}
      </Text>
      {question ? question.options.slice(0, optionLimit).map(({ label, description }, i) => (
        <Text key={i} wrap="truncate-end">  <Text color={theme.warning}>{i + 1}{selected.includes(i) ? " ✓" : ""}</Text> {noticeLine(label, width - 7)}
          {description && <Text color={theme.muted}> · {noticeLine(description, width - 7)}</Text>}
        </Text>
      )) : detailRows === 0 ? <Hint>  {noticeLine(summarizeInput(card.input), width - 2)}</Hint>
        : wrapAnsi(plainText(JSON.stringify(card.input, null, 2)), Math.max(1, width - 2), { hard: true, trim: false })
          .split("\n").slice(0, detailRows).map((line, i) => <Hint key={i}>  {line}</Hint>)}
      <Hint>  {question && question.options.length > optionLimit ? "选项较多 · Ctrl+A 打开审批" : hint}</Hint>
    </Box>
  );
}

export function ApprovalsView({ pending, width, rows, active, decisionEnabled, decide, close, commands, popover }: {
  pending: ApprovalCard[];
  width: number;
  rows: number;
  active: boolean;
  decisionEnabled: boolean;
  decide: Decide;
  close: () => void;
  commands: () => void;
  popover?: ReactNode;
}): React.JSX.Element {
  const [selection, setSelection] = useState(0);
  const index = Math.min(selection, Math.max(0, pending.length - 1));
  const card = pending[index];
  const controls = useApprovalInput(card, decide, decisionEnabled);
  const height = Math.max(1, Math.min(6, rows - 15));
  const start = Math.max(0, index - height + 1);
  useInput((input, key) => {
    if (key.escape || input === "q") close();
    else if (input === "/" || (key.shift && key.tab)) commands();
    else if (key.upArrow || input === "k") setSelection(Math.max(0, index - 1));
    else if (key.downArrow || input === "j") setSelection(Math.min(pending.length - 1, index + 1));
    else controls.handle(input, key);
  }, { isActive: active });
  return (
    <Box flexDirection="column">
      <Text bold color={theme.highlight}>待审批 {pending.length > 0 ? pending.length : ""}</Text>
      {pending.length === 0 && <Hint>没有待审批的操作</Hint>}
      {pending.slice(start, start + height).map((item, i) => (
        <Selection key={item.interactionId} active={i + start === index}>
          <Text wrap="truncate-end">{noticeLine(`${item.toolName} · ${summarizeInput(item.input)}`, width - 4)}</Text>
        </Selection>
      ))}
      {card && <ApprovalPanel card={card} controls={controls} width={width}
        detailRows={Math.max(1, rows - Math.min(height, pending.length) - (popover ? 14 : 5))} decisionEnabled={decisionEnabled} />}
      {popover ?? <Hint>↑↓ 切换 · / 命令 · Esc 返回</Hint>}
    </Box>
  );
}
