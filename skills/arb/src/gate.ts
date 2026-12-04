import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ArbDatabase, ArbGuardError, generateId, type GateRecord } from "./db.ts";
import { computeProjectSlug, computeTreeHash, resolveWorktree } from "./tree.ts";
import { gateSandbox } from "./gate-sandbox.ts";

function findTestXmlFiles(rootDir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) return results;

  function walk(dir: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules" || ent.name === ".gradle") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && /^TEST-.*\.xml$/i.test(ent.name)) {
        results.push(full);
      }
    }
  }

  walk(rootDir);
  return results;
}

export async function runHostGate(opts: {
  db: ArbDatabase;
  taskId: string;
  worktree: string;
  commandArgs: string[];
  reportDir?: string;
  expectReports?: number;
  outputDirs?: string[];
  required?: boolean;
}): Promise<{ gate: GateRecord; summaryLines: string[] }> {
  if (opts.commandArgs.length === 0) {
    throw new ArbGuardError("INVALID_GATE_CMD", "arb gate requires a command after '--'");
  }

  if (opts.expectReports !== undefined && (!Number.isSafeInteger(opts.expectReports) || opts.expectReports < 0)) {
    throw new ArbGuardError("INVALID_REPORT_COUNT", "expected report count must be a nonnegative integer");
  }
  const runDir = fs.realpathSync(opts.worktree);
  const realWorktree = resolveWorktree(runDir);
  const projectSlug = computeProjectSlug(realWorktree);
  const gateId = generateId("gate");
  const logPath = path.join(opts.db.logsDir, `${gateId}.log`);
  const markerPath = path.join(opts.db.logsDir, `${gateId}.start`);

  // Reserve the gate and supersede the previous result before any fallible I/O.
  opts.db.db.transaction(() => {
    opts.db.acquireGateLock(realWorktree, gateId);
    opts.db.recordGateStart({
      gateId, taskId: opts.taskId, projectSlug, worktree: realWorktree,
      command: JSON.stringify(opts.commandArgs), logPath, startedAtMs: Date.now(),
      required: opts.required,
      policy: JSON.stringify([runDir, opts.commandArgs, opts.reportDir ?? null, opts.expectReports ?? null,
        [...new Set(opts.outputDirs ?? [])].sort()]),
    });
  }).immediate();
  let preTreeHash = "";
  let releaseSafe = true;
  let sandbox: ReturnType<typeof gateSandbox> | undefined;
  try {
    fs.mkdirSync(opts.db.logsDir, { recursive: true });
    fs.writeFileSync(markerPath, `${Date.now()}\n`, "utf8");
    const markerMtimeMs = fs.statSync(markerPath).mtimeMs;
    preTreeHash = computeTreeHash(realWorktree, true);
    opts.db.db.query("UPDATE gates SET start_tree_hash=?, tree_hash=? WHERE gate_id=?")
      .run(preTreeHash, preTreeHash, gateId);
    sandbox = gateSandbox(realWorktree, runDir, opts.db.arbHome, opts.commandArgs, opts.outputDirs ?? [], opts.reportDir);
    const logFd = fs.openSync(logPath, "w");
    let spawnError: string | undefined;
    let exitCode: number;
    try {
      const child = spawn(sandbox.args[0]!, sandbox.args.slice(1), {
        cwd: runDir, env: sandbox.env, detached: true, stdio: "pipe",
      });
      // Only the controller opens the ledger log. The command inherits pipes.
      const recordOutput = (chunk: Buffer) => {
        if (spawnError) return;
        try { fs.writeFileSync(logFd, chunk); }
        catch (err) { spawnError = `cannot record gate output: ${(err as Error).message}`; }
      };
      child.stdout.on("data", recordOutput);
      child.stderr.on("data", recordOutput);
      const closed = new Promise<number>((resolve) => {
        child.on("error", err => { spawnError = err.message; });
        child.stdin.on("error", () => { /* the launcher can exit before the handshake */ });
        child.on("close", (code, signal) => {
          if (signal) spawnError ||= `gate terminated by ${signal}`;
          resolve(code ?? 1);
        });
      });
      try {
        if (child.pid) {
          opts.db.bindGateCommand(gateId, child.pid);
          releaseSafe = false;
          child.stdin.end("ready\n");
        }
      } catch (err) {
        child.stdin.end();
        await closed;
        throw err;
      }
      exitCode = await closed;
      while (child.pid && opts.db.gateMembersAlive(gateId, child.pid)) await Bun.sleep(200);
      releaseSafe = true;
      if (spawnError && exitCode === 0) exitCode = 1;
    } finally {
      fs.closeSync(logFd);
    }

    const postTreeHash = computeTreeHash(realWorktree, true);
    const scanRoot = opts.reportDir
      ? path.resolve(runDir, opts.reportDir)
      : runDir;
    const xmlFiles = findTestXmlFiles(scanRoot);

    let freshReports = 0;
    let staleReports = 0;
    for (const xml of xmlFiles) {
      const st = fs.statSync(xml);
      // Allow 5ms tolerance for filesystem sub-millisecond rounding on identical tick
      if (st.mtimeMs + 5 >= markerMtimeMs) {
        freshReports += 1;
      } else {
        staleReports += 1;
      }
    }

    let status: "passed" | "failed" = exitCode === 0 ? "passed" : "failed";
    let errorMessage: string | null = null;

    if (exitCode !== 0) {
      errorMessage = spawnError || `command exited with code ${exitCode}`;
    } else if (postTreeHash !== preTreeHash) {
      status = "failed";
      errorMessage = `TREE_HASH_DRIFT: gate started on ${preTreeHash} and finished on ${postTreeHash}`;
    } else if (staleReports > 0) {
      status = "failed";
      errorMessage = `STALE_TEST_REPORT: found ${staleReports} stale TEST-*.xml file(s) older than gate start marker`;
    } else if (opts.expectReports !== undefined && freshReports < opts.expectReports) {
      status = "failed";
      errorMessage = `MISSING_TEST_REPORTS: expected at least ${opts.expectReports} fresh TEST-*.xml file(s), found ${freshReports}`;
    }

    const finalized = opts.db.finalizeGate({
      gateId,
      status,
      exitCode,
      treeHash: postTreeHash,
      freshReports,
      staleReports,
      errorMessage,
    });

    const rawLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    const relevant = rawLog
      .split(/\r?\n/)
      .filter((ln) =>
        /(FAIL|ERROR|BUILD (SUCCESSFUL|FAILED)|tests? completed|pass|ok\b|summary)/i.test(ln),
      )
      .slice(-20);
    const tailFallback = rawLog
      .split(/\r?\n/)
      .filter((ln) => ln.trim().length > 0)
      .slice(-12);

    return {
      gate: finalized,
      summaryLines: relevant.length > 0 ? relevant : tailFallback,
    };
  } catch (err) {
    const gate = opts.db.finalizeGate({
      gateId, status: "failed", exitCode: 1, treeHash: preTreeHash, freshReports: 0, staleReports: 0,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return { gate, summaryLines: [] };
  } finally {
    try {
      fs.rmSync(markerPath, { force: true });
    } catch {
      // Ignore marker cleanup failure.
    }
    if (releaseSafe) {
      opts.db.releaseGateLock(realWorktree, gateId);
      sandbox?.cleanup();
    }
  }
}
