import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { containsPath, overlappingTrees } from "./tree.ts";
import { macGateSystemRoots } from "./inputs.ts";

function ignoredOutput(root: string, directory: string): boolean {
  const rel = path.relative(root, directory);
  if (!rel || !containsPath(root, directory) || rel.split(path.sep).includes(".git")) return false;
  const git = (args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
  const ignored = git(["check-ignore", "-q", "--", rel + "/"]);
  const tracked = git(["--literal-pathspecs", "ls-files", "--cached", "--", rel]);
  return ignored.status === 0 && tracked.status === 0 && !tracked.stdout;
}

export function validateGatePlatform(readDirs: string[] = [], downstream: string[] = []): void {
  if (process.platform === "darwin") return;
  if (downstream.length) throw new Error("--downstream-output requires the macOS gate sandbox");
  if (readDirs.length) throw new Error("--read-dir requires the macOS gate sandbox");
}

export function gateSandbox(root: string, cwd: string, arbHome: string, command: string[], outputs: string[], reportDir?: string, readDirs: string[] = [], stages: {later?: string[]; downstream?: string[]} = {}) {
  const downstream = stages.downstream ?? [];
  validateGatePlatform(readDirs, downstream);
  const outputPath = (arg: string) => {
    const dir = path.resolve(cwd, arg);
    if (!ignoredOutput(root, dir)) throw new Error("gate output must be an ignored directory without tracked files: " + dir);
    return dir;
  };
  const allowed = new Set(outputs.map(outputPath));
  const reserved = downstream.map(outputPath);
  const hidden = [...new Set([...(stages.later ?? []), ...reserved])];
  for (const item of ["build", "dist", "target", ...(reportDir ? [reportDir] : [])]) {
    const dir = path.resolve(cwd, item);
    if (item !== reportDir && [...allowed, ...hidden, ...readDirs.map(read => path.resolve(cwd, read))].some(p => overlappingTrees(p, dir))) continue;
    if ((fs.existsSync(dir) || item === reportDir) && ignoredOutput(root, dir)) allowed.add(dir);
  }

  const state = fs.realpathSync(arbHome);
  const secrets = [state, ...[".ssh",".aws",".gnupg",".codex",".claude",".pi",".gemini"].map(name => path.join(os.homedir(),name))];
  const reads = new Set<string>();
  if (process.platform === "darwin") {
    for (const dir of readDirs) {
      const selected = path.resolve(cwd, dir);
      const real = fs.realpathSync(selected);
      if (secrets.some(s => overlappingTrees(real,s)) || [...allowed].some(output => overlappingTrees(output,real))) {
        throw new Error("unsafe gate read directory: " + dir);
      }
      reads.add(selected);
      reads.add(real);
    }
    const binary = command[0].includes("/") ? path.resolve(cwd,command[0]) : Bun.which(command[0]);
    if (binary && fs.existsSync(binary)) {
      const real = fs.realpathSync(binary);
      if (secrets.some(s => containsPath(s,real))) throw new Error("unsafe gate executable");
      if (!containsPath(root,real) && !["/bin","/usr","/opt/homebrew","/nix/store","/sbin","/System"].some(s=>containsPath(s,real))) {
        reads.add(binary);
        reads.add(real);
      }
    }
  }
  if (reserved.some(dir => [...allowed].some(output => overlappingTrees(dir,output)))) {
    throw new Error("a downstream output overlaps this gate's own output");
  }
  for (const dir of [...allowed,...reserved]) {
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
      ? macGateSystemRoots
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
        "(allow file-read* " + rules([...readable, ...writable, ...reads]) + ")",
        ...(hidden.length ? ["(deny file-read* file-read-metadata " + rules(hidden) + ")",
          "(allow file-read* file-read-metadata " + rules([...writable, ...reads]) + ")"] : []),
        "(allow file-write* " + rules(writable) + ' (literal "/dev/null"))',
        "(deny file-read* file-write* " + rules(secrets) + ")",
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
    const args = process.platform === "darwin"
      ? [process.execPath, path.resolve(import.meta.dir, "../bin/arb"), "_gate-command", cwd, ...prefix, ...command]
      : ["/bin/sh", "-c", 'IFS= read -r ready && [ "$ready" = ready ] && exec "$@"', "arb-gate", ...prefix, ...command];
    return { args, hidden, cwd: process.platform === "darwin" ? "/" : cwd,
      env, outputs:[...allowed], reads:[...reads].sort(), cleanup: () => fs.rmSync(scratch, {recursive:true,force:true}) };
  } catch (err) {
    fs.rmSync(scratch, {recursive:true,force:true});
    throw err;
  }
}
