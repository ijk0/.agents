import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  classifyModelFamily,
  ensureArbDirs,
  getArbHome,
  parseAgyModelAndEffort,
  type EngineName,
  type ModelFamily,
  type PermissionMode,
} from "./config.ts";
import { parseReviewVerdict, type ReviewVerdict } from "./brief.ts";
import { computeTreeHash } from "./tree.ts";

export type AttemptStatus = "running" | "completed" | "failed" | "unknown" | "cancelled";

export interface AttemptRecord {
  attempt_id: string;
  task_id: string;
  project_slug: string;
  worktree: string;
  role: string;
  engine: EngineName;
  requested_model: string;
  requested_effort: string;
  observed_model: string | null;
  model_family: ModelFamily;
  permission_mode: PermissionMode;
  resume_from: string | null;
  fork_from: string | null;
  engine_session_id: string | null;
  brief_path: string;
  result_path: string;
  reply_path: string;
  pid: number | null;
  status: AttemptStatus;
  verdict: ReviewVerdict | null;
  start_tree_hash: string | null;
  end_tree_hash: string | null;
  exit_code: number | null;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
  heartbeat_at: string | null;
}

export interface TaskRecord {
  task_id: string;
  project_slug: string;
  worktree: string;
  status: "open" | "accepted" | "rejected" | "stopped";
  latest_write_attempt_id: string | null;
  latest_impl_family: ModelFamily | null;
  latest_tree_hash: string | null;
  important: number;
  created_at: string;
  updated_at: string;
}

export interface GateRecord {
  gate_id: string;
  task_id: string;
  project_slug: string;
  worktree: string;
  command: string;
  tree_hash: string;
  log_path: string;
  status: "running" | "passed" | "failed";
  exit_code: number | null;
  fresh_reports: number;
  stale_reports: number;
  error_message: string | null;
  started_at_ms: number;
  finished_at_ms: number | null;
}

export class ArbGuardError extends Error {
  readonly code: string;
  readonly exitCode: number;
  constructor(code: string, message: string, exitCode = 1) {
    super(`${code}: ${message}`);
    this.name = "ArbGuardError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

export function verifyModelMatch(
  engine: EngineName,
  requestedModel: string,
  requestedEffort: string,
  observedModel: string | null | undefined,
): { ok: boolean; reason?: string } {
  if (!observedModel || !observedModel.trim()) {
    return { ok: true };
  }
  const obs = observedModel.trim();
  if (engine === "agy") {
    const expectedSlug = parseAgyModelAndEffort(requestedModel, requestedEffort).slug;
    const normExpected = expectedSlug.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const normObs = obs.toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (normExpected !== normObs) {
      return {
        ok: false,
        reason: `requested agy slug "${expectedSlug}" but backend resolved "${obs}"`,
      };
    }
    return { ok: true };
  }

  const reqBare = (
    requestedModel.includes("/") ? requestedModel.split("/").slice(1).join("/") : requestedModel
  ).toLowerCase();
  const obsBare = (obs.includes("/") ? obs.split("/").slice(1).join("/") : obs).toLowerCase();

  if (engine === "claude") {
    if (
      (reqBare === "sonnet" && obsBare.startsWith("claude-sonnet-")) ||
      (reqBare === "opus" && obsBare.startsWith("claude-opus-")) ||
      (reqBare === "fable" && obsBare.startsWith("claude-fable-")) ||
      (reqBare === "haiku" && obsBare.startsWith("claude-haiku-"))
    ) {
      return { ok: true };
    }
  }

  if (obsBare === reqBare || obsBare.startsWith(`${reqBare}-`) || obsBare.startsWith(`${reqBare}:`)) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: `requested model "${requestedModel}" but engine reported "${obs}"`,
  };
}

export function generateId(prefix: string): string {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${prefix}-${ts}-${rand}`;
}

export class ArbDatabase {
  readonly db: Database;
  readonly arbHome: string;
  readonly logsDir: string;

  constructor(arbHome = getArbHome()) {
    const paths = ensureArbDirs(arbHome);
    this.arbHome = paths.arbHome;
    this.logsDir = paths.logsDir;
    this.db = new Database(paths.dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  rawReplyBackupPath(attemptId: string): string {
    return path.join(this.logsDir, `${attemptId}.raw-reply.md`);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT NOT NULL,
        project_slug TEXT NOT NULL,
        worktree TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        latest_write_attempt_id TEXT,
        latest_impl_family TEXT,
        latest_tree_hash TEXT,
        important INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_slug, task_id)
      );

      CREATE TABLE IF NOT EXISTS attempts (
        attempt_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_slug TEXT NOT NULL,
        worktree TEXT NOT NULL,
        role TEXT NOT NULL,
        engine TEXT NOT NULL,
        requested_model TEXT NOT NULL,
        requested_effort TEXT NOT NULL,
        observed_model TEXT,
        model_family TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        resume_from TEXT,
        fork_from TEXT,
        engine_session_id TEXT,
        brief_path TEXT NOT NULL,
        result_path TEXT NOT NULL,
        reply_path TEXT NOT NULL,
        pid INTEGER,
        status TEXT NOT NULL,
        verdict TEXT,
        start_tree_hash TEXT,
        end_tree_hash TEXT,
        exit_code INTEGER,
        error_message TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        heartbeat_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_attempts_task ON attempts (project_slug, task_id);
      CREATE INDEX IF NOT EXISTS idx_attempts_worktree ON attempts (worktree, status);

      CREATE TABLE IF NOT EXISTS gates (
        gate_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_slug TEXT NOT NULL,
        worktree TEXT NOT NULL,
        command TEXT NOT NULL,
        tree_hash TEXT NOT NULL,
        log_path TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        fresh_reports INTEGER NOT NULL DEFAULT 0,
        stale_reports INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        started_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_gates_task ON gates (project_slug, task_id);

      CREATE TABLE IF NOT EXISTS defect_hits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_slug TEXT NOT NULL,
        task_id TEXT NOT NULL,
        subsystem TEXT NOT NULL,
        kind TEXT NOT NULL,
        note TEXT NOT NULL,
        hit_count INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_defects_key ON defect_hits (project_slug, subsystem, kind);

      CREATE TABLE IF NOT EXISTS worktree_locks (
        worktree TEXT NOT NULL,
        lock_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        acquired_at TEXT NOT NULL,
        PRIMARY KEY (worktree, lock_kind)
      );
    `);
  }

  refreshStaleRunningStates(worktree?: string): AttemptRecord[] {
    const rows = (
      worktree
        ? this.db
            .query("SELECT * FROM attempts WHERE status = 'running' AND worktree = ?")
            .all(worktree)
        : this.db.query("SELECT * FROM attempts WHERE status = 'running'").all()
    ) as AttemptRecord[];

    const transitioned: AttemptRecord[] = [];
    const now = new Date().toISOString();
    for (const row of rows) {
      if (row.pid && !isPidAlive(row.pid)) {
        this.db
          .query(
            "UPDATE attempts SET status = 'unknown', finished_at = COALESCE(finished_at, ?) WHERE attempt_id = ? AND status = 'running'",
          )
          .run(now, row.attempt_id);
        const updated = this.getAttempt(row.attempt_id);
        if (updated && updated.status === "unknown") {
          transitioned.push(updated);
        }
      }
    }
    return transitioned;
  }

  upsertTask(opts: {
    taskId: string;
    projectSlug: string;
    worktree: string;
    important?: boolean;
  }): TaskRecord {
    const now = new Date().toISOString();
    const existing = this.getTask(opts.projectSlug, opts.taskId);
    if (!existing) {
      this.db
        .query(
          `INSERT INTO tasks (task_id, project_slug, worktree, status, important, created_at, updated_at)
           VALUES (?, ?, ?, 'open', ?, ?, ?)`,
        )
        .run(
          opts.taskId,
          opts.projectSlug,
          opts.worktree,
          opts.important ? 1 : 0,
          now,
          now,
        );
    } else {
      const imp = opts.important ? 1 : existing.important;
      this.db
        .query("UPDATE tasks SET worktree = ?, important = ?, updated_at = ? WHERE project_slug = ? AND task_id = ?")
        .run(opts.worktree, imp, now, opts.projectSlug, opts.taskId);
    }
    return this.getTask(opts.projectSlug, opts.taskId)!;
  }

  getTask(projectSlug: string, taskId: string): TaskRecord | null {
    return (
      (this.db
        .query("SELECT * FROM tasks WHERE project_slug = ? AND task_id = ?")
        .get(projectSlug, taskId) as TaskRecord | null) ?? null
    );
  }

  getAttempt(attemptId: string): AttemptRecord | null {
    return (
      (this.db
        .query("SELECT * FROM attempts WHERE attempt_id = ?")
        .get(attemptId) as AttemptRecord | null) ?? null
    );
  }

  listAttempts(filters?: { projectSlug?: string; taskId?: string; limit?: number }): AttemptRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filters?.projectSlug) {
      clauses.push("project_slug = ?");
      params.push(filters.projectSlug);
    }
    if (filters?.taskId) {
      clauses.push("task_id = ?");
      params.push(filters.taskId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filters?.limit ? `LIMIT ${Number(filters.limit)}` : "LIMIT 50";
    return this.db
      .query(`SELECT * FROM attempts ${where} ORDER BY started_at DESC ${limit}`)
      .all(...params) as AttemptRecord[];
  }

  assertCanStartAttempt(opts: {
    worktree: string;
    permissionMode: PermissionMode;
    resumeFrom?: string;
    forkFrom?: string;
  }): { resumeTarget?: AttemptRecord; forkTarget?: AttemptRecord } {
    this.refreshStaleRunningStates(opts.worktree);

    let resumeTarget: AttemptRecord | undefined;
    let forkTarget: AttemptRecord | undefined;

    if (opts.resumeFrom && opts.forkFrom) {
      throw new ArbGuardError("INVALID_ARGS", "cannot specify both --resume and --fork");
    }

    if (opts.resumeFrom) {
      const prev = this.getAttempt(opts.resumeFrom);
      if (!prev) {
        throw new ArbGuardError("UNKNOWN_ATTEMPT", `resume target not found: ${opts.resumeFrom}`);
      }
      // Hard Guard 2: block --resume from read-only session into workspace-write
      if (prev.permission_mode === "read-only" && opts.permissionMode === "workspace-write") {
        throw new ArbGuardError(
          "READONLY_RESUME_FORBIDDEN",
          `attempt ${prev.attempt_id} ran in read-only mode; resuming it with workspace-write is forbidden. Use --fork ${prev.attempt_id} instead.`,
        );
      }
      if (!prev.engine_session_id) {
        throw new ArbGuardError(
          "MISSING_SESSION_ID",
          `attempt ${prev.attempt_id} did not record an engine_session_id and cannot be resumed`,
        );
      }
      resumeTarget = prev;
    }

    if (opts.forkFrom) {
      const prev = this.getAttempt(opts.forkFrom);
      if (!prev) {
        throw new ArbGuardError("UNKNOWN_ATTEMPT", `fork target not found: ${opts.forkFrom}`);
      }
      if (!prev.engine_session_id) {
        throw new ArbGuardError(
          "MISSING_SESSION_ID",
          `attempt ${prev.attempt_id} did not record an engine_session_id and cannot be forked`,
        );
      }
      if (prev.engine === "agy") {
        throw new ArbGuardError(
          "UNSUPPORTED_FORK",
          "agy CLI does not expose non-interactive conversation forking; dispatch a fresh write brief citing the debug .reply.md instead",
        );
      }
      forkTarget = prev;
    }

    // Hard Guard 1: single-writer mutex & unknown-state freeze per worktree
    if (opts.permissionMode === "workspace-write") {
      const blocking = this.db
        .query(
          `SELECT * FROM attempts
           WHERE worktree = ?
             AND permission_mode = 'workspace-write'
             AND status IN ('running', 'unknown')
           ORDER BY started_at DESC
           LIMIT 1`,
        )
        .get(opts.worktree) as AttemptRecord | null;

      if (blocking) {
        throw new ArbGuardError(
          "WRITE_LOCKED",
          `worktree ${opts.worktree} is locked by ${blocking.status} write attempt ${blocking.attempt_id} (task=${blocking.task_id}). Run 'arb wait ${blocking.attempt_id}' or 'arb reconcile -C ${opts.worktree}' before dispatching another write.`,
        );
      }
    }

    return { resumeTarget, forkTarget };
  }

  createAttempt(opts: {
    attemptId?: string;
    taskId: string;
    projectSlug: string;
    worktree: string;
    role: string;
    engine: EngineName;
    requestedModel: string;
    requestedEffort: string;
    permissionMode: PermissionMode;
    resumeFrom?: string;
    forkFrom?: string;
    briefPath: string;
    resultPath: string;
    replyPath: string;
    startTreeHash: string;
    important?: boolean;
  }): AttemptRecord {
    const tx = this.db.transaction(() => {
      this.assertCanStartAttempt({
        worktree: opts.worktree,
        permissionMode: opts.permissionMode,
        resumeFrom: opts.resumeFrom,
        forkFrom: opts.forkFrom,
      });

      const task = this.upsertTask({
        taskId: opts.taskId,
        projectSlug: opts.projectSlug,
        worktree: opts.worktree,
        important: opts.important,
      });

      if (task.status === "stopped" && opts.permissionMode === "workspace-write") {
        throw new ArbGuardError(
          "STOP_RULE_ACTIVE",
          `task ${opts.taskId} hit the 2nd-rejection Stop Rule. Update the full Contract Table and clear with 'arb reset-stop --task ${opts.taskId}' after design review.`,
          2,
        );
      }

      const attemptId = opts.attemptId || generateId("att");
      const now = new Date().toISOString();
      const family = classifyModelFamily(opts.requestedModel);

      this.db
        .query(
          `INSERT INTO attempts (
            attempt_id, task_id, project_slug, worktree, role, engine,
            requested_model, requested_effort, observed_model, model_family,
            permission_mode, resume_from, fork_from, engine_session_id,
            brief_path, result_path, reply_path, pid, status, verdict,
            start_tree_hash, end_tree_hash, exit_code, error_message,
            started_at, finished_at, heartbeat_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, 'running', NULL, ?, NULL, NULL, NULL, ?, NULL, ?)`,
        )
        .run(
          attemptId,
          opts.taskId,
          opts.projectSlug,
          opts.worktree,
          opts.role,
          opts.engine,
          opts.requestedModel,
          opts.requestedEffort,
          family,
          opts.permissionMode,
          opts.resumeFrom ?? null,
          opts.forkFrom ?? null,
          opts.briefPath,
          opts.resultPath,
          opts.replyPath,
          opts.startTreeHash,
          now,
          now,
        );

      if (opts.permissionMode === "workspace-write") {
        this.db
          .query(
            `INSERT OR REPLACE INTO worktree_locks (worktree, lock_kind, owner_id, pid, acquired_at)
             VALUES (?, 'write', ?, ?, ?)`,
          )
          .run(opts.worktree, attemptId, process.pid, now);
      }

      return this.getAttempt(attemptId)!;
    });

    return tx();
  }

  bindAttemptPid(attemptId: string, pid: number): void {
    const now = new Date().toISOString();
    this.db
      .query("UPDATE attempts SET pid = ?, heartbeat_at = ? WHERE attempt_id = ?")
      .run(pid, now, attemptId);
    this.db
      .query("UPDATE worktree_locks SET pid = ? WHERE owner_id = ?")
      .run(pid, attemptId);
  }

  updateAttemptSession(attemptId: string, sessionId: string, observedModel?: string | null): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `UPDATE attempts
         SET engine_session_id = COALESCE(?, engine_session_id),
             observed_model = COALESCE(?, observed_model),
             heartbeat_at = ?
         WHERE attempt_id = ?`,
      )
      .run(sessionId || null, observedModel || null, now, attemptId);
  }

  finalizeAttempt(opts: {
    attemptId: string;
    exitCode: number;
    replyText: string;
    observedModel?: string | null;
    engineSessionId?: string | null;
    errorMessage?: string | null;
    endTreeHash: string;
  }): AttemptRecord {
    const row = this.getAttempt(opts.attemptId);
    if (!row) {
      throw new Error(`attempt not found: ${opts.attemptId}`);
    }

    const now = new Date().toISOString();
    const trimmedReply = opts.replyText.trim();
    const effectiveObserved = opts.observedModel ?? row.observed_model;

    let finalStatus: AttemptStatus = "completed";
    let finalExitCode = opts.exitCode;
    let finalError = opts.errorMessage || null;
    let verdict: ReviewVerdict | null = null;

    // Hard Guard 3a: model mismatch / silent fallback rejection
    const modelCheck = verifyModelMatch(
      row.engine,
      row.requested_model,
      row.requested_effort,
      effectiveObserved,
    );
    if (!modelCheck.ok) {
      finalStatus = "failed";
      finalExitCode = finalExitCode || 4;
      finalError = `MODEL_MISMATCH: ${modelCheck.reason}`;
    } else if (opts.exitCode !== 0) {
      finalStatus = "failed";
      finalError = finalError || `engine exited with code ${opts.exitCode}`;
    } else if (!trimmedReply) {
      // Hard Guard 3b (Fault Probe 2): exit 0 with empty reply -> FALSE_COMPLETION
      finalStatus = "failed";
      finalExitCode = 3;
      finalError = "FALSE_COMPLETION: engine exited 0 but produced an empty final reply";
    } else if (row.permission_mode === "read-only" && row.start_tree_hash && row.start_tree_hash !== opts.endTreeHash) {
      finalStatus = "failed";
      finalExitCode = 5;
      finalError = `READONLY_VIOLATION: worktree tree_hash mutated during read-only attempt (${row.start_tree_hash} -> ${opts.endTreeHash})`;
    }

    if (finalStatus === "completed") {
      // Persist durable raw backup first, then atomic write to .reply.md
      const backupPath = this.rawReplyBackupPath(row.attempt_id);
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.writeFileSync(backupPath, `${trimmedReply}\n`, "utf8");

      fs.mkdirSync(path.dirname(row.reply_path), { recursive: true });
      const tmpReply = `${row.reply_path}.tmp-${process.pid}`;
      fs.writeFileSync(tmpReply, `${trimmedReply}\n`, "utf8");
      fs.renameSync(tmpReply, row.reply_path);

      if (row.role.includes("review")) {
        verdict = parseReviewVerdict(trimmedReply);
      }
    }

    const tx = this.db.transaction(() => {
      this.db
        .query(
          `UPDATE attempts
           SET observed_model = COALESCE(?, observed_model),
               engine_session_id = COALESCE(?, engine_session_id),
               status = ?,
               verdict = ?,
               end_tree_hash = ?,
               exit_code = ?,
               error_message = ?,
               finished_at = ?,
               heartbeat_at = ?
           WHERE attempt_id = ?`,
        )
        .run(
          effectiveObserved ?? null,
          opts.engineSessionId ?? null,
          finalStatus,
          verdict,
          opts.endTreeHash,
          finalExitCode,
          finalError,
          now,
          now,
          row.attempt_id,
        );

      if (row.permission_mode === "workspace-write") {
        this.db
          .query("DELETE FROM worktree_locks WHERE worktree = ? AND lock_kind = 'write' AND owner_id = ?")
          .run(row.worktree, row.attempt_id);

        if (finalStatus === "completed") {
          this.db
            .query(
              `UPDATE tasks
               SET latest_write_attempt_id = ?,
                   latest_impl_family = ?,
                   latest_tree_hash = ?,
                   updated_at = ?
               WHERE project_slug = ? AND task_id = ?`,
            )
            .run(
              row.attempt_id,
              row.model_family,
              opts.endTreeHash,
              now,
              row.project_slug,
              row.task_id,
            );
        }
      }
    });

    tx();
    return this.getAttempt(row.attempt_id)!;
  }

  reconcile(opts?: { worktree?: string; abandonDead?: boolean }): {
    recovered: string[];
    abandoned: string[];
    stillUnknown: string[];
    stillRunning: string[];
  } {
    this.refreshStaleRunningStates(opts?.worktree);

    const rows = (
      opts?.worktree
        ? this.db
            .query("SELECT * FROM attempts WHERE status IN ('running', 'unknown') AND worktree = ?")
            .all(opts.worktree)
        : this.db.query("SELECT * FROM attempts WHERE status IN ('running', 'unknown')").all()
    ) as AttemptRecord[];

    const recovered: string[] = [];
    const abandoned: string[] = [];
    const stillUnknown: string[] = [];
    const stillRunning: string[] = [];

    for (const row of rows) {
      if (row.status === "running" && isPidAlive(row.pid)) {
        stillRunning.push(row.attempt_id);
        continue;
      }

      // Worker is no longer alive. Check if a valid reply already landed in .reply.md or raw backup!
      const backupPath = this.rawReplyBackupPath(row.attempt_id);
      let replyContent = "";
      if (fs.existsSync(row.reply_path) && fs.statSync(row.reply_path).size > 0) {
        replyContent = fs.readFileSync(row.reply_path, "utf8").trim();
      } else if (fs.existsSync(backupPath) && fs.statSync(backupPath).size > 0) {
        replyContent = fs.readFileSync(backupPath, "utf8").trim();
      }

      if (replyContent) {
        const endTree = fs.existsSync(row.worktree)
          ? computeTreeHash(row.worktree)
          : (row.start_tree_hash ?? "");
        this.finalizeAttempt({
          attemptId: row.attempt_id,
          exitCode: 0,
          replyText: replyContent,
          endTreeHash: endTree,
        });
        recovered.push(row.attempt_id);
      } else if (opts?.abandonDead || row.permission_mode === "read-only") {
        const now = new Date().toISOString();
        this.db
          .query(
            `UPDATE attempts
             SET status = 'failed',
                 exit_code = COALESCE(exit_code, 1),
                 error_message = COALESCE(error_message, 'RECONCILED_DEAD_WORKER: worker exited without reply'),
                 finished_at = COALESCE(finished_at, ?)
             WHERE attempt_id = ?`,
          )
          .run(now, row.attempt_id);
        this.db
          .query("DELETE FROM worktree_locks WHERE owner_id = ?")
          .run(row.attempt_id);
        abandoned.push(row.attempt_id);
      } else {
        stillUnknown.push(row.attempt_id);
      }
    }

    return { recovered, abandoned, stillUnknown, stillRunning };
  }

  acquireGateLock(worktree: string, gateId: string): void {
    const existing = this.db
      .query("SELECT * FROM worktree_locks WHERE worktree = ? AND lock_kind = 'gate'")
      .get(worktree) as { owner_id: string; pid: number } | null;

    if (existing) {
      if (isPidAlive(existing.pid)) {
        throw new ArbGuardError(
          "GATE_LOCKED",
          `worktree ${worktree} already has a running host gate (${existing.owner_id}, pid=${existing.pid})`,
        );
      }
      this.db
        .query("DELETE FROM worktree_locks WHERE worktree = ? AND lock_kind = 'gate'")
        .run(worktree);
    }

    this.db
      .query(
        "INSERT OR REPLACE INTO worktree_locks (worktree, lock_kind, owner_id, pid, acquired_at) VALUES (?, 'gate', ?, ?, ?)",
      )
      .run(worktree, gateId, process.pid, new Date().toISOString());
  }

  releaseGateLock(worktree: string, gateId: string): void {
    this.db
      .query("DELETE FROM worktree_locks WHERE worktree = ? AND lock_kind = 'gate' AND owner_id = ?")
      .run(worktree, gateId);
  }

  recordGateStart(opts: {
    gateId: string;
    taskId: string;
    projectSlug: string;
    worktree: string;
    command: string;
    treeHash: string;
    logPath: string;
    startedAtMs: number;
  }): void {
    this.upsertTask({
      taskId: opts.taskId,
      projectSlug: opts.projectSlug,
      worktree: opts.worktree,
    });
    this.db
      .query(
        `INSERT INTO gates (
          gate_id, task_id, project_slug, worktree, command, tree_hash, log_path,
          status, exit_code, fresh_reports, stale_reports, error_message, started_at_ms, finished_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', NULL, 0, 0, NULL, ?, NULL)`,
      )
      .run(
        opts.gateId,
        opts.taskId,
        opts.projectSlug,
        opts.worktree,
        opts.command,
        opts.treeHash,
        opts.logPath,
        opts.startedAtMs,
      );
  }

  finalizeGate(opts: {
    gateId: string;
    status: "passed" | "failed";
    exitCode: number;
    treeHash: string;
    freshReports: number;
    staleReports: number;
    errorMessage?: string | null;
  }): GateRecord {
    this.db
      .query(
        `UPDATE gates
         SET status = ?,
             exit_code = ?,
             tree_hash = ?,
             fresh_reports = ?,
             stale_reports = ?,
             error_message = ?,
             finished_at_ms = ?
         WHERE gate_id = ?`,
      )
      .run(
        opts.status,
        opts.exitCode,
        opts.treeHash,
        opts.freshReports,
        opts.staleReports,
        opts.errorMessage ?? null,
        Date.now(),
        opts.gateId,
      );
    return this.db.query("SELECT * FROM gates WHERE gate_id = ?").get(opts.gateId) as GateRecord;
  }

  selectCrossReviewRole(opts: {
    projectSlug: string;
    taskId: string;
    explicitImplFamily?: ModelFamily;
    crossFamily: ModelFamily;
    altFamily: ModelFamily;
  }): { chosenRole: "cross_review" | "cross_review_alt"; implFamily: ModelFamily } {
    const task = this.getTask(opts.projectSlug, opts.taskId);
    const implFamily = opts.explicitImplFamily || task?.latest_impl_family || "gpt";

    if (opts.crossFamily !== implFamily) {
      return { chosenRole: "cross_review", implFamily };
    }
    if (opts.altFamily !== implFamily) {
      return { chosenRole: "cross_review_alt", implFamily };
    }
    throw new ArbGuardError(
      "SELF_FAMILY_REVIEW_FORBIDDEN",
      `both cross_review (${opts.crossFamily}) and cross_review_alt (${opts.altFamily}) match implementer family "${implFamily}". Cross-family review requires an orthogonal model family.`,
    );
  }

  assertCrossFamilyOrthogonal(implFamily: ModelFamily, reviewerModel: string): void {
    const revFamily = classifyModelFamily(reviewerModel);
    if (revFamily === implFamily) {
      throw new ArbGuardError(
        "SELF_FAMILY_REVIEW_FORBIDDEN",
        `cross-family review model "${reviewerModel}" belongs to family "${revFamily}", matching implementer family "${implFamily}"`,
      );
    }
  }

  verifyAndAcceptTask(opts: {
    projectSlug: string;
    taskId: string;
    worktree: string;
    important?: boolean;
  }): { treeHash: string; coldReviewId: string; crossReviewId?: string; gateId: string } {
    const task = this.getTask(opts.projectSlug, opts.taskId);
    if (!task) {
      throw new ArbGuardError("UNKNOWN_TASK", `task not found: ${opts.taskId}`);
    }

    const currentTree = computeTreeHash(opts.worktree);
    const requireImportant = Boolean(opts.important || task.important);
    const implFamily: ModelFamily = task.latest_impl_family || "gpt";

    if (task.latest_tree_hash && task.latest_tree_hash !== currentTree) {
      throw new ArbGuardError(
        "TREE_HASH_DRIFT",
        `current worktree hash (${currentTree.slice(0, 12)}) differs from latest write attempt hash (${task.latest_tree_hash.slice(0, 12)})`,
      );
    }

    const coldReview = this.db
      .query(
        `SELECT * FROM attempts
         WHERE project_slug = ? AND task_id = ?
           AND role = 'cold_review'
           AND status = 'completed'
           AND verdict = 'ACCEPT'
           AND start_tree_hash = ?
           AND end_tree_hash = ?
         ORDER BY finished_at DESC LIMIT 1`,
      )
      .get(opts.projectSlug, opts.taskId, currentTree, currentTree) as AttemptRecord | null;

    if (!coldReview) {
      throw new ArbGuardError(
        "MISSING_COLD_REVIEW",
        `no completed cold_review with Verdict=ACCEPT matching current tree_hash (${currentTree.slice(0, 12)})`,
      );
    }

    let crossReviewId: string | undefined;
    if (requireImportant) {
      const crossReviews = this.db
        .query(
          `SELECT * FROM attempts
           WHERE project_slug = ? AND task_id = ?
             AND role IN ('cross_review', 'cross_review_alt')
             AND status = 'completed'
             AND verdict = 'ACCEPT'
             AND start_tree_hash = ?
             AND end_tree_hash = ?
           ORDER BY finished_at DESC`,
        )
        .all(opts.projectSlug, opts.taskId, currentTree, currentTree) as AttemptRecord[];

      const orthogonal = crossReviews.find((r) => r.model_family !== implFamily);
      if (!orthogonal) {
        throw new ArbGuardError(
          "MISSING_CROSS_REVIEW",
          `important task requires a completed cross-family review (family != ${implFamily}) with Verdict=ACCEPT on tree_hash ${currentTree.slice(0, 12)}`,
        );
      }
      crossReviewId = orthogonal.attempt_id;
    }

    const gate = this.db
      .query(
        `SELECT * FROM gates
         WHERE project_slug = ? AND task_id = ?
           AND status = 'passed'
           AND tree_hash = ?
         ORDER BY finished_at_ms DESC LIMIT 1`,
      )
      .get(opts.projectSlug, opts.taskId, currentTree) as GateRecord | null;

    if (!gate) {
      throw new ArbGuardError(
        "MISSING_FRESH_GATE",
        `no passed host gate matching current tree_hash (${currentTree.slice(0, 12)})`,
      );
    }

    this.db
      .query("UPDATE tasks SET status = 'accepted', updated_at = ? WHERE project_slug = ? AND task_id = ?")
      .run(new Date().toISOString(), opts.projectSlug, opts.taskId);

    return {
      treeHash: currentTree,
      coldReviewId: coldReview.attempt_id,
      crossReviewId,
      gateId: gate.gate_id,
    };
  }

  recordRejection(opts: {
    projectSlug: string;
    taskId: string;
    worktree: string;
    subsystem: string;
    kind: string;
    note: string;
  }): { hitCount: number; stopRuleTriggered: boolean } {
    this.upsertTask({
      taskId: opts.taskId,
      projectSlug: opts.projectSlug,
      worktree: opts.worktree,
    });

    const prev = this.db
      .query(
        "SELECT COUNT(*) as cnt FROM defect_hits WHERE project_slug = ? AND subsystem = ? AND kind = ?",
      )
      .get(opts.projectSlug, opts.subsystem, opts.kind) as { cnt: number };

    const hitCount = (prev?.cnt ?? 0) + 1;
    const now = new Date().toISOString();

    this.db
      .query(
        `INSERT INTO defect_hits (project_slug, task_id, subsystem, kind, note, hit_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(opts.projectSlug, opts.taskId, opts.subsystem, opts.kind, opts.note, hitCount, now);

    const stopRuleTriggered = hitCount >= 2;
    this.db
      .query("UPDATE tasks SET status = ?, updated_at = ? WHERE project_slug = ? AND task_id = ?")
      .run(stopRuleTriggered ? "stopped" : "rejected", now, opts.projectSlug, opts.taskId);

    return { hitCount, stopRuleTriggered };
  }

  resetStopRule(projectSlug: string, taskId: string): void {
    this.db
      .query("UPDATE tasks SET status = 'open', important = 1, updated_at = ? WHERE project_slug = ? AND task_id = ?")
      .run(new Date().toISOString(), projectSlug, taskId);
  }
}
