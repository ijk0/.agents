import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import {
  classifyModelFamily,
  ensureArbDirs,
  getArbHome,
  type EngineName,
  type ModelFamily,
  type PermissionMode,
} from "./config.ts";
import { DEFAULT_MAX_REVIEW_ROUNDS, isReviewRole, parseReviewVerdict } from "./brief.ts";
import { overlappingTrees } from "./tree.ts";

export type AttemptStatus = "running" | "completed" | "failed" | "cancelled";

export interface AttemptHost {
  worktree: string;
  session: string;
  source: "environment" | "agy-index";
}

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
  engine_pid: number | null;
  status: AttemptStatus | "unknown";
  verdict: string | null;
  start_tree_hash: string | null;
  exit_code: number | null;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface GateRecord {
  gate_id: string;
  task_id: string;
  project_slug: string;
  worktree: string;
  command: string;
  start_tree_hash: string | null;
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
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isProcessGroupAlive(pgid: number | null): boolean {
  if (pgid === null || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    if (code === "ESRCH") return false;
    throw err;
  }
}

function killProcessOrGroup(pid: number | null | undefined, sig: NodeJS.Signals): void {
  if (!pid || pid <= 1) return;
  try {
    process.kill(-pid, sig);
  } catch {
    // Process may not be a group leader; fall back to direct PID signal.
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Already exited.
  }
}

export function generateId(prefix: string): string {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${prefix}-${ts}-${rand}`;
}

export class ArbDatabase {
  readonly arbHome: string;
  readonly logsDir: string;
  readonly db: Database;

  constructor(arbHome = getArbHome()) {
    const paths = ensureArbDirs(arbHome);
    this.arbHome = paths.arbHome;
    this.logsDir = paths.logsDir;
    this.db = new Database(paths.dbPath, { create: true });
    // Opening the WAL can itself contend with another arb process.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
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
        engine_pid INTEGER,
        status TEXT NOT NULL,
        verdict TEXT,
        start_tree_hash TEXT,
        end_tree_hash TEXT,
        exit_code INTEGER,
        error_message TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_attempts_task ON attempts (project_slug, task_id);
      CREATE INDEX IF NOT EXISTS idx_attempts_worktree ON attempts (worktree, status);
      CREATE INDEX IF NOT EXISTS idx_attempts_brief ON attempts (brief_path);

      CREATE TABLE IF NOT EXISTS attempt_hosts (
        attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id),
        worktree TEXT NOT NULL,
        session TEXT NOT NULL,
        source TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS gates (
        gate_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        project_slug TEXT NOT NULL,
        worktree TEXT NOT NULL,
        command TEXT NOT NULL,
        start_tree_hash TEXT,
        tree_hash TEXT NOT NULL DEFAULT '',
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

      CREATE TABLE IF NOT EXISTS worktree_locks (
        worktree TEXT NOT NULL,
        lock_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        acquired_at TEXT NOT NULL,
        pgid INTEGER,
        PRIMARY KEY (worktree, lock_kind)
      );
    `);

    const cols = new Set(
      (this.db.query("PRAGMA table_info(attempts)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!cols.has("engine_pid")) {
      this.db.exec("ALTER TABLE attempts ADD COLUMN engine_pid INTEGER");
    }
    if (!cols.has("fork_from")) {
      this.db.exec("ALTER TABLE attempts ADD COLUMN fork_from TEXT");
    }
    if (!cols.has("start_tree_hash")) {
      this.db.exec("ALTER TABLE attempts ADD COLUMN start_tree_hash TEXT");
    }

    const gateCols = new Set(
      (this.db.query("PRAGMA table_info(gates)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!gateCols.has("start_tree_hash")) {
      this.db.exec("ALTER TABLE gates ADD COLUMN start_tree_hash TEXT");
    }

    const lockCols = this.db.query<{ name: string }, []>("PRAGMA table_info(worktree_locks)");
    const hasPgid = () => lockCols.all().some((col) => col.name === "pgid");
    if (!hasPgid()) {
      this.db.transaction(() => {
        if (!hasPgid()) this.db.exec("ALTER TABLE worktree_locks ADD COLUMN pgid INTEGER");
      }).immediate();
    }
  }

  close(): void {
    this.db.close();
  }

  getAttempt(attemptId: string): AttemptRecord | null {
    return (
      (this.db.query("SELECT * FROM attempts WHERE attempt_id = ?").get(attemptId) as AttemptRecord | null) ??
      null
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
    const limit = filters?.limit ?? 30;
    params.push(limit);
    return this.db
      .query(`SELECT * FROM attempts ${where} ORDER BY rowid DESC LIMIT ?`)
      .all(...params) as AttemptRecord[];
  }

  listGates(projectSlug?: string, taskId?: string) {
    const scope = "(?1 IS NULL OR g.project_slug = ?1) AND (?2 IS NULL OR g.task_id = ?2)";
    type Summary = Pick<GateRecord, "gate_id" | "task_id" | "worktree" | "status" | "tree_hash" |
      "exit_code" | "finished_at_ms" | "log_path" | "error_message"> & { missing_lock: number };
    return this.db.query<Summary, [string | null, string | null]>(`
      WITH recent AS (
        SELECT g.rowid AS n FROM gates g WHERE ${scope} AND g.status != 'running'
        ORDER BY g.rowid DESC LIMIT 10
      )
      SELECT g.gate_id, g.task_id, g.worktree, g.status, g.tree_hash, g.exit_code,
             g.finished_at_ms, g.log_path, g.error_message,
             (g.status = 'running' AND l.owner_id IS NULL) AS missing_lock
      FROM gates g LEFT JOIN worktree_locks l ON l.lock_kind = 'gate'
        AND l.worktree = g.worktree AND l.owner_id = g.gate_id
      WHERE (g.status = 'running' AND ${scope}) OR g.rowid IN (SELECT n FROM recent)
      ORDER BY g.rowid DESC
    `).all(projectSlug ?? null, taskId ?? null).map(g => ({ ...g, missing_lock: !!g.missing_lock }));
  }

  countCompletedColdReviews(projectSlug: string, taskId: string): number {
    const row = this.db
      .query(
        "SELECT COUNT(*) AS cnt FROM attempts WHERE project_slug = ? AND task_id = ? AND role = 'cold_review' AND status = 'completed'",
      )
      .get(projectSlug, taskId) as { cnt: number };
    return row?.cnt ?? 0;
  }

  getRunningColdReview(projectSlug: string, taskId: string): AttemptRecord | null {
    return (
      (this.db
        .query(
          "SELECT * FROM attempts WHERE project_slug = ? AND task_id = ? AND role = 'cold_review' AND status = 'running' ORDER BY rowid DESC LIMIT 1",
        )
        .get(projectSlug, taskId) as AttemptRecord | null) ?? null
    );
  }

  getLatestCompletedColdReview(
    projectSlug: string,
    taskId: string,
  ): { attempt: AttemptRecord; roundCount: number } | null {
    const roundCount = this.countCompletedColdReviews(projectSlug, taskId);
    if (roundCount === 0) return null;
    const attempt = this.db
      .query(
        "SELECT * FROM attempts WHERE project_slug = ? AND task_id = ? AND role = 'cold_review' AND status = 'completed' ORDER BY rowid DESC LIMIT 1",
      )
      .get(projectSlug, taskId) as AttemptRecord | null;
    return attempt ? { attempt, roundCount } : null;
  }

  findTaskIdForBrief(projectSlug: string, briefPath: string): string | null {
    const row = this.db
      .query(
        "SELECT task_id FROM attempts WHERE project_slug = ? AND brief_path = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(projectSlug, briefPath) as { task_id: string } | null;
    return row?.task_id ?? null;
  }

  private evictDeadLocks(): void {
    const locks = this.db.query("SELECT * FROM worktree_locks").all() as {
      worktree: string;
      lock_kind: string;
      owner_id: string;
      pid: number;
      pgid: number | null;
    }[];
    for (const lock of locks) {
      if (isPidAlive(lock.pid)) continue;
      if (lock.lock_kind === "gate") {
        if (isProcessGroupAlive(lock.pgid)) continue;
        this.db.transaction(() => {
          const removed = this.db.query(
            `DELETE FROM worktree_locks
             WHERE worktree = ? AND lock_kind = ? AND owner_id = ? AND pid = ? AND pgid IS ?`,
          ).run(lock.worktree, lock.lock_kind, lock.owner_id, lock.pid, lock.pgid);
          if (removed.changes !== 1) return;
          // This is the reconciliation time. The build's actual exit is unknown.
          this.db.query(
            `UPDATE gates SET status = 'failed', exit_code = NULL, finished_at_ms = ?,
              error_message = 'GATE_OWNER_LOST: owner and build group gone without a result'
             WHERE gate_id = ? AND worktree = ? AND status = 'running'`,
          ).run(Date.now(), lock.owner_id, lock.worktree);
        }).immediate();
        continue;
      }
      const ownerAttempt = this.getAttempt(lock.owner_id);
      if (ownerAttempt && ownerAttempt.status === "running" && isPidAlive(ownerAttempt.engine_pid)) {
        continue;
      }
      this.db
        .query("DELETE FROM worktree_locks WHERE worktree = ? AND lock_kind = ? AND owner_id = ?")
        .run(lock.worktree, lock.lock_kind, lock.owner_id);
    }
  }

  refreshStaleRunningStates(worktree?: string): {
    recovered: string[];
    failed: string[];
    stillRunning: string[];
  } {
    this.evictDeadLocks();
    const active = this.db
      .query("SELECT * FROM attempts WHERE status IN ('running', 'unknown')")
      .all() as AttemptRecord[];

    const recovered: string[] = [];
    const failed: string[] = [];
    const stillRunning: string[] = [];
    const nowMs = Date.now();

    for (const row of active) {
      if (worktree && !overlappingTrees(row.worktree, worktree)) continue;

      const ageMs = nowMs - Date.parse(row.started_at);
      if (!row.pid && !row.engine_pid && ageMs < 3000) {
        stillRunning.push(row.attempt_id);
        continue;
      }

      if (isPidAlive(row.pid) || isPidAlive(row.engine_pid)) {
        stillRunning.push(row.attempt_id);
        continue;
      }

      const nowIso = new Date().toISOString();
      this.db
        .query("DELETE FROM worktree_locks WHERE owner_id = ?")
        .run(row.attempt_id);

      if (fs.existsSync(row.reply_path) && fs.statSync(row.reply_path).size > 0) {
        const replyText = fs.readFileSync(row.reply_path, "utf8");
        const verdict = isReviewRole(row.role) ? parseReviewVerdict(replyText) : null;
        this.db
          .query(
            "UPDATE attempts SET status = 'completed', verdict = ?, exit_code = 0, error_message = NULL, finished_at = ? WHERE attempt_id = ?",
          )
          .run(verdict, nowIso, row.attempt_id);
        recovered.push(row.attempt_id);
      } else {
        this.db
          .query(
            "UPDATE attempts SET status = 'failed', exit_code = COALESCE(exit_code, 1), error_message = COALESCE(error_message, 'worker exited without producing a final reply'), finished_at = ? WHERE attempt_id = ?",
          )
          .run(nowIso, row.attempt_id);
        failed.push(row.attempt_id);
      }
    }

    return { recovered, failed, stillRunning };
  }

  reconcile(opts?: { worktree?: string }): {
    recovered: string[];
    abandoned: string[];
    stillRunning: string[];
  } {
    const res = this.refreshStaleRunningStates(opts?.worktree);
    return {
      recovered: res.recovered,
      abandoned: res.failed,
      stillRunning: res.stillRunning,
    };
  }

  createAttempt(opts: {
    attemptId: string;
    host?: AttemptHost;
    recover?: boolean;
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
    startTreeHash?: string;
    maxReviewRounds?: number;
  }): AttemptRecord {
    this.refreshStaleRunningStates(opts.worktree);

    return this.db.transaction(() => {
      if (opts.recover) {
        const existing = this.db
          .query(
            "SELECT * FROM attempts WHERE project_slug = ? AND task_id = ? AND role = ? AND brief_path = ? AND status IN ('running', 'completed') ORDER BY rowid DESC LIMIT 1",
          )
          .get(opts.projectSlug, opts.taskId, opts.role, opts.briefPath) as AttemptRecord | null;
        if (existing) {
          return existing;
        }
      }

      if (opts.role === "cold_review") {
        const inFlight = this.getRunningColdReview(opts.projectSlug, opts.taskId);
        if (inFlight) {
          throw new ArbGuardError(
            "REVIEW_IN_FLIGHT",
            `task "${opts.taskId}" already has an active cold_review (${inFlight.attempt_id}); wait for or cancel it before starting another review round.`,
            2,
          );
        }
        const maxRounds = opts.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
        const done = this.countCompletedColdReviews(opts.projectSlug, opts.taskId);
        if (done >= maxRounds) {
          throw new ArbGuardError(
            "REVIEW_ROUND_LIMIT",
            `task "${opts.taskId}" already completed ${done} cold_review round(s) (limit: ${maxRounds}). Stop automated review-fix churn: verify targeted fixes directly with 'arb gate' + diff check, rewrite the full contract table if the state machine is broken, or ask the user before passing --max-rounds <N>.`,
            2,
          );
        }
      }

      if (opts.resumeFrom && opts.forkFrom) {
        throw new ArbGuardError("INVALID_CONTINUITY", "cannot specify both --resume and --fork");
      }
      const parentId = opts.resumeFrom ?? opts.forkFrom;
      if (parentId) {
        const parent = this.getAttempt(parentId);
        if (!parent) {
          throw new ArbGuardError("UNKNOWN_ATTEMPT", `parent attempt not found: ${parentId}`);
        }
        if (parent.status === "running") {
          throw new ArbGuardError("PARENT_RUNNING", `parent attempt ${parentId} is still running`);
        }
        if (parent.engine !== opts.engine) {
          throw new ArbGuardError(
            "ENGINE_MISMATCH",
            `cannot resume/fork ${parent.engine} session ${parentId} on engine ${opts.engine}`,
          );
        }
        if (!overlappingTrees(parent.worktree, opts.worktree)) {
          throw new ArbGuardError(
            "WORKTREE_MISMATCH",
            `parent attempt ${parentId} ran in ${parent.worktree}, not ${opts.worktree}`,
          );
        }
        if (!parent.engine_session_id) {
          throw new ArbGuardError(
            "MISSING_SESSION_ID",
            `parent attempt ${parentId} recorded no engine session id to resume/fork`,
          );
        }
      }

      if (opts.permissionMode === "workspace-write") {
        this.evictDeadLocks();
        const locks = this.db
          .query("SELECT * FROM worktree_locks WHERE lock_kind = 'write'")
          .all() as { worktree: string; owner_id: string; pid: number }[];
        const conflict = locks.find((l) => overlappingTrees(l.worktree, opts.worktree));
        if (conflict) {
          throw new ArbGuardError(
            "WRITE_LOCKED",
            `worktree ${opts.worktree} already has an active writer (${conflict.owner_id}, pid=${conflict.pid}); at most one write task may run per worktree at a time`,
          );
        }
        this.db
          .query(
            "INSERT OR REPLACE INTO worktree_locks (worktree, lock_kind, owner_id, pid, acquired_at) VALUES (?, 'write', ?, ?, ?)",
          )
          .run(opts.worktree, opts.attemptId, process.pid, new Date().toISOString());
      }

      const now = new Date().toISOString();
      const family = classifyModelFamily(opts.requestedModel);
      this.db
        .query(
          `INSERT INTO attempts (
            attempt_id, task_id, project_slug, worktree, role, engine,
            requested_model, requested_effort, observed_model, model_family,
            permission_mode, resume_from, fork_from, engine_session_id,
            brief_path, result_path, reply_path, pid, engine_pid,
            status, verdict, start_tree_hash, exit_code, error_message, started_at, finished_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, 'running', NULL, ?, NULL, NULL, ?, NULL)`,
        )
        .run(
          opts.attemptId,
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
          opts.startTreeHash ?? null,
          now,
        );
      if (opts.host) {
        this.db.query("INSERT INTO attempt_hosts (attempt_id, worktree, session, source) VALUES (?, ?, ?, ?)")
          .run(opts.attemptId, opts.host.worktree, opts.host.session, opts.host.source);
      }

      return this.getAttempt(opts.attemptId)!;
    }).immediate();
  }

  bindAttemptPid(attemptId: string, pid: number): boolean {
    return this.db.transaction(() => {
      const row = this.getAttempt(attemptId);
      if (!row || row.status !== "running") return false;
      this.db.query("UPDATE attempts SET pid = ? WHERE attempt_id = ?").run(pid, attemptId);
      this.db
        .query("UPDATE worktree_locks SET pid = ? WHERE owner_id = ? AND lock_kind = 'write'")
        .run(pid, attemptId);
      return true;
    }).immediate();
  }

  bindEnginePid(attemptId: string, pid: number): void {
    this.db
      .query("UPDATE attempts SET engine_pid = ? WHERE attempt_id = ? AND status = 'running'")
      .run(pid, attemptId);
  }

  updateAttemptSession(attemptId: string, sessionId: string, observedModel?: string | null): void {
    this.db
      .query(
        "UPDATE attempts SET engine_session_id = COALESCE(?, engine_session_id), observed_model = COALESCE(?, observed_model) WHERE attempt_id = ?",
      )
      .run(sessionId || null, observedModel ?? null, attemptId);
  }

  finalizeAttempt(opts: {
    attemptId: string;
    exitCode: number;
    replyText: string;
    observedModel?: string | null;
    engineSessionId?: string | null;
    errorMessage?: string | null;
  }): AttemptRecord {
    return this.db.transaction(() => {
      const row = this.getAttempt(opts.attemptId);
      if (!row) {
        throw new Error(`attempt not found: ${opts.attemptId}`);
      }
      this.db.query("DELETE FROM worktree_locks WHERE owner_id = ?").run(opts.attemptId);

      if (row.status === "cancelled") {
        return row;
      }

      const trimmedReply = (opts.replyText || "").trim();
      const now = new Date().toISOString();
      let status: AttemptStatus;
      let exitCode = opts.exitCode;
      let errorMessage = opts.errorMessage ?? null;
      let verdict: string | null = null;

      if (exitCode !== 0) {
        status = "failed";
        exitCode = exitCode || 1;
        errorMessage ||= `engine exited with code ${exitCode}`;
      } else if (!trimmedReply) {
        status = "failed";
        exitCode = 3;
        errorMessage ||=
          "EMPTY_REPLY: suspected false completion (engine exited 0 without a final reply)";
      } else {
        status = "completed";
        exitCode = 0;
        errorMessage = null;
        fs.mkdirSync(path.dirname(row.reply_path), { recursive: true });
        const tmpReply = `${row.reply_path}.${process.pid}.tmp`;
        fs.writeFileSync(tmpReply, `${trimmedReply}\n`, "utf8");
        fs.renameSync(tmpReply, row.reply_path);
        if (isReviewRole(row.role)) {
          verdict = parseReviewVerdict(trimmedReply);
        }
      }

      this.db
        .query(
          `UPDATE attempts
           SET status = ?,
               verdict = ?,
               exit_code = ?,
               error_message = ?,
               observed_model = COALESCE(?, observed_model),
               engine_session_id = COALESCE(?, engine_session_id),
               finished_at = ?
           WHERE attempt_id = ?`,
        )
        .run(
          status,
          verdict,
          exitCode,
          errorMessage,
          opts.observedModel ?? null,
          opts.engineSessionId ?? null,
          now,
          opts.attemptId,
        );

      return this.getAttempt(opts.attemptId)!;
    }).immediate();
  }

  async cancel(attemptId: string): Promise<AttemptRecord> {
    const row = this.getAttempt(attemptId);
    if (!row) {
      throw new ArbGuardError("UNKNOWN_ATTEMPT", `attempt not found: ${attemptId}`);
    }
    if (row.status === "completed" || row.status === "failed" || row.status === "cancelled") {
      this.db.query("DELETE FROM worktree_locks WHERE owner_id = ?").run(attemptId);
      return row;
    }

    this.db.transaction(() => {
      this.db
        .query(
          "UPDATE attempts SET status = 'cancelled', exit_code = 130, error_message = 'cancelled by operator', finished_at = ? WHERE attempt_id = ?",
        )
        .run(new Date().toISOString(), attemptId);
      this.db.query("DELETE FROM worktree_locks WHERE owner_id = ?").run(attemptId);
    }).immediate();

    killProcessOrGroup(row.engine_pid, "SIGTERM");
    killProcessOrGroup(row.pid, "SIGTERM");

    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && (isPidAlive(row.engine_pid) || isPidAlive(row.pid))) {
      await Bun.sleep(50);
    }
    if (isPidAlive(row.engine_pid) || isPidAlive(row.pid)) {
      killProcessOrGroup(row.engine_pid, "SIGKILL");
      killProcessOrGroup(row.pid, "SIGKILL");
    }

    return this.getAttempt(attemptId)!;
  }

  acquireGateLock(worktree: string, gateId: string): void {
    this.evictDeadLocks();
    const locks = this.db
      .query("SELECT * FROM worktree_locks WHERE lock_kind = 'gate'")
      .all() as { worktree: string; owner_id: string; pid: number }[];
    const conflict = locks.find((l) => overlappingTrees(l.worktree, worktree));
    if (conflict) {
      throw new ArbGuardError(
        "GATE_LOCKED",
        `worktree ${worktree} already has an active host gate (${conflict.owner_id}, pid=${conflict.pid}); run one build-tool client per worktree at a time`,
      );
    }
    this.db
      .query(
        "INSERT OR REPLACE INTO worktree_locks (worktree, lock_kind, owner_id, pid, acquired_at) VALUES (?, 'gate', ?, ?, ?)",
      )
      .run(worktree, gateId, process.pid, new Date().toISOString());
  }

  bindGateBuildGroup(worktree: string, gateId: string, pgid: number): boolean {
    return this.db.transaction(() => {
      const result = this.db
        .query(
          `UPDATE worktree_locks SET pgid = ?
           WHERE worktree = ? AND lock_kind = 'gate' AND owner_id = ? AND pid = ?`,
        )
        .run(pgid, worktree, gateId, process.pid);
      return result.changes === 1;
    }).immediate();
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
    startTreeHash: string;
    treeHash: string;
    logPath: string;
    startedAtMs: number;
  }): void {
    this.db
      .query(
        `INSERT INTO gates (
          gate_id, task_id, project_slug, worktree, command, start_tree_hash, tree_hash,
          log_path, status, exit_code, fresh_reports, stale_reports,
          error_message, started_at_ms, finished_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, 0, 0, NULL, ?, NULL)`,
      )
      .run(
        opts.gateId,
        opts.taskId,
        opts.projectSlug,
        opts.worktree,
        opts.command,
        opts.startTreeHash,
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
    errorMessage: string | null;
  }): GateRecord {
    this.db
      .query(
        `UPDATE gates
         SET status = ?, exit_code = ?, tree_hash = ?, fresh_reports = ?, stale_reports = ?,
             error_message = ?, finished_at_ms = ?
         WHERE gate_id = ?`,
      )
      .run(
        opts.status,
        opts.exitCode,
        opts.treeHash,
        opts.freshReports,
        opts.staleReports,
        opts.errorMessage,
        Date.now(),
        opts.gateId,
      );
    return this.db.query("SELECT * FROM gates WHERE gate_id = ?").get(opts.gateId) as GateRecord;
  }
}
