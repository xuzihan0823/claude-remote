// Adapted from https://github.com/shadcn-labs/termcn/tree/41ecfb26ed9849d6b6a3f9f5f494104cda43eee3/apps/web/registry/bases/ink/ui
// card, badge and keyboard-shortcuts. MIT, see LICENSE. Use cr's palette and compact row sizes.
import React from "react";
import { Box, Text, useIsScreenReaderEnabled, type BoxProps } from "ink";
import { PALETTE, toneColor, type Tone } from "../tokens.js";

export function Card({ children, borderColor = PALETTE.borderIdle, borderStyle = "round",
  paddingX = 1, bordered = true, ...props }: React.PropsWithChildren<BoxProps & { bordered?: boolean }>): React.JSX.Element {
  const screenReader = useIsScreenReaderEnabled();
  return (
    <Box {...props} flexDirection="column" paddingX={paddingX} borderColor={borderColor}
      {...(bordered && !screenReader ? { borderStyle } : {})}>
      {children}
    </Box>
  );
}

// Always inline so a status can appear inside another Text, including in the SDK drawers.
export function Badge({ label, tone = "muted", bold = true }: {
  label: string; tone?: Tone; bold?: boolean;
}): React.JSX.Element {
  return <Text aria-label={label} wrap="truncate-end" color={toneColor(tone)} bold={bold}>{label}</Text>;
}

interface Shortcut {
  key: string;
  description: string;
}

function ShortcutRow({ shortcut, compact }: { shortcut: Shortcut; compact: boolean }): React.JSX.Element {
  return (
    <Box columnGap={1} alignItems="center" aria-label={`${shortcut.key} ${shortcut.description}`}>
      <Box width={compact ? 6 : 9} flexShrink={0} justifyContent="center"
        {...(compact ? {} : { borderStyle: "single", borderColor: PALETTE.borderIdle })}>
        <Text color={PALETTE.accent} bold>{shortcut.key}</Text>
      </Box>
      <Text wrap="truncate-end" color={PALETTE.text}>{shortcut.description}</Text>
    </Box>
  );
}

export function KeyboardShortcuts({ shortcuts, compact }: {
  shortcuts: Shortcut[]; compact: boolean;
}): React.JSX.Element {
  const screenReader = useIsScreenReaderEnabled();
  return (
    <Card aria-role="toolbar" aria-label="快捷键帮助" borderColor={PALETTE.borderFocused}>
      {shortcuts.map((shortcut) => (
        <ShortcutRow key={shortcut.key} shortcut={shortcut} compact={compact || screenReader} />
      ))}
    </Card>
  );
}
