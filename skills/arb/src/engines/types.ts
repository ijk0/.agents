import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PermissionMode } from "../config.ts";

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
  originalBriefPath?: string;
  resultPath: string;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  resumeSessionId?: string;
  forkSessionId?: string;
  parentAttemptId?: string;
  onSpawn?: (pid: number) => void;
  onSession?: (sessionId: string, observedModel?: string | null) => void;
}

export interface EngineRunResult {
  exitCode: number;
  replyText: string;
  engineSessionId?: string | null;
  observedModel?: string | null;
  modelEvidence?: { provider: string; model: string; responseModel: string | null };
  errorMessage?: string | null;
}

/** Single JSON result with optional plain diagnostic lines around it. */
export function parseFinalObject(output: string): Record<string, unknown> {
  const lines = output.trim().split(/\r?\n/);
  const first = lines.findIndex(line => line.trimStart().startsWith("{"));
  let last = lines.length - 1;
  while (last >= first && last >= 0 && !lines[last]!.trimEnd().endsWith("}")) {
    if (/^\s*[{[]/.test(lines[last]!)) throw new Error("truncated engine result");
    last--;
  }
  if (first < 0 || last < first) throw new Error("missing engine result");
  return JSON.parse(lines.slice(first, last + 1).join("\n")) as Record<string, unknown>;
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
