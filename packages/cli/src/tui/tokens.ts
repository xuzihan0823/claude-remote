export const PALETTE = {
  background: "#18181a",
  card: "#242426",
  selected: "#392925",
  line: "#414144",
  accent: "#e5aa94",
  claude: "#da896c",
  ok: "#91c6a5",
  warn: "#dabb85",
  err: "#ee9388",
  info: "#93b9de",
  purple: "#c6a7df",
  text: "#eceae6",
  subtext: "#aaa9ad",
  muted: "#95959e",
  borderFocused: "#ba7961",
  borderIdle: "#59595e",
} as const;

export type Tone = "ok" | "warn" | "err" | "info" | "accent" | "claude" | "muted";

export function toneColor(tone: Tone): string {
  switch (tone) {
    case "ok":
      return PALETTE.ok;
    case "warn":
      return PALETTE.warn;
    case "err":
      return PALETTE.err;
    case "info":
      return PALETTE.info;
    case "accent":
      return PALETTE.accent;
    case "claude":
      return PALETTE.claude;
    case "muted":
      return PALETTE.muted;
  }
}

/** 清理终端控制序列与多余换行，防止会话标题或外部输出污染布局。 */
export function cleanSingleLine(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 保留换行的安全文本清理（剥离 ANSI 转义与危险控制字符）。 */
export function cleanMultiLine(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}
