// termcn Ink sidebar.tsx (41ecfb26), MIT, see LICENSE. Flat navigation with cr's shortcut keys.
import React from "react";
import { Box, Text, useInput } from "ink";
import { PALETTE } from "../tokens.js";
import { Badge, Card } from "./primitives.js";

interface SidebarItem<Key> {
  key: Key;
  label: string;
  icon: string;
  shortcut: string;
  badge?: number;
}

export function Sidebar<Key extends string>({ items, width, isActive, collapsed, spaced, selectedKey, onChange, onEnter }: {
  items: SidebarItem<Key>[]; width: number; isActive: boolean; collapsed: boolean; spaced: boolean;
  selectedKey: Key;
  onChange: React.Dispatch<React.SetStateAction<Key>>;
  onEnter: () => void;
}): React.JSX.Element | null {
  useInput((input, key) => {
    if (key.return || key.rightArrow) return onEnter();
    if (key.home) return onChange(items[0]?.key ?? selectedKey);
    if (key.end) return onChange(items.at(-1)?.key ?? selectedKey);
    const step = key.upArrow || input === "k" ? -1 : key.downArrow || input === "j" ? 1 : 0;
    if (step) onChange((current) => {
      const index = items.findIndex((item) => item.key === current);
      return items[(index + step + items.length) % items.length]?.key ?? current;
    });
  }, { isActive });

  if (collapsed && !isActive) return null;
  return (
    <Card width={width} bordered={!collapsed} paddingX={0} paddingY={spaced ? 1 : 0} rowGap={spaced ? 1 : 0}
      aria-role="list" aria-label="导航" aria-state={{ disabled: !isActive }} flexShrink={0}>
      {items.map((item) => {
        const selected = item.key === selectedKey;
        if (collapsed && !selected) return null;
        const color = selected ? PALETTE.accent : PALETTE.subtext;
        return (
          <Box key={item.key} aria-role="listitem" aria-state={{ selected }} paddingRight={1}
            backgroundColor={selected && isActive ? PALETTE.selected : PALETTE.background}>
            <Text color={PALETTE.claude}>{selected ? "▌ " : "  "}</Text>
            <Text color={color} bold={selected}>{item.icon} {item.label}</Text>
            {item.badge !== undefined && (
              <Badge tone="warn" label={`(${item.badge > 99 ? "99+" : item.badge})`} />
            )}
            <Box flexGrow={1} />
            <Text color={selected ? PALETTE.accent : PALETTE.muted}>{collapsed ? "↑↓ " : ""}{item.shortcut}</Text>
          </Box>
        );
      })}
    </Card>
  );
}
