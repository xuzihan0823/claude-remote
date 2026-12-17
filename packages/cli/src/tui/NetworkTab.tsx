import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { setTimeout as delay } from "node:timers/promises";
import { Box, Text, useInput } from "ink";
import TextInput from "./SafeTextInput.js";
import { pairPayload } from "../daemon-control.js";
import { maskSecretValue } from "../relay.js";
import { deviceAuthLink, runningBase } from "../tailscale-embedded.js";
import type { TailscaleStatus } from "../api.js";
import type { DaemonSnapshot, PairingDetails, TuiDeps } from "./deps.js";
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
  classifyCandidateBases,
  deriveEmbeddedTailscale,
  type RelayOverviewModel,
} from "./telemetry.js";

export type NetworkFocusSection = "relays" | "tailscale" | "pair";

type RelayModal =
  | { kind: "none" }
  | { kind: "addUrl"; url: string }
  | { kind: "addSecret"; url: string; secret: string; isUpdate?: boolean }
  | { kind: "confirmRemove"; url: string }
  | { kind: "confirmRemoveAll" }
  | { kind: "confirmTailscaleOff" };

const PAIR_ACTIONS = ["toggleToken", "copyUri", "refreshPair"] as const;

export function NetworkTab({
  deps,
  snap,
  relays,
  initialSection = "relays",
  columns,
  rows,
  isActive,
  onRefreshSnapshot,
}: {
  deps: TuiDeps;
  snap: DaemonSnapshot | undefined;
  relays: RelayOverviewModel;
  initialSection?: NetworkFocusSection;
  columns: number;
  rows: number;
  isActive: boolean;
  onRefreshSnapshot: () => void;
}): React.JSX.Element {
  const [section, setSection] = useState<NetworkFocusSection>(initialSection);
  const [selectedRelayIdx, setSelectedRelayIdx] = useState(0);
  const [pairActionIdx, setPairActionIdx] = useState(0);
  const [revealedToken, setRevealedToken] = useState<string | undefined>();
  const [revealRelaySecrets, setRevealRelaySecrets] = useState(false);
  const [modal, setModal] = useState<RelayModal>({ kind: "none" });

  const [pairing, setPairing] = useState<PairingDetails | undefined>(undefined);
  const revealToken = !!pairing && revealedToken === pairing.token;
  const [pairError, setPairError] = useState<string | undefined>(undefined);
  const [pairLoading, setPairLoading] = useState(false);
  const [pairRefresh, setPairRefresh] = useState(0);

  const [liveTs, setLiveTs] = useState<TailscaleStatus | undefined>(undefined);
  const [tsPolling, setTsPolling] = useState(false);
  const tsAbortRef = useRef<AbortController | undefined>(undefined);

  const [probeMap, setProbeMap] = useState<Record<string, { ok: boolean; latencyMs: number; detail: string }>>({});
  const [busy, setBusy] = useState(false);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<{ text: string; tone: Tone } | undefined>(undefined);

  const actionRef = useRef<AbortController | undefined>(undefined);
  useLockGlobalShortcuts(modal.kind !== "none" || tsPolling);

  useEffect(() => {
    if (selectedRelayIdx >= relays.rows.length) {
      setSelectedRelayIdx(Math.max(0, relays.rows.length - 1));
    }
  }, [relays.rows.length, selectedRelayIdx]);

  const loadPairInfo = useCallback(
    async (signal: AbortSignal) => {
      setPairLoading(true);
      try {
        const details = await deps.pair(signal);
        if (!signal.aborted) {
          setPairing(details);
          setPairError(details === undefined ? "当前没有可发布的配对地址" : undefined);
        }
      } catch (error) {
        if (!signal.aborted) {
          setPairing(undefined);
          setPairError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!signal.aborted) setPairLoading(false);
      }
    },
    [deps],
  );

  const changeSection = (next: NetworkFocusSection): void => {
    setRevealRelaySecrets(false);
    setRevealedToken(undefined);
    setFeedback(undefined);
    setSection(next);
  };

  // 配对信息包含令牌，侧栏经过设备时只显示快照中的通道。
  const snapshotBases = snap?.connect?.bases ?? [];
  useEffect(() => {
    if (!isActive || section !== "pair") {
      setPairing(undefined);
      return;
    }
    const controller = new AbortController();
    void loadPairInfo(controller.signal);
    return () => controller.abort();
  }, [isActive, section, loadPairInfo, pairRefresh, snap?.reachable, snapshotBases.join(","), snap?.embedded?.base]);

  useEffect(() => {
    if (tsPolling) return;
    setLiveTs(undefined);
    // 总览快照不携带授权链接，重新打开面板时从本机管理端点读取。
    if (section !== "tailscale" || !deps.embedded || (snap?.embedded && snap.embedded.state !== "needs-login")) return;
    const controller = new AbortController();
    void deps.embedded.status(controller.signal).then((st) => {
      if (!controller.signal.aborted) setLiveTs(st);
    }).catch(() => {});
    return () => controller.abort();
  }, [section, deps.embedded, snap, tsPolling]);

  useEffect(() => {
    return () => {
      tsAbortRef.current?.abort();
      actionRef.current?.abort();
    };
  }, []);

  const embeddedView = useMemo(
    () =>
      deriveEmbeddedTailscale({
        supported: Boolean(deps.embedded),
        snap,
        ...(liveTs ? { liveStatus: liveTs } : {}),
      }),
    [deps.embedded, snap, liveTs],
  );

  const authLink = section === "tailscale" && liveTs ? deviceAuthLink(liveTs) : undefined;

  const candidateBases = pairing?.bases ?? snapshotBases;
  const channelReport = useMemo(() => {
    const embBase = pairing?.embeddedTailscaleBase ?? embeddedView.base;
    return classifyCandidateBases({
      bases: candidateBases,
      ...(embBase ? { embeddedBase: embBase } : {}),
      ...(deps.listenHost ? { listenHost: deps.listenHost } : {}),
      relays: relays.rows,
    });
  }, [candidateBases, pairing?.embeddedTailscaleBase, embeddedView.base, deps.listenHost, relays.rows]);

  const selectedRelay = relays.rows[selectedRelayIdx];

  const runRelayCommand = async (args: string[], successPrefix?: string): Promise<void> => {
    setBusy(true);
    const collected: string[] = [];
    setLogLines([]);
    const controller = new AbortController();
    actionRef.current = controller;
    try {
      const code = await deps.relay(
        args,
        (line) => {
          collected.push(line);
          setLogLines([...collected.slice(-5)]);
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      onRefreshSnapshot();
      const lastLine = collected[collected.length - 1] ?? "";
      setFeedback({
        text: code === 0 ? (successPrefix ?? (lastLine || "✓ Relay 配置已更新并同步")) : (lastLine || "✗ Relay 操作未成功"),
        tone: code === 0 ? "ok" : "err",
      });
    } catch (error) {
      setFeedback({ text: `Relay 操作失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const pingSelectedRelay = async (): Promise<void> => {
    if (!selectedRelay) return;
    if (!deps.probeRelayUrl) {
      await runRelayCommand(["status"]);
      return;
    }
    setBusy(true);
    setFeedback({ text: `正在探测 ${selectedRelay.url}/healthz …`, tone: "info" });
    const controller = new AbortController();
    actionRef.current = controller;
    const start = Date.now();
    try {
      const res = await deps.probeRelayUrl(selectedRelay.url, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]));
      if (controller.signal.aborted) return;
      setProbeMap((prev) => ({ ...prev, [selectedRelay.url]: res }));
      setFeedback({
        text: res.ok
          ? `✓ ${selectedRelay.url} 健康检查通过 (${res.latencyMs} ms)`
          : `✗ ${selectedRelay.url} 探测失败：${res.detail}`,
        tone: res.ok ? "ok" : "err",
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      const detail = error instanceof Error ? error.message : String(error);
      const latencyMs = Date.now() - start;
      setProbeMap((prev) => ({ ...prev, [selectedRelay.url]: { ok: false, latencyMs, detail } }));
      setFeedback({ text: `HTTP 探测失败：${detail}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  // 一键快速启动并连接内置 Tailscale（自动弹授权页 + 1s 轮询直到拿到 100.64/10 地址）
  const startEmbeddedTailscaleConnect = async (): Promise<void> => {
    const embedded = deps.embedded;
    if (!embedded) {
      setFeedback({ text: "当前平台不支持内置 Tailscale 节点", tone: "warn" });
      return;
    }
    tsAbortRef.current?.abort();
    const controller = new AbortController();
    tsAbortRef.current = controller;
    setTsPolling(true);
    setFeedback({ text: "正在启用内置 Tailscale 节点…", tone: "info" });

    try {
      let st = await embedded.login(controller.signal);
      if (controller.signal.aborted) return;
      setLiveTs(st);
      let openedUrl: string | undefined;

      const deadline = Date.now() + 300_000;
      while (!runningBase(st) && !controller.signal.aborted) {
        if (st.state === "unavailable" || st.state === "disabled") {
          setFeedback({
            text: st.error ?? "内置 Tailscale 未能启动（请确认已构建或安装 cr-tailscale-helper）",
            tone: "err",
          });
          setTsPolling(false);
          return;
        }
        const link = deviceAuthLink(st);
        if (link && link !== openedUrl) {
          openedUrl = link;
          await embedded.openBrowser(link, controller.signal).catch(() => {});
          setFeedback({
            text: "已在浏览器打开 Tailscale 官方设备授权页，完成登录后将自动接通…",
            tone: "warn",
          });
        }
        if (Date.now() >= deadline) {
          setFeedback({ text: "等待内置 Tailscale 授权超时，可再次按 [t] 重试", tone: "warn" });
          setTsPolling(false);
          return;
        }
        await delay(1000, undefined, { signal: controller.signal });
        st = await embedded.status(controller.signal);
        if (controller.signal.aborted) return;
        setLiveTs(st);
      }

      if (!controller.signal.aborted) {
        const readyUrl = runningBase(st);
        setFeedback({
          text: `✓ 内置 Tailscale 已快速接通：${readyUrl ?? st.base ?? ""}`,
          tone: "ok",
        });
        onRefreshSnapshot();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setFeedback({ text: `内置 Tailscale 连接失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
      }
    } finally {
      if (!controller.signal.aborted) setTsPolling(false);
    }
  };

  const turnOffEmbeddedTailscale = async (): Promise<void> => {
    if (!deps.embedded) return;
    tsAbortRef.current?.abort();
    setTsPolling(false);
    setBusy(true);
    try {
      const st = await deps.embedded.off(AbortSignal.timeout(8000));
      setLiveTs(st);
      setModal({ kind: "none" });
      onRefreshSnapshot();
      setFeedback({ text: "✓ 已关闭内置 Tailscale 节点，并通知在线客户端更新通道", tone: "ok" });
    } catch (error) {
      setFeedback({ text: `关闭内置 Tailscale 失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const runSystemTailscaleServe = async (): Promise<void> => {
    setBusy(true);
    setFeedback({ text: "正在检测系统 Tailscale 直连与 HTTPS Serve 配置…", tone: "info" });
    try {
      const result = await deps.configureTailscale(
        (line) => setFeedback({ text: line, tone: "info" }),
        AbortSignal.timeout(45_000),
      );
      onRefreshSnapshot();
      setFeedback({
        text: `✓ 系统 Tailscale 通道已就绪：${result.base}${result.refreshed ? "（已通知在线设备）" : ""}`,
        tone: "ok",
      });
    } catch (error) {
      setFeedback({ text: `系统 Tailscale 配置未完成：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
    } finally {
      setBusy(false);
    }
  };

  const triggerPairAction = async (action: (typeof PAIR_ACTIONS)[number]): Promise<void> => {
    if (action === "toggleToken") {
      if (pairing) setRevealedToken(revealToken ? undefined : pairing.token);
      return;
    }
    if (action === "copyUri") {
      if (!pairing || !deps.copyToClipboard) {
        setFeedback({ text: "当前无可复制的配对信息", tone: "warn" });
        return;
      }
      const daemonId = snap?.daemonId ?? snap?.connect?.daemonId;
      const copyTarget = daemonId
        ? pairPayload({ bases: pairing.bases, token: pairing.token, daemonId })
        : (pairing.bases[0] ?? "");
      if (!copyTarget) {
        setFeedback({ text: "当前无可复制的通道地址", tone: "warn" });
        return;
      }
      try {
        await deps.copyToClipboard(copyTarget);
        setFeedback({
          text: daemonId
            ? "✓ 已复制完整配对链接 (claude-remote://setup?...) 到剪贴板"
            : `✓ 已复制首选通道地址 (${copyTarget}) 到剪贴板`,
          tone: "ok",
        });
      } catch (error) {
        setFeedback({ text: `复制失败：${error instanceof Error ? error.message : String(error)}`, tone: "err" });
      }
      return;
    }
    if (action === "refreshPair") {
      const controller = new AbortController();
      actionRef.current = controller;
      setBusy(true);
      const refreshed = await deps.refreshChannels?.(controller.signal).catch(() => false);
      if (controller.signal.aborted) return;
      setBusy(false);
      onRefreshSnapshot();
      setPairRefresh((value) => value + 1);
      setFeedback(refreshed === false ? { text: "无法重新枚举本机网络接口", tone: "warn" } : undefined);
    }
  };

  useInput((input, key) => {
    // 弹窗处理
    if (modal.kind === "addUrl" || modal.kind === "addSecret") {
      if (key.escape) setModal({ kind: "none" });
      return;
    }
    if (modal.kind === "confirmRemove") {
      if (input === "y" || input === "Y" || key.return) {
        const targetUrl = modal.url;
        setModal({ kind: "none" });
        void runRelayCommand(["remove", targetUrl], `✓ 已移除 Relay ${targetUrl}（保留设备身份）`);
      } else if (input === "n" || input === "N" || key.escape) {
        setModal({ kind: "none" });
      }
      return;
    }
    if (modal.kind === "confirmRemoveAll") {
      if (input === "y" || input === "Y") {
        setModal({ kind: "none" });
        void runRelayCommand(["remove", "--all"], "✓ 已清空全部 Relay 配置与设备私钥");
      } else if (input === "n" || input === "N" || key.escape) {
        setModal({ kind: "none" });
      }
      return;
    }
    if (modal.kind === "confirmTailscaleOff") {
      if (input === "y" || input === "Y" || key.return) {
        void turnOffEmbeddedTailscale();
      } else if (input === "n" || input === "N" || key.escape) {
        setModal({ kind: "none" });
      }
      return;
    }

    if (busy) return;

    // 取消正在等待的 Tailscale 轮询
    if (key.escape && tsPolling) {
      tsAbortRef.current?.abort();
      setTsPolling(false);
      setFeedback({ text: "已停止等待内置 Tailscale 授权（后台仍保留启用状态）", tone: "info" });
      return;
    }

    if (tsPolling && input !== "o" && input !== "c") return;

    // 在配对面板内：左右键切换配对操作按钮，保持 ❯ 显示令牌 / ❯ 隐藏令牌 直观可控
    if (section === "pair" && (key.leftArrow || key.rightArrow)) {
      setPairActionIdx((idx) =>
        key.rightArrow
          ? (idx + 1) % PAIR_ACTIONS.length
          : (idx - 1 + PAIR_ACTIONS.length) % PAIR_ACTIONS.length,
      );
      return;
    }

    // 区块切换：[ / ] 或 h / l（在非 pair 面板时左右键也能切区块）
    const previous = input === "[" || (section !== "pair" && key.leftArrow) || input === "h";
    const next = input === "]" || (section !== "pair" && key.rightArrow) || input === "l";
    if (previous || next) {
      const order: NetworkFocusSection[] = ["relays", "tailscale", "pair"];
      const idx = order.indexOf(section);
      changeSection(order[(idx + (previous ? -1 : 1) + order.length) % order.length] ?? "relays");
      return;
    }

    // 上下移动（Relay 列表）
    if (section === "relays" && (key.upArrow || input === "k")) {
      setFeedback(undefined);
      setSelectedRelayIdx((i) => Math.max(0, i - 1));
      return;
    }
    if (section === "relays" && (key.downArrow || input === "j")) {
      setFeedback(undefined);
      setSelectedRelayIdx((i) => Math.min(Math.max(0, relays.rows.length - 1), i + 1));
      return;
    }

    // 跨区块通用快捷键（在这个页面任何位置一键响应！）
    if (input === "t") {
      changeSection("tailscale");
      void startEmbeddedTailscaleConnect();
      return;
    }
    if (section === "tailscale" && input === "T") {
      if (embeddedView.enabled || embeddedView.state === "running") {
        setModal({ kind: "confirmTailscaleOff" });
      } else {
        setFeedback({ text: "内置 Tailscale 当前未启用", tone: "info" });
      }
      return;
    }
    if (input === "o" && authLink && deps.embedded) {
      void deps.embedded.openBrowser(authLink, AbortSignal.timeout(5000)).catch(() => {});
      setFeedback({ text: "已在浏览器重新打开 Tailscale 授权链接", tone: "info" });
      return;
    }
    if (input === "c" && authLink && deps.copyToClipboard) {
      void deps.copyToClipboard(authLink).then(
        () => setFeedback({ text: "✓ 已复制 Tailscale 授权链接", tone: "ok" }),
        () => setFeedback({ text: "复制授权链接失败", tone: "err" }),
      );
      return;
    }
    if (section === "tailscale" && input === "s") {
      void runSystemTailscaleServe();
      return;
    }
    if (section === "relays" && input === "a") {
      setModal({ kind: "addUrl", url: "" });
      return;
    }
    if (section === "relays" && input === "e" && selectedRelay && !selectedRelay.fromRuntimeOnly) {
      setModal({ kind: "addSecret", url: selectedRelay.url, secret: "", isUpdate: true });
      return;
    }
    if (section === "relays" && input === "d" && selectedRelay && !selectedRelay.fromRuntimeOnly) {
      setModal({ kind: "confirmRemove", url: selectedRelay.url });
      return;
    }
    if (section === "relays" && input === "D" && relays.configured) {
      setModal({ kind: "confirmRemoveAll" });
      return;
    }
    if (section === "relays" && input === "g" && relays.configured) {
      void runRelayCommand([relays.enabled ? "off" : "on"]);
      return;
    }
    if (section === "relays" && input === "p" && selectedRelay) {
      void pingSelectedRelay();
      return;
    }
    if (input === "v") {
      if (section === "pair") void triggerPairAction("toggleToken");
      else if (section === "relays") setRevealRelaySecrets((v) => !v);
      return;
    }
    if (input === "y") {
      if (section === "relays" && selectedRelay && deps.copyToClipboard) {
        const target = selectedRelay.mobileBase ?? selectedRelay.url;
        void deps.copyToClipboard(target).then(
          () => setFeedback({ text: `✓ 已复制 Relay 地址：${target}`, tone: "ok" }),
          () => setFeedback({ text: "复制失败", tone: "err" }),
        );
      } else if (section === "pair") {
        void triggerPairAction("copyUri");
      }
      return;
    }
    if (input === "r") {
      onRefreshSnapshot();
      if (section === "pair") setPairRefresh((value) => value + 1);
      setFeedback({ text: "已请求刷新连接状态", tone: "info" });
      return;
    }
    if (key.return) {
      if (section === "pair") {
        const action = PAIR_ACTIONS[pairActionIdx] ?? "toggleToken";
        void triggerPairAction(action);
      } else if (section === "tailscale") {
        void startEmbeddedTailscaleConnect();
      } else if (section === "relays") {
        if (relays.rows.length === 0) setModal({ kind: "addUrl", url: "" });
        else void pingSelectedRelay();
      }
    }
  }, { isActive });

  if (!isActive && section === "relays") {
    const available = rows - (relays.globalError ? 6 : 5);
    const gap = available >= 3 * relays.rows.length + 1 ? 1 : 0;
    const limit = Math.max(1, Math.floor((available - gap) / (2 + gap)));
    return (
      <Panel title={`Relay 节点 (${relays.rows.length})`} flexGrow={1}>
        <Text color={toneColor(relays.summaryTone)} wrap="truncate-end">{relays.summaryText}</Text>
        {relays.globalError && <Text color={PALETTE.err} wrap="truncate-end">{cleanSingleLine(relays.globalError)}</Text>}
        {relays.rows.slice(0, limit).map((row) => (
          <Box key={row.index} flexDirection="column" marginTop={gap}>
            <Text color={PALETTE.text} wrap="truncate-end" bold>
              {row === selectedRelay ? "❯ " : "  "}Relay #{row.index} · {cleanSingleLine(row.url)}
            </Text>
            <Text color={toneColor(row.liveTone)} wrap="truncate-end">  {cleanSingleLine(row.validationError ?? row.errorDetail ?? row.liveLabel)}</Text>
          </Box>
        ))}
        <Box marginTop={gap}>
          <Text color={PALETTE.subtext}>Tailscale  </Text>
          <Text color={toneColor(embeddedView.tone)} wrap="truncate-end">{embeddedView.badge}</Text>
        </Box>
      </Panel>
    );
  }

  const perPage = Math.max(1, Math.floor((rows - 15 - logLines.length) / (columns >= 96 ? 8 : 10)));
  const first = Math.floor(selectedRelayIdx / perPage) * perPage;

  return (
    <Box flexDirection="column" flexGrow={1}>
      {/* 模态表单：新增/编辑/删除 Relay 或关闭内置 Tailscale */}
      {modal.kind === "addUrl" ? (
        <Panel title="新增 / 更新自建 Relay 节点 — 第 1/2 步：输入服务器地址 (Esc 取消)" focused>
          <Box>
            <Text color={PALETTE.accent}>Relay URL ▸ </Text>
            <TextInput
              value={modal.url}
              onChange={(url) => setModal({ kind: "addUrl", url })}
              onSubmit={(url) => {
                const trimmed = url.trim();
                if (!trimmed) return;
                setModal({ kind: "addSecret", url: trimmed, secret: "" });
              }}
              placeholder="如 https://relay.example.com（本地测试可用 http://127.0.0.1:端口）"
            />
          </Box>
        </Panel>
      ) : null}

      {modal.kind === "addSecret" ? (
        <Panel
          title={`${modal.isUpdate ? "更新" : "配置"} Relay (${modal.url}) — 输入 RELAY_SECRET 密钥 (≥16 字符，Esc 取消)`}
          focused
        >
          <Box>
            <Text color={PALETTE.accent}>RELAY_SECRET ▸ </Text>
            <TextInput
              value={modal.secret}
              mask="•"
              onChange={(secret) => setModal({ ...modal, secret })}
              onSubmit={(secret) => {
                const trimmed = secret.trim();
                if (!trimmed) return;
                const url = modal.url;
                setModal({ kind: "none" });
                void runRelayCommand(["add", url, trimmed]);
              }}
              placeholder="粘贴与服务端一致的 RELAY_SECRET 后按 Enter 自动校验并热加载…"
            />
          </Box>
        </Panel>
      ) : null}

      {modal.kind === "confirmRemove" ? (
        <Panel title="确认删除单个 Relay 节点" tone="warn" focused>
          <Text color={PALETTE.text}>
            确定要移除 <Text color={PALETTE.accent} bold>{modal.url}</Text> 吗？（保留共享 RELAY_DEVICE_ID 与私钥，其余节点自动重排编号）
          </Text>
          <Text color={PALETTE.warn}>按 [y / Enter] 确认删除，按 [n / Esc] 取消</Text>
        </Panel>
      ) : null}

      {modal.kind === "confirmRemoveAll" ? (
        <Panel title="确认清空全部 Relay 配置与设备身份" tone="err" focused>
          <Text color={PALETTE.text}>
            将删除全部 <Text bold>RELAY_URL* / RELAY_SECRET* / RELAY_DEVICE_ID / RELAY_DEVICE_KEY</Text>。下次添加会生成新设备 ID。
          </Text>
          <Text color={PALETTE.err}>按 [y] 确认全部清空，按 [n / Esc] 取消</Text>
        </Panel>
      ) : null}

      {modal.kind === "confirmTailscaleOff" ? (
        <Panel title="确认关闭内置 Tailscale 节点" tone="warn" focused>
          <Text color={PALETTE.text}>关闭后将停止内置节点并从配对地址移除，已在线手机会自动同步剩余通道。</Text>
          <Text color={PALETTE.warn}>按 [y / Enter] 确认关闭，按 [n / Esc] 取消</Text>
        </Panel>
      ) : null}

      <Box flexDirection="column" flexGrow={1}>
        <Box paddingX={2} columnGap={3}>
          <Text color={section === "relays" ? PALETTE.accent : PALETTE.muted}>Relay</Text>
          <Text color={section === "tailscale" ? PALETTE.accent : PALETTE.muted}>Tailscale</Text>
          <Text color={section === "pair" ? PALETTE.accent : PALETTE.muted}>设备配对</Text>
        </Box>
        {section === "relays" && (
          <Panel
            title={`${columns < 65 ? "Relay 节点" : "Relay 节点配置明细"} (${selectedRelay ? selectedRelayIdx + 1 : 0}/${relays.rows.length})`}
            right={columns < 65 ? "↑↓ 选择 · p 探测" : "↑↓ 选择 · [p] HTTP 探测"}
            focused={section === "relays" && modal.kind === "none"}
          >
            {/* 全局共享 Relay 身份头 */}
            <Box flexDirection="column" marginBottom={rows >= 28 ? 1 : 0}>
              <Box columnGap={3} flexWrap="wrap">
                <Text>
                  <Text color={PALETTE.subtext}>总开关(RELAY_ENABLED): </Text>
                  <Badge label={relays.enabled ? "● on (已启用)" : "○ off (已停用)"} tone={relays.enabled ? "ok" : "muted"} />
                </Text>
                <Text>
                  <Text color={PALETTE.subtext}>状态汇总: </Text>
                  <Badge label={relays.summaryText} tone={relays.summaryTone} />
                </Text>
              </Box>
              <KeyValueRow
                label="设备 ID"
                value={relays.deviceId ? `${relays.deviceId}${columns >= 65 ? " (RELAY_DEVICE_ID)" : ""}` : "尚未生成（首次添加 Relay 时自动派生）"}
                labelWidth={12}
                valueTone={relays.deviceIdMismatch ? "err" : "info"}
              />
              <KeyValueRow
                label="设备私钥"
                value={
                  !relays.deviceKeyConfigured
                    ? "未配置 (RELAY_DEVICE_KEY)"
                    : revealRelaySecrets
                      ? `${relays.deviceKeyRaw ?? ""} (${relays.deviceKeyValid ? "有效" : "格式错误"})`
                      : `${relays.deviceKeyMasked ?? ""} (${relays.deviceKeyValid ? "格式有效 · 按 v 查看" : "格式错误"})`
                }
                labelWidth={12}
                valueTone={!relays.deviceKeyConfigured ? "muted" : relays.deviceKeyValid ? "ok" : "err"}
              />
              {relays.globalError ? (
                <Text color={PALETTE.err} bold>
                  ⚠ 全局配置错误：{relays.globalError}
                </Text>
              ) : null}
            </Box>

            {/* 每一个 Relay 的列表与当前选中节点的全量字段详情 */}
            {relays.rows.length === 0 ? (
              <Box flexDirection="column">
                <Text color={PALETTE.subtext}>当前未配置任何自建 Relay 节点。</Text>
                <Text color={PALETTE.accent}>按 [a] 输入服务器地址与 RELAY_SECRET 即可热加载接入（无需重启 Daemon）。</Text>
              </Box>
            ) : (
              <Box flexDirection="column">
                {relays.rows.slice(first, first + perPage).map((row) => {
                  const active = row === selectedRelay;
                  const probe = probeMap[row.url];
                  return (
                    <Box
                      key={`${row.index}:${row.url}`}
                      flexDirection="column"
                      borderStyle="single"
                      borderColor={active && section === "relays" ? PALETTE.accent : row.liveTone === "err" ? PALETTE.err : "gray"}
                      paddingX={1}
                    >
                      <Box justifyContent="space-between" flexWrap="wrap">
                        <Text color={active ? PALETTE.accent : PALETTE.text} bold>
                          {active ? "❯ " : "  "}Relay #{row.index} · {cleanSingleLine(row.url)}
                        </Text>
                        <Badge label={cleanSingleLine(row.liveLabel)} tone={row.liveTone} />
                      </Box>
                      <KeyValueRow label="配置键名" value={`${row.urlKey} / ${row.secretKey}`} labelWidth={11} dimValue />
                      <KeyValueRow
                        label="手机接入端"
                        value={row.mobileBase ?? "（待生成 RELAY_DEVICE_ID）"}
                        labelWidth={11}
                        valueTone="info"
                      />
                      <KeyValueRow
                        label="配对密钥"
                        value={
                          row.fromRuntimeOnly
                            ? row.secretMasked
                            : revealRelaySecrets
                              ? `${row.secretRaw} (${row.secretLength} 字符)`
                              : `${row.secretMasked} (${row.secretLength} 字符 · 按 v 显隐 / 按 e 修改)`
                        }
                        labelWidth={11}
                        valueTone={row.configValid ? "muted" : "err"}
                      />
                      {row.validationError ? (
                        <Text color={PALETTE.err}>  ↳ 配置错误：{row.validationError}</Text>
                      ) : null}
                      {probe ? (
                        <Text color={probe.ok ? PALETTE.ok : PALETTE.err}>
                          {"  ↳ 上次 HTTP /healthz 探测："}
                          {cleanSingleLine(probe.detail)} ({probe.latencyMs} ms)
                        </Text>
                      ) : null}
                    </Box>
                  );
                })}
              </Box>
            )}

            {logLines.length > 0 ? (
              <Box flexDirection="column" marginTop={1}>
                {logLines.map((line, i) => (
                  <Text key={`${i}:${line}`} color={PALETTE.subtext}>
                    {line}
                  </Text>
                ))}
              </Box>
            ) : null}
          </Panel>
        )}

        {section === "tailscale" && (
          <Panel
            title="内置 Tailscale 快速连接 & 局域网/系统通道"
            right={tsPolling ? "正在等待授权 (Esc 停止等待)" : "[t]一键连接内置TS [s]系统Serve"}
            focused={section === "tailscale" && modal.kind === "none"}
          >
            <Box justifyContent="space-between" flexWrap="wrap">
              <Text bold color={PALETTE.text}>
                内置 Tailscale 节点 (tsnet)
              </Text>
              <Badge label={embeddedView.badge} tone={embeddedView.tone} />
            </Box>
            {embeddedView.base ? (
              <KeyValueRow label="直连地址" value={embeddedView.base} labelWidth={11} valueTone="ok" />
            ) : null}
            <Text color={PALETTE.subtext}>{embeddedView.guidance}</Text>

            {authLink ? (
              <Box flexDirection="column" marginTop={0}>
                <Text color={PALETTE.warn} bold>
                  浏览器授权链接（仅本机管理端点可见 · [o]打开浏览器 [c]复制链接）：
                </Text>
                <Text color={PALETTE.accent}>{authLink}</Text>
              </Box>
            ) : null}

            <Box marginTop={1} columnGap={2} flexWrap="wrap">
              <Text color={PALETTE.ok} bold>
                [t] {embeddedView.state === "running" ? "重新检查/刷新内置节点" : "一键启用并快速连接内置 Tailscale"}
              </Text>
              {embeddedView.enabled || embeddedView.state === "running" ? (
                <Text color={PALETTE.warn}>[T] 关闭内置节点</Text>
              ) : null}
              <Text color={PALETTE.info}>[s] 检测系统 Tailscale / 配置 HTTPS Serve</Text>
            </Box>
          </Panel>
        )}

        {section === "pair" && (
        <Panel
          title="iPhone 配对二维码与生效通道"
          right={pairLoading ? "加载中…" : `${candidateBases.length} 条通道`}
          focused={isActive && modal.kind === "none"}
          flexGrow={1}
        >
          {!isActive ? (
            <Box flexDirection="column">
              <Text color={PALETTE.subtext}>按 Enter 或 → 显示配对二维码</Text>
              {channelReport.entries.length === 0 && <Text color={PALETTE.warn}>暂无手机可达通道</Text>}
              {channelReport.entries.slice(0, Math.max(1, Math.floor((rows - 5) / 3))).map((ch) => (
                <Box key={`${ch.kind}:${ch.url}`} flexDirection="column" marginTop={1}>
                  <Text color={PALETTE.text} bold wrap="truncate-end">{ch.label}</Text>
                  <Text color={toneColor(ch.tone)} wrap="truncate-end">● {cleanSingleLine(ch.status)}</Text>
                </Box>
              ))}
            </Box>
          ) : pairError ? (
            <Box flexDirection="column">
              <Text color={PALETTE.err}>{pairError}</Text>
              <Text color={PALETTE.subtext}>确认 Daemon 已启动后按 [r] 重试。</Text>
            </Box>
          ) : !pairing ? (
            <Text color={PALETTE.subtext}>正在从本机管理 Socket 读取配对通道与二维码…</Text>
          ) : (
            <Box flexDirection="column">
              {pairing.qr ? (
                <Box flexDirection="column">
                  <Text>{pairing.qr.trimEnd()}</Text>
                </Box>
              ) : (
                <Text color={PALETTE.warn}>
                  候选地址较多超出二维码容量，请使用下方地址与令牌手动配对。
                </Text>
              )}

              <Box flexDirection="column" marginTop={0}>
                <Text color={PALETTE.subtext} bold>
                  ── 已编码进配对码的通道列表 ──
                </Text>
                {channelReport.entries.length === 0 ? (
                  <Text color={PALETTE.warn}>暂无手机可达通道，按 [t] 开启内置 Tailscale，或切到 Relay 面板按 [a] 添加节点。</Text>
                ) : (
                  channelReport.entries.map((ch) => (
                    <Box key={`${ch.kind}:${ch.url}`} flexDirection="column">
                      <Text>
                        <Text color={toneColor(ch.tone)} bold>
                          ● {ch.label}:{" "}
                        </Text>
                        <Text color={PALETTE.text}>{ch.url}</Text>
                      </Text>
                      <Text color={toneColor(ch.tone)} dimColor={ch.tone === "ok"}>
                        {"   ↳ "}
                        {ch.status}
                      </Text>
                    </Box>
                  ))
                )}
              </Box>

              <Box flexDirection="column" marginTop={1}>
                <KeyValueRow
                  label="访问令牌"
                  value={revealToken ? pairing.token : maskSecretValue(pairing.token)}
                  labelWidth={10}
                  valueTone={revealToken ? "warn" : "muted"}
                />

                {/* 配对面板交互按钮条（支持 ←/→ + Enter，亦兼容 v / y / r 快捷键） */}
                <Box columnGap={2} marginTop={0} flexWrap="wrap">
                  {PAIR_ACTIONS.map((act, idx) => {
                    const active = section === "pair" && idx === pairActionIdx;
                    const label =
                      act === "toggleToken"
                        ? revealToken
                          ? "隐藏令牌"
                          : "显示令牌"
                        : act === "copyUri"
                          ? "复制配对链接"
                          : "刷新通道";
                    return (
                      <Text key={act} color={active ? PALETTE.accent : PALETTE.subtext} bold={active}>
                        {active ? `❯ ${label}` : `  ${label}`}
                      </Text>
                    );
                  })}
                </Box>
              </Box>
            </Box>
          )}
        </Panel>
        )}
      </Box>

      {isActive && <KeyHintBar
        {...(feedback ? { status: feedback.text, statusTone: feedback.tone } : {})}
        hints={[
          { key: "h/l", label: "切换面板" },
          { key: "t", label: "连接 Tailscale", tone: "ok" },
          ...(section === "relays" ? [
            { key: "a", label: "新增" }, { key: "e", label: "改密钥" },
            { key: "g", label: relays.enabled ? "停用全部" : "启用全部" },
            { key: "d", label: "移除" }, { key: "v", label: "显隐密钥" },
          ] : []),
          { key: "r", label: "刷新" },
        ]}
      />}
    </Box>
  );
}
