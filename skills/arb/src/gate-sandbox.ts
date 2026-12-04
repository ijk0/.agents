import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { containsPath, overlappingTrees } from "./tree.ts";

function ignoredOutput(root: string, directory: string): boolean {
  const rel = path.relative(root, directory);
  if (!rel || !containsPath(root, directory) || rel.split(path.sep).includes(".git")) return false;
  const git = (args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  const ignored = git(["check-ignore", "-q", "--", rel + "/"]);
  const tracked = git(["--literal-pathspecs", "ls-files", "--cached", "--", rel]);
  return ignored.status === 0 && tracked.status === 0 && !tracked.stdout;
}

export function gateSandbox(root: string, cwd: string, arbHome: string, command: string[], outputs: string[], reportDir?: string) {
  const allowed = new Set<string>();
  for (const arg of outputs) {
    const dir = path.resolve(cwd, arg);
    if (!ignoredOutput(root, dir)) throw new Error("gate output must be an ignored directory without tracked files: " + dir);
    allowed.add(dir);
  }
  for (const item of ["build", "dist", "target", ...(reportDir ? [reportDir] : [])]) {
    const dir = path.resolve(cwd, item);
    if ((fs.existsSync(dir) || item === reportDir) && ignoredOutput(root, dir)) allowed.add(dir);
  }

  const state = fs.realpathSync(arbHome);
  for (const dir of allowed) {
    let ancestor = dir;
    while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
    if (fs.realpathSync(ancestor) !== ancestor || overlappingTrees(dir, state)) {
      throw new Error("unsafe gate output directory: " + dir);
    }
    fs.mkdirSync(dir, { recursive: true });
  }
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "arb-gate-"));
  try {
    if (overlappingTrees(scratch, root) || overlappingTrees(scratch, state)) throw new Error("gate scratch must be outside the worktree and ledger");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, LANG: process.env.LANG || "C",
      LC_ALL: process.env.LC_ALL, CI: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    };
    const system = process.platform === "darwin"
      ? ["/System/Library", "/Library/Apple", "/Library/Developer", "/Applications/Xcode.app", "/usr", "/bin", "/sbin", "/opt/homebrew", "/nix/store", "/private/etc", "/dev"]
      : ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc", "/opt", "/nix/store"];
    const git = spawnSync("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"], {encoding:"utf8"});
    const readable = [root, ...system, ...(git.status === 0 ? [fs.realpathSync(git.stdout.trimEnd())] : [])];
    const writable = [scratch, ...allowed];
    let prefix: string[];
    if (process.platform === "darwin") {
      const rules = (dirs: string[]) => dirs.map(d => "(subpath " + JSON.stringify(d) + ")").join(" ");
      const profile = [
        "(version 1)", "(allow default)", "(deny file-read*)", "(allow file-read-metadata)", "(deny file-write*)", "(deny network*)",
        "(deny signal)", "(allow signal (target same-sandbox))", "(deny process-info*)", "(allow process-info* (target same-sandbox))",
        "(deny mach-lookup)", '(allow mach-lookup (global-name "com.apple.system.logger"))',
        fs.existsSync("/System/Library/Sandbox/Profiles/dyld-support.sb")
          ? '(import "dyld-support.sb")' : '(allow file-read* (literal "/"))',
        "(allow file-read* " + rules([...readable, ...writable]) + ")",
        "(allow file-write* " + rules(writable) + ' (literal "/dev/null"))',
        "(deny file-read* file-write* " + rules([state]) + ")",
      ].join("\n");
      prefix = ["/usr/bin/sandbox-exec", "-p", profile];
    } else if (process.platform === "linux" && fs.existsSync("/usr/bin/bwrap")) {
      if (containsPath(root, state)) throw new Error("gate ledger must be outside the candidate worktree");
      prefix = ["/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--proc", "/proc", "--dev", "/dev"];
      for (const dir of [...new Set(readable)].filter(d => fs.existsSync(d))) prefix.push("--ro-bind", dir, dir);
      for (const dir of writable) prefix.push("--bind", dir, dir);
      prefix.push("--chdir", cwd, "--");
    } else throw new Error("host gate requires macOS Seatbelt or Linux /usr/bin/bwrap");

    // The detached session cannot execute candidate code before its identity is durable.
    return { args: ["/bin/sh", "-c", 'IFS= read -r ready && [ "$ready" = ready ] && exec "$@"', "arb-gate", ...prefix, ...command],
      env, cleanup: () => fs.rmSync(scratch, {recursive:true,force:true}) };
  } catch (err) {
    fs.rmSync(scratch, {recursive:true,force:true});
    throw err;
  }
}
