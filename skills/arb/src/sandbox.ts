import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { resolveWorktree } from "./tree.ts";

export interface EngineSandbox {
  roTmpDir: string;
  wrapCommand(cmd: string[], env: Record<string, string | undefined>): {
    cmd: string[];
    env: Record<string, string | undefined>;
  };
  cleanup(): void;
}

function toDataVolumePath(realPath: string): string {
  if (realPath.startsWith("/Users/")) {
    return `/System/Volumes/Data${realPath}`;
  }
  return realPath;
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function claudeProjectSlug(dir: string): string {
  return dir.replace(/[^a-zA-Z0-9]/g, "-");
}

function claudeProjectDirPattern(dirs: string[]): string {
  const unique = [...new Set(dirs.map((d) => fs.realpathSync(d)))];
  const parts = unique.map((d) => {
    const slug = claudeProjectSlug(d);
    return slug.length <= 200
      ? escapeRegex(slug)
      : `${escapeRegex(slug.slice(0, 200))}-[0-9a-z]+`;
  });
  return parts.length === 1 ? parts[0]! : `(${parts.join("|")})`;
}

export function createEngineSandbox(opts: {
  attemptId: string;
  engine: "agy" | "claude" | "pi";
  permissionMode: "read-only" | "workspace-write";
  arbHome: string;
  skillDir: string;
  worktree: string;
  briefsRootDir: string;
  briefPath: string;
  claudeSessionId?: string;
}): EngineSandbox {
  // Unsandboxed Claude sessions source shell snapshots and load memory and
  // transcripts from the shared config directory. The profile admits only the
  // records of the session named here.
  if (opts.engine === "claude" && !SESSION_ID.test(opts.claudeSessionId ?? "")) {
    throw new Error(`Claude session id must be a UUID: ${opts.claudeSessionId ?? "missing"}`);
  }
  fs.mkdirSync(opts.worktree, { recursive: true });
  fs.mkdirSync(opts.briefsRootDir, { recursive: true });
  const briefParent = path.dirname(path.resolve(opts.briefPath));
  fs.mkdirSync(briefParent, { recursive: true });

  const baseTmp = fs.realpathSync("/tmp");
  const roTmpDir = path.join(baseTmp, `arb-ro-${opts.attemptId}`);
  fs.mkdirSync(roTmpDir, { mode: 0o700 });

  const profilePath = path.join(opts.skillDir, "src", "sandbox", "ro-probe.sb");
  const worktreeReal = resolveWorktree(opts.worktree);
  const git = spawnSync("git", ["-C", worktreeReal, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" });
  const commonGit = git.status === 0 ? fs.realpathSync(git.stdout.trimEnd()) : path.join(worktreeReal, ".git");
  const arbHome = fs.realpathSync(opts.arbHome);
  // Seatbelt matches resolved paths; a symlinked config or projects dir would match nothing.
  const claudeConfig = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
  const claudeState = opts.engine !== "claude" ? roTmpDir
    : fs.existsSync(claudeConfig) ? fs.realpathSync(claudeConfig) : claudeConfig;
  const claudeProjects = path.join(claudeState, "projects");
  const claudeProjectsReal = opts.engine !== "claude" ? path.join(roTmpDir, "projects")
    : fs.existsSync(claudeProjects) ? fs.realpathSync(claudeProjects) : claudeProjects;
  const claudeProjectRe = opts.engine === "claude"
    ? claudeProjectDirPattern([opts.worktree, worktreeReal])
    : "no-claude-project";
  const claudeSession = opts.engine === "claude" ? opts.claudeSessionId! : "no-claude-session";
  const agyState = opts.engine === "agy" ? path.join(os.homedir(), ".gemini", "antigravity-cli") : roTmpDir;
  const briefsReal = fs.realpathSync(opts.briefsRootDir);
  const briefParentReal = fs.realpathSync(briefParent);

  const sandboxExecBin = "/usr/bin/sandbox-exec";

  return {
    roTmpDir,
    wrapCommand(cmd, env) {
      const wrappedCmd = [
        sandboxExecBin,
        "-f",
        profilePath,
        "-D",
        `SCRATCH=${roTmpDir}`,
        "-D", `MODE=${opts.permissionMode}`,
        "-D", `CLAUDE_PROJECTS_RE=${escapeRegex(claudeProjectsReal)}`,
        "-D", `CLAUDE_PROJECT_RE=${claudeProjectRe}`,
        "-D", `CLAUDE_SESSION=${claudeSession}`,
        "-D", `AGY_STATE=${agyState}`,
        "-D", `ARB_HOME_REAL=${arbHome}`,
        "-D", `ARB_HOME_DATA=${toDataVolumePath(arbHome)}`,
        "-D", `GIT_REAL=${commonGit}`,
        "-D", `GIT_DATA=${toDataVolumePath(commonGit)}`,
        "-D", `WORKTREE_REAL=${worktreeReal}`,
        "-D",
        `WORKTREE_DATA=${toDataVolumePath(worktreeReal)}`,
        "-D",
        `BRIEFS_REAL=${briefsReal}`,
        "-D",
        `BRIEFS_DATA=${toDataVolumePath(briefsReal)}`,
        "-D",
        `BRIEF_PARENT_REAL=${briefParentReal}`,
        "-D",
        `BRIEF_PARENT_DATA=${toDataVolumePath(briefParentReal)}`,
        ...cmd,
      ];
      return {
        cmd: wrappedCmd,
        env: {
          ...env,
          TMPDIR: roTmpDir,
          ...(opts.engine === "claude" ? { CLAUDE_CODE_TMPDIR: roTmpDir } : {}),
          ARB_RO_TMPDIR: roTmpDir,
        },
      };
    },
    cleanup() {
      try {
        fs.rmSync(roTmpDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of probe scratch space.
      }
    },
  };
}
