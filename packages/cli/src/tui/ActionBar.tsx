import { Text, useInput } from "ink";
import { useState } from "react";

import { displayWidth, fit } from "../format.js";
import { theme } from "./theme.js";

export type MenuAction = { id?: string; label: string; run: () => void };

/**
 * Horizontal action strip controlled strictly by Left/Right arrows and Enter.
 * Up/Down arrows and wheel events are ignored so vertical scrolling never hijacks buttons.
 */
export function ActionBar({ actions, width, active, onLeftEdge }: {
  onLeftEdge?: (() => void) | undefined;
  actions: MenuAction[];
  width: number;
  active: boolean;
}): React.JSX.Element {
  const [selected, setSelected] = useState<string>();
  const index = Math.max(0, actions.findIndex((action) => (action.id ?? action.label) === selected));
  useInput((_, key) => {
    if (key.eventType === "release" || key.ctrl || key.meta || key.super || !actions.length) return;
    if (key.leftArrow) {
      if (index === 0 && onLeftEdge && !key.shift && key.eventType !== "repeat") { onLeftEdge(); return; }
      const next = Math.max(0, index - 1);
      setSelected(actions[next]?.id ?? actions[next]?.label);
    } else if (key.rightArrow) {
      const next = Math.min(actions.length - 1, index + 1);
      setSelected(actions[next]?.id ?? actions[next]?.label);
    } else if (key.return && key.eventType !== "repeat") {
      actions[index]?.run();
    }
  }, { isActive: active });

  const sizes = actions.map((action) => displayWidth(action.label) + 4);
  let first = 0;
  let last = actions.length;
  if (sizes.reduce((sum, size) => sum + size, 0) > width) {
    const limit = Math.max(1, width - 4);
    first = index;
    last = index + 1;
    let used = sizes[index] ?? 0;
    while (first > 0 && used + sizes[first - 1]! <= limit) {
      first--;
      used += sizes[first]!;
    }
    while (last < sizes.length && used + sizes[last]! <= limit) {
      used += sizes[last]!;
      last++;
    }
  }
  return (
    <Text wrap="truncate-end">
      {first > 0 && <Text color={theme.muted}>‹ </Text>}
      {actions.slice(first, last).map((action, i) => {
        const focused = active && first + i === index;
        return (
          <Text
            key={action.id ?? action.label}
            bold={focused}
            color={focused ? theme.highlight : theme.text}
            {...(focused ? { backgroundColor: theme.selected } : {})}
          >
            {focused ? "❯ " : "  "}{fit(action.label, Math.max(1, width - 8), false)}{"  "}
          </Text>
        );
      })}
      {last < actions.length && <Text color={theme.muted}>›</Text>}
    </Text>
  );
}
