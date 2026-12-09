import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ArbDatabase, ArbGuardError, generateId, type GateRecord } from "./db.ts";
import { computeProjectSlug, currentGitHead, resolveWorktree } from "./tree.ts";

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
  timeoutSec?: number;
}): Promise<{ gate: GateRecord; summaryLines: string[] }> {
  if (opts.commandArgs.length === 0) {
    throw new ArbGuardError("INVALID_GATE_CMD", "arb gate requires a command after '--'");
  }
  if (opts.timeoutSec !== undefined && (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec <= 0)) {
    throw new ArbGuardError("INVALID_TIMEOUT", "gate timeout must be a positive number of seconds");
  }
  if (
    opts.expectReports !== undefined &&
    (!Number.isSafeInteger(opts.expectReports) || opts.expectReports < 0)
  ) {
    throw new ArbGuardError(
      "INVALID_REPORT_COUNT",
      "expected report count must be a nonnegative integer",
    );
  }

  const runDir = fs.realpathSync(opts.worktree);
  const realWorktree = resolveWorktree(runDir);
  const projectSlug = computeProjectSlug(realWorktree);
  const gateId = generateId("gate");
  const logPath = path.join(opts.db.logsDir, `${gateId}.log`);
  const markerPath = path.join(opts.db.logsDir, `${gateId}.start`);
  const startHead = currentGitHead(realWorktree);

  opts.db.db.transaction(() => {
    opts.db.acquireGateLock(realWorktree, gateId);
    opts.db.recordGateStart({
      gateId,
      taskId: opts.taskId,
      projectSlug,
      worktree: realWorktree,
      command: JSON.stringify(opts.commandArgs),
      startTreeHash: startHead,
      treeHash: startHead,
      logPath,
      startedAtMs: Date.now(),
    });
  }).immediate();

  try {
    fs.mkdirSync(opts.db.logsDir, { recursive: true });
    fs.writeFileSync(markerPath, `${Date.now()}\n`, "utf8");
    const markerMtimeMs = fs.statSync(markerPath).mtimeMs;

    const logFd = fs.openSync(logPath, "w");
    let spawnError: string | undefined;
    let timedOut = false;
    let exitCode = 1;

    try {
      const child = spawn(opts.commandArgs[0]!, opts.commandArgs.slice(1), {
        cwd: runDir,
        env: process.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const recordOutput = (chunk: Buffer) => {
        try {
          fs.writeFileSync(logFd, chunk);
        } catch {
          // Best-effort log write.
        }
      };
      child.stdout.on("data", recordOutput);
      child.stderr.on("data", recordOutput);

      let timer: ReturnType<typeof setTimeout> | undefined;
      if (opts.timeoutSec !== undefined && child.pid) {
        const pid = child.pid;
        timer = setTimeout(() => {
          timedOut = true;
          try {
            process.kill(-pid, "SIGTERM");
          } catch {
            try {
              process.kill(pid, "SIGTERM");
            } catch {
              // Already exited.
            }
          }
          setTimeout(() => {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              try {
                process.kill(pid, "SIGKILL");
              } catch {
                // Already exited.
              }
            }
          }, 1500).unref();
        }, opts.timeoutSec * 1000);
      }

      exitCode = await new Promise<number>((resolve) => {
        child.on("error", (err) => {
          spawnError = err.message;
          resolve(1);
        });
        child.on("close", (code, signal) => {
          if (signal && !timedOut) spawnError ||= `gate terminated by ${signal}`;
          resolve(code ?? 1);
        });
      });

      if (timer) clearTimeout(timer);
      if (timedOut) {
        exitCode = 124;
        spawnError = "GATE_TIMEOUT";
      } else if (spawnError && exitCode === 0) {
        exitCode = 1;
      }
    } finally {
      fs.closeSync(logFd);
    }

    const verifyReports = opts.reportDir !== undefined || opts.expectReports !== undefined;
    const reportRoot = opts.reportDir ? path.resolve(runDir, opts.reportDir) : runDir;
    const xmlFiles = verifyReports ? findTestXmlFiles(reportRoot) : [];

    let freshReports = 0;
    let staleReports = 0;
    for (const xml of xmlFiles) {
      const st = fs.statSync(xml);
      if (st.mtimeMs + 5 >= markerMtimeMs) {
        freshReports += 1;
      } else {
        staleReports += 1;
      }
    }

    const endHead = currentGitHead(realWorktree);
    let status: "passed" | "failed" = exitCode === 0 ? "passed" : "failed";
    let errorMessage: string | null = null;

    if (exitCode !== 0) {
      errorMessage = spawnError || `command exited with code ${exitCode}`;
    } else if (startHead !== endHead) {
      status = "failed";
      errorMessage = `HEAD_CHANGED: gate started on ${startHead || "(none)"} and finished on ${endHead || "(none)"}`;
    } else if (verifyReports && staleReports > 0) {
      status = "failed";
      errorMessage = `STALE_TEST_REPORT: found ${staleReports} stale TEST-*.xml file(s) older than gate start marker in ${reportRoot}`;
    } else if (opts.expectReports !== undefined && freshReports < opts.expectReports) {
      status = "failed";
      errorMessage = `MISSING_TEST_REPORTS: expected at least ${opts.expectReports} fresh TEST-*.xml file(s), found ${freshReports}`;
    }

    const finalized = opts.db.finalizeGate({
      gateId,
      status,
      exitCode,
      treeHash: endHead || startHead,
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
      gateId,
      status: "failed",
      exitCode: 1,
      treeHash: startHead,
      freshReports: 0,
      staleReports: 0,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return { gate, summaryLines: [] };
  } finally {
    try {
      fs.rmSync(markerPath, { force: true });
    } catch {
      // Ignore marker cleanup error.
    }
    opts.db.releaseGateLock(realWorktree, gateId);
  }
}
