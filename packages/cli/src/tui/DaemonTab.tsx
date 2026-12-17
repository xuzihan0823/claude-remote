import React, { useEffect, useState } from "react";
import { Box, Text, useInput } from "ink";
import TextInput from "./SafeTextInput.js";
import type { ConfigField, ConfigValue } from "../config.js";
import { fit } from "../format.js";
import type { DaemonSnapshot, TuiDeps } from "./deps.js";
import { useMouseScroll } from "./mouse-scroll.js";
import {
  Badge,
  cleanSingleLine,
  KeyHintBar,
  KeyValueRow,
  PALETTE,
  Panel,
  useLockGlobalShortcuts,
  type Tone,
} from "./palette.js";
import type { DaemonHealthView } from "./telemetry.js";

type DaemonFocus = "config" | "logs";

type DaemonModal =
  | { kind: "none" }
  | { kind: "editConfig"; item: ConfigValue; draft: string }
  | { kind: "confirmStop" }
  | { kind: "confirmRotateToken" };

export function DaemonTab({
  deps,
  snap,
  daemon,
  initialPane = "config",
  columns,
  rows,
  isActive,
  onRefreshSnapshot,
  onReloadCli,
}: {
  deps: TuiDeps;
  snap: DaemonSnapshot | undefined;
  daemon: DaemonHealthView;
  initialPane?: DaemonFocus;
  columns: number;
  rows: number;
  isActive: boolean;
  onRefreshSnapshot: () => void;
  onReloadCli: () => void;
}): React.JSX.Element {
  const [focusPane, setFocusPane] = useState<DaemonFocus>(initialPane);
  const [configs, setConfigs] = useState<ConfigValue[]>(() => isActive || initialPane === "config" ? deps.config.read() : []);
  const [selectedConfigIdx, setSelectedConfigIdx] = useState(0);
  const [logs, setLogs] = useState<string[]>([]);
  const [logScrollFromBottom, setLogScrollFromBottom] = useState(0);
  const [modal, setModal] = useState<DaemonModal>({ kind: "none" });
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; tone: Tone } | undefined>(undefined);

  useLockGlobalShortcuts(modal.kind !== "none");

  // 每 2 秒自动同步 daemon.log 尾部
  useEffect(() => {
    if (!isActive && initialPane !== "logs") return;
    setLogs(deps.readLogTail(120));
    const timer = setInterval(() => {
      setLogs(deps.readLogTail(120));
    }, 2000);
    return () => clearInterval(timer);
  }, [deps, isActive, initialPane]);

  const reloadConfigs = (): void => {
    setConfigs(deps.config.read());
  };

  const compact = !isActive || rows < 30;
  const wide = columns >= 96 && !compact;
  const panelLines = Math.max(1, rows - 9);
  const logVisibleLines = isActive ? Math.max(2, rows - (compact ? 16 : 20)) : panelLines;

  useMouseScroll(
    (ev) => {
      if (modal.kind !== "none") return;
      if (focusPane === "logs") {
        setLogScrollFromBottom((cur) => {
          const maxScroll = Math.max(0, logs.length - logVisibleLines);
          return ev.direction === "up" ? Math.min(maxScroll, cur + ev.lines) : Math.max(0, cur - ev.lines);
        });
      } else {
        setSelectedConfigIdx((idx) =>
          ev.direction === "up" ? Math.max(0, idx - 1) : Math.min(Math.max(0, configs.length - 1), idx + 1),
        );
      }
    },
    isActive && modal.kind === "none",
  );

  const runDaemonAction = async (label: string, fn: () => Promise<boolean | void>): Promise<void> => {
    if (!deps.control.available) {
      setFeedback({ text: "当前运行环境不支持直接托管启停 Daemon", tone: "warn" });
      return;
    }
    setBusy(true);
    setFeedback({ text: `正在${label}…`, tone: "info" });
    try {
      const ok = await fn();
      setLogs(deps.readLogTail(120));
      onRefreshSnapshot();
      setFeedback({
        text: ok === false ? `✗ ${label}后 Daemon 未在时限内响应，请检查右侧日志` : `✓ 已完成：${label}`,
        tone: ok === false ? "err" : "ok",
      });
    } catch (error) {
      setLogs(deps.readLogTail(120));
      setFeedback({ text: `${label}失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const applyConfigEdit = async (field: ConfigField, rawValue: string): Promise<void> => {
    try {
      deps.config.set(field, rawValue);
    } catch (error) {
      setFeedback({ text: error instanceof Error ? error.message : String(error), tone: "err" });
      return;
    }
    setModal({ kind: "none" });
    reloadConfigs();

    if (field.hosting) {
      const wantOn = rawValue.trim() === "on";
      if (deps.control.setAutostart) {
        await runDaemonAction(wantOn ? "开启 launchd 开机自启" : "切换为随 cr 运行", () =>
          deps.control.setAutostart!(wantOn),
        );
      } else {
        onReloadCli();
      }
      return;
    }

    if (field.affectsCli) {
      setBusy(true);
      setFeedback({ text: `已保存 ${field.label}，正在用新地址/端口重启 Daemon 并重连…`, tone: "info" });
      try {
        if (deps.control.restartConfigured) {
          await deps.control.restartConfigured();
        } else {
          await deps.control.restart();
        }
      } finally {
        setBusy(false);
      }
      onReloadCli();
      return;
    }

    await runDaemonAction(`保存 ${field.label} 并重启 Daemon 生效`, () => deps.control.restart());
  };

  const toggleAutostartShortcut = async (): Promise<void> => {
    const field = configs.find((c) => c.field.key === "AUTOSTART")?.field;
    if (!field) return;
    const current = configs.find((c) => c.field.key === "AUTOSTART")?.value ?? "off";
    const next = current === "on" ? "off" : "on";
    await applyConfigEdit(field, next);
  };

  const confirmTokenRotation = async (): Promise<void> => {
    setModal({ kind: "none" });
    setBusy(true);
    setFeedback({ text: "正在轮换 BRIDGE_TOKEN 并重启 Daemon…", tone: "warn" });
    try {
      deps.config.rotateToken();
      if (deps.control.restartConfigured) {
        await deps.control.restartConfigured();
      } else {
        await deps.control.restart();
      }
    } finally {
      setBusy(false);
    }
    onReloadCli();
  };

  useInput((input, key) => {
    if (modal.kind === "editConfig") {
      if (key.escape) setModal({ kind: "none" });
      return;
    }
    if (modal.kind === "confirmStop") {
      if (input === "y" || input === "Y" || key.return) {
        setModal({ kind: "none" });
        void runDaemonAction("停止 Daemon", () => deps.control.down());
      } else if (input === "n" || input === "N" || key.escape) {
        setModal({ kind: "none" });
      }
      return;
    }
    if (modal.kind === "confirmRotateToken") {
      if (input === "y" || input === "Y") {
        void confirmTokenRotation();
      } else if (input === "n" || input === "N" || key.escape) {
        setModal({ kind: "none" });
      }
      return;
    }

    if (busy) return;

    if (input === "[" || input === "]" || key.leftArrow || key.rightArrow || input === "h" || input === "l") {
      setFocusPane((p) => (p === "config" ? "logs" : "config"));
      return;
    }

    if (focusPane === "config") {
      if (key.upArrow || input === "k") {
        setSelectedConfigIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (key.downArrow || input === "j") {
        setSelectedConfigIdx((i) => Math.min(Math.max(0, configs.length - 1), i + 1));
        return;
      }
      if (key.return || input === "e") {
        const chosen = configs[selectedConfigIdx];
        if (!chosen) return;
        if (chosen.field.key === "AUTOSTART") {
          void toggleAutostartShortcut();
          return;
        }
        setModal({ kind: "editConfig", item: chosen, draft: chosen.value ?? "" });
        return;
      }
      if (input === "d") {
        const chosen = configs[selectedConfigIdx];
        if (chosen && chosen.value !== undefined) {
          void applyConfigEdit(chosen.field, "");
        }
        return;
      }
    } else {
      const maxScroll = Math.max(0, logs.length - logVisibleLines);
      if (key.upArrow || input === "k") {
        setLogScrollFromBottom((s) => Math.min(maxScroll, s + 1));
        return;
      }
      if (key.downArrow || input === "j") {
        setLogScrollFromBottom((s) => Math.max(0, s - 1));
        return;
      }
      if (key.pageUp) {
        setLogScrollFromBottom((s) => Math.min(maxScroll, s + logVisibleLines));
        return;
      }
      if (key.pageDown) {
        setLogScrollFromBottom((s) => Math.max(0, s - logVisibleLines));
        return;
      }
      if (input === "G") {
        setLogScrollFromBottom(0);
        return;
      }
    }

    // 全局 Daemon 生命周期控制键
    if (input === "u") {
      void runDaemonAction("启动 Daemon", () => deps.control.up());
      return;
    }
    if (input === "R") {
      void runDaemonAction("重启 Daemon", () => deps.control.restart());
      return;
    }
    if (input === "x") {
      setModal({ kind: "confirmStop" });
      return;
    }
    if (input === "a") {
      void toggleAutostartShortcut();
      return;
    }
    if (input === "K") {
      setModal({ kind: "confirmRotateToken" });
      return;
    }
    if (input === "r") {
      reloadConfigs();
      setLogs(deps.readLogTail(120));
      onRefreshSnapshot();
      setFeedback({ text: "✓ 已刷新 Daemon 状态、配置与日志", tone: "info" });
    }
  }, { isActive });

  const selectedConfig = configs[selectedConfigIdx];
  const configLimit = isActive ? Math.max(1, rows - (compact ? 18 : 22)) : panelLines;
  const configStart = Math.floor(selectedConfigIdx / configLimit) * configLimit;
  const endIdx = Math.max(0, logs.length - logScrollFromBottom);
  const startIdx = Math.max(0, endIdx - logVisibleLines);
  const visibleLogs = logs.slice(startIdx, endIdx);
  const autostartVal = configs.find((c) => c.field.key === "AUTOSTART")?.value ?? "off";

  return (
    <Box flexDirection="column" flexGrow={1}>
      {modal.kind === "editConfig" ? (
        <Panel
          title={`修改配置 ${modal.item.field.key} (${modal.item.field.label}) — 留空恢复默认 (${modal.item.field.fallback}) · Esc 取消`}
          focused
        >
          <Text color={PALETTE.subtext}>{modal.item.field.hint}</Text>
          <Box>
            <Text color={PALETTE.accent} bold>
              {modal.item.field.alias} ▸{" "}
            </Text>
            <TextInput
              value={modal.draft}
              onChange={(draft) => setModal({ ...modal, draft })}
              onSubmit={(draft) => void applyConfigEdit(modal.item.field, draft)}
              placeholder={`默认：${modal.item.field.fallback}`}
            />
          </Box>
        </Panel>
      ) : null}

      {modal.kind === "confirmStop" ? (
        <Panel title="确认停止 Daemon" tone="warn" focused>
          <Text color={PALETTE.text}>停止后手机客户端与本控制台将无法驱动会话，可随时按 [u] 重新拉起。</Text>
          <Text color={PALETTE.warn}>按 [y / Enter] 确认停止，按 [n / Esc] 取消</Text>
        </Panel>
      ) : null}

      {modal.kind === "confirmRotateToken" ? (
        <Panel title="确认轮换访问令牌 (BRIDGE_TOKEN)" tone="err" focused>
          <Text color={PALETTE.text}>生成新令牌后旧令牌立即失效，所有已配对的 iPhone 都必须重新扫码配对。</Text>
          <Text color={PALETTE.err}>按 [y] 确认轮换并重启 Daemon，按 [n / Esc] 取消</Text>
        </Panel>
      ) : null}

      {/* 顶部：Daemon 全量运行态诊断卡 */}
      <Panel
        title={compact ? "Daemon 运行状态" : "Daemon 进程与安全边界状态"}
        right={wide ? "[u]启动  [R]重启  [x]停止  [a]切换开机自启  [K]轮换Token" : daemon.endpointText}
        tone={daemon.state === "running" ? "ok" : daemon.tone}
      >
        {compact ? (
          <Box flexDirection="column">
            <Text wrap="truncate-end">{daemon.pidText} · 运行时长 {daemon.uptimeText} · {daemon.hostingLabel} · {daemon.versionText} · Claude CLI {daemon.claudeVersionText}</Text>
            <Text wrap="truncate-end"><Badge label={daemon.adminSocketText} tone={daemon.adminSocketTone} /> · <Badge label={daemon.wsText} tone={daemon.wsTone} /></Text>
            {daemon.alert && <Text color={PALETTE.err} wrap="truncate-end">{cleanSingleLine(daemon.alert)}</Text>}
          </Box>
        ) : <Box flexDirection={wide ? "row" : "column"} columnGap={4}>
          <Box flexDirection="column" flexGrow={1}>
            <Box columnGap={2}>
              <Badge label={daemon.badge} tone={daemon.tone} />
              <Text color={PALETTE.text}>
                版本 {daemon.versionText} · Claude CLI {daemon.claudeVersionText}
              </Text>
            </Box>
            <KeyValueRow
              label="托管与进程"
              value={`${daemon.hostingLabel} · ${daemon.pidText} · 运行时长 ${daemon.uptimeText}${
                snap?.launchd.loaded
                  ? ` (launchd state=${snap.launchd.state ?? "running"}, runs=${snap.launchd.runs ?? 1}${
                      snap.launchd.lastExitCode ? `, lastExit=${snap.launchd.lastExitCode}` : ""
                    })`
                  : ""
              }`}
              labelWidth={13}
            />
            <KeyValueRow
              label="开机自启"
              value={autostartVal === "on" ? "● 已开启 (launchd 常驻，关终端不停)" : "○ 已关闭 (随 cr 启动，退出 cr 自动停止)"}
              labelWidth={13}
              valueTone={autostartVal === "on" ? "ok" : "info"}
            />
            <KeyValueRow
              label="安装标识"
              value={snap?.daemonId ?? snap?.connect?.daemonId ?? "（Daemon 启动后读取）"}
              labelWidth={13}
              dimValue
            />
          </Box>

          <Box flexDirection="column" flexGrow={1}>
            <KeyValueRow label="业务监听" value={`${deps.baseUrl} (配置监听 ${daemon.endpointText})`} labelWidth={13} />
            <KeyValueRow
              label="管理 Socket"
              value={`${daemon.adminSocketText}${deps.envMeta ? ` (${deps.envMeta.adminSocketPath})` : ""}`}
              labelWidth={13}
              valueTone={daemon.adminSocketTone}
            />
            <KeyValueRow
              label="端到端加密"
              value={
                deps.e2eeEnabled
                  ? `● E2EE v1 已启用${deps.envMeta?.e2eePublicKey ? ` (公钥 ${deps.envMeta.e2eePublicKey.slice(0, 12)}…)` : ""} · ${daemon.wsText}`
                  : `○ 未配置私钥 · ${daemon.wsText}`
              }
              labelWidth={13}
              valueTone={daemon.wsTone}
            />
            {deps.envMeta ? (
              <KeyValueRow
                label="配置与日志"
                value={`${deps.envMeta.envFile} · Token来源:${deps.envMeta.tokenSource}`}
                labelWidth={13}
                dimValue
              />
            ) : null}
          </Box>
        </Box>}
      </Panel>

      {/* 小窗口仅显示当前面板，保留诊断和快捷键。 */}
      <Box flexDirection={wide ? "row" : "column"} flexGrow={1} columnGap={1}>
        {(wide || focusPane === "config") && <Panel
          title="Daemon 配置项 (.env)"
          right={isActive ? "Enter 编辑 · d 恢复默认" : ""}
          focused={isActive && focusPane === "config" && modal.kind === "none"}
          {...(wide ? { width: Math.floor(columns * 0.46) } : {})}
        >
          <Box flexDirection="column">
            {configs.slice(configStart, configStart + configLimit).map((item, idx) => {
              const active = idx + configStart === selectedConfigIdx;
              const hideUrl = !isActive && (item.field.key === "BARK_URL" || item.field.key === "NTFY_URL");
              const shown = hideUrl && item.value ? "已配置" : item.value ?? `${item.field.fallback} (默认)`;
              return (
                <Text key={item.field.key} wrap="truncate-end">
                  <Text color={active ? PALETTE.accent : PALETTE.subtext} bold={active}>
                    {active ? "❯ " : "  "}
                  </Text>
                  <Text color={active ? PALETTE.text : PALETTE.subtext} bold={active}>
                    {fit(item.field.label, 18)}
                  </Text>{" "}
                  <Text color={item.value !== undefined ? PALETTE.ok : PALETTE.subtext} dimColor={item.value === undefined}>
                    {shown}
                  </Text>
                </Text>
              );
            })}
            {isActive && selectedConfig ? (
              <Box marginTop={compact ? 0 : 1} flexDirection="column">
                <Text color={PALETTE.accent}>
                  {selectedConfig.field.key} (cr config set {selectedConfig.field.alias})
                </Text>
                <Text color={PALETTE.subtext}>{selectedConfig.field.hint}</Text>
              </Box>
            ) : null}
          </Box>
        </Panel>}

        {(wide || focusPane === "logs") && <Panel
          title={isActive ? `Daemon 实时日志 (${deps.envMeta?.logFile ?? "daemon.log"})` : "Daemon 实时日志"}
          right={logScrollFromBottom > 0 ? `向上回看 ${logScrollFromBottom} 行 (G 回到底部)` : "实时跟随最新输出"}
          focused={isActive && focusPane === "logs" && modal.kind === "none"}
          flexGrow={1}
        >
          {visibleLogs.length === 0 ? (
            <Text color={PALETTE.subtext}>（日志文件暂无内容）</Text>
          ) : (
            <Box flexDirection="column">
              {visibleLogs.map((line, idx) => {
                const cleaned = cleanSingleLine(line);
                const isErr = /error|fail|exception|✗|EADDRINUSE/i.test(cleaned);
                return (
                  <Text
                    key={`${startIdx + idx}:${cleaned.slice(0, 24)}`}
                    color={isErr ? PALETTE.err : PALETTE.subtext}
                    wrap="truncate-end"
                  >
                    {cleaned}
                  </Text>
                );
              })}
            </Box>
          )}
        </Panel>}
      </Box>

      {isActive && <KeyHintBar
        {...(feedback ? { status: feedback.text, statusTone: feedback.tone } : {})}
        hints={[
          { key: "u", label: "启动 Daemon", tone: "ok" },
          { key: "R", label: "重启 Daemon" },
          { key: "x", label: "停止 Daemon", tone: "warn" },
          { key: "a", label: `开机自启(${autostartVal})` },
          { key: "←/→", label: "切配置/日志" },
          ...(focusPane === "config" ? [{ key: "Enter", label: "修改配置项" }, { key: "d", label: "恢复默认" }] : [{ key: "↑↓", label: "滚动日志" }]),
          { key: "K", label: "轮换 Token" },
        ]}
      />}
    </Box>
  );
}
