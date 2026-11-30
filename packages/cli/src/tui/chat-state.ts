import type { RenderMessage, ServerFrame, SessionStatus, SteerReceipt, StreamFrame, TaskSnapshot } from "../api.js";

export type DraftBlock = { text: string; done?: true };
export type Outgoing = { id: string; text: string; label: string; afterSeq: number; legacyEcho?: boolean };
export type ChatState = {
  messages: RenderMessage[];
  drafts: Map<string, DraftBlock>;
  retired: Map<string, string>;
  tasks: Map<string, TaskSnapshot>;
  steering: Map<string, SteerReceipt>;
  outgoing: Outgoing[];
  status?: SessionStatus;
  runId?: string | null;
  runError?: string;
};

export function emptyChat(): ChatState {
  return { messages: [], drafts: new Map(), retired: new Map(), tasks: new Map(), steering: new Map(), outgoing: [] };
}

export function messageKey(message: RenderMessage): string {
  return `${message.seq}:${message.blockIndex}`;
}

function mergeVersions<T extends { revision: number }>(previous: Map<string, T>, incoming: T[], key: (item: T) => string): Map<string, T> {
  const next = new Map(previous);
  for (const item of incoming) {
    const id = key(item);
    if ((next.get(id)?.revision ?? -1) < item.revision) next.set(id, item);
  }
  return next;
}

const taskKey = (task: TaskSnapshot): string => `${task.runId}:${task.taskId}`;
const steerKey = (steer: SteerReceipt): string => `${steer.runId}:${steer.clientMessageId}`;

export function applySteer(state: ChatState, receipt: SteerReceipt): ChatState {
  return {
    ...state,
    steering: mergeVersions(state.steering, [receipt], steerKey),
    outgoing: state.outgoing.filter((item) => item.id !== receipt.clientMessageId),
  };
}

function draftMessageId(key: string): string {
  return key.slice(0, key.lastIndexOf(":"));
}

/** Stream indexes and transcript indexes can differ. Prefer identity plus text. */
function draftMatches(key: string, draft: DraftBlock, message: RenderMessage, allowLegacy: boolean): boolean {
  const id = draftMessageId(key);
  if (message.kind !== "text" || message.role !== "assistant" || !message.text) return false;
  if (message.apiMessageId === id) {
    return message.text === draft.text || (key === `${id}:${message.blockIndex}` && message.text.startsWith(draft.text));
  }
  return allowLegacy && (message.apiMessageId === undefined || /^anon\d+$/.test(id)) && message.text === draft.text;
}

export function appendMessages(state: ChatState, incoming: RenderMessage[], live = false): ChatState {
  const byKey = new Map(state.messages.map((message) => [messageKey(message), message]));
  const drafts = new Map(state.drafts);
  const retired = new Map(state.retired);
  const claimed = new Set(retired.values());
  for (const message of incoming) {
    const id = messageKey(message);
    if (live || !byKey.has(id)) byKey.set(id, message);
    if (claimed.has(id)) continue;
    const candidates = [...drafts].filter(([key, draft]) => draftMatches(key, draft, message, live));
    const exactKey = `${message.apiMessageId}:${message.blockIndex}`;
    const match = candidates.find(([key, draft]) => key === exactKey && draft.text === message.text)
      ?? candidates.find(([, draft]) => draft.text === message.text)
      ?? candidates.find(([key]) => key === exactKey);
    if (match !== undefined) {
      drafts.delete(match[0]);
      retired.set(match[0], id);
      claimed.add(id);
    }
  }
  const messages = [...byKey.values()].sort((a, b) => a.seq - b.seq || a.blockIndex - b.blockIndex);
  const echoes = new Set<string>();
  const outgoing = state.outgoing.filter((item) => {
    const echo = messages.find((message) => message.role === "user" && (message.uuid === item.id
      || (item.legacyEcho && message.kind === "text" && message.seq > item.afterSeq && message.text === item.text
        && !echoes.has(messageKey(message)))));
    if (echo === undefined) return true;
    echoes.add(messageKey(echo));
    return false;
  });
  return { ...state, messages, drafts, retired, outgoing };
}

function applyStream(state: ChatState, frame: StreamFrame): ChatState {
  if ("clear" in frame) return { ...state, drafts: new Map(), retired: new Map() };
  if (state.retired.has(frame.key) || !Number.isSafeInteger(frame.offset) || frame.offset < 0) return state;
  const previous = state.drafts.get(frame.key);
  const text = previous?.text ?? "";
  if (frame.offset > text.length) return state;
  // Offset zero is also a reconnect snapshot. Other overlaps must agree byte-for-byte (UTF-16 offsets).
  const overlap = text.slice(frame.offset, frame.offset + frame.text.length);
  if (frame.offset > 0 && !frame.text.startsWith(overlap)) return state;
  const next = frame.offset === 0 && !frame.text.startsWith(overlap)
    ? frame.text : text.slice(0, frame.offset) + (frame.text.length > overlap.length ? frame.text : text.slice(frame.offset));
  if (next === "") return state;
  const drafts = new Map(state.drafts);
  const draft = previous?.done || frame.done ? { text: next, done: true as const } : { text: next };
  // A history response can contain the block before its last stream frame arrives.
  const claimed = new Set(state.retired.values());
  const match = state.messages.find((message) => !claimed.has(messageKey(message)) && draftMatches(frame.key, draft, message, false));
  if (match) {
    drafts.delete(frame.key);
    return { ...state, drafts, retired: new Map(state.retired).set(frame.key, messageKey(match)) };
  }
  drafts.set(frame.key, draft);
  return { ...state, drafts };
}

export function applyFrame(state: ChatState, frame: ServerFrame): ChatState {
  switch (frame.type) {
    case "message": return appendMessages(state, [frame.message], true);
    case "stream": return applyStream(state, frame);
    case "task": return { ...state, tasks: mergeVersions(state.tasks, [frame], taskKey) };
    case "steer": return applySteer(state, frame);
    case "session-state": return {
      ...state,
      status: frame.status,
      runId: frame.activeRunId,
      drafts: frame.activeRunId === null ? new Map() : state.drafts,
      retired: frame.activeRunId === null ? new Map() : state.retired,
      tasks: mergeVersions(state.tasks, frame.tasks ?? [], taskKey),
      steering: mergeVersions(state.steering, frame.steering ?? [], steerKey),
    };
    case "status": return {
      ...state,
      status: frame.status,
      ...(frame.status === "daemon-driving" ? {} : { runId: null }),
    };
    case "run": {
      if (frame.state === "started") {
        const { runError: _, ...rest } = state;
        return { ...rest, runId: frame.runId, status: "daemon-driving" };
      }
      if (state.runId != null && state.runId !== frame.runId) return state;
      return { ...state, runId: null, ...(frame.state === "error" ? { runError: frame.error ?? "未知错误" } : {}) };
    }
    default: return state;
  }
}
