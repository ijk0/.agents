import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PermissionMode } from "../config.ts";

export const DEFAULT_COMMAND_SUMMARY_BYTES = 160;

export const RESULT_LOG_WORKER_RULE =
  "Result logs (`*.result.md`) are execution traces: do not read them by default (exclude `-g '!*.result.md'` when searching brief directories); use targeted `rg` on a specific `*.result.md` only when diagnosing execution failures.";

export function buildWorkerPreamble(opts: {
  worktree: string;
  permissionMode: PermissionMode;
  scratchDir?: string;
}): string {
  const scratchTarget = opts.scratchDir ? `$TMPDIR (${opts.scratchDir})` : "$TMPDIR";
  const modeClause =
    opts.permissionMode === "read-only"
      ? ` [Mode: STRICT READ-ONLY -- do not modify repository files; write temporary probe files ONLY under ${scratchTarget}]`
      : "";
  return `[Workspace: ${opts.worktree}]${modeClause}\n[Artifact Rule: ${RESULT_LOG_WORKER_RULE}]\n\n`;
}

export interface EngineRunContext {
  attemptId: string;
  taskId: string;
  role: string;
  skillDir: string;
  arbHome: string;
  briefsRootDir: string;
  logsDir: string;
  piSessionsDir: string;
  worktree: string;
  briefPath: string;
  resultPath: string;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  commandSummaryBytes?: number;
  resumeSessionId?: string;
  forkSessionId?: string;
  onSpawn?: (pid: number) => void;
  onSession?: (sessionId: string, observedModel?: string | null) => void;
}

export interface EngineRunResult {
  exitCode: number;
  replyText: string;
  engineSessionId?: string | null;
  observedModel?: string | null;
  compactedCount?: number | null;
  errorMessage?: string | null;
}

/** Parse complete JSON records from stream-json output, returning the terminal record. */
export function parseFinalObject(
  output: string,
  terminal: (record: Record<string, unknown>) => boolean,
  observe?: (record: Record<string, unknown>) => void,
): Record<string, unknown> {
  let result: Record<string, unknown> | undefined;
  let buffer: string[] = [];
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (const line of output.split(/\r?\n/)) {
    if (!buffer.length && !line.trimStart().startsWith("{")) continue;
    buffer.push(line);
    for (const ch of line) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (quoted && ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') quoted = !quoted;
      if (quoted) continue;
      if (ch === "{") depth++;
      if (ch === "}") depth--;
    }
    if (depth > 0) continue;
    const record = JSON.parse(buffer.join("\n")) as Record<string, unknown>;
    buffer = [];
    if (terminal(record)) {
      result = record;
    } else {
      observe?.(record);
    }
  }
  if (buffer.length || !result) throw new Error("missing or truncated engine result");
  return result;
}

export function resolveExecutable(envOverrideKey: string, binName: string): string {
  const override = process.env[envOverrideKey];
  if (override && override.trim()) {
    return override.trim();
  }

  const home = os.homedir();
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const fallbackDirs = [
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    `/etc/profiles/per-user/${os.userInfo().username}/bin`,
    "/run/current-system/sw/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];

  for (const dir of [...pathDirs, ...fallbackDirs]) {
    const candidate = path.join(dir, binName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`executable "${binName}" not found on PATH (or set ${envOverrideKey})`);
}
