// termcn Ink command-palette.tsx (41ecfb26), MIT, see LICENSE. cr owns the modal and input focus.
import React, { useState } from "react";
import { Box, Text, useInput, useIsScreenReaderEnabled } from "ink";
import { cleanMultiLine, PALETTE, useLockGlobalShortcuts } from "../palette.js";
import { Card } from "./primitives.js";

export interface Command {
  id: string;
  label: string;
  description: string;
  shortcut: string;
  onSelect: () => void;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Match the label in order, ranking fewer skipped characters first. Description matches come last.
function fuzzyScore(command: Command, query: string): number {
  const value = command.label.toLocaleLowerCase();
  let score = 0;
  let queryIndex = 0;
  let previousMatch = -1;
  for (let i = 0; i < value.length && queryIndex < query.length; i++) {
    if (value[i] === query[queryIndex]) {
      score += i - previousMatch - 1;
      previousMatch = i;
      queryIndex++;
    }
  }
  if (queryIndex === query.length) return score;
  return command.description.toLocaleLowerCase().includes(query) ? Number.MAX_SAFE_INTEGER : Infinity;
}

export function CommandPalette({ commands, onClose, width, height }: {
  commands: Command[]; onClose: () => void; width: number; height: number;
}): React.JSX.Element {
  const screenReader = useIsScreenReaderEnabled();
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  useLockGlobalShortcuts(true);

  const normalized = query.trim().toLocaleLowerCase();
  const filtered = commands.map((command) => ({ command, score: fuzzyScore(command, normalized) }))
    .filter(({ score }) => Number.isFinite(score))
    .sort((a, b) => a.score - b.score);
  const compact = height < commands.length + 7;
  // Keep every command reachable even when only part of the list fits after a resize.
  const limit = Math.max(1, height - (compact ? 4 : 7));
  const start = Math.max(0, cursor - limit + 1);

  useInput((input, key) => {
    if (key.escape) return onClose();
    if (key.upArrow) return setCursor((i) => Math.max(0, i - 1));
    if (key.downArrow) return setCursor((i) => Math.max(0, Math.min(filtered.length - 1, i + 1)));
    if (key.home) return setCursor(0);
    if (key.end) return setCursor(Math.max(0, filtered.length - 1));
    if (key.return) {
      const selection = filtered[cursor];
      if (selection) {
        onClose();
        selection.command.onSelect();
      }
      return;
    }
    if (key.backspace || key.delete) {
      setQuery((current) => current.slice(0, segmenter.segment(current).containing(current.length - 1)?.index ?? 0));
      setCursor(0);
    } else if (input && !key.tab && !key.ctrl && !key.meta) {
      // Input arrives in chunks. Trimming each one drops spaces typed between words.
      const text = cleanMultiLine(input).replace(/\s+/g, " ");
      if (!text) return;
      setQuery((current) => {
        const next = current + text;
        if (next.length <= 256) return next;
        return next.slice(0, segmenter.segment(next).containing(256)?.index ?? 256);
      });
      setCursor(0);
    }
  });

  return (
    <Card borderColor={PALETTE.claude}>
      <Box aria-role="combobox" aria-state={{ expanded: true }} aria-label={`命令搜索 ${query || "输入命令名称"}`}
        {...(compact || screenReader ? {} : { borderStyle: "single", borderColor: PALETTE.borderIdle, paddingX: 1, marginBottom: 1 })}>
        <Text aria-hidden color={PALETTE.subtext}>⌘ </Text>
        <Box flexShrink={1}>
          <Text aria-hidden wrap="truncate-start" color={query ? PALETTE.text : PALETTE.muted}>{query || "输入命令名称…"}</Text>
        </Box>
        {!screenReader && <Box flexShrink={0}><Text color={PALETTE.claude}>█</Text></Box>}
      </Box>
      {filtered.length === 0 ? (
        <Text color={PALETTE.subtext} wrap="truncate-end">没有匹配的命令</Text>
      ) : (
        <Box aria-role="listbox" flexDirection="column">
          {filtered.slice(start, start + limit).map(({ command }, index) => {
            const selected = start + index === cursor;
            return (
              <Box key={command.id} aria-role="option" aria-state={{ selected }}
                aria-label={`${command.label} ${command.description}`} columnGap={1} paddingRight={1}>
                <Box aria-hidden flexGrow={1} flexBasis={0}>
                  <Text color={selected ? PALETTE.claude : PALETTE.muted}>{selected ? "❯ " : "  "}</Text>
                  <Text color={selected ? PALETTE.accent : PALETTE.text} bold={selected} inverse={selected}>
                    {command.label}
                  </Text>
                  {width >= 46 && <Text wrap="truncate-end" color={PALETTE.muted}> — {command.description}</Text>}
                </Box>
                <Text aria-hidden color={PALETTE.accent}>{command.shortcut}</Text>
              </Box>
            );
          })}
        </Box>
      )}
      <Text aria-hidden color={PALETTE.subtext} wrap="truncate-end">
        {width >= 36 ? "↑↓ 选择    Enter 执行    Esc 返回" : "↑↓  Enter  Esc"}
      </Text>
    </Card>
  );
}
