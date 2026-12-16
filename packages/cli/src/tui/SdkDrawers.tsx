import React, { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import type {
  CheckpointItem,
  ContextReport,
  EffortLevel,
  ExtensionsReport,
  ModelCatalog,
  ModelOption,
  PermissionMode,
  RenderMessage,
  RewindResult,
  SideChatEntry,
  SubagentRoleItem,
  SubagentRolesCatalog,
  SubagentSummary,
  TaskSnapshot,
  UsageReport,
  WorkspaceReport,
} from "../api.js";
import { describeMessage, fit, relativeTime, shortId } from "../format.js";
import type { ApiLike } from "./deps.js";
import {
  Badge,
  cleanSingleLine,
  KeyValueRow,
  MeterBar,
  PALETTE,
  Panel,
  toneColor,
  type Tone,
} from "./palette.js";
import TextInput from "./SafeTextInput.js";
import { PERMISSION_MODE_META } from "./telemetry.js";

export type SdkDrawerKind =
  | "model"
  | "effort"
  | "perm"
  | "subagents"
  | "context"
  | "usage"
  | "rewind"
  | "btw"
  | "extensions"
  | "rename"
  | "fork";

export interface SdkTurnConfig {
  model: string | undefined;
  effort: EffortLevel | undefined;
  permissionMode: PermissionMode;
  subagentModel: string | undefined;
  subagentRoleModels: Record<string, { model: string; revision?: string }>;
}

const FALLBACK_MODELS: ModelOption[] = [
  { id: "sonnet", alias: "sonnet", displayName: "Sonnet (内置别名)" },
  { id: "opus", alias: "opus", displayName: "Opus (内置别名)" },
  { id: "haiku", alias: "haiku", displayName: "Haiku (内置别名)" },
  { id: "fable", alias: "fable", displayName: "Fable (内置别名)" },
];

const ALL_EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

export function SdkDrawer({
  kind,
  api,
  sessionId,
  sessionTitle,
  activeRunId,
  config,
  tasks,
  initialArg = "",
  onUpdateConfig,
  onClose,
  onStatusMessage,
  onSessionRenamed,
  onSessionForked,
  onContextLoaded,
}: {
  kind: SdkDrawerKind;
  api: ApiLike | undefined;
  sessionId: string;
  sessionTitle: string;
  activeRunId: string | null;
  config: SdkTurnConfig;
  tasks: TaskSnapshot[];
  initialArg?: string;
  onUpdateConfig: (patch: Partial<SdkTurnConfig>) => void;
  onClose: () => void;
  onStatusMessage: (text: string, tone: Tone) => void;
  onSessionRenamed: (newTitle: string) => void;
  onSessionForked: (newSessionId: string, title?: string) => void;
  onContextLoaded?: (report: ContextReport) => void;
}): React.JSX.Element {
  const [cursor, setCursor] = useState(0);
  const [subTab, setSubTab] = useState<0 | 1>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  // 各抽屉专用数据
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog>({ models: FALLBACK_MODELS });
  const [effortState, setEffortState] = useState<{ levels: EffortLevel[]; verified: boolean }>({
    levels: ALL_EFFORTS,
    verified: false,
  });
  const [rolesCatalog, setRolesCatalog] = useState<SubagentRolesCatalog | undefined>(undefined);
  const [subagentList, setSubagentList] = useState<SubagentSummary[]>([]);
  const [subagentTranscript, setSubagentTranscript] = useState<{ agentId: string; messages: RenderMessage[] } | undefined>(undefined);
  const [contextReport, setContextReport] = useState<ContextReport | undefined>(undefined);
  const [compactInput, setCompactInput] = useState(initialArg);
  const [usageReport, setUsageReport] = useState<UsageReport | undefined>(undefined);
  const [checkpoints, setCheckpoints] = useState<CheckpointItem[]>([]);
  const [rewindPreview, setRewindPreview] = useState<{ item: CheckpointItem; result: RewindResult } | undefined>(undefined);
  const [btwInput, setBtwInput] = useState("");
  const [btwHistory, setBtwHistory] = useState<SideChatEntry[]>([]);
  const [workspaceReport, setWorkspaceReport] = useState<WorkspaceReport | undefined>(undefined);
  const [extensionsReport, setExtensionsReport] = useState<ExtensionsReport | undefined>(undefined);
  const [titleDraft, setTitleDraft] = useState(kind === "rename" ? (initialArg || sessionTitle) : initialArg);

  // 打开抽屉时加载对应后端数据
  useEffect(() => {
    if (!api) return;
    const controller = new AbortController();
    setLoading(true);
    setError(undefined);

    const load = async (): Promise<void> => {
      if (kind === "model" || kind === "subagents") {
        if (api.models) {
          const cat = await api.models(controller.signal).catch(() => ({ models: FALLBACK_MODELS }));
          if (!controller.signal.aborted) {
            const merged = cat.models.length > 0 ? cat : { models: FALLBACK_MODELS };
            setModelCatalog(merged);
            if (kind === "model") {
              const idx = config.model
                ? merged.models.findIndex((m) => (m.alias ?? m.id) === config.model || m.id === config.model)
                : -1;
              setCursor(idx >= 0 ? idx + 1 : 0);
            }
          }
        }
      }

      if (kind === "effort") {
        if (api.effortLevels) {
          const eff = await api
            .effortLevels(
              { sessionId, ...(config.model ? { model: config.model } : {}) },
              controller.signal,
            )
            .catch(() => ({ levels: ALL_EFFORTS, verified: false }));
          if (!controller.signal.aborted) {
            const levels = eff.levels.length > 0 ? eff.levels : ALL_EFFORTS;
            setEffortState({ levels, verified: eff.verified });
            const idx = config.effort ? levels.indexOf(config.effort) : -1;
            setCursor(idx >= 0 ? idx + 1 : 0);
          }
        }
      }

      if (kind === "perm") {
        const idx = PERMISSION_MODE_META.findIndex((p) => p.mode === config.permissionMode);
        setCursor(Math.max(0, idx));
      }

      if (kind === "subagents") {
        const [roles, subs] = await Promise.all([
          api.subagentRoles ? api.subagentRoles({ sessionId }, controller.signal).catch(() => undefined) : undefined,
          api.subagents ? api.subagents(sessionId, controller.signal).catch(() => ({ sessionId, subagents: [] })) : { sessionId, subagents: [] },
        ]);
        if (!controller.signal.aborted) {
          setRolesCatalog(roles);
          setSubagentList(subs.subagents);
        }
      }

      if (kind === "context") {
        if (api.context) {
          const rep = await api.context(sessionId, controller.signal);
          if (!controller.signal.aborted) {
            setContextReport(rep);
            onContextLoaded?.(rep);
          }
        }
      }

      if (kind === "usage") {
        if (api.usage) {
          const rep = await api.usage(sessionId, controller.signal);
          if (!controller.signal.aborted) setUsageReport(rep);
        }
      }

      if (kind === "rewind") {
        if (api.checkpoints) {
          const res = await api.checkpoints(sessionId, controller.signal);
          if (!controller.signal.aborted) setCheckpoints(res.checkpoints);
        }
      }

      if (kind === "extensions") {
        const [ws, ext] = await Promise.all([
          api.workspace ? api.workspace(sessionId, controller.signal).catch(() => undefined) : undefined,
          api.extensions ? api.extensions(sessionId, controller.signal).catch(() => undefined) : undefined,
        ]);
        if (!controller.signal.aborted) {
          setWorkspaceReport(ws);
          setExtensionsReport(ext);
        }
      }

      if (kind === "btw" && initialArg.trim() && api.btw) {
        const question = initialArg.trim();
        const reply = await api.btw(sessionId, question, [], controller.signal);
        if (!controller.signal.aborted) {
          setBtwHistory([{ question, answer: reply.answer }]);
        }
      }
    };

    load()
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [api, kind, sessionId]);

  const modelChoices: Array<{ value: string | undefined; label: string; hint?: string }> = [
    {
      value: undefined,
      label: "跟随项目默认",
      ...(modelCatalog.defaultModel ? { hint: `用户配置默认: ${modelCatalog.defaultModel}` } : {}),
    },
    ...modelCatalog.models.map((m) => ({
      value: m.alias ?? m.id,
      label: m.displayName,
      hint: m.alias && m.alias !== m.id ? `${m.alias} → ${m.id}` : m.id,
    })),
  ];

  const effortChoices: Array<{ value: EffortLevel | undefined; label: string }> = [
    { value: undefined, label: "跟随本机默认（不注入覆盖）" },
    ...effortState.levels.map((lvl) => ({ value: lvl, label: lvl })),
  ];

  const submitCompact = async (focusText: string): Promise<void> => {
    if (!api?.compact) return;
    setLoading(true);
    try {
      const res = await api.compact(sessionId, focusText);
      onStatusMessage(`✓ 已启动上下文压缩 (run ${shortId(res.runId)})`, "ok");
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    }
  };

  const askBtw = async (questionRaw: string): Promise<void> => {
    const q = questionRaw.trim();
    if (!q || !api?.btw) return;
    setLoading(true);
    setError(undefined);
    setBtwInput("");
    try {
      const res = await api.btw(sessionId, q, btwHistory);
      setBtwHistory((prev) => [...prev.slice(-19), { question: q, answer: res.answer }]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const previewCheckpointRewind = async (item: CheckpointItem): Promise<void> => {
    if (!api?.rewind) return;
    setLoading(true);
    setError(undefined);
    try {
      const res = await api.rewind(sessionId, item.userMessageId, true);
      setRewindPreview({ item, result: res });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const confirmCheckpointRewind = async (): Promise<void> => {
    if (!rewindPreview || !api?.rewind) return;
    setLoading(true);
    setError(undefined);
    try {
      const res = await api.rewind(sessionId, rewindPreview.item.userMessageId, false);
      if (res.canRewind) {
        onStatusMessage(
          `✓ 已回退文件至检查点 "${fit(rewindPreview.item.preview || rewindPreview.item.userMessageId, 28, false)}"`,
          "ok",
        );
        onClose();
      } else {
        setError(res.error ?? "SDK 拒绝执行该检查点回退");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const cycleRoleOverride = (role: SubagentRoleItem): void => {
    if (!role.editable) {
      setError(`角色 ${role.name} 只读：${role.readOnlyReason ?? "不可覆盖"}`);
      return;
    }
    const candidates: Array<string | undefined> = [
      undefined,
      ...modelCatalog.models.map((m) => m.alias ?? m.id),
    ];
    const currentOverride = config.subagentRoleModels[role.roleId]?.model;
    const idx = candidates.indexOf(currentOverride);
    const nextModel = candidates[(idx + 1) % candidates.length];
    const nextMap = { ...config.subagentRoleModels };
    if (nextModel === undefined) {
      delete nextMap[role.roleId];
    } else {
      nextMap[role.roleId] = {
        model: nextModel,
        ...(role.revision ? { revision: role.revision } : {}),
      };
    }
    onUpdateConfig({ subagentRoleModels: nextMap });
  };

  useInput((input, key) => {
    if (key.escape) {
      if (subagentTranscript) {
        setSubagentTranscript(undefined);
        return;
      }
      if (rewindPreview) {
        setRewindPreview(undefined);
        return;
      }
      onClose();
      return;
    }

    if (loading) return;

    // 带输入框的抽屉只拦截非文本控制键
    if (kind === "context" || kind === "btw" || kind === "rename" || kind === "fork") {
      return;
    }

    if (kind === "model") {
      if (key.upArrow || input === "k") setCursor((c) => Math.max(0, c - 1));
      else if (key.downArrow || input === "j") setCursor((c) => Math.min(modelChoices.length - 1, c + 1));
      else if (key.return) {
        const chosen = modelChoices[cursor];
        onUpdateConfig({ model: chosen?.value });
        onStatusMessage(`✓ 下一轮主模型已设为：${chosen?.label ?? "默认"}`, "ok");
        onClose();
      }
      return;
    }

    if (kind === "effort") {
      if (key.upArrow || input === "k") setCursor((c) => Math.max(0, c - 1));
      else if (key.downArrow || input === "j") setCursor((c) => Math.min(effortChoices.length - 1, c + 1));
      else if (key.return) {
        const chosen = effortChoices[cursor];
        onUpdateConfig({ effort: chosen?.value });
        onStatusMessage(`✓ 下一轮思考档位已设为：${chosen?.value ?? "跟随默认"}`, "ok");
        onClose();
      }
      return;
    }

    if (kind === "perm") {
      if (key.upArrow || input === "k") setCursor((c) => Math.max(0, c - 1));
      else if (key.downArrow || input === "j") setCursor((c) => Math.min(PERMISSION_MODE_META.length - 1, c + 1));
      else if (key.return) {
        const chosen = PERMISSION_MODE_META[cursor];
        if (chosen) {
          onUpdateConfig({ permissionMode: chosen.mode });
          onStatusMessage(`✓ 下一轮权限模式已切换为：${chosen.label}`, "ok");
          onClose();
        }
      }
      return;
    }

    if (kind === "subagents") {
      if (input === "[" || input === "]" || key.leftArrow || key.rightArrow || input === "h" || input === "l") {
        setSubTab((t) => (t === 0 ? 1 : 0));
        setCursor(0);
        setSubagentTranscript(undefined);
        return;
      }
      if (subTab === 0) {
        const roles = rolesCatalog?.roles ?? [];
        if (key.upArrow || input === "k") setCursor((c) => Math.max(0, c - 1));
        else if (key.downArrow || input === "j") setCursor((c) => Math.min(Math.max(0, roles.length - 1), c + 1));
        else if (input === "m") {
          const candidates: Array<string | undefined> = [undefined, ...modelCatalog.models.map((m) => m.alias ?? m.id)];
          const idx = candidates.indexOf(config.subagentModel);
          const next = candidates[(idx + 1) % candidates.length];
          onUpdateConfig({ subagentModel: next });
        } else if (input === "c") {
          onUpdateConfig({ subagentModel: undefined, subagentRoleModels: {} });
        } else if (key.return) {
          const role = roles[cursor];
          if (role) cycleRoleOverride(role);
        }
      } else {
        const combinedCount = tasks.length + subagentList.length;
        if (key.upArrow || input === "k") setCursor((c) => Math.max(0, c - 1));
        else if (key.downArrow || input === "j") setCursor((c) => Math.min(Math.max(0, combinedCount - 1), c + 1));
        else if (input === "x" && cursor < tasks.length) {
          const targetTask = tasks[cursor];
          if (targetTask && targetTask.status === "running" && api?.stopTask) {
            setLoading(true);
            void api
              .stopTask(sessionId, targetTask.taskId, targetTask.runId)
              .then(() => onStatusMessage(`✓ 已请求停止后台任务 ${targetTask.taskId}`, "warn"))
              .catch((err) => setError(err instanceof Error ? err.message : String(err)))
              .finally(() => setLoading(false));
          }
        } else if (key.return && cursor >= tasks.length) {
          const sub = subagentList[cursor - tasks.length];
          if (sub && api?.subagentMessages) {
            setLoading(true);
            void api
              .subagentMessages(sessionId, sub.agentId, { limit: 20 })
              .then((res) => setSubagentTranscript({ agentId: sub.agentId, messages: res.messages.slice(-12) }))
              .catch((err) => setError(err instanceof Error ? err.message : String(err)))
              .finally(() => setLoading(false));
          }
        }
      }
      return;
    }

    if (kind === "rewind") {
      if (rewindPreview) {
        if ((input === "y" || input === "Y") && rewindPreview.result.canRewind) {
          void confirmCheckpointRewind();
        }
        return;
      }
      if (key.upArrow || input === "k") setCursor((c) => Math.max(0, c - 1));
      else if (key.downArrow || input === "j") setCursor((c) => Math.min(Math.max(0, checkpoints.length - 1), c + 1));
      else if (key.return) {
        const item = checkpoints[cursor];
        if (item) void previewCheckpointRewind(item);
      }
      return;
    }

    if (kind === "extensions") {
      const mcpList = extensionsReport && extensionsReport.status !== "unavailable" ? extensionsReport.mcp : [];
      if (key.upArrow || input === "k") setCursor((c) => Math.max(0, c - 1));
      else if (key.downArrow || input === "j") setCursor((c) => Math.min(Math.max(0, mcpList.length - 1), c + 1));
      else if (input === "r" && mcpList[cursor] && api?.reconnectMcp) {
        const target = mcpList[cursor]!;
        setLoading(true);
        void api
          .reconnectMcp(sessionId, target.name, activeRunId ?? undefined)
          .then((res) => {
            onStatusMessage(`✓ MCP ${target.name} 状态：${res.server.status}`, "ok");
            return api.extensions?.(sessionId);
          })
          .then((ext) => {
            if (ext) setExtensionsReport(ext);
          })
          .catch((err) => setError(err instanceof Error ? err.message : String(err)))
          .finally(() => setLoading(false));
      } else if (input === "R" && api?.reloadPlugins) {
        setLoading(true);
        void api
          .reloadPlugins(sessionId, activeRunId ?? undefined)
          .then((res) => {
            onStatusMessage(`✓ 已重载插件 (${res.plugins.length} 个插件, ${res.mcp.length} 个 MCP)`, "ok");
            return api.extensions?.(sessionId);
          })
          .then((ext) => {
            if (ext) setExtensionsReport(ext);
          })
          .catch((err) => setError(err instanceof Error ? err.message : String(err)))
          .finally(() => setLoading(false));
      }
    }
  });

  if (kind === "model") {
    return (
      <Panel title="切换 Claude 主模型 (GET /api/models · ↑/↓ 选择 · Enter 确认 · Esc 关闭)" focused>
        {loading ? <Text color={PALETTE.subtext}>正在读取模型目录…</Text> : null}
        {modelChoices.map((m, idx) => {
          const active = idx === cursor;
          const isCurrent = (m.value ?? undefined) === config.model;
          return (
            <Text key={m.value ?? "__default__"} wrap="truncate-end">
              <Text color={active ? PALETTE.accent : PALETTE.subtext} bold={active}>
                {active ? "❯ " : "  "}
              </Text>
              <Text color={active ? PALETTE.text : PALETTE.subtext} bold={active}>
                {m.label}
              </Text>
              {m.hint ? <Text color={PALETTE.subtext}> ({m.hint})</Text> : null}
              {isCurrent ? <Text color={PALETTE.ok} bold>  [当前生效]</Text> : null}
            </Text>
          );
        })}
      </Panel>
    );
  }

  if (kind === "effort") {
    return (
      <Panel
        title={`切换思考强度 Effort (${effortState.verified ? "网关已校验支持档位" : "全档位可选"} · Enter 确认 · Esc 关闭)`}
        focused
      >
        {effortChoices.map((item, idx) => {
          const active = idx === cursor;
          const isCurrent = item.value === config.effort;
          return (
            <Text key={item.value ?? "__default__"}>
              <Text color={active ? PALETTE.accent : PALETTE.subtext} bold={active}>
                {active ? "❯ " : "  "}
              </Text>
              <Text color={active ? PALETTE.text : PALETTE.subtext} bold={active}>
                {item.label}
              </Text>
              {isCurrent ? <Text color={PALETTE.ok} bold>  [当前选择]</Text> : null}
            </Text>
          );
        })}
      </Panel>
    );
  }

  if (kind === "perm") {
    return (
      <Panel title="切换权限模式 PermissionMode (↑/↓ 选择 · Enter 确认 · 会话内也可按 Shift+Tab 快速轮换)" focused>
        {PERMISSION_MODE_META.map((item, idx) => {
          const active = idx === cursor;
          const isCurrent = item.mode === config.permissionMode;
          return (
            <Box key={item.mode} flexDirection="column">
              <Text>
                <Text color={active ? PALETTE.accent : PALETTE.subtext} bold={active}>
                  {active ? "❯ " : "  "}
                </Text>
                <Text color={active ? PALETTE.claude : PALETTE.text} bold={active}>
                  {item.label}
                </Text>
                {isCurrent ? <Text color={PALETTE.ok} bold>  [当前选择]</Text> : null}
              </Text>
              <Text color={PALETTE.subtext}>    {item.desc}</Text>
            </Box>
          );
        })}
      </Panel>
    );
  }

  if (kind === "subagents") {
    const roles = rolesCatalog?.roles ?? [];
    return (
      <Panel
        title="子代理模型覆盖与后台任务中心 ([ / ] 切换子页 · Esc 关闭)"
        right={subTab === 0 ? "[m]切全局子代理模型 [Enter]覆盖角色 [c]重置" : "[x]停止运行中任务 [Enter]查看转录"}
        focused
      >
        <Box columnGap={3} marginBottom={0}>
          <Text color={subTab === 0 ? PALETTE.accent : PALETTE.subtext} bold={subTab === 0} underline={subTab === 0}>
            1. 角色与模型覆盖 ({roles.length})
          </Text>
          <Text color={subTab === 1 ? PALETTE.accent : PALETTE.subtext} bold={subTab === 1} underline={subTab === 1}>
            2. 活跃任务({tasks.length}) & 历史子代理({subagentList.length})
          </Text>
        </Box>
        {error ? <Text color={PALETTE.err}>⚠ {error}</Text> : null}

        {subTab === 0 ? (
          <Box flexDirection="column">
            <KeyValueRow
              label="全局子代理模型"
              value={`${config.subagentModel ?? "跟随默认"} (按 m 轮换 CLAUDE_CODE_SUBAGENT_MODEL)`}
              labelWidth={15}
              valueTone="accent"
            />
            {rolesCatalog?.globalModelOverridesRoles && config.subagentModel ? (
              <Text color={PALETTE.warn}>
                ⚠ 当前 CLI 版本下设置全局子代理模型可能与单角色覆盖冲突（按 c 可一键重置）
              </Text>
            ) : null}
            {roles.length === 0 ? (
              <Text color={PALETTE.subtext}>{loading ? "正在扫描角色目录…" : "未发现自定义或内置角色目录条目"}</Text>
            ) : (
              roles.slice(0, 10).map((r, idx) => {
                const active = idx === cursor;
                const override = config.subagentRoleModels[r.roleId]?.model;
                return (
                  <Text key={r.roleId} wrap="truncate-end">
                    <Text color={active ? PALETTE.accent : PALETTE.subtext}>{active ? "❯ " : "  "}</Text>
                    <Text color={PALETTE.text} bold={active}>
                      {fit(r.name, 16)}
                    </Text>{" "}
                    <Text color={PALETTE.subtext}>[{r.source}]</Text>{" "}
                    <Text color={override ? PALETTE.ok : PALETTE.info}>
                      模型: {override ? `${override} (已覆盖)` : r.declaredModel ?? "inherit"}
                    </Text>{" "}
                    <Text color={r.editable ? PALETTE.subtext : PALETTE.warn}>
                      {r.editable ? "(Enter 切换模型)" : `(只读: ${r.readOnlyReason ?? r.status})`}
                    </Text>
                  </Text>
                );
              })
            )}
          </Box>
        ) : subagentTranscript ? (
          <Box flexDirection="column">
            <Text color={PALETTE.accent} bold>
              子代理 {subagentTranscript.agentId} 最近转录 (Esc 返回列表)
            </Text>
            {subagentTranscript.messages.map((m) => {
              const { who, text } = describeMessage(m);
              return (
                <Text key={`${m.seq}:${m.blockIndex}`} wrap="truncate-end">
                  <Text color={PALETTE.claude} bold>{fit(who, 8)}</Text> {cleanSingleLine(text)}
                </Text>
              );
            })}
          </Box>
        ) : (
          <Box flexDirection="column">
            {tasks.map((t, idx) => {
              const active = idx === cursor;
              const tone: Tone =
                t.status === "running" ? "ok" : t.status === "failed" ? "err" : t.status === "stopped" ? "warn" : "info";
              return (
                <Text key={`${t.runId}:${t.taskId}`} wrap="truncate-end">
                  <Text color={active ? PALETTE.accent : PALETTE.subtext}>{active ? "❯ " : "  "}</Text>
                  <Text color={toneColor(tone)} bold>[{t.status}]</Text>{" "}
                  <Text color={PALETTE.text}>{t.subagentType ?? t.taskType ?? "task"} · {t.description ?? t.taskId}</Text>
                  {t.usage?.totalTokens ? <Text color={PALETTE.subtext}> ({t.usage.totalTokens} tok)</Text> : null}
                  {t.status === "running" ? <Text color={PALETTE.warn}> [按 x 停止]</Text> : null}
                </Text>
              );
            })}
            {subagentList.slice(0, 8).map((s, sIdx) => {
              const idx = tasks.length + sIdx;
              const active = idx === cursor;
              return (
                <Text key={s.agentId} wrap="truncate-end">
                  <Text color={active ? PALETTE.accent : PALETTE.subtext}>{active ? "❯ " : "  "}</Text>
                  <Text color={PALETTE.info}>[转录]</Text>{" "}
                  <Text color={PALETTE.text}>agent-{s.agentId.slice(0, 8)}</Text>{" "}
                  <Text color={PALETTE.subtext}>
                    {s.model ?? ""} · {s.messageCount}条/{s.toolUseCount}工具 · {relativeTime(s.updatedAt)} ·{" "}
                    {cleanSingleLine(s.firstPrompt ?? "")}
                  </Text>
                </Text>
              );
            })}
            {tasks.length === 0 && subagentList.length === 0 ? (
              <Text color={PALETTE.subtext}>当前会话暂无后台任务或子代理转录记录。</Text>
            ) : null}
          </Box>
        )}
      </Panel>
    );
  }

  if (kind === "context") {
    return (
      <Panel title="上下文窗口用量与手动压缩 (/compact · Enter 立即触发压缩 · Esc 关闭)" focused>
        {loading ? <Text color={PALETTE.subtext}>正在读取上下文窗口统计…</Text> : null}
        {error ? <Text color={PALETTE.err}>⚠ {error}</Text> : null}
        {contextReport?.status === "available" ? (
          <Box flexDirection="column" marginBottom={1}>
            <Box columnGap={2}>
              <MeterBar ratio={contextReport.context.percentage / 100} width={22} />
              <Text color={PALETTE.text} bold>
                {Math.round(contextReport.context.percentage)}% ({contextReport.context.totalTokens.toLocaleString()} /{" "}
                {contextReport.context.maxTokens.toLocaleString()} tokens)
              </Text>
              <Text color={PALETTE.subtext}>[来源: {contextReport.source}]</Text>
            </Box>
            {contextReport.context.model ? (
              <KeyValueRow label="统计模型" value={contextReport.context.model} labelWidth={12} />
            ) : null}
            {contextReport.context.categories && contextReport.context.categories.length > 0 ? (
              <Box columnGap={3} flexWrap="wrap">
                {contextReport.context.categories.map((cat) => (
                  <Text key={cat.name} color={PALETTE.subtext}>
                    {cat.name}: <Text color={PALETTE.text}>{cat.tokens.toLocaleString()}</Text>
                  </Text>
                ))}
              </Box>
            ) : null}
          </Box>
        ) : contextReport?.status === "unavailable" ? (
          <Text color={PALETTE.warn}>上下文统计暂不可用（原因：{contextReport.reason}），仍可直接发起手动压缩。</Text>
        ) : null}

        <Box>
          <Text color={PALETTE.accent} bold>
            执行 /compact 重点说明(可选) ▸{" "}
          </Text>
          <TextInput
            value={compactInput}
            onChange={setCompactInput}
            onSubmit={(val) => void submitCompact(val)}
            placeholder="直接按 Enter 执行默认压缩，或输入保留重点后按 Enter…"
          />
        </Box>
      </Panel>
    );
  }

  if (kind === "usage") {
    const cost =
      usageReport?.latestTurn?.sdkTotals?.total_cost_usd ?? usageReport?.sdkSession?.total_cost_usd;
    const quotas = Object.values(usageReport?.quotas ?? {});
    return (
      <Panel title="Token 用量、费用估算与订阅额度 (GET /api/sessions/:id/usage · Esc 关闭)" focused>
        {loading ? <Text color={PALETTE.subtext}>正在汇总会话用量…</Text> : null}
        {error ? <Text color={PALETTE.err}>⚠ {error}</Text> : null}
        {usageReport ? (
          <Box flexDirection="column">
            <KeyValueRow
              label="SDK 累计估算"
              value={cost !== undefined ? `$${cost.toFixed(4)} USD` : "暂无 SDK 费用估算"}
              labelWidth={14}
              valueTone={cost !== undefined ? "ok" : "muted"}
            />
            {usageReport.mainAgent ? (
              <KeyValueRow
                label="主代理转录统计"
                value={`API 响应 ${usageReport.mainAgent.apiResponses} 次 · ${Object.entries(
                  usageReport.mainAgent.usage ?? {},
                )
                  .map(([k, v]) => `${k}=${v.toLocaleString()}`)
                  .join(", ")}`}
                labelWidth={14}
              />
            ) : null}
            {usageReport.latestTurn?.usage ? (
              <KeyValueRow
                label="最近一轮用量"
                value={Object.entries(usageReport.latestTurn.usage)
                  .map(([k, v]) => `${k}=${v.toLocaleString()}`)
                  .join(", ")}
                labelWidth={14}
              />
            ) : null}
            {quotas.length > 0 ? (
              <Box flexDirection="column" marginTop={0}>
                <Text color={PALETTE.subtext} bold>
                  ── 订阅窗口额度 ──
                </Text>
                {quotas.map((q) => (
                  <Box key={q.rateLimitType} columnGap={2}>
                    <Text color={PALETTE.text}>{fit(q.rateLimitType, 14)}</Text>
                    {q.utilization !== undefined ? <MeterBar ratio={q.utilization} width={14} /> : null}
                    <Text color={PALETTE.subtext}>
                      {q.status}
                      {q.utilization !== undefined ? ` (${Math.round(q.utilization * 100)}%)` : ""}
                    </Text>
                  </Box>
                ))}
              </Box>
            ) : null}
          </Box>
        ) : null}
      </Panel>
    );
  }

  if (kind === "rewind") {
    return (
      <Panel title="SDK 文件检查点与安全回退 (/rewind · 仅回退 SDK 跟踪的文件变更 · Esc 返回)" focused>
        {loading ? <Text color={PALETTE.subtext}>正在检查快照与文件变更…</Text> : null}
        {error ? <Text color={PALETTE.err}>⚠ {error}</Text> : null}
        {rewindPreview ? (
          <Box flexDirection="column">
            <Text color={PALETTE.accent} bold>
              检查点预览：{rewindPreview.item.preview || rewindPreview.item.userMessageId}
            </Text>
            {rewindPreview.result.canRewind ? (
              <Box flexDirection="column">
                <Text color={PALETTE.ok}>
                  可回退：预计变更 {rewindPreview.result.filesChanged?.length ?? 0} 个文件 (+
                  {rewindPreview.result.insertions ?? 0} / -{rewindPreview.result.deletions ?? 0})
                </Text>
                {(rewindPreview.result.filesChanged ?? []).slice(0, 8).map((f) => (
                  <Text key={f} color={PALETTE.subtext}>
                    {"  • "}
                    {f}
                  </Text>
                ))}
                <Text color={PALETTE.warn} bold>
                  按 [y] 确认立即回退工作区文件，按 [Esc] 取消返回检查点列表
                </Text>
              </Box>
            ) : (
              <Text color={PALETTE.err}>不可回退：{rewindPreview.result.error ?? "SDK 报告无法恢复该检查点"}</Text>
            )}
          </Box>
        ) : checkpoints.length === 0 && !loading ? (
          <Text color={PALETTE.subtext}>当前会话没有可回退的 SDK 文件检查点记录。</Text>
        ) : (
          <Box flexDirection="column">
            {checkpoints.slice(0, 10).map((cp, idx) => {
              const active = idx === cursor;
              return (
                <Text key={cp.userMessageId} wrap="truncate-end">
                  <Text color={active ? PALETTE.accent : PALETTE.subtext}>{active ? "❯ " : "  "}</Text>
                  <Text color={PALETTE.text} bold={active}>
                    {fit(cp.preview || "(附件消息)", 44)}
                  </Text>{" "}
                  <Text color={PALETTE.subtext}>
                    ({cp.trackedFiles.length} 个跟踪文件 · Enter 预览变更)
                  </Text>
                </Text>
              );
            })}
          </Box>
        )}
      </Panel>
    );
  }

  if (kind === "btw") {
    return (
      <Panel title="旁白只读问答 (/btw · 不写会话转录、不打断运行中任务 · Esc 关闭)" focused>
        {btwHistory.slice(-3).map((entry, idx) => (
          <Box key={`${idx}:${entry.question.slice(0, 16)}`} flexDirection="column" marginBottom={0}>
            <Text color={PALETTE.accent} bold>
              问：{entry.question}
            </Text>
            <Text color={PALETTE.text}>答：{cleanSingleLine(entry.answer)}</Text>
          </Box>
        ))}
        {loading ? <Text color={PALETTE.warn}>◐ Claude 正在只读分析当前会话上下文…</Text> : null}
        {error ? <Text color={PALETTE.err}>⚠ {error}</Text> : null}
        <Box>
          <Text color={PALETTE.claude} bold>
            旁白提问 ▸{" "}
          </Text>
          <TextInput
            value={btwInput}
            onChange={setBtwInput}
            onSubmit={(val) => void askBtw(val)}
            focus={!loading}
            placeholder="输入想顺带确认的问题，按 Enter 发送…"
          />
        </Box>
      </Panel>
    );
  }

  if (kind === "extensions") {
    const mcpList = extensionsReport && extensionsReport.status !== "unavailable" ? extensionsReport.mcp : [];
    const pluginList = extensionsReport && extensionsReport.status !== "unavailable" ? extensionsReport.plugins : [];
    return (
      <Panel
        title="工作区 Git 状态与 MCP / 插件扩展控制 (Esc 关闭)"
        right="[r]重连选中MCP [R]重载插件(需活跃轮次)"
        focused
      >
        {loading ? <Text color={PALETTE.subtext}>正在读取 Git 与扩展状态…</Text> : null}
        {error ? <Text color={PALETTE.err}>⚠ {error}</Text> : null}

        {workspaceReport ? (
          workspaceReport.git.isGitRepo ? (
            <Box flexDirection="column" marginBottom={1}>
              <Text>
                <Text color={PALETTE.subtext}>Git 分支: </Text>
                <Badge label={workspaceReport.git.branch} tone="info" />{" "}
                <Badge
                  label={workspaceReport.git.dirty ? `${workspaceReport.git.files.length} 个变更文件` : "工作区干净"}
                  tone={workspaceReport.git.dirty ? "warn" : "ok"}
                />
              </Text>
              {workspaceReport.git.files.slice(0, 5).map((f) => (
                <Text key={f.path} color={PALETTE.subtext}>
                  {"  "}
                  {f.status} {f.path}
                  {f.additions !== undefined ? ` (+${f.additions}/-${f.deletions ?? 0})` : ""}
                </Text>
              ))}
            </Box>
          ) : (
            <Text color={PALETTE.subtext}>当前目录非 Git 仓库</Text>
          )
        ) : null}

        <Text color={PALETTE.subtext} bold>
          ── MCP 服务 ({extensionsReport?.status ?? "--"}) ──
        </Text>
        {mcpList.length === 0 ? (
          <Text color={PALETTE.subtext}>未配置或未加载 MCP 服务</Text>
        ) : (
          mcpList.map((srv, idx) => {
            const active = idx === cursor;
            const tone: Tone =
              srv.status === "connected" || srv.status === "configured"
                ? "ok"
                : srv.status === "failed" || srv.status === "needs-auth"
                  ? "err"
                  : "muted";
            return (
              <Text key={srv.name}>
                <Text color={active ? PALETTE.accent : PALETTE.subtext}>{active ? "❯ " : "  "}</Text>
                <Text color={PALETTE.text} bold={active}>{fit(srv.name, 22)}</Text>{" "}
                <Badge label={srv.status} tone={tone} />
                {srv.source ? <Text color={PALETTE.subtext}> ({srv.source})</Text> : null}
              </Text>
            );
          })
        )}

        {pluginList.length > 0 ? (
          <Text color={PALETTE.subtext}>
            插件 ({pluginList.length})：{pluginList.map((p) => p.name).join(", ")}
          </Text>
        ) : null}
      </Panel>
    );
  }

  if (kind === "rename") {
    return (
      <Panel title="重命名当前会话 (SDK renameSession · Enter 保存 · Esc 取消)" focused>
        {error ? <Text color={PALETTE.err}>⚠ {error}</Text> : null}
        <Box>
          <Text color={PALETTE.accent} bold>
            新标题 ▸{" "}
          </Text>
          <TextInput
            value={titleDraft}
            onChange={setTitleDraft}
            focus={!loading}
            onSubmit={(val) => {
              const trimmed = val.trim();
              if (!trimmed || !api?.renameSession) return;
              setLoading(true);
              void api
                .renameSession(sessionId, trimmed)
                .then(() => {
                  onSessionRenamed(trimmed);
                  onStatusMessage(`✓ 会话标题已更新为 "${trimmed}"`, "ok");
                  onClose();
                })
                .catch((err) => {
                  setError(err instanceof Error ? err.message : String(err));
                  setLoading(false);
                });
            }}
          />
        </Box>
      </Panel>
    );
  }

  // kind === "fork"
  return (
    <Panel title="从当前历史创建分支会话 (SDK forkSession · 留空自动命名 · Enter 分支并跳转)" focused>
      {error ? <Text color={PALETTE.err}>⚠ {error}</Text> : null}
      <Box>
        <Text color={PALETTE.accent} bold>
          分支标题(可选) ▸{" "}
        </Text>
        <TextInput
          value={titleDraft}
          onChange={setTitleDraft}
          focus={!loading}
          placeholder="直接按 Enter 自动生成标题并切换到新分支…"
          onSubmit={(val) => {
            if (!api?.forkSession) return;
            setLoading(true);
            void api
              .forkSession(sessionId, val.trim() || undefined)
              .then((res) => {
                onStatusMessage(`✓ 已分支到新会话 ${shortId(res.sessionId)}`, "ok");
                onSessionForked(res.sessionId, res.title);
                onClose();
              })
              .catch((err) => {
                setError(err instanceof Error ? err.message : String(err));
                setLoading(false);
              });
          }}
        />
      </Box>
    </Panel>
  );
}
