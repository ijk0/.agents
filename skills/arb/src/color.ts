// Zero-dependency ANSI styling with TTY / NO_COLOR / ARB_FORCE_COLOR awareness
// and exact visible-width column padding (strictly ASCII-safe for Ghostty).

const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

export function isColorEnabled(stream: NodeJS.WriteStream = process.stdout): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  if (process.env.ARB_NO_COLOR === "1") return false;
  if (process.env.ARB_FORCE_COLOR === "1" || process.env.FORCE_COLOR === "1") return true;
  if (process.env.TERM === "dumb") return false;
  return Boolean(stream?.isTTY);
}

function wrap(code: string, resetCode: string, text: string, stream?: NodeJS.WriteStream): string {
  if (!text || !isColorEnabled(stream)) return text;
  return `\x1b[${code}m${text}\x1b[${resetCode}m`;
}

export const style = {
  bold: (s: string, st?: NodeJS.WriteStream) => wrap("1", "22", s, st),
  dim: (s: string, st?: NodeJS.WriteStream) => wrap("2", "22", s, st),
  red: (s: string, st?: NodeJS.WriteStream) => wrap("31", "39", s, st),
  green: (s: string, st?: NodeJS.WriteStream) => wrap("32", "39", s, st),
  yellow: (s: string, st?: NodeJS.WriteStream) => wrap("33", "39", s, st),
  blue: (s: string, st?: NodeJS.WriteStream) => wrap("34", "39", s, st),
  magenta: (s: string, st?: NodeJS.WriteStream) => wrap("35", "39", s, st),
  cyan: (s: string, st?: NodeJS.WriteStream) => wrap("36", "39", s, st),
  boldRed: (s: string, st?: NodeJS.WriteStream) => wrap("1;31", "22;39", s, st),
  boldGreen: (s: string, st?: NodeJS.WriteStream) => wrap("1;32", "22;39", s, st),
  boldYellow: (s: string, st?: NodeJS.WriteStream) => wrap("1;33", "22;39", s, st),
  boldBlue: (s: string, st?: NodeJS.WriteStream) => wrap("1;34", "22;39", s, st),
  boldMagenta: (s: string, st?: NodeJS.WriteStream) => wrap("1;35", "22;39", s, st),
  boldCyan: (s: string, st?: NodeJS.WriteStream) => wrap("1;36", "22;39", s, st),
};

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

export function padAnsi(text: string, width: number): string {
  const visibleLen = stripAnsi(text).length;
  return visibleLen >= width ? text : text + " ".repeat(width - visibleLen);
}

export function colorEngineOrFamily(text: string, familyOrEngine: string): string {
  const key = familyOrEngine.toLowerCase();
  if (key === "codex" || key === "gpt") return style.green(text);
  if (key === "claude") return style.yellow(text);
  if (key === "agy" || key === "gemini" || key === "gemini-app") return style.cyan(text);
  if (key === "pi" || key === "deepseek") return style.magenta(text);
  return text;
}

export function colorSandbox(mode: string): string {
  if (mode === "read-only") return style.cyan(mode);
  if (mode === "workspace-write") return style.yellow(mode);
  return mode;
}

export function colorStatus(status: string): string {
  switch (status.toLowerCase()) {
    case "completed":
    case "passed":
    case "accepted":
      return style.boldGreen(status);
    case "running":
      return style.boldCyan(status);
    case "unknown":
      return style.boldYellow(status);
    case "failed":
    case "rejected":
    case "stopped":
      return style.boldRed(status);
    default:
      return style.dim(status);
  }
}

export function colorVerdict(verdict: string | null | undefined): string {
  if (!verdict || verdict === "-") return style.dim("-");
  if (verdict === "ACCEPT") return style.boldGreen(verdict);
  if (verdict === "ACCEPT-WITH-FIXES") return style.boldYellow(verdict);
  if (verdict === "REJECT") return style.boldRed(verdict);
  return verdict;
}

export function renderQuotaBar(fraction: number, width = 10): string {
  const clamped = Math.max(0, Math.min(1, fraction));
  const filled = Math.round(clamped * width);
  const empty = width - filled;
  const barRaw = `[${"#".repeat(filled)}${".".repeat(empty)}]`;
  const pctStr = `${(clamped * 100).toFixed(1)}%`.padStart(6);
  const combined = `${barRaw} ${pctStr}`;

  if (clamped <= 0.1) return style.boldRed(combined);
  if (clamped <= 0.4) return style.yellow(combined);
  return style.green(combined);
}
