import { stripVTControlCharacters } from "node:util";
import { Box, Text } from "ink";
import { useEffect, useState, type ReactNode } from "react";

import { ApiError } from "../api.js";
import { fit } from "../format.js";
import { symbols, theme } from "./theme.js";

export function plainText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return "token 不匹配";
    if (error.sessionStatus === "terminal-driving") return "会话正被终端占用，请先在原终端退出 Claude";
    if (error.code === "not_idle") return "会话正忙，等它空闲再发送";
    if (error.code === "run_mismatch" || error.code === "no_active_run") return "当前轮次已结束或已切换，请重试";
    if (error.code === "queue_full") return "补充指令队列已满，请稍后再试";
    if (error.code === "run_stopping") return "当前轮次正在中止";
    return `daemon 返回 ${error.status} ${plainText(error.code)}`;
  }
  return plainText(error instanceof Error ? error.message : String(error));
}

export function Rule({ width }: { width: number }): React.JSX.Element {
  return <Text color={theme.line}>{"─".repeat(Math.max(0, width))}</Text>;
}

export function Hint({ children }: { children: ReactNode }): React.JSX.Element {
  return <Text color={theme.muted} wrap="truncate-end">{children}</Text>;
}

export function Selection({ active, children }: { active: boolean; children: ReactNode }): React.JSX.Element {
  return (
    <Box flexDirection="row" backgroundColor={active ? theme.selected : undefined}>
      <Box width={4} flexShrink={0}>
        <Text color={theme.accent}>{active ? `${symbols.bar} ${symbols.selection} ` : "    "}</Text>
      </Box>
      <Box flexGrow={1} minWidth={0} flexDirection="column">{children}</Box>
    </Box>
  );
}

export function useClock(enabled: boolean, period: number): number {
  const [time, setTime] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    const tick = (): void => setTime(Date.now());
    tick();
    const timer = setInterval(tick, period);
    return () => clearInterval(timer);
  }, [enabled, period]);
  return time;
}

export function spinnerAt(time: number): string {
  return symbols.spinner[Math.floor(time / 80) % symbols.spinner.length] ?? symbols.spinner[0];
}

export function noticeLine(message: string, width: number): string {
  return fit(plainText(message), width, false);
}
