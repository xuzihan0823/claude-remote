import { Box, Text } from "ink";
import wrapAnsi from "wrap-ansi";

import type { RenderMessage, SessionStatus, SteerReceipt, TaskSnapshot } from "../api.js";
import { describeMessage } from "../format.js";
import { messageKey, type ChatState } from "./chat-state.js";
import { symbols, theme } from "./theme.js";
import { noticeLine, plainText, spinnerAt } from "./ui.js";

export type MessageLine = { id: string; text: string; color: string; background?: string; spin?: true };

export const steerLabels: Record<SteerReceipt["state"], string> = {
  queued: "已排队",
  delivered: "已交付",
  processed: "已处理",
  failed: "失败",
  cancelled: "已撤回",
};

export function messageLines(state: ChatState, status: SessionStatus, width: number, expanded: boolean): MessageLine[] {
  const lines: MessageLine[] = [];
  const limit = Math.max(1, width);
  const line = (id: string, text: string, color: string, properties?: Pick<MessageLine, "background" | "spin">): void => {
    lines.push({ id, text, color, ...properties });
  };
  const wrap = (id: string, text: string, prefix: string, color: string, background?: string): void => {
    const content = wrapAnsi(plainText(text).replace(/\t/g, "    "), Math.max(1, limit - prefix.length), { hard: true, trim: false });
    content.split("\n").forEach((chunk, i) => line(`${id}:${i}`, prefix + chunk, color, background ? { background } : undefined));
  };
  const prose = (id: string, text: string, user: boolean, label = ""): void => {
    if (!text.trim()) return;
    if (lines.length > 0) line(`${id}:gap`, "", theme.text);
    const heading = user ? `${symbols.bar} 你` : `${symbols.agent} Claude`;
    const background = user ? theme.selected : undefined;
    line(id, noticeLine(label ? `${heading} · ${label}` : heading, limit), user ? theme.text : theme.accent,
      background ? { background } : undefined);
    let code = false;
    plainText(text).split("\n").forEach((part, i) => {
      if (!user && /^\s*```/.test(part)) {
        code = !code;
        if (code) wrap(`${id}:p${i}`, part.trim().slice(3).trim() || "代码", "  │ ", theme.muted, theme.selected);
      } else wrap(`${id}:p${i}`, part, code ? "  │ " : "  ", code ? theme.highlight : theme.text, code ? theme.selected : background);
    });
  };
  const results = new Map(state.messages.flatMap((message) => message.kind === "tool_result" && message.toolUseId
    ? [[message.toolUseId, message] as const] : []));
  const toolIds = new Set(state.messages.flatMap((message) => message.kind === "tool_use" && message.toolUseId ? [message.toolUseId] : []));
  const tasksByTool = new Map([...state.tasks.values()].flatMap((task) => task.toolUseId ? [[task.toolUseId, task] as const] : []));
  const step = (id: string, text: string, result: RenderMessage | undefined, task: TaskSnapshot | undefined, live: boolean): void => {
    const failed = result?.isError || task?.status === "failed";
    const running = task?.status === "running" || (task === undefined && result === undefined && live);
    const symbol = failed ? symbols.error : running ? " " : result || task?.status === "completed" ? symbols.success : "○";
    const color = failed ? theme.error : running ? theme.accent : result || task?.status === "completed" ? theme.online : theme.muted;
    const detail = task?.output ?? task?.summary ?? result?.text;
    const summary = detail && (!expanded || failed) ? noticeLine(detail.split("\n").find((part) => part.trim()) ?? "", 42) : "";
    line(id, noticeLine(`${symbol} ${text}${summary ? ` · ${summary}` : ""}`, limit - (running ? 2 : 0)), color,
      running ? { spin: true } : undefined);
    if (detail && expanded) wrap(`${id}:result`, detail, "  │ ", failed ? theme.error : theme.muted);
  };

  // Earlier unanswered tools do not become active again when a future turn starts.
  const lastUserSeq = state.messages.reduce((seq, message) => message.kind === "text" && message.role === "user" ? message.seq : seq, 0);
  const formalIds = new Set(state.messages.map((message) => message.uuid));
  for (const message of state.messages) {
    const id = messageKey(message);
    if (message.kind === "text" || message.kind === "command_output") prose(id, message.text ?? "", message.role === "user");
    else if (message.kind === "thinking") {
      const thought = message.text ?? "";
      line(id, noticeLine(`${symbols.thinking} 思考${thought.trim() ? ` · ${thought.trim().split("\n")[0]}` : ""}`, limit), theme.muted);
      if (expanded && thought) wrap(`${id}:thinking`, thought, "  │ ", theme.muted);
    } else if (message.kind === "tool_use") {
      const tool = message.toolUseId;
      step(id, describeMessage(message).text, tool ? results.get(tool) : undefined, tool ? tasksByTool.get(tool) : undefined,
        status === "daemon-driving" && message.seq > lastUserSeq && !state.outgoing.some((item) => item.afterSeq >= message.seq));
    } else if (message.kind === "tool_result" && (!message.toolUseId || !toolIds.has(message.toolUseId))) {
      step(id, "工具结果", message, undefined, false);
    } else if (message.kind === "media") {
      line(id, "▎ 你 · 附件", theme.muted);
    }
  }
  for (const [id, task] of state.tasks) {
    if (task.toolUseId && toolIds.has(task.toolUseId)) continue;
    step(id, task.description ?? task.subagentType ?? "后台任务", undefined, task, false);
  }
  for (const item of state.outgoing) prose(item.id, item.text, true, item.label);
  for (const [id, receipt] of state.steering) {
    const label = `引导${steerLabels[receipt.state]}`;
    if (formalIds.has(receipt.clientMessageId)) {
      line(id, noticeLine(`↳ ${label}`, limit), theme.muted);
    } else prose(id, receipt.text, true, label);
  }
  for (const [id, draft] of state.drafts) prose(`stream:${id}`, draft.text, false);
  return lines;
}

export function MessageStream({ lines, time, width, height, empty }: {
  lines: MessageLine[];
  time: number;
  width: number;
  height: number;
  empty: string;
}): React.JSX.Element {
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      {lines.length === 0 && <Text color={theme.muted} wrap="truncate-end">{empty}</Text>}
      {lines.map(({ id, text, color, spin, background }) => (
        <Box key={id} width={width} height={1} flexShrink={0} backgroundColor={background}>
          <Text color={color} wrap="truncate-end">{spin ? `${spinnerAt(time)} ${text}` : text || " "}</Text>
        </Box>
      ))}
    </Box>
  );
}
