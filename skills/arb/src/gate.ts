import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ArbDatabase, ArbGuardError, generateId, type GateRecord } from "./db.ts";
import { computeProjectSlug, computeTreeHash, resolveWorktree } from "./tree.ts";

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
}): Promise<{ gate: GateRecord; summaryLines: string[] }> {
  if (opts.commandArgs.length === 0) {
    throw new ArbGuardError("INVALID_GATE_CMD", "arb gate requires a command after '--'");
  }

  const realWorktree = resolveWorktree(opts.worktree);
  const projectSlug = computeProjectSlug(realWorktree);
  const gateId = generateId("gate");
  const logPath = path.join(opts.db.logsDir, `${gateId}.log`);
  const markerPath = path.join(opts.db.logsDir, `${gateId}.start`);

  opts.db.acquireGateLock(realWorktree, gateId);

  try {
    fs.mkdirSync(opts.db.logsDir, { recursive: true });
    fs.writeFileSync(markerPath, `${Date.now()}\n`, "utf8");
    const markerMtimeMs = fs.statSync(markerPath).mtimeMs;
    const preTreeHash = computeTreeHash(realWorktree);
    const commandStr = opts.commandArgs.join(" ");

    opts.db.recordGateStart({
      gateId,
      taskId: opts.taskId,
      projectSlug,
      worktree: realWorktree,
      command: commandStr,
      treeHash: preTreeHash,
      logPath,
      startedAtMs: Math.floor(markerMtimeMs),
    });

    const logStream = fs.createWriteStream(logPath, { flags: "w" });
    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn("/bin/sh", ["-c", commandStr], {
        cwd: realWorktree,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.on("data", (chunk) => logStream.write(chunk));
      child.stderr.on("data", (chunk) => logStream.write(chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        logStream.end(() => resolve(code ?? 1));
      });
    });

    const postTreeHash = computeTreeHash(realWorktree);
    const scanRoot = opts.reportDir
      ? path.resolve(realWorktree, opts.reportDir)
      : realWorktree;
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
      errorMessage = `command exited with code ${exitCode}`;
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
  } finally {
    try {
      fs.rmSync(markerPath, { force: true });
    } catch {
      // Ignore marker cleanup failure.
    }
    opts.db.releaseGateLock(realWorktree, gateId);
  }
}
