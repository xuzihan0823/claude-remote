import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import TextInput from "./SafeTextInput.js";
import { pairPayload } from "../daemon-control.js";
import { maskSecretValue } from "../relay.js";
import { deviceAuthLink, runningBase } from "../tailscale-embedded.js";
import type { TailscaleStatus } from "../api.js";
import type { DaemonSnapshot, PairingDetails, TuiDeps } from "./deps.js";
import {
  Badge,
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
  onRefreshSnapshot,
}: {
  deps: TuiDeps;
  snap: DaemonSnapshot | undefined;
  relays: RelayOverviewModel;
  initialSection?: NetworkFocusSection;
  columns: number;
  onRefreshSnapshot: () => void;
}): React.JSX.Element {
  const [section, setSection] = useState<NetworkFocusSection>(initialSection);
  const [selectedRelayIdx, setSelectedRelayIdx] = useState(0);
  const [pairActionIdx, setPairActionIdx] = useState(0);
  const [revealToken, setRevealToken] = useState(false);
  const [revealRelaySecrets, setRevealRelaySecrets] = useState(false);
  const [modal, setModal] = useState<RelayModal>({ kind: "none" });

  const [pairing, setPairing] = useState<PairingDetails | undefined>(undefined);
  const [pairError, setPairError] = useState<string | undefined>(undefined);
  const [pairLoading, setPairLoading] = useState(false);

  const [liveTs, setLiveTs] = useState<TailscaleStatus | undefined>(undefined);
  const [tsPolling, setTsPolling] = useState(false);
  const tsAbortRef = useRef<AbortController | undefined>(undefined);

  const [probeMap, setProbeMap] = useState<Record<string, { ok: boolean; latencyMs: number; detail: string }>>({});
  const [busy, setBusy] = useState(false);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<{ text: string; tone: Tone } | undefined>(undefined);

  useLockGlobalShortcuts(modal.kind !== "none");

  useEffect(() => {
    if (selectedRelayIdx >= relays.rows.length) {
      setSelectedRelayIdx(Math.max(0, relays.rows.length - 1));
    }
  }, [relays.rows.length, selectedRelayIdx]);

  const loadPairInfo = useCallback(
    async (signal?: AbortSignal) => {
      setPairLoading(true);
      try {
        const details = await deps.pair(signal);
        if (!signal?.aborted) {
          setPairing(details);
          setPairError(details === undefined ? "当前没有可发布的配对地址" : undefined);
        }
      } catch (error) {
        if (!signal?.aborted) {
          setPairing(undefined);
          setPairError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!signal?.aborted) setPairLoading(false);
      }
    },
    [deps],
  );

  // 初次进入或快照连接通道变化时刷新本机配对信息与内置 Tailscale 状态
  useEffect(() => {
    const controller = new AbortController();
    void loadPairInfo(controller.signal);
    if (deps.embedded) {
      deps.embedded
        .status(controller.signal)
        .then((st) => {
          if (!controller.signal.aborted) setLiveTs(st);
        })
        .catch(() => {});
    }
    return () => controller.abort();
  }, [deps.embedded, loadPairInfo, snap?.reachable, snap?.connect?.bases.join(","), snap?.embedded?.base]);

  useEffect(() => {
    return () => {
      tsAbortRef.current?.abort();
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

  const authLink = liveTs ? deviceAuthLink(liveTs) : undefined;

  const candidateBases = pairing?.bases ?? snap?.connect?.bases ?? [];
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
    try {
      const code = await deps.relay(
        args,
        (line) => {
          collected.push(line);
          setLogLines([...collected.slice(-5)]);
        },
        controller.signal,
      );
      onRefreshSnapshot();
      await loadPairInfo();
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
    try {
      const res = await deps.probeRelayUrl(selectedRelay.url, AbortSignal.timeout(8000));
      setProbeMap((prev) => ({ ...prev, [selectedRelay.url]: res }));
      setFeedback({
        text: res.ok
          ? `✓ ${selectedRelay.url} 健康检查通过 (${res.latencyMs} ms)`
          : `✗ ${selectedRelay.url} 探测失败：${res.detail}`,
        tone: res.ok ? "ok" : "err",
      });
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
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          controller.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        if (controller.signal.aborted) return;
        st = await embedded.status(controller.signal);
        setLiveTs(st);
      }

      if (!controller.signal.aborted) {
        const readyUrl = runningBase(st);
        setFeedback({
          text: `✓ 内置 Tailscale 已快速接通：${readyUrl ?? st.base ?? ""}`,
          tone: "ok",
        });
        onRefreshSnapshot();
        await loadPairInfo(controller.signal);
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
      await loadPairInfo();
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
      await loadPairInfo();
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
      setRevealToken((v) => !v);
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
      if (deps.refreshChannels) await deps.refreshChannels().catch(() => false);
      onRefreshSnapshot();
      await loadPairInfo();
      setFeedback({ text: "✓ 已重新枚举本机网络接口并刷新配对二维码", tone: "ok" });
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
    if (input === "[" || (section !== "pair" && key.leftArrow) || input === "h") {
      const order: NetworkFocusSection[] = ["relays", "tailscale", "pair"];
      const idx = order.indexOf(section);
      setSection(order[(idx - 1 + order.length) % order.length] ?? "relays");
      return;
    }
    if (input === "]" || (section !== "pair" && key.rightArrow) || input === "l") {
      const order: NetworkFocusSection[] = ["relays", "tailscale", "pair"];
      const idx = order.indexOf(section);
      setSection(order[(idx + 1) % order.length] ?? "relays");
      return;
    }

    // 上下移动（Relay 列表）
    if (section === "relays" && (key.upArrow || input === "k")) {
      setSelectedRelayIdx((i) => Math.max(0, i - 1));
      return;
    }
    if (section === "relays" && (key.downArrow || input === "j")) {
      setSelectedRelayIdx((i) => Math.min(Math.max(0, relays.rows.length - 1), i + 1));
      return;
    }

    // 跨区块通用快捷键（在这个页面任何位置一键响应！）
    if (input === "t") {
      void startEmbeddedTailscaleConnect();
      return;
    }
    if (input === "T") {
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
    if (input === "s") {
      void runSystemTailscaleServe();
      return;
    }
    if (input === "a") {
      setModal({ kind: "addUrl", url: "" });
      return;
    }
    if (input === "e" && selectedRelay) {
      setModal({ kind: "addSecret", url: selectedRelay.url, secret: "", isUpdate: true });
      return;
    }
    if (input === "d" && selectedRelay && !selectedRelay.fromRuntimeOnly) {
      setModal({ kind: "confirmRemove", url: selectedRelay.url });
      return;
    }
    if (input === "D" && relays.configured) {
      setModal({ kind: "confirmRemoveAll" });
      return;
    }
    if (input === "g" && relays.configured) {
      void runRelayCommand([relays.enabled ? "off" : "on"]);
      return;
    }
    if (input === "p" && selectedRelay) {
      void pingSelectedRelay();
      return;
    }
    if (input === "v") {
      if (section === "pair") setRevealToken((v) => !v);
      else setRevealRelaySecrets((v) => !v);
      return;
    }
    if (input === "y") {
      if (section === "relays" && selectedRelay && deps.copyToClipboard) {
        const target = selectedRelay.mobileBase ?? selectedRelay.url;
        void deps.copyToClipboard(target).then(
          () => setFeedback({ text: `✓ 已复制 Relay 地址：${target}`, tone: "ok" }),
          () => setFeedback({ text: "复制失败", tone: "err" }),
        );
      } else {
        void triggerPairAction("copyUri");
      }
      return;
    }
    if (input === "r") {
      onRefreshSnapshot();
      void loadPairInfo();
      setFeedback({ text: "✓ 已刷新 Relay、Tailscale 与配对状态", tone: "info" });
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
  });

  const wide = columns >= 124;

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

      <Box flexDirection={wide ? "row" : "column"} flexGrow={1} columnGap={1}>
        {/* 左侧主列：每一个 Relay 节点的精细配置 + 内置 Tailscale 快速连接 */}
        <Box flexDirection="column" {...(wide ? { width: Math.floor(columns * 0.56) } : {})} flexGrow={wide ? 0 : 1}>
          {/* 区块 1：Relay 节点配置与逐项明细 */}
          <Panel
            title={`Relay 节点配置明细 (${relays.rows.length})`}
            right={`开关:${relays.enabled ? "ON" : "OFF"} · [a]新增 [v]密钥`}
            focused={section === "relays" && modal.kind === "none"}
          >
            {/* 全局共享 Relay 身份头 */}
            <Box flexDirection="column" marginBottom={1}>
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
                value={relays.deviceId ? `${relays.deviceId} (RELAY_DEVICE_ID)` : "尚未生成（首次添加 Relay 时自动派生）"}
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
                {relays.rows.map((row, idx) => {
                  const active = idx === selectedRelayIdx;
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
                          {active ? "❯ " : "  "}Relay #{row.index} · {row.url}
                        </Text>
                        <Badge label={row.liveLabel} tone={row.liveTone} />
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
                      {row.errorDetail ? (
                        <Text color={PALETTE.err}>  ↳ 诊断详情：{row.errorDetail}</Text>
                      ) : null}
                      {probe ? (
                        <Text color={probe.ok ? PALETTE.ok : PALETTE.err}>
                          {"  ↳ /healthz 探测："}
                          {probe.detail} ({probe.latencyMs} ms)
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

          {/* 区块 2：内置 Tailscale 一键快速连接 & 系统直连通道 */}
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
        </Box>

        {/* 右侧列：iPhone 扫码配对与当前发布的全通道清单 */}
        <Panel
          title="iPhone 配对二维码与生效通道"
          right={pairLoading ? "加载中…" : `${candidateBases.length} 条通道`}
          focused={section === "pair" && modal.kind === "none"}
          flexGrow={1}
        >
          {pairError ? (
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
                  <Text color={PALETTE.warn}>暂无手机可达通道：建议按 [t] 开启内置 Tailscale 或按 [a] 添加 Relay。</Text>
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
      </Box>

      <KeyHintBar
        {...(feedback ? { status: feedback.text, statusTone: feedback.tone } : {})}
        hints={[
          { key: "[ / ]", label: "切换面板" },
          { key: "t", label: "快速连接内置 Tailscale", tone: "ok" },
          { key: "a", label: "新增 Relay" },
          { key: "e", label: "改 Relay 密钥" },
          { key: "p", label: "探测 Relay /healthz" },
          { key: "g", label: relays.enabled ? "停用全部 Relay" : "启用全部 Relay" },
          { key: "d", label: "删除选中 Relay" },
          { key: "v", label: "显隐密钥/令牌" },
          { key: "r", label: "刷新" },
        ]}
      />
    </Box>
  );
}
