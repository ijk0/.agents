import fs from "node:fs";
import path from "node:path";

export interface ReadOnlySandboxSpec {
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

export function createReadOnlySandbox(opts: {
  attemptId: string;
  skillDir: string;
  worktree: string;
  briefsRootDir: string;
  briefPath: string;
}): ReadOnlySandboxSpec {
  fs.mkdirSync(opts.worktree, { recursive: true });
  fs.mkdirSync(opts.briefsRootDir, { recursive: true });
  const briefParent = path.dirname(path.resolve(opts.briefPath));
  fs.mkdirSync(briefParent, { recursive: true });

  const baseTmp = fs.realpathSync("/tmp");
  const roTmpDir = path.join(baseTmp, `arb-ro-${opts.attemptId}`);
  fs.mkdirSync(roTmpDir, { recursive: true });

  const profilePath = path.join(opts.skillDir, "src", "sandbox", "ro-probe.sb");
  const worktreeReal = fs.realpathSync(opts.worktree);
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
        `WORKTREE_REAL=${worktreeReal}`,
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
