import { Box, Text, useInput } from "ink";
import TextInput from "ink-text-input";
import { useState } from "react";

import { fit } from "../format.js";
import { Hint, Rule, Selection } from "./ui.js";
import { theme } from "./theme.js";

export interface SlashCommand {
  name: string;
  aliases?: string[];
  label: string;
  run: () => void;
}

function fuzzy(haystack: string, needle: string): boolean {
  let start = 0;
  for (const character of needle) {
    const index = haystack.indexOf(character, start);
    if (index < 0) return false;
    start = index + character.length;
  }
  return true;
}

export function SlashPopover({ commands, width, maxItems, close }: {
  commands: SlashCommand[];
  width: number;
  maxItems: number;
  close: () => void;
}): React.JSX.Element {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const needle = query.trim().toLowerCase().replace(/^\//, "").replace(/\s+/g, " ");
  const matches = commands
    .map((command) => ({ command, text: [command.name, ...(command.aliases ?? []), command.label].join(" ").toLowerCase() }))
    .filter(({ text }) => fuzzy(text, needle))
    .sort((a, b) => Number(b.command.name === needle || b.command.aliases?.includes(needle) === true)
      - Number(a.command.name === needle || a.command.aliases?.includes(needle) === true)
      || Number(b.text.startsWith(needle)) - Number(a.text.startsWith(needle)));
  const start = Math.max(0, selected - maxItems + 1);
  useInput((_, key) => {
    if (key.escape || (key.shift && key.tab)) close();
    else if (key.upArrow) setSelected((index) => Math.max(0, index - 1));
    else if (key.downArrow) setSelected((index) => Math.min(Math.max(0, matches.length - 1), index + 1));
  });
  return (
    <Box flexDirection="column" width={width}>
      <Rule width={width} />
      <Box>
        <Text bold color={theme.highlight}>更多操作  </Text>
        <Box minWidth={0} height={1} overflow="hidden">
          <TextInput value={query} placeholder="搜索操作" onChange={(value) => { setQuery(value); setSelected(0); }}
            onSubmit={() => {
              const match = matches[selected];
              if (match === undefined) return;
              close();
              match.command.run();
            }}
          />
        </Box>
      </Box>
      {matches.length === 0 ? <Hint>没有匹配的命令</Hint> : matches.slice(start, start + maxItems).map(({ command }, index) => (
        <Selection key={command.name} active={index + start === selected}>
          <Text wrap="truncate-end">{command.label}{width >= 55 && <Text color={theme.muted}>  {fit(`/${command.name}`, 15, false)}</Text>}</Text>
        </Selection>
      ))}
      <Hint>↑↓ 选择 · Enter 打开 · Esc 返回</Hint>
    </Box>
  );
}
