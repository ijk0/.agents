import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { text as readStreamText } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { ArbDatabase, ArbGuardError, generateId, isProcessGroupAlive, type GateRecord } from "./db.ts";
import {
  aggregateJunitFiles,
  computeTaskReviewCoverage,
  serializeCandidateSnapshot,
  type JunitCounts,
  type ReviewCoverageSummary,
} from "./review-coverage.ts";
import { captureCandidateSnapshot, computeProjectSlug, currentGitHead, resolveRepoRoot, resolveWorktree } from "./tree.ts";

const INTERRUPT_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
type InterruptSignal = keyof typeof INTERRUPT_EXIT_CODES;
type ShutdownCause = "timeout" | InterruptSignal;

function signalGroup(pgid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(-pgid, signal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // The probe determines whether the lock can be released, even if signaling fails.
    if (code !== "ESRCH" && code !== "EPERM") throw err;
  }
}

async function waitForGroupExit(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (isProcessGroupAlive(pgid)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return false;
    await Bun.sleep(Math.min(20, remaining));
  }
  return true;
}

async function terminateGroup(pgid: number): Promise<boolean> {
  if (!isProcessGroupAlive(pgid)) return true;
  // Killing leftover group members is part of the gate mutex. Daemons that leave the group are out of scope.
  signalGroup(pgid, "SIGTERM");
  if (await waitForGroupExit(pgid, 1500)) return true;
  signalGroup(pgid, "SIGKILL");
  return waitForGroupExit(pgid, 5000);
}

function looksLikeJunitXmlFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(8192);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return false;
    const head = buf.subarray(0, bytesRead).toString("utf8");
    return /<(?:testsuites?|testcase)\b/i.test(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function findTestXmlFiles(rootDir: string, explicitReportDir: boolean): string[] {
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
      } else if (ent.isFile() && /\.xml$/i.test(ent.name)) {
        if (
          /^TEST-.*\.xml$/i.test(ent.name) ||
          (explicitReportDir && (/junit/i.test(ent.name) || looksLikeJunitXmlFile(full)))
        ) {
          results.push(full);
        }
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
}): Promise<{
  gate: GateRecord;
  summaryLines: string[];
  reviewCoverage: ReviewCoverageSummary;
  interrupted: boolean;
}> {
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
  const repoRoot = resolveRepoRoot(realWorktree);
  const projectSlug = computeProjectSlug(realWorktree);
  const gateId = generateId("gate");
  const logPath = path.join(opts.db.logsDir, `${gateId}.log`);
  const markerPath = path.join(opts.db.logsDir, `${gateId}.start`);
  const startHead = currentGitHead(realWorktree);
  const reportRoot = opts.reportDir ? path.resolve(runDir, opts.reportDir) : runDir;
  const excludeUntrackedUnder = opts.reportDir ? [reportRoot] : undefined;
  const startSnapshot = captureCandidateSnapshot(realWorktree, { excludeUntrackedUnder });

  let reserved = false;
  let pgid: number | null = null;
  let deadlineAt: number | undefined;
  let shutdownCause: ShutdownCause | undefined;
  const shutdown = Promise.withResolvers<void>();
  const deadlineExpired = () => deadlineAt !== undefined && performance.now() >= deadlineAt;
  const requestShutdown = (cause: ShutdownCause) => {
    if (shutdownCause === undefined) {
      shutdownCause = deadlineExpired() ? "timeout" : cause;
      shutdown.resolve();
      if (shutdownCause === cause) return;
    }
    if (cause !== "timeout" && pgid !== null) {
      signalGroup(pgid, "SIGKILL");
    }
  };
  const signals = Object.keys(INTERRUPT_EXIT_CODES) as InterruptSignal[];
  const handlers = signals.map((signal) => ({ signal, handler: () => requestShutdown(signal) }));

  try {
    for (const { signal, handler } of handlers) process.on(signal, handler);
    opts.db.db.transaction(() => {
      opts.db.acquireGateLock(realWorktree, gateId);
      opts.db.recordGateStart({
        gateId,
        taskId: opts.taskId,
        projectSlug,
        repoRoot,
        worktree: realWorktree,
        command: JSON.stringify(opts.commandArgs),
        startTreeHash: startHead,
        treeHash: startHead,
        candidateHash: startSnapshot?.fingerprint ?? null,
        candidateSnapshot: serializeCandidateSnapshot(startSnapshot),
        logPath,
        startedAtMs: Date.now(),
      });
    }).immediate();
    reserved = true;

    let exitCode = 1;
    let errorMessage: string | null = null;
    let endHead = startHead;
    let endSnapshot = startSnapshot;
    let freshReports = 0;
    let staleReports = 0;
    let junitCounts: JunitCounts | null = null;
    let summaryLines: string[] = [];
    try {
      fs.mkdirSync(opts.db.logsDir, { recursive: true });
      fs.writeFileSync(markerPath, `${Date.now()}\n`, "utf8");
      const markerMtimeMs = fs.statSync(markerPath).mtimeMs;

      const logFd = fs.openSync(logPath, "w");
      let failurePipe: Readable | null | undefined;
      try {
        const child = spawn(
          process.execPath,
          ["--no-env-file", "--config=/dev/null", path.join(import.meta.dir, "gate-launcher.ts"), runDir, ...opts.commandArgs],
          { cwd: "/", env: process.env, detached: true, stdio: ["ignore", logFd, logFd, "pipe", "pipe"] },
        );
        pgid = child.pid ?? null;
        const leaderExit = new Promise<void>((resolve) => {
          child.once("error", (err) => {
            errorMessage ??= err.message;
            resolve();
          });
          child.once("exit", (code, signal) => {
            exitCode = code ?? 1;
            if (signal) errorMessage ??= `gate terminated by ${signal}`;
            resolve();
          });
        });
        const launcherPipe = child.stdio[3] as Writable | null | undefined;
        launcherPipe?.on("error", (err) => {
          errorMessage ??= err.message;
        });
        // Only the launcher has fd 4. The command's stdout and stderr go directly to the log.
        failurePipe = child.stdio[4] as Readable | null | undefined;
        const spawnFailure = failurePipe && readStreamText(failurePipe).catch(
          (err) => `gate launcher error channel: ${err.message}`,
        );

        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          let bound = false;
          if (pgid !== null) {
            if (!launcherPipe?.writable || !failurePipe) throw new Error("gate launcher is missing a control pipe");

            // Test-only pause with the launcher still waiting for authorization.
            const holdFile = process.env.ARB_TEST_GATE_HOLD_FILE;
            if (holdFile) {
              fs.writeFileSync(`${holdFile}.ready`, `${pgid}\n`);
              while (!shutdownCause && !fs.existsSync(holdFile)) await Bun.sleep(10);
            }

            bound = opts.db.bindGateBuildGroup(realWorktree, gateId, pgid);
            await setImmediate();
          }
          if (bound && !shutdownCause) {
            launcherPipe!.end("go\n");
            if (opts.timeoutSec !== undefined) {
              const timeoutMs = opts.timeoutSec * 1000;
              deadlineAt = performance.now() + timeoutMs;
              timer = setTimeout(() => requestShutdown("timeout"), timeoutMs);
            }
            await Promise.race([leaderExit, shutdown.promise]);
          } else {
            launcherPipe?.end();
            await leaderExit;
            if (pgid !== null && !bound) {
              exitCode = 1;
              errorMessage = `GATE_LOCK_LOST: could not bind ${gateId} to process group ${pgid}`;
            }
          }
        } finally {
          try {
            if (launcherPipe && !launcherPipe.writableEnded) launcherPipe.end();
            // A shutdown request can arrive before the leader exits. The group must
            // finish cleanup within the same wait, including when the leader resists TERM.
            if (pgid !== null && await terminateGroup(pgid)) pgid = null;
          } finally {
            if (deadlineExpired()) requestShutdown("timeout");
            deadlineAt = undefined;
            if (timer !== undefined) clearTimeout(timer);
          }
          if (pgid === null || child.exitCode !== null || child.signalCode !== null) {
            await leaderExit;
            const failure = await spawnFailure;
            if (failure) {
              exitCode = 1;
              errorMessage = failure.startsWith("signal:")
                ? `gate terminated by ${failure.slice("signal:".length)}`
                : failure.replace(/^spawn:/, "");
            }
          }
        }
      } finally {
        failurePipe?.destroy();
        fs.closeSync(logFd);
      }

      if (errorMessage && exitCode === 0) exitCode = 1;

      const verifyReports = opts.reportDir !== undefined || opts.expectReports !== undefined;
      const xmlFiles = verifyReports ? findTestXmlFiles(reportRoot, opts.reportDir !== undefined) : [];
      const freshReportFiles: string[] = [];

      for (const xml of xmlFiles) {
        const st = fs.statSync(xml);
        if (st.mtimeMs + 5 >= markerMtimeMs) {
          freshReportFiles.push(xml);
        } else {
          staleReports += 1;
        }
      }
      freshReports = freshReportFiles.length;
      junitCounts = verifyReports ? aggregateJunitFiles(freshReportFiles) : null;

      endHead = currentGitHead(realWorktree);
      endSnapshot = captureCandidateSnapshot(realWorktree, { excludeUntrackedUnder });
      const driftedPaths =
        startSnapshot && endSnapshot && startSnapshot.fingerprint !== endSnapshot.fingerprint
          ? [...new Set([...Object.keys(startSnapshot.dirty), ...Object.keys(endSnapshot.dirty)])]
              .sort()
              .filter((p) => startSnapshot.dirty[p] !== endSnapshot!.dirty[p])
          : [];

      if (exitCode !== 0) {
        errorMessage ??= `command exited with code ${exitCode}`;
      } else if (startHead !== endHead) {
        errorMessage = `HEAD_CHANGED: gate started on ${startHead || "(none)"} and finished on ${endHead || "(none)"}`;
      } else if (driftedPaths.length > 0 || (startSnapshot && endSnapshot && startSnapshot.fingerprint !== endSnapshot.fingerprint)) {
        const detail = driftedPaths.length > 0 ? `: ${driftedPaths.slice(0, 8).join(", ")}` : "";
        errorMessage = `INPUT_DRIFT: candidate files changed during gate execution${detail}`;
      } else if (verifyReports && staleReports > 0) {
        errorMessage = `STALE_TEST_REPORT: found ${staleReports} stale TEST-*.xml file(s) older than gate start marker in ${reportRoot}`;
      } else if (opts.expectReports !== undefined && freshReports < opts.expectReports) {
        errorMessage = `MISSING_TEST_REPORTS: expected at least ${opts.expectReports} fresh TEST-*.xml file(s), found ${freshReports}`;
      } else if (verifyReports && junitCounts && junitCounts.failed > 0) {
        errorMessage = `JUNIT_FAILURES: fresh JUnit XML reports recorded ${junitCounts.failed} failed/errored test(s)`;
      }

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
      summaryLines = relevant.length > 0 ? relevant : tailFallback;
    } catch (err) {
      exitCode = 1;
      endHead = startHead;
      freshReports = 0;
      staleReports = 0;
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    if (shutdownCause === "timeout") {
      exitCode = 124;
      errorMessage = "GATE_TIMEOUT";
    } else if (shutdownCause !== undefined) {
      exitCode = INTERRUPT_EXIT_CODES[shutdownCause];
      errorMessage = `GATE_INTERRUPTED: ${shutdownCause}`;
    }
    if (pgid !== null) {
      const cleanupError = `GATE_GROUP_ALIVE: process group ${pgid} could not be confirmed gone after cleanup; gate lock retained`;
      errorMessage = errorMessage ? `${errorMessage}\n${cleanupError}` : cleanupError;
    }
    const gatePassed = exitCode === 0 && errorMessage === null;
    // Never overwrite the gate record with a post-drift unverified candidate fingerprint.
    const verifiedSnap = gatePassed ? (endSnapshot ?? startSnapshot) : startSnapshot;
    const gate = opts.db.finalizeGate({
      gateId,
      status: gatePassed ? "passed" : "failed",
      exitCode: gatePassed ? 0 : exitCode || 1,
      treeHash: endHead || startHead,
      candidateHash: verifiedSnap?.fingerprint ?? null,
      candidateSnapshot: serializeCandidateSnapshot(verifiedSnap),
      freshReports,
      staleReports,
      testsTotal: junitCounts?.total ?? null,
      testsPassed: junitCounts?.passed ?? null,
      testsFailed: junitCounts?.failed ?? null,
      testsSkipped: junitCounts?.skipped ?? null,
      errorMessage,
    });
    const reviewCoverage = computeTaskReviewCoverage({
      sqlite: opts.db.db,
      worktree: realWorktree,
      projectSlug,
      taskId: opts.taskId,
      targetSnapshot: endSnapshot ?? startSnapshot,
    });
    return {
      gate,
      summaryLines,
      reviewCoverage,
      interrupted: shutdownCause !== undefined && shutdownCause !== "timeout",
    };
  } finally {
    try {
      if (reserved) {
        try {
          fs.rmSync(markerPath, { force: true });
        } catch {
          // Ignore marker cleanup error.
        }
        if (pgid === null) opts.db.releaseGateLock(realWorktree, gateId);
      }
    } finally {
      for (const { signal, handler } of handlers) process.off(signal, handler);
    }
  }
}
