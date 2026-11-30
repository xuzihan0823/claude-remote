import type { SessionStatus } from "../api.js";

export const theme = {
  accent: "#D97757",
  highlight: "#E59578",
  deep: "#B85D40",
  online: "#73BF69",
  warning: "#E2B354",
  error: "#E06C75",
  text: "#EDE9E4",
  muted: "#8A847D",
  line: "#3C3836",
  selected: "#262320",
} as const;

export const symbols = {
  selection: "❯",
  bar: "▎",
  agent: "✦",
  thinking: "◇",
  success: "✓",
  error: "✗",
  spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
} as const;

export const statusColor: Record<SessionStatus, string> = {
  idle: theme.muted,
  "terminal-driving": theme.warning,
  "daemon-driving": theme.online,
};
