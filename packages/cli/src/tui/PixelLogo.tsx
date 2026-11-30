import { Box, Text } from "ink";

import { fit } from "../format.js";
import { theme } from "./theme.js";

const glyphs = {
  A: ["0110", "1001", "1111", "1001", "1001"],
  C: ["0111", "1000", "1000", "1000", "0111"],
  D: ["1110", "1001", "1001", "1001", "1110"],
  E: ["1111", "1000", "1110", "1000", "1111"],
  L: ["1000", "1000", "1000", "1000", "1111"],
  M: ["10001", "11011", "10101", "10001", "10001"],
  O: ["0110", "1001", "1001", "1001", "0110"],
  R: ["1110", "1001", "1110", "1010", "1001"],
  T: ["11111", "00100", "00100", "00100", "00100"],
  U: ["1001", "1001", "1001", "1001", "0110"],
};

function pixelWord(letters: Array<keyof typeof glyphs>, row: number): string {
  return letters.map((letter) => [...glyphs[letter][row]!].map((top, column) => {
    const bottom = glyphs[letter][row + 1]?.[column];
    return top === "1" ? bottom === "1" ? "█" : "▀" : bottom === "1" ? "▄" : " ";
  }).join("")).join(" ");
}

const logo = [0, 2, 4].map((row) => ({
  claude: pixelWord(["C", "L", "A", "U", "D", "E"], row),
  remote: pixelWord(["R", "E", "M", "O", "T", "E"], row),
}));

export function PixelLogo({ columns, width = columns }: { columns: number; width?: number }): React.JSX.Element {
  if (columns < 52) {
    return <Text bold color={theme.accent} wrap="truncate-end">{fit("▟█▙ CLAUDE REMOTE", width, false)}</Text>;
  }
  const colors = [theme.highlight, theme.accent, theme.deep];
  return (
    <Box flexDirection="column" aria-label="CLAUDE REMOTE">
      {columns >= 88
        ? logo.map(({ claude, remote }, i) => <Text key={i} color={colors[i] ?? theme.accent}>{claude}   {remote}</Text>)
        : (["claude", "remote"] as const).map((word) => (
          <Box key={word} flexDirection="column" marginBottom={word === "claude" ? 1 : 0}>
            {logo.map((row, i) => <Text key={i} color={colors[i] ?? theme.accent}>{row[word]}</Text>)}
          </Box>
        ))}
    </Box>
  );
}
