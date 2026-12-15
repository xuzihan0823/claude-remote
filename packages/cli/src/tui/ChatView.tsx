import { randomUUID } from "node:crypto";
import { Box, Text, useInput, usePaste } from "ink";
import TextInput from "ink-text-input";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ApiError, type ApprovalCard, type SearchMatch, type ServerFrame, type SessionStatus, type SessionSummary } from "../api.js";
import { displayWidth, fit, projectName, relativeTime, STATUS_ICON, STATUS_LABEL } from "../format.js";
import { ActionBar, type MenuAction } from "./ActionBar.js";
import { ApprovalPanel, type Decide } from "./ApprovalsView.js";
import { appendMessages, applyFrame, applySteer, emptyChat, type Outgoing } from "./chat-state.js";
import type { DaemonSnapshot, TuiDeps } from "./deps.js";
import { MessageStream, messageLines } from "./MessageStream.js";
import { useMouseScroll } from "./mouse-scroll.js";
import { statusColor, symbols, theme } from "./theme.js";
import { Hint, Rule, Selection, errorText, noticeLine, plainText, spinnerAt, useClock } from "./ui.js";

export const CHAT_SPLIT_AT = 104;
export const CHAT_SIDEBAR = 34;
type Session = SessionSummary & { match?: SearchMatch };
export type ListenSession = (id: string, frame: (frame: ServerFrame) => void, connection: (connected: boolean) => void) => () => void;
export type ChatActions = { abort: () => void; resume: () => void; search: () => void };
type ThreadActions = Pick<ChatActions, "abort" | "resume"> & {
  details: () => void;
  clearOrHandledCtrlC: () => boolean;
};

type ChatProps = {
  deps: TuiDeps;
  snap: DaemonSnapshot | undefined;
  statuses: ReadonlyMap<string, SessionStatus>;
  pending: ApprovalCard[];
  columns: number;
  width: number;
  rows: number;
  active: boolean;
  initialFocus?: "search" | "compose";
  initialSessionId?: string | undefined;
  onSidebar?: () => void;
  popover: ReactNode;
  commands: () => void;
  help: () => void;
  close: () => void;
  approvals: () => void;
  resume: (session: SessionSummary) => void;
  flash: (message: string) => void;
  listen: ListenSession;
  register: (actions: ChatActions) => () => void;
  registerCtrlC: (handler: () => boolean) => () => void;
  decide: Decide;
  decisionEnabled: boolean;
};

export function ChatView(props: ChatProps): React.JSX.Element {
  const { deps, snap, statuses, width, rows, columns, active, commands, help, close, approvals, flash, register, registerCtrlC } = props;
  const wide = columns >= CHAT_SPLIT_AT;
  const [focus, setFocus] = useState<"list" | "search" | "compose">(props.initialFocus ?? "list");
  const [toolsOpen, setToolsOpen] = useState(false);
  const [inlineId, setInlineId] = useState<string>();
  const [selected, setSelected] = useState(props.initialSessionId);
  const [query, setQuery] = useState("");
  const [full, setFull] = useState(false);
  const [search, setSearch] = useState<{ query: string; full: boolean; items: Session[] }>();
  const [more, setMore] = useState<{ offset: number; items: Session[] }>();
  const pageRequest = useRef<AbortController | undefined>(undefined);
  const thread = useRef<ThreadActions | undefined>(undefined);
  const api = deps.api;
  const q = query.trim();
  const matches = search?.query === q && search.full === full ? search.items : undefined;
  const searching = q !== "" && matches === undefined && api !== undefined;

  useEffect(() => {
    if (q === "" || api === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      void api.search(q, full, 200, signal).then((result) => {
        if (signal.aborted) return;
        setSearch({ query: q, full, items: result.results });
        if (result.truncated) flash("历史较大，全文搜索结果可能不完整");
      }, (error: unknown) => {
        if (!signal.aborted) {
          setSearch({ query: q, full, items: [] });
          flash(errorText(error));
        }
      });
    }, full ? 350 : 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, flash, full, q]);

  const firstPage = snap?.sessions.length ?? 0;
  const total = snap?.totalSessions ?? firstPage;
  const nextOffset = more?.offset ?? firstPage;
  useEffect(() => () => {
    pageRequest.current?.abort();
    pageRequest.current = undefined;
  }, [api, q]);
  const loadMore = (): void => {
    if (pageRequest.current || api?.sessions === undefined || nextOffset >= total || nextOffset === 0) return;
    const controller = new AbortController();
    pageRequest.current = controller;
    void api.sessions(200, nextOffset, controller.signal).then(({ sessions }) => {
      if (!controller.signal.aborted) setMore({
        offset: sessions.length === 0 ? total : nextOffset + sessions.length,
        items: [...(more?.items ?? []), ...sessions],
      });
    }, (error: unknown) => { if (!controller.signal.aborted) flash(errorText(error)); })
      .finally(() => { if (pageRequest.current === controller) pageRequest.current = undefined; });
  };

  const sessions = useMemo<Session[]>(() => {
    if (q !== "") return matches ?? [];
    const all = [...(snap?.sessions ?? []), ...(more?.items ?? [])];
    const ids = new Set<string>();
    return all.filter(({ sessionId }) => {
      if (ids.has(sessionId)) return false;
      ids.add(sessionId);
      return true;
    });
  }, [matches, more, q, snap?.sessions]);

  const selectionIndex = Math.max(0, sessions.findIndex((session) => session.sessionId === selected));
  const session = sessions[selectionIndex];
  const card = props.pending.find((item) => item.sessionId === session?.sessionId);
  const editingApproval = !!card && card.interactionId === inlineId && props.decisionEnabled;
  useEffect(() => { if (!editingApproval) setInlineId(undefined); }, [editingApproval]);
  const finishApproval = (): void => { setInlineId(undefined); setFocus("compose"); };
  const currentStatus = session ? statuses.get(session.sessionId) ?? session.status : undefined;
  const showList = wide || focus !== "compose" || !session;
  const showThread = !!session && (wide || focus === "compose");
  const listWidth = wide ? CHAT_SIDEBAR : width;
  const threadWidth = wide ? width - CHAT_SIDEBAR - 3 : width;
  const listRows = Math.max(1, Math.floor((rows - (!showThread && props.popover ? 14 : 7)) / 2));
  const start = Math.max(0, Math.min(selectionIndex - listRows + 1, sessions.length - listRows));
  const showMore = q === "" && api?.sessions !== undefined && nextOffset < total;

  useLayoutEffect(() => register({
    search: () => { setToolsOpen(false); setFocus("search"); },
    abort: () => { if (thread.current) thread.current.abort(); else flash("请先打开会话"); },
    resume: () => {
      if (thread.current) thread.current.resume();
      else if (session && currentStatus) props.resume({ ...session, status: currentStatus });
      else flash("请先选择会话");
    },
  }), [currentStatus, flash, props.resume, register, session]);

  useEffect(() => {
    return registerCtrlC(() => {
      if (editingApproval) { finishApproval(); return true; }
      if (toolsOpen) { setToolsOpen(false); return true; }
      if (focus === "search" && query !== "") { setQuery(""); setSearch(undefined); return true; }
      if (focus === "compose" && thread.current?.clearOrHandledCtrlC()) return true;
      return false;
    });
  }, [editingApproval, focus, query, registerCtrlC, toolsOpen]);

  useInput((input, key) => {
    if (editingApproval) { if (key.escape || key.tab) finishApproval(); return; }
    if (toolsOpen) { if (key.escape || key.tab) setToolsOpen(false); return; }
    if (key.ctrl && input === "a") { approvals(); return; }
    if (key.ctrl && input === "p" && card && props.decisionEnabled) {
      setToolsOpen(false);
      setFocus("compose");
      setInlineId(card.interactionId);
      return;
    }
    if (key.ctrl && input === "o") {
      if (thread.current) thread.current.resume();
      else if (session && currentStatus) props.resume({ ...session, status: currentStatus });
      return;
    }
    if (key.ctrl && input === "x") {
      if (thread.current) thread.current.abort();
      else flash("请先打开会话");
      return;
    }
    if (key.shift && key.tab) { commands(); return; }
    if (key.escape) {
      if (focus === "search" && q !== "") { setQuery(""); setSearch(undefined); }
      else if (focus !== "list") setFocus("list");
      else close();
      return;
    }
    if (focus === "search") {
      if (key.return || key.downArrow) setFocus("list");
      else if (key.tab) setFull((enabled) => !enabled);
      return;
    }
    if (key.tab) { setToolsOpen(true); return; }
    if (focus === "compose") return;
    if (key.leftArrow && !key.ctrl && !key.meta && !key.shift && key.eventType !== "repeat" && key.eventType !== "release") {
      props.onSidebar?.();
      return;
    }
    if (input === "/" || input === ":") commands();
    else if (input === "?") help();
    else if (input === "f") setFocus("search");
    else if ((key.return || (wide && key.rightArrow)) && session) setFocus("compose");
    else if (key.upArrow || key.downArrow || key.pageDown || key.pageUp) {
      const delta = key.pageDown ? listRows : key.pageUp ? -listRows : key.downArrow ? 1 : -1;
      const next = sessions[Math.max(0, Math.min(sessions.length - 1, selectionIndex + delta))];
      if (next) setSelected(next.sessionId);
      if (showMore && selectionIndex + delta >= sessions.length - 1) loadMore();
    }
  }, { isActive: active });

  const tools: MenuAction[] = [
    ...(card && props.decisionEnabled ? [{ label: "处理审批", run: () => { setFocus("compose"); setInlineId(card.interactionId); } }] : []),
    { label: "筛选会话", run: () => setFocus("search") },
    ...(showThread ? [{ label: "切换工具详情", run: () => thread.current?.details() }] : []),
    ...(session ? [{ label: "本地接管", run: () => thread.current ? thread.current.resume() : props.resume({ ...session, status: currentStatus ?? session.status }) }] : []),
    ...(showThread && currentStatus === "daemon-driving" ? [{ label: "中止当前轮次", run: () => thread.current?.abort() }] : []),
    { label: "全部审批", run: approvals }, { label: "更多操作", run: commands }, { label: "返回首页", run: close },
  ];

  const footerHint = toolsOpen
    ? "←→ 选按钮 · Enter 确认 · Esc/Tab 关闭"
    : focus === "search"
      ? "输入筛选 · Tab 切换全文 · Enter/↓ 回列表 · Esc 清空/返回"
      : focus === "compose"
        ? `Enter 发送 · Esc 返回列表 · ${card && props.decisionEnabled ? "Ctrl+P 审批 · " : ""}Tab 操作 · Ctrl+X 中止 · Ctrl+T 详情`
        : "↑↓ 选会话 · Enter/→ 对话 · f 搜索 · Tab 操作 · ? 帮助 · Esc 返回";

  return (
    <>
      <Box flexDirection="row" width={width}>
        {showList && (
          <Box flexDirection="column" width={listWidth} flexShrink={0}>
            <Text bold color={focus === "list" && active && !toolsOpen ? theme.highlight : theme.muted} wrap="truncate-end">
              {focus === "list" && active && !toolsOpen ? "▎ " : ""}会话列表{sessions.length > 0 ? ` · ${q === "" ? total : sessions.length}` : ""}
            </Text>
            <Box height={1} overflow="hidden">
              <Text color={focus === "search" ? theme.highlight : theme.muted}>⌕ </Text>
              <TextInput value={query} onChange={(value) => { setQuery(value); setSearch(undefined); }}
                focus={focus === "search" && active} placeholder="按 f 筛选会话" />
            </Box>
            {focus === "search" && <Hint>{searching ? "搜索中… · " : ""}Tab 切换：{full ? "全文" : "标题/路径"}</Hint>}
            {sessions.slice(start, start + listRows).map((item, i) => {
              const status = statuses.get(item.sessionId) ?? item.status;
              const selectedRow = i + start === selectionIndex;
              const snippet = item.match?.field === "content" || item.match?.field === "preview" ? item.match.snippet : undefined;
              return (
                <Selection key={item.sessionId} active={selectedRow && focus === "list" && !toolsOpen && active}>
                  <Text wrap="truncate-end">
                    <Text color={statusColor[status]}>{STATUS_ICON[status]}</Text>{" "}
                    {noticeLine(projectName(item.cwd), Math.max(3, listWidth - 17))}
                    <Text color={theme.muted}>  {relativeTime(item.lastActiveAt)}</Text>
                  </Text>
                  <Text color={selectedRow ? theme.text : theme.muted} wrap="truncate-end">
                    {noticeLine(`${item.title}${snippet ? ` ↳ ${snippet}` : ""}`, listWidth - 4)}
                  </Text>
                </Selection>
              );
            })}
            {sessions.length === 0 && <Hint>{searching ? "正在筛选…" : q ? "没有匹配的会话" : snap?.error ?? (snap ? "还没有会话" : "正在加载会话…")}</Hint>}
            {!showThread && props.popover ? props.popover
              : <Hint>{showMore && selectionIndex >= sessions.length - 1 ? "↓ 加载更多" : "↑↓ 选择 · Enter 打开"}</Hint>}
          </Box>
        )}
        {showList && showThread && (
          <Box width={3} flexShrink={0} borderStyle="single" borderLeft borderRight={false} borderTop={false} borderBottom={false} borderColor={theme.line} marginLeft={1} marginRight={-1} />
        )}
        {showThread && (
          <ChatThread
            key={session.sessionId}
            {...props}
            session={{ ...session, status: currentStatus ?? session.status }}
            width={threadWidth}
            rows={rows - 2}
            composing={focus === "compose" && !editingApproval && !toolsOpen}
            editingApproval={editingApproval}
            back={finishApproval}
            active={active && !toolsOpen}
            thread={thread}
          />
        )}
      </Box>
      {!props.popover && !editingApproval && (
        <>
          {toolsOpen && (
            <ActionBar
              width={width}
              active={active && toolsOpen}
              actions={tools.map((action) => ({ ...action, run: () => { setToolsOpen(false); action.run(); } }))}
            />
          )}
          <Hint>{noticeLine(footerHint, width)}</Hint>
        </>
      )}
    </>
  );
}

type Composer = { text: string; cursor: number };
const emptyComposer: Composer = { text: "", cursor: 0 };
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function editComposer(current: Composer, insert: string, operation?: "backspace" | "delete" | "left" | "right" | "home" | "end"): Composer {
  const { text, cursor } = current;
  const previous = [...segmenter.segment(text.slice(0, cursor))].at(-1)?.index ?? 0;
  const next = cursor + (segmenter.segment(text.slice(cursor))[Symbol.iterator]().next().value?.segment.length ?? 0);
  switch (operation) {
    case "left": return { text, cursor: previous };
    case "right": return { text, cursor: next };
    case "home": return { text, cursor: 0 };
    case "end": return { text, cursor: text.length };
    case "backspace": return { text: text.slice(0, previous) + text.slice(cursor), cursor: previous };
    case "delete": return { text: text.slice(0, cursor) + text.slice(next), cursor };
    default: return { text: text.slice(0, cursor) + insert + text.slice(cursor), cursor: cursor + insert.length };
  }
}

function visibleComposer({ text, cursor }: Composer, width: number): { before: string; caret: string; after: string } {
  const oneLine = (value: string): string => value.replace(/\n/g, "↵").replace(/\t/g, " ");
  const left = [...segmenter.segment(oneLine(text.slice(0, cursor)))].map(({ segment }) => segment);
  let before = "";
  while (left.length > 0 && displayWidth(before) + displayWidth(left.at(-1)!) < width - 1) before = left.pop()! + before;
  const right = [...segmenter.segment(oneLine(text.slice(cursor)))].map(({ segment }) => segment);
  const caret = right.shift() ?? " ";
  const after = fit(right.join(""), Math.max(0, width - displayWidth(before + caret)), false);
  return { before, caret, after };
}

function ChatThread({ session, composing, editingApproval, back, thread, deps, active, width, rows, popover, pending, decisionEnabled, listen, commands, decide, resume }: ChatProps & {
  session: SessionSummary;
  composing: boolean;
  editingApproval: boolean;
  back: () => void;
  thread: React.RefObject<ThreadActions | undefined>;
}): React.JSX.Element {
  const [state, setState] = useState(emptyChat);
  const [composer, setComposer] = useState(emptyComposer);
  const [expanded, setExpanded] = useState(false);
  const [anchor, setAnchor] = useState<{ id: string; index: number }>();
  const [notice, setNotice] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [older, setOlder] = useState<number>();
  const lifetime = useRef<AbortController | undefined>(undefined);
  const history = useRef<AbortController | undefined>(undefined);
  const mutation = useRef<AbortController | undefined>(undefined);
  const stop = useRef<AbortController | undefined>(undefined);
  const { sessionId } = session;
  const api = deps.api;
  const status = state.status ?? session.status;
  const driving = status === "daemon-driving";
  const card = pending.find((item) => item.sessionId === sessionId);
  const lines = useMemo(() => messageLines(state, status, width, expanded), [expanded, state, status, width]);
  const time = useClock(driving || sending || lines.some((line) => line.spin), 80);

  const load = (beforeSeq?: number, replace = false): void => {
    if (!api || lifetime.current?.signal.aborted !== false) return;
    if (beforeSeq !== undefined && history.current) return;
    history.current?.abort();
    const controller = new AbortController();
    history.current = controller;
    setLoading(true);
    if (replace) {
      setAnchor(undefined);
      setOlder(undefined);
      setState((previous) => ({ ...previous, messages: [], drafts: new Map(), retired: new Map() }));
    }
    void api.messages(sessionId, 100, { ...(beforeSeq === undefined ? {} : { beforeSeq }), signal: controller.signal }).then((page) => {
      if (controller.signal.aborted) return;
      setOlder(page.hasMore ? page.firstSeq ?? page.messages[0]?.seq : undefined);
      setState((previous) => appendMessages(previous, page.messages));
    }, (error: unknown) => { if (!controller.signal.aborted) setNotice(errorText(error)); }).finally(() => {
      if (!controller.signal.aborted) { history.current = undefined; setLoading(false); }
    });
  };

  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    let hadConnection = false;
    let needsReload = false;
    const drop = listen(sessionId, (frame) => {
      if (controller.signal.aborted) return;
      if (frame.type === "resync") load(undefined, true);
      else setState((previous) => applyFrame(previous, frame));
    }, (connected) => {
      if (controller.signal.aborted) return;
      if (!connected) {
        needsReload = hadConnection;
        setState(({ runId: _, status: _status, ...previous }) => ({ ...previous, drafts: new Map(), retired: new Map() }));
      } else {
        if (needsReload) {
          setOlder(undefined);
          load(undefined, true);
        }
        hadConnection = true;
        needsReload = false;
      }
    });
    if (api) load();
    else setLoading(false);
    return () => {
      controller.abort();
      history.current?.abort();
      history.current = undefined;
      mutation.current?.abort();
      mutation.current = undefined;
      stop.current?.abort();
      stop.current = undefined;
      drop();
    };
  }, [api, listen, sessionId]);

  function send(): void {
    const text = composer.text.trim();
    if (text === "" || !api || mutation.current !== undefined) return;
    if (driving && !api.steer) { setNotice("当前 daemon 不支持运行中补充指令"); return; }
    if (driving && state.runId === null) { setNotice("会话正在执行控制操作，暂时无法补充指令"); return; }
    const controller = new AbortController();
    mutation.current = controller;
    const id = randomUUID();
    const outgoing: Outgoing = { id, text, label: driving ? "引导发送中" : "发送中", afterSeq: state.messages.at(-1)?.seq ?? 0 };
    setState((previous) => ({ ...previous, outgoing: [...previous.outgoing, outgoing] }));
    setSending(true);
    setComposer(emptyComposer);
    setAnchor(undefined);
    setNotice(undefined);
    const runId = state.runId ?? undefined;
    const options = { clientMessageId: id, signal: controller.signal, ...(runId ? { runId } : {}) };
    const submit = async (): Promise<void> => {
      try {
        if (driving && api.steer) {
          const receipt = await api.steer(sessionId, text, options);
          if (!controller.signal.aborted) setState((previous) => applySteer(previous, receipt));
        } else {
          const receipt = await api.send(sessionId, text, options);
          if (!controller.signal.aborted) setState((previous) => {
            const legacyEcho = receipt.clientMessageId === undefined;
            return appendMessages({ ...previous, outgoing: previous.outgoing.map((item) => item.id === id
              ? { ...item, label: "已发送", legacyEcho } : item) }, []);
          });
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        const unsupported = driving && error instanceof ApiError && (error.status === 501 || (error.status === 404 && error.code !== "session_not_found"));
        const occupied = status === "terminal-driving" && error instanceof ApiError && error.status === 409;
        const unknown = !(error instanceof ApiError) || error.status >= 500;
        setNotice(unsupported ? "当前 daemon 不支持运行中补充指令，请升级 daemon"
          : occupied ? "会话正被终端占用，请先在原终端退出 Claude"
            : unknown ? `发送状态未确认 · ${errorText(error)}` : errorText(error));
        setState((previous) => ({ ...previous, outgoing: unknown && !unsupported
          ? previous.outgoing.map((item) => item.id === id ? { ...item, label: "发送状态未确认" } : item)
          : previous.outgoing.filter((item) => item.id !== id) }));
        if (!unknown || unsupported) setComposer((current) => current.text === "" ? { text, cursor: text.length } : current);
      } finally {
        if (!controller.signal.aborted) { mutation.current = undefined; setSending(false); }
      }
    };
    void submit();
  }

  const abort = (): void => {
    if (!api || stop.current) return;
    if (!driving || state.runId === null) { setNotice("当前没有可中止的轮次"); return; }
    const controller = new AbortController();
    stop.current = controller;
    const runId = state.runId;
    setNotice("正在请求中止…");
    void api.abort(sessionId, { ...(runId === undefined ? {} : { runId }), signal: controller.signal }).then(
      () => { if (!controller.signal.aborted) setNotice("已请求中止当前轮次"); },
      (error: unknown) => { if (!controller.signal.aborted) setNotice(errorText(error)); },
    ).finally(() => { if (!controller.signal.aborted) stop.current = undefined; });
  };
  useLayoutEffect(() => {
    const actions: ThreadActions = {
      abort,
      resume: () => resume({ ...session, status }),
      details: () => setExpanded((value) => !value),
      clearOrHandledCtrlC: () => {
        if (composer.text !== "") {
          setComposer(emptyComposer);
          return true;
        }
        return false;
      },
    };
    thread.current = actions;
    return () => { if (thread.current === actions) thread.current = undefined; };
  });

  const approvalRows = card ? editingApproval ? Math.max(5, Math.floor(rows / 2)) : 4 : 0;
  const height = Math.max(1, rows - 6 - approvalRows - Number(driving || sending) - Number(Boolean(notice || state.runError)) - (popover ? 9 : 0));
  const maxStart = Math.max(0, lines.length - height);
  const anchorIndex = anchor === undefined ? -1 : lines.findIndex((line) => line.id === anchor.id);
  const start = anchor === undefined ? maxStart : Math.min(anchorIndex < 0 ? anchor.index : anchorIndex, maxStart);
  const scroll = (delta: number): void => {
    if (delta < 0 && older !== undefined && (start + delta <= 0)) load(older);
    const next = Math.min(maxStart, Math.max(0, start + delta));
    const line = lines[next];
    setAnchor(next >= maxStart || !line ? undefined : { id: line.id, index: next });
  };

  useMouseScroll((event) => scroll(event.direction === "up" ? -event.lines : event.lines), active && !editingApproval);

  const paste = (text: string): void => {
    const insertion = plainText(text.replace(/\r\n?/g, "\n"));
    if (insertion !== "") setComposer((current) => editComposer(current, insertion));
  };
  usePaste(paste, { isActive: active && composing });
  useInput((input, key) => {
    if (editingApproval) return;
    if (composing && (key.pageUp || key.pageDown)) { scroll((key.pageUp ? -1 : 1) * Math.max(1, height - 1)); return; }
    if (key.ctrl && input === "t") { setExpanded((value) => !value); return; }
    if (composing && composer.text === "" && (key.upArrow || key.downArrow)) {
      scroll(key.upArrow ? -3 : 3);
      return;
    }
    if (!composing || key.ctrl || key.meta || key.super || key.escape || key.tab || key.upArrow || key.downArrow) return;
    if (composer.text === "" && input === "/") { commands(); return; }
    if (key.return) { send(); return; }
    const operation = key.backspace ? "backspace" : key.delete ? "delete" : key.leftArrow ? "left" : key.rightArrow ? "right"
      : key.home ? "home" : key.end ? "end" : undefined;
    if (operation) setComposer((current) => editComposer(current, "", operation));
    else paste(input);
  }, { isActive: active });

  const { before, caret, after } = visibleComposer(composer, Math.max(1, width - 6));
  const placeholder = !api
    ? "daemon 未连接"
    : !composing
      ? "按 Enter 或 → 聚焦输入"
      : status === "terminal-driving"
        ? "终端正在使用中，在原终端 /exit 后可发消息"
        : driving
          ? "输入补充引导消息（发送后在轮次边界生效）"
          : "输入消息（空输入时 ↑↓ 或滚轮可翻历史）";
  const statusText = status === "terminal-driving"
    ? `${STATUS_ICON[status]} 终端正在使用（先在终端 /exit 后可发消息）`
    : `${STATUS_ICON[status]} ${STATUS_LABEL[status]}`;

  return (
    <Box flexDirection="column" width={width} flexShrink={0}>
      <Text bold wrap="truncate-end">
        <Text color={statusColor[status]}>{statusText}</Text>
        {"  "}{noticeLine(session.title, Math.max(1, width - (status === "terminal-driving" ? 36 : 13)))}
        {anchor && <Text color={theme.warning}> · 已上翻 {maxStart - start} 行</Text>}
      </Text>
      <Rule width={width} />
      <MessageStream lines={lines.slice(start, start + height)} time={time} width={width} height={height}
        empty={loading ? "正在载入消息…" : "还没有消息"} />
      {notice || state.runError ? <Text color={theme.warning} wrap="truncate-end">{noticeLine(notice ?? `运行出错：${state.runError}`, width)}</Text> : null}
      {driving || sending ? <Text color={theme.accent} wrap="truncate-end">{spinnerAt(time)} {driving ? "Claude 正在思考/执行…" : "正在发送…"}</Text> : null}
      {card && (
        <ApprovalPanel
          key={`${card.interactionId}-${editingApproval}`}
          card={card}
          width={width}
          rows={approvalRows}
          editing={editingApproval}
          active={active}
          decisionEnabled={decisionEnabled}
          decide={decide}
          back={back}
        />
      )}
      {popover}
      <Box borderStyle="round" borderColor={composing && active ? theme.accent : theme.line} paddingX={1} height={3} overflow="hidden">
        <Text color={composing && active ? theme.accent : theme.muted}>{symbols.selection} </Text>
        {composer.text !== "" ? (
          <Text color={theme.text} wrap="truncate-end">
            {before}<Text inverse={active && composing}>{caret}</Text>{after}
          </Text>
        ) : <Hint>{placeholder}</Hint>}
      </Box>
      <Hint>
        {editingApproval
          ? card?.kind === "question"
            ? "↑↓ 或 1-9 选择 · Enter 确认 · Esc 返回对话"
            : "←→ 选按钮 · Enter 确认 · Esc 返回对话"
          : composing
            ? "PgUp/PgDn 翻历史 · Ctrl+O 在终端打开"
            : "Enter 或 → 进入输入 · 滚轮 翻历史"}
      </Hint>
    </Box>
  );
}
