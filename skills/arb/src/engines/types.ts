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
  errorMessage?: string | null;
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
