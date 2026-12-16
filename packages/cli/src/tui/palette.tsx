import React, { createContext, useContext, useEffect, useId, useState } from "react";
import { Box, Text, useStdout } from "ink";
import { fit } from "../format.js";
import { cleanMultiLine, cleanSingleLine, PALETTE, toneColor, type Tone } from "./tokens.js";

export { cleanMultiLine, cleanSingleLine, PALETTE, toneColor, type Tone };

export const GlobalShortcutLockContext = createContext<{
  acquire: (id: string) => void;
  release: (id: string) => void;
} | null>(null);

/** 子组件打开文本输入弹窗时锁定顶层 1/2/3/4/q/Tab 全局快捷键，防止输入数字或字母 q 时误触切页或退出。 */
export function useLockGlobalShortcuts(locked: boolean): void {
  const ctx = useContext(GlobalShortcutLockContext);
  const id = useId();
  useEffect(() => {
    if (!ctx || !locked) return;
    ctx.acquire(id);
    return () => {
      ctx.release(id);
    };
  }, [ctx, id, locked]);
}

export function useTerminalSize(): { columns: number; rows: number } {
  const { stdout } = useStdout();
  const read = () => {
    const cols =
      stdout && "columns" in stdout && typeof stdout.columns === "number" && stdout.columns > 20
        ? stdout.columns
        : 108;
    const rws =
      stdout && "rows" in stdout && typeof stdout.rows === "number" && stdout.rows > 10
        ? stdout.rows
        : 32;
    return { columns: cols, rows: rws };
  };
  const [size, setSize] = useState(read);

  useEffect(() => {
    if (!stdout) return;
    const onResize = () => setSize(read());
    setSize(read());
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);

  return size;
}

export function Badge({
  label,
  tone = "muted",
  bold = true,
}: {
  label: string;
  tone?: Tone;
  bold?: boolean;
}): React.JSX.Element {
  return (
    <Text color={toneColor(tone)} bold={bold}>
      {label}
    </Text>
  );
}

export function Panel({
  title,
  right,
  focused = false,
  tone,
  width,
  flexGrow,
  paddingX = 1,
  children,
}: {
  title: string;
  right?: string;
  focused?: boolean;
  tone?: Tone;
  width?: number | string;
  flexGrow?: number;
  paddingX?: number;
  children: React.ReactNode;
}): React.JSX.Element {
  const borderColor = tone !== undefined ? toneColor(tone) : focused ? PALETTE.borderFocused : PALETTE.borderIdle;
  return (
    <Box
      flexDirection="column"
      borderStyle={focused ? "bold" : "round"}
      borderColor={borderColor}
      paddingX={paddingX}
      {...(width !== undefined ? { width } : {})}
      {...(flexGrow !== undefined ? { flexGrow } : {})}
    >
      <Box justifyContent="space-between" columnGap={2} marginBottom={0}>
        <Box flexGrow={1} flexShrink={1}>
          <Text color={focused ? PALETTE.accent : tone ? toneColor(tone) : PALETTE.subtext} bold wrap="truncate-end">
            {focused ? `▸ ${title}` : title}
          </Text>
        </Box>
        {right !== undefined && right !== "" ? (
          <Box flexShrink={0}>
            <Text color={PALETTE.subtext} dimColor={!focused} wrap="truncate-end">
              {right}
            </Text>
          </Box>
        ) : null}
      </Box>
      {children}
    </Box>
  );
}

export interface KeyHint {
  key: string;
  label: string;
  tone?: Tone;
}

export function KeyHintBar({
  hints,
  status,
  statusTone = "info",
}: {
  hints: KeyHint[];
  status?: string;
  statusTone?: Tone;
}): React.JSX.Element {
  return (
    <Box flexDirection="column" marginTop={0}>
      {status !== undefined && status !== "" ? (
        <Box paddingX={1}>
          <Text color={toneColor(statusTone)} wrap="truncate-end">
            {status}
          </Text>
        </Box>
      ) : null}
      <Box paddingX={1} flexWrap="wrap" columnGap={2}>
        {hints.map((item) => (
          <Text key={`${item.key}:${item.label}`}>
            <Text color={item.tone ? toneColor(item.tone) : PALETTE.accent} bold>
              [{item.key}]
            </Text>{" "}
            <Text color={PALETTE.subtext}>{item.label}</Text>
          </Text>
        ))}
      </Box>
    </Box>
  );
}

export function MeterBar({
  ratio,
  width = 16,
}: {
  ratio: number;
  width?: number;
}): React.JSX.Element {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const filled = Math.round(clamped * width);
  const empty = Math.max(0, width - filled);
  const color = clamped >= 0.85 ? PALETTE.err : clamped >= 0.65 ? PALETTE.warn : PALETTE.ok;
  return (
    <Text>
      <Text color={color}>{"█".repeat(filled)}</Text>
      <Text color="gray" dimColor>
        {"░".repeat(empty)}
      </Text>
    </Text>
  );
}

export function KeyValueRow({
  label,
  value,
  labelWidth = 14,
  valueTone,
  dimValue = false,
  truncate = false,
}: {
  label: string;
  value: string;
  labelWidth?: number;
  valueTone?: Tone;
  dimValue?: boolean;
  truncate?: boolean;
}): React.JSX.Element {
  return (
    <Box>
      <Box width={labelWidth} flexShrink={0}>
        <Text color={PALETTE.subtext}>{fit(label, Math.max(2, labelWidth - 1), false)}</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text
          {...(valueTone ? { color: toneColor(valueTone) } : {})}
          dimColor={dimValue}
          {...(truncate ? { wrap: "truncate-end" as const } : {})}
        >
          {value}
        </Text>
      </Box>
    </Box>
  );
}
