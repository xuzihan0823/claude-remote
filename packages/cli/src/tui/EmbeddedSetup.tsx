import { setTimeout as delay } from "node:timers/promises";

import { Box, Text, useInput } from "ink";
import { useEffect, useRef, useState } from "react";

import { ApiError, type TailscaleStatus } from "../api.js";
import { deviceAuthLink, runningBase } from "../tailscale-embedded.js";
import { ActionBar, type MenuAction } from "./ActionBar.js";
import type { EmbeddedControls } from "./deps.js";
import { theme } from "./theme.js";
import { Hint, Rule } from "./ui.js";

type Operation = "status" | "login" | "off";
type Props = {
  node: EmbeddedControls;
  guided: boolean;
  active: boolean;
  width: number;
  close: () => void;
  refresh: () => void;
  openPair: (base: string, embedded: true) => void;
  registerCtrlC: (handler: () => boolean) => () => void;
};

export function EmbeddedSetup({ node, guided, active, width, close, openPair, refresh, registerCtrlC }: Props): React.JSX.Element {
  const [task, setTask] = useState<{ action: Operation }>({ action: "status" });
  const [status, setStatus] = useState<TailscaleStatus>();
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [browserFailed, setBrowserFailed] = useState(false);
  const [retryOpen, setRetryOpen] = useState(0);
  const request = useRef<AbortController | undefined>(undefined);
  const opened = useRef<string | undefined>(undefined);
  const start = (action: Operation): void => {
    request.current?.abort();
    opened.current = undefined;
    setConfirm(false);
    setError(undefined);
    setStatus(undefined);
    setBrowserFailed(false);
    setRetryOpen(0);
    setTask({ action });
  };

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const poll = async (): Promise<void> => {
      const deadline = Date.now() + 300_000;
      let current = await node[task.action](signal);
      if (signal.aborted) return;
      if (task.action !== "status") refresh();
      for (;;) {
        if (signal.aborted) return;
        setStatus(current);
        if (task.action === "off") {
          if (current.enabled) setError("节点仍在运行，请检查状态后重试。");
          return;
        }
        if (!current.enabled || runningBase(current) || current.state === "unavailable" || current.state === "stopped") return;
        if (Date.now() >= deadline) {
          setError("等待超时。节点仍已启用，可重新查看状态或关闭节点。");
          return;
        }
        await delay(1000, undefined, { signal });
        signal.throwIfAborted();
        current = await node.status(signal);
      }
    };
    void poll().catch((reason: unknown) => {
      if (signal.aborted) return;
      setError(reason instanceof ApiError && reason.status === 404
        ? "当前服务不支持内置节点。请升级并重启本机服务，或返回选择系统 Tailscale。"
        : task.action === "off" ? "无法确认关闭结果，请重新查看节点状态。" : "无法读取内置节点状态，请检查本机服务。");
    });
    return () => controller.abort();
  }, [node, task, refresh]);

  const base = runningBase(status);
  const link = status && deviceAuthLink(status);
  const foreground = active && !confirm && !error;
  useEffect(() => {
    if (foreground && base && (guided || task.action === "login" || retryOpen > 0)) openPair(base, true);
  }, [base, foreground, guided, openPair, retryOpen, task]);

  // 只在本次明确选择授权后打开浏览器。轮询不重复打开，也不把链接写到终端或错误信息。
  useEffect(() => {
    if (!foreground || !link || (task.action !== "login" && !retryOpen) || opened.current === link) return;
    opened.current = link;
    const controller = new AbortController();
    setBrowserFailed(false);
    void node.openBrowser(link, controller.signal).catch(() => {
      if (!controller.signal.aborted) setBrowserFailed(true);
    });
    return () => controller.abort();
  }, [foreground, link, node, retryOpen, task]);

  const back = (): void => {
    if (confirm) { setConfirm(false); return; }
    request.current?.abort();
    refresh();
    close();
  };
  useEffect(() => registerCtrlC(() => { back(); return true; }), [back, registerCtrlC]);
  useInput((_, key) => { if (key.escape) back(); }, { isActive: active });

  const actions: MenuAction[] = [];
  let title: string;
  let detail: string;
  let warning = false;
  if (confirm) {
    title = "关闭内置 Tailscale？";
    detail = "通过此节点连接的手机会断开。保留节点身份，下次启动服务时保持关闭。";
    warning = true;
    actions.push({ label: "取消", run: back }, { label: "确认关闭", run: () => start("off") });
  } else {
    if (error) {
      title = "暂时无法继续";
      detail = error;
      warning = true;
      actions.push({ label: "重新检查", run: () => start("status") });
    } else if (!status) {
      title = task.action === "off" ? "正在关闭节点…" : task.action === "login" ? "正在启动节点…" : "正在检查节点…";
      detail = "";
    } else if (status.helperMissing) {
      title = "安装包未包含节点助手";
      detail = "请安装含内置 Tailscale 的 Mac 版本，或返回选择其他连接方式。";
      warning = true;
    } else if (!status.enabled) {
      title = task.action === "off" ? "已关闭" : "Mac 无需安装 Tailscale 客户端";
      detail = "首次启用会打开浏览器。请授权这台 Mac 加入与 iPhone 相同的 Tailscale 网络。";
      actions.push({ label: "启用并授权", run: () => start("login") });
    } else if (base) {
      title = "已就绪";
      detail = base;
      actions.push({ label: "手机配对", run: () => openPair(base, true) });
    } else if (status.state === "unavailable" || status.state === "stopped") {
      title = "节点未运行";
      detail = status.error?.includes("cr-tailscale-helper") ? "未找到可用的节点助手，请检查安装包。" : "请检查网络和节点助手后重试。";
      warning = true;
      actions.push({ label: "重试", run: () => start("login") });
    } else if (status.state === "needs-approval") {
      title = "等待管理员批准";
      detail = "请让 Tailscale 网络管理员批准这台设备。批准后会自动继续。";
    } else if (link) {
      title = browserFailed ? "未能打开浏览器" : "在浏览器中完成授权";
      detail = "选择与 iPhone 相同的 Tailscale 网络。授权成功后会自动继续。";
      warning = browserFailed;
      actions.push({ label: "打开浏览器", run: () => { opened.current = undefined; setRetryOpen((n) => n + 1); } });
    } else {
      title = status.state === "running" ? "等待分配地址…" : status.state === "needs-login" ? "等待授权链接…" : "正在启动节点…";
      detail = "节点就绪后会自动继续。";
    }
    actions.push({ label: "返回", run: back });
    if (status?.enabled) actions.push({ label: "关闭节点", run: () => setConfirm(true) });
  }

  return (
    <Box flexDirection="column">
      <Text bold color={theme.accent}>内置 Tailscale</Text>
      <Text bold color={warning ? theme.warning : base ? theme.online : theme.text}>{title}</Text>
      {detail && <Text>{detail}</Text>}
      {!confirm && !status?.helperMissing && status && <Hint>{status.enabled
        ? "返回会保留节点 · 可在设置中关闭" : "仅供 cr 使用 · 随本机服务启动"}</Hint>}
      <Rule width={width} />
      <ActionBar key={confirm ? "confirm" : title} width={width} active={active} actions={actions} />
      <Hint>←→ 选择 · Enter 确认 · Esc {confirm ? "取消" : "返回"}</Hint>
    </Box>
  );
}
