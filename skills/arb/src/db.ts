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
import { DEFAULT_MAX_REVIEW_ROUNDS, deriveArtifactPaths, isReviewRole, parseReviewVerdict, publishBrief } from "./brief.ts";
import { ArbGuardError } from "./guard.ts";
import {
  canonicalPath, claimTimeout, collectGeminiSubmission, geminiReplyPath, guardGeminiArtifacts,
  listGeminiPublicationLanes, pinnedGeminiJob, publishAcceptedReply, publishGeminiDispatch, readAcceptedReply,
  readGeminiChannel, recordAcceptedReply, recoverUncommittedPublication,
  retireGeminiPacket, rollbackGeminiPublication, stageGeminiDispatch,
  type GeminiAttempt, type GeminiDispatch,
} from "./engines/gemini-app.ts";
import { overlappingTrees } from "./tree.ts";

export { ArbGuardError } from "./guard.ts";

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
  repo_root: string | null;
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
  end_tree_hash: string | null;
  candidate_hash: string | null;
  candidate_snapshot: string | null;
  compacted_count: number | null;
  exit_code: number | null;
  error_message: string | null;
  dispatch_identity?: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface GateRecord {
  gate_id: string;
  task_id: string;
  project_slug: string;
  repo_root: string | null;
  worktree: string;
  command: string;
  start_tree_hash: string | null;
  tree_hash: string;
  candidate_hash: string | null;
  candidate_snapshot: string | null;
  log_path: string;
  status: "running" | "passed" | "failed";
  exit_code: number | null;
  fresh_reports: number;
  stale_reports: number;
  tests_total: number | null;
  tests_passed: number | null;
  tests_failed: number | null;
  tests_skipped: number | null;
  error_message: string | null;
  started_at_ms: number;
  finished_at_ms: number | null;
}

/**
 * Open a SQLite ledger using a standard read-only connection (preserving WAL lock coordination).
 * Translates WAL `-shm` directory permission denials into an explicit diagnostic instead of an
 * opaque `SQLITE_CANTOPEN`.
 */
export function openReadonlyDatabase(dbPath: string): Database {
  for (let attempt = 0; ; attempt += 1) {
    let db: Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true });
      db.exec("PRAGMA busy_timeout = 5000;");
      db.query("SELECT name FROM sqlite_master WHERE type='table' LIMIT 1").get();
      return db;
    } catch (err) {
      try {
        db?.close();
      } catch {
        // Ignore close error on failed open.
      }
      const code = (err as { code?: string })?.code ?? "";
      const msg = err instanceof Error ? err.message : String(err);
      // WAL recovery can return SQLITE_BUSY_RECOVERY without invoking the busy handler.
      if (attempt < 8 && (code.startsWith("SQLITE_BUSY") || /database is locked/i.test(msg))) {
        Bun.sleepSync(25 * (attempt + 1));
        continue;
      }
      if (
        code === "SQLITE_CANTOPEN" ||
        code === "SQLITE_READONLY" ||
        /unable to open database file|readonly|permission denied/i.test(msg)
      ) {
        throw new ArbGuardError(
          "READONLY_DB_ACCESS",
          `cannot open WAL ledger ${dbPath} in read-only mode (${code || msg}): SQLite WAL requires shared-memory (-shm) access in ${path.dirname(dbPath)}. Run outside a write-restricted sandbox or inspect a consistent 'sqlite3 .backup' snapshot.`,
        );
      }
      throw err;
    }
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

function isActive(row: AttemptRecord): boolean {
  return row.status === "running" || row.status === "unknown";
}

type AttemptKey = Pick<AttemptRecord, "project_slug" | "task_id" | "role" | "brief_path">;

function comparableArtifactPath(filename: string): string {
  try {
    return canonicalPath(filename);
  } catch {
    return path.resolve(filename);
  }
}

function findRecoverableAttempt(db: Database, key: AttemptKey): AttemptRecord | null {
  const requested = comparableArtifactPath(key.brief_path);
  const candidates = db.query(
    "SELECT * FROM attempts WHERE project_slug = ? AND task_id = ? AND role = ? AND status IN ('running', 'completed') ORDER BY rowid DESC",
  ).all(key.project_slug, key.task_id, key.role) as AttemptRecord[];
  return candidates.find((row) =>
    row.brief_path === key.brief_path || comparableArtifactPath(row.brief_path) === requested
  ) ?? null;
}

export function assertArtifactPathsAvailable(
  db: Database, resultPath: string, replyPath: string,
  opts: { recover?: AttemptKey; geminiOnly?: boolean } = {},
): void {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'attempts'").get()) return;
  const recovering = opts.recover ? findRecoverableAttempt(db, opts.recover)?.attempt_id : null;
  const gemini = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gemini_lanes'").get();
  // A committed review retains ownership of its artifacts through reply publication.
  const running = db.query("SELECT * FROM attempts WHERE status = 'running'" +
    (gemini ? " OR attempt_id IN (SELECT attempt_id FROM gemini_lanes)" : "")).all() as AttemptRecord[];
  const requested = new Set([resultPath, replyPath].map(comparableArtifactPath));
  for (const other of running) {
    if (other.attempt_id === recovering || (opts.geminiOnly && other.engine !== "gemini-app")) continue;
    const inUse = [other.result_path, other.reply_path].some((filename) => requested.has(comparableArtifactPath(filename)));
    if (inUse) throw new ArbGuardError("ARTIFACT_PATH_IN_USE", "artifacts owned by " + other.attempt_id);
  }
}

interface FinalizeOptions {
  attemptId: string;
  exitCode: number;
  replyText: string;
  observedModel?: string | null;
  engineSessionId?: string | null;
  endTreeHash?: string | null;
  candidateHash?: string | null;
  candidateSnapshot?: string | null;
  compactedCount?: number | null;
  errorMessage?: string | null;
}

export function generateId(prefix: string): string {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${prefix}-${ts}-${rand}`;
}

export type GateSummaryRow = Pick<
  GateRecord,
  | "gate_id"
  | "task_id"
  | "project_slug"
  | "worktree"
  | "status"
  | "tree_hash"
  | "candidate_hash"
  | "fresh_reports"
  | "tests_total"
  | "tests_passed"
  | "tests_failed"
  | "tests_skipped"
  | "exit_code"
  | "finished_at_ms"
  | "log_path"
  | "error_message"
> & { missing_lock: boolean };

export function queryAttemptsSummary(
  sqlite: Database,
  filters?: { projectSlug?: string; repoRoot?: string; taskId?: string; limit?: number },
): AttemptRecord[] {
  const tables = new Set(
    (sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
      (t) => t.name,
    ),
  );
  if (!tables.has("attempts")) return [];
  const cols = new Set(
    (sqlite.query("PRAGMA table_info(attempts)").all() as { name: string }[]).map((c) => c.name),
  );
  const hasRepoRoot = cols.has("repo_root");

  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filters?.projectSlug && filters?.repoRoot) {
    if (hasRepoRoot) {
      clauses.push("(project_slug = ? OR repo_root = ?)");
      params.push(filters.projectSlug, filters.repoRoot);
    } else {
      clauses.push("project_slug = ?");
      params.push(filters.projectSlug);
    }
  } else if (filters?.projectSlug) {
    clauses.push("project_slug = ?");
    params.push(filters.projectSlug);
  } else if (filters?.repoRoot) {
    if (hasRepoRoot) {
      clauses.push("repo_root = ?");
      params.push(filters.repoRoot);
    } else {
      clauses.push("worktree = ?");
      params.push(filters.repoRoot);
    }
  }
  if (filters?.taskId) {
    clauses.push("task_id = ?");
    params.push(filters.taskId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = filters?.limit ?? 30;
  params.push(limit);
  return sqlite
    .query(`SELECT * FROM attempts ${where} ORDER BY rowid DESC LIMIT ?`)
    .all(...params) as AttemptRecord[];
}

export function queryGateSummaries(
  sqlite: Database,
  filters?: { projectSlug?: string; repoRoot?: string; taskId?: string },
): GateSummaryRow[] {
  const tables = new Set(
    (sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
      (t) => t.name,
    ),
  );
  if (!tables.has("gates")) return [];
  const hasLocks = tables.has("worktree_locks");
  const gateCols = new Set(
    (sqlite.query("PRAGMA table_info(gates)").all() as { name: string }[]).map((c) => c.name),
  );
  const hasRepoRoot = gateCols.has("repo_root");
  const hasCandidateHash = gateCols.has("candidate_hash");
  const hasFreshReports = gateCols.has("fresh_reports");
  const hasJunit =
    gateCols.has("tests_total") &&
    gateCols.has("tests_passed") &&
    gateCols.has("tests_failed") &&
    gateCols.has("tests_skipped");

  const clauses: string[] = [];
  const params: string[] = [];
  if (filters?.projectSlug && filters?.repoRoot) {
    if (hasRepoRoot) {
      clauses.push("(g.project_slug = ? OR g.repo_root = ?)");
      params.push(filters.projectSlug, filters.repoRoot);
    } else {
      clauses.push("g.project_slug = ?");
      params.push(filters.projectSlug);
    }
  } else if (filters?.projectSlug) {
    clauses.push("g.project_slug = ?");
    params.push(filters.projectSlug);
  } else if (filters?.repoRoot) {
    if (hasRepoRoot) {
      clauses.push("g.repo_root = ?");
      params.push(filters.repoRoot);
    } else {
      clauses.push("g.worktree = ?");
      params.push(filters.repoRoot);
    }
  }
  if (filters?.taskId) {
    clauses.push("g.task_id = ?");
    params.push(filters.taskId);
  }

  const scopeSql = clauses.length > 0 ? clauses.join(" AND ") : "1 = 1";
  const allParams = [...params, ...params];
  type RawRow = Omit<GateSummaryRow, "missing_lock"> & { missing_lock: number };

  const rows = sqlite
    .query<RawRow, string[]>(`
      WITH recent AS (
        SELECT g.rowid AS n FROM gates g WHERE (${scopeSql}) AND g.status != 'running'
        ORDER BY g.rowid DESC LIMIT 10
      )
      SELECT g.gate_id, g.task_id, g.project_slug, g.worktree, g.status, g.tree_hash,
             ${hasCandidateHash ? "g.candidate_hash" : "NULL AS candidate_hash"},
             ${hasFreshReports ? "g.fresh_reports" : "0 AS fresh_reports"},
             ${hasJunit ? "g.tests_total, g.tests_passed, g.tests_failed, g.tests_skipped" : "NULL AS tests_total, NULL AS tests_passed, NULL AS tests_failed, NULL AS tests_skipped"},
             g.exit_code, g.finished_at_ms, g.log_path, g.error_message,
             ${hasLocks ? "(g.status = 'running' AND l.owner_id IS NULL)" : "(g.status = 'running')"} AS missing_lock
      FROM gates g
      ${hasLocks ? "LEFT JOIN worktree_locks l ON l.lock_kind = 'gate' AND l.worktree = g.worktree AND l.owner_id = g.gate_id" : ""}
      WHERE (g.status = 'running' AND (${scopeSql})) OR g.rowid IN (SELECT n FROM recent)
      ORDER BY g.rowid DESC
    `)
    .all(...allParams);

  return rows.map((g) => ({ ...g, missing_lock: Boolean(g.missing_lock) }));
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
    // Opening the WAL and running concurrent migrations can contend across parallel arb invocations.
    this.db.exec("PRAGMA busy_timeout = 5000;");
    for (let attempt = 0; ; attempt += 1) {
      try {
        this.db.exec("PRAGMA journal_mode = WAL;");
        this.initSchema();
        break;
      } catch (err) {
        const code = (err as { code?: string })?.code ?? "";
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < 8 && (code.startsWith("SQLITE_BUSY") || /database is locked/i.test(msg))) {
          Bun.sleepSync(25 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  }

  private initSchema(): void {
    // Acquire the SQLite write lock BEFORE inspecting table_info so concurrent initial
    // startups serialize migrations cleanly instead of racing on ALTER TABLE.
    this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS attempts (
          attempt_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          project_slug TEXT NOT NULL,
          repo_root TEXT,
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
          candidate_hash TEXT,
          candidate_snapshot TEXT,
          compacted_count INTEGER,
          exit_code INTEGER,
          error_message TEXT,
          dispatch_identity TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_attempts_task ON attempts (project_slug, task_id);
        CREATE INDEX IF NOT EXISTS idx_attempts_worktree ON attempts (worktree, status);
        CREATE INDEX IF NOT EXISTS idx_attempts_brief ON attempts (brief_path);

        CREATE TABLE IF NOT EXISTS gemini_attempts (
          attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id),
          lane TEXT NOT NULL,
          box TEXT NOT NULL,
          folder_path TEXT NOT NULL,
          folder_inode TEXT NOT NULL,
          job_name TEXT NOT NULL,
          job_inode TEXT NOT NULL,
          generation TEXT NOT NULL,
          input_digest TEXT NOT NULL,
          scope_json TEXT NOT NULL,
          base_commit TEXT NOT NULL,
          start_head TEXT NOT NULL,
          start_branch TEXT NOT NULL,
          start_candidate_hash TEXT NOT NULL,
          claim_deadline_ms INTEGER NOT NULL,
          private_dir TEXT NOT NULL,
          accepted_reply_path TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS gemini_lanes (
          lane TEXT PRIMARY KEY,
          attempt_id TEXT NOT NULL REFERENCES gemini_attempts(attempt_id),
          generation TEXT NOT NULL,
          job_name TEXT NOT NULL,
          acquired_at_ms INTEGER NOT NULL
        );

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
          repo_root TEXT,
          worktree TEXT NOT NULL,
          command TEXT NOT NULL,
          start_tree_hash TEXT,
          tree_hash TEXT NOT NULL DEFAULT '',
          candidate_hash TEXT,
          candidate_snapshot TEXT,
          log_path TEXT NOT NULL,
          status TEXT NOT NULL,
          exit_code INTEGER,
          fresh_reports INTEGER NOT NULL DEFAULT 0,
          stale_reports INTEGER NOT NULL DEFAULT 0,
          tests_total INTEGER,
          tests_passed INTEGER,
          tests_failed INTEGER,
          tests_skipped INTEGER,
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
      const addAttemptColumns: [string, string][] = [
        ["engine_pid", "INTEGER"],
        ["fork_from", "TEXT"],
        ["start_tree_hash", "TEXT"],
        ["end_tree_hash", "TEXT"],
        ["repo_root", "TEXT"],
        ["candidate_hash", "TEXT"],
        ["candidate_snapshot", "TEXT"],
        ["compacted_count", "INTEGER"],
        ["dispatch_identity", "TEXT"],
      ];
      for (const [col, sqlType] of addAttemptColumns) {
        if (!cols.has(col)) {
          this.db.exec(`ALTER TABLE attempts ADD COLUMN ${col} ${sqlType}`);
        }
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_attempts_repo ON attempts (repo_root, task_id)");

      // Earlier Gemini attempts can rebuild their reports from the private attestation.
      const geminiReplies = this.db.query(
        "SELECT attempt_id, brief_path, reply_path FROM attempts WHERE engine = 'gemini-app'",
      ).all() as Pick<AttemptRecord, "attempt_id" | "brief_path" | "reply_path">[];
      for (const row of geminiReplies) {
        if (row.reply_path !== deriveArtifactPaths(row.brief_path).replyPath) continue;
        this.db.query("UPDATE attempts SET reply_path = ? WHERE attempt_id = ?")
          .run(geminiReplyPath(row.brief_path, row.attempt_id), row.attempt_id);
      }

      const gateCols = new Set(
        (this.db.query("PRAGMA table_info(gates)").all() as { name: string }[]).map((c) => c.name),
      );
      const addGateColumns: [string, string][] = [
        ["start_tree_hash", "TEXT"],
        ["repo_root", "TEXT"],
        ["candidate_hash", "TEXT"],
        ["candidate_snapshot", "TEXT"],
        ["tests_total", "INTEGER"],
        ["tests_passed", "INTEGER"],
        ["tests_failed", "INTEGER"],
        ["tests_skipped", "INTEGER"],
      ];
      for (const [col, sqlType] of addGateColumns) {
        if (!gateCols.has(col)) {
          this.db.exec(`ALTER TABLE gates ADD COLUMN ${col} ${sqlType}`);
        }
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_gates_repo ON gates (repo_root, task_id)");

      const lockCols = new Set(
        (this.db.query("PRAGMA table_info(worktree_locks)").all() as { name: string }[]).map((c) => c.name),
      );
      if (!lockCols.has("pgid")) {
        this.db.exec("ALTER TABLE worktree_locks ADD COLUMN pgid INTEGER");
      }
    }).immediate();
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

  listAttempts(filters?: {
    projectSlug?: string;
    repoRoot?: string;
    taskId?: string;
    limit?: number;
  }): AttemptRecord[] {
    return queryAttemptsSummary(this.db, filters);
  }

  listGates(projectSlug?: string, taskId?: string, repoRoot?: string): GateSummaryRow[] {
    return queryGateSummaries(this.db, { projectSlug, repoRoot, taskId });
  }

  getTaskBaseCommit(projectSlug: string, taskId: string): string | null {
    const row = this.db
      .query(
        "SELECT start_tree_hash FROM attempts WHERE project_slug = ? AND task_id = ? AND start_tree_hash IS NOT NULL AND start_tree_hash != '' AND role NOT IN ('cross_review', 'cross_review_alt') ORDER BY rowid ASC LIMIT 1",
      )
      .get(projectSlug, taskId) as { start_tree_hash: string } | null;
    return row?.start_tree_hash ?? null;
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

  getGeminiAttempt(attemptId: string): GeminiAttempt | null {
    return this.db.query("SELECT * FROM gemini_attempts WHERE attempt_id = ?").get(attemptId) as GeminiAttempt | null;
  }

  private getGeminiLaneOwner(lane: string): string | undefined {
    const row = this.db.query("SELECT attempt_id FROM gemini_lanes WHERE lane = ?").get(lane) as { attempt_id: string } | null;
    return row?.attempt_id;
  }

  private ownsGeminiLane(metadata: GeminiAttempt): boolean {
    return Boolean(this.db.query(
      "SELECT 1 FROM gemini_lanes WHERE lane = ? AND attempt_id = ? AND generation = ? AND job_name = ?",
    ).get(metadata.lane, metadata.attempt_id, metadata.generation, metadata.job_name));
  }

  ensureCommittedReplyPublished(attempt: AttemptRecord): string | null {
    if (attempt.engine !== "gemini-app" || attempt.status !== "completed") return null;
    return this.db.transaction(() => {
      const metadata = this.getGeminiAttempt(attempt.attempt_id);
      if (!metadata) throw new Error("Missing Gemini attempt metadata");
      return publishAcceptedReply(metadata, attempt.reply_path, () => {
        const artifacts = guardGeminiArtifacts(canonicalPath(this.arbHome), attempt.worktree, attempt.repo_root ?? attempt.worktree, {
          briefPath: attempt.brief_path, replyPath: attempt.reply_path, resultPath: attempt.result_path,
        });
        if (artifacts.replyPath !== attempt.reply_path) {
          throw new ArbGuardError("UNSAFE_ARTIFACT_LINK", attempt.reply_path);
        }
      });
    }).immediate();
  }

  retireGeminiLane(attemptId: string): void {
    this.db.transaction(() => {
      const row = this.getAttempt(attemptId);
      const metadata = this.getGeminiAttempt(attemptId);
      if (!row || isActive(row) || !metadata || !this.ownsGeminiLane(metadata)) return;
      if (row.pid !== process.pid && isPidAlive(row.pid)) return;
      retireGeminiPacket(metadata);
      this.db.query("DELETE FROM gemini_lanes WHERE lane = ? AND attempt_id = ? AND generation = ?")
        .run(metadata.lane, attemptId, metadata.generation);
    }).immediate();
  }

  private settleGeminiAttempt(attemptId: string, worker: boolean): AttemptRecord {
    let transitioned = false;
    const attempt = this.db.transaction(() => {
      const row = this.getAttempt(attemptId);
      if (!row) throw new ArbGuardError("UNKNOWN_ATTEMPT", attemptId);
      if (!isActive(row)) return row;
      if (worker ? row.pid !== process.pid : isPidAlive(row.pid)) return row;
      const metadata = this.getGeminiAttempt(attemptId);
      let result;
      try {
        if (!metadata || !this.ownsGeminiLane(metadata)) throw new Error("Missing owned Gemini packet");
        const accepted = readAcceptedReply(metadata);
        if (accepted !== null) {
          result = { exitCode: 0, replyText: accepted };
        } else {
          result = collectGeminiSubmission(metadata, row.worktree);
          if (!result) {
            if (worker) return row;
            result = { exitCode: 1, replyText: "", errorMessage: "GEMINI_WORKER_LOST: worker exited before submission" };
          }
          if (result.exitCode === 0) {
            const acceptedAtMs = Date.now();
            if (acceptedAtMs > metadata.claim_deadline_ms) result = claimTimeout();
            else recordAcceptedReply(metadata, result.replyText, acceptedAtMs);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        result = { exitCode: 1, replyText: "", errorMessage: "GEMINI_RECEIPT_INVALID: " + message };
      }
      transitioned = true;
      return this.finalizeActiveAttempt(row, { attemptId, ...result, endTreeHash: result.exitCode === 0 ? metadata?.start_head : undefined });
    }).immediate();

    if (!isActive(attempt) && (transitioned || !isPidAlive(attempt.pid))) {
      this.ensureCommittedReplyPublished(attempt);
      if (!worker) this.retireGeminiLane(attemptId);
    }
    return attempt;
  }

  async waitForGeminiSubmission(attemptId: string): Promise<AttemptRecord> {
    while (true) {
      const row = this.settleGeminiAttempt(attemptId, true);
      if (!isActive(row) || row.pid !== process.pid) return row;
      await Bun.sleep(100);
    }
  }

  private recoverGeminiPublication(arbHome: string, channel: ReturnType<typeof readGeminiChannel>): void {
    recoverUncommittedPublication(arbHome, channel, (id, pid) => this.getAttempt(id) !== null || isPidAlive(pid));
  }

  private sweepGeminiPublications(): void {
    let arbHome: string;
    let lanes: string[];
    try {
      arbHome = canonicalPath(this.arbHome);
      lanes = listGeminiPublicationLanes(arbHome);
    } catch {
      return;
    }
    for (const lane of lanes) {
      if (this.getGeminiLaneOwner(lane)) continue;
      try {
        this.db.transaction(() => {
          if (this.getGeminiLaneOwner(lane)) return;
          this.recoverGeminiPublication(arbHome, readGeminiChannel(arbHome, lane));
        }).immediate();
      } catch {
        // Leave an inaccessible or inconsistent journal for the next pass.
      }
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
      if (row.engine === "gemini-app") {
        let settled: AttemptRecord;
        try {
          settled = this.settleGeminiAttempt(row.attempt_id, false);
        } catch (error) {
          const current = this.getAttempt(row.attempt_id);
          if (!current || isActive(current)) throw error;
          settled = current;
        }
        if (isActive(settled)) stillRunning.push(row.attempt_id);
        else if (settled.status === "completed") recovered.push(row.attempt_id);
        else if (settled.status === "failed") failed.push(row.attempt_id);
        continue;
      }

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
            "UPDATE attempts SET status = 'completed', verdict = ?, exit_code = 0, error_message = NULL, finished_at = ? WHERE attempt_id = ? AND status IN ('running', 'unknown')",
          )
          .run(verdict, nowIso, row.attempt_id);
        recovered.push(row.attempt_id);
      } else {
        this.db
          .query(
            "UPDATE attempts SET status = 'failed', exit_code = COALESCE(exit_code, 1), error_message = COALESCE(error_message, 'worker exited without producing a final reply'), finished_at = ? WHERE attempt_id = ? AND status IN ('running', 'unknown')",
          )
          .run(nowIso, row.attempt_id);
        failed.push(row.attempt_id);
      }
    }

    const terminalGemini = this.db.query(
      "SELECT a.* FROM gemini_lanes l JOIN attempts a ON a.attempt_id = l.attempt_id WHERE a.status IN ('completed', 'failed', 'cancelled')",
    ).all() as AttemptRecord[];
    for (const row of terminalGemini) {
      if ((!worktree || overlappingTrees(row.worktree, worktree)) && !isPidAlive(row.pid)) {
        try {
          this.ensureCommittedReplyPublished(row);
          this.retireGeminiLane(row.attempt_id);
        } catch {
          // Keep the lane and retry publication without blocking other attempts.
        }
      }
    }
    this.sweepGeminiPublications();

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
    repoRoot?: string;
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
    candidateHash?: string | null;
    candidateSnapshot?: string | null;
    maxReviewRounds?: number;
    dispatchIdentity?: string;
    gemini?: GeminiDispatch;
    submitContents?: Buffer;
  }): AttemptRecord {
    if ((opts.engine === "gemini-app") !== Boolean(opts.gemini) ||
      (opts.gemini && (opts.role !== "cross_review" || opts.permissionMode !== "read-only" ||
        opts.gemini.manifest.attemptId !== opts.attemptId))) {
      throw new ArbGuardError("INVALID_GEMINI_DISPATCH", "expected a prepared read-only cross_review");
    }
    this.refreshStaleRunningStates(opts.worktree);
    if (opts.gemini) {
      const owner = this.getGeminiLaneOwner(opts.gemini.channel.lane);
      if (owner) this.settleGeminiAttempt(owner, false);
    }
    const dispatchIdentity = opts.gemini?.dispatchIdentity ?? opts.dispatchIdentity ?? null;
    const replyPath = opts.gemini ? geminiReplyPath(opts.briefPath, opts.attemptId) : opts.replyPath;
    let published: GeminiAttempt | undefined;
    const transaction = this.db.transaction(() => {
      if (opts.recover) {
        const existing = findRecoverableAttempt(this.db, {
          project_slug: opts.projectSlug, task_id: opts.taskId, role: opts.role, brief_path: opts.briefPath,
        });
        if (existing) {
          if ((existing.engine !== opts.engine || opts.engine === "gemini-app") &&
            (dispatchIdentity === null || existing.dispatch_identity !== dispatchIdentity || existing.engine !== opts.engine)) {
            throw new ArbGuardError("DISPATCH_IDENTITY_MISMATCH", "use a fresh brief for a different dispatch");
          }
          return existing;
        }
      }

      if (opts.gemini) {
        const { channel } = opts.gemini;
        const owner = this.getGeminiLaneOwner(channel.lane);
        if (owner) throw new ArbGuardError("LANE_BUSY", channel.lane + " is owned by " + owner);
        guardGeminiArtifacts(this.arbHome, opts.worktree, opts.repoRoot ?? opts.worktree, {
          briefPath: opts.briefPath, replyPath, resultPath: opts.resultPath,
        }, channel.folder);
        assertArtifactPathsAvailable(this.db, opts.resultPath, replyPath);
        this.recoverGeminiPublication(this.arbHome, channel);
        stageGeminiDispatch(opts.gemini);
        if (opts.submitContents) publishBrief(path.dirname(opts.briefPath), path.basename(opts.briefPath), opts.submitContents);
        published = publishGeminiDispatch(opts.gemini, opts.worktree);
        pinnedGeminiJob(published);
      } else {
        assertArtifactPathsAvailable(this.db, opts.resultPath, replyPath, { geminiOnly: true });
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
      const family = classifyModelFamily(opts.requestedModel, opts.engine);
      this.db
        .query(
          `INSERT INTO attempts (
            attempt_id, task_id, project_slug, repo_root, worktree, role, engine,
            requested_model, requested_effort, observed_model, model_family,
            permission_mode, resume_from, fork_from, engine_session_id,
            brief_path, result_path, reply_path, pid, engine_pid,
            status, verdict, start_tree_hash, candidate_hash, candidate_snapshot,
            exit_code, error_message, started_at, finished_at, dispatch_identity
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, 'running', NULL, ?, ?, ?, NULL, NULL, ?, NULL, ?)`,
        )
        .run(
          opts.attemptId,
          opts.taskId,
          opts.projectSlug,
          opts.repoRoot ?? null,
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
          replyPath,
          published ? process.pid : null,
          opts.startTreeHash ?? null,
          opts.candidateHash ?? null,
          opts.candidateSnapshot ?? null,
          now,
          dispatchIdentity,
        );
      if (opts.host) {
        this.db.query("INSERT INTO attempt_hosts (attempt_id, worktree, session, source) VALUES (?, ?, ?, ?)")
          .run(opts.attemptId, opts.host.worktree, opts.host.session, opts.host.source);
      }
      if (published) {
        const { attempt_id, lane, box, folder_path, folder_inode, job_name, job_inode, generation, input_digest, scope_json,
          base_commit, start_head, start_branch, start_candidate_hash, claim_deadline_ms, private_dir, accepted_reply_path,
          created_at_ms } = published;
        this.db.query(
          "INSERT INTO gemini_attempts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(attempt_id, lane, box, folder_path, folder_inode, job_name, job_inode, generation, input_digest, scope_json,
          base_commit, start_head, start_branch, start_candidate_hash, claim_deadline_ms, private_dir, accepted_reply_path,
          created_at_ms);
        this.db.query(
          "INSERT INTO gemini_lanes (lane, attempt_id, generation, job_name, acquired_at_ms) VALUES (?, ?, ?, ?, ?)",
        ).run(lane, attempt_id, generation, job_name, created_at_ms);
      }

      return this.getAttempt(opts.attemptId)!;
    });
    try {
      return transaction.immediate();
    } catch (err) {
      const failedPublication = published;
      if (failedPublication) {
        this.db.transaction(() => {
          if (!this.getAttempt(opts.attemptId) && !this.getGeminiLaneOwner(failedPublication.lane)) {
            rollbackGeminiPublication(failedPublication);
          }
        }).immediate();
      }
      throw err;
    }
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

  finalizeAttempt(opts: FinalizeOptions): AttemptRecord {
    let transitioned = false;
    const result = this.db.transaction(() => {
      const row = this.getAttempt(opts.attemptId);
      if (!row) throw new Error("attempt not found: " + opts.attemptId);
      if (!isActive(row)) return row;
      if (row.engine === "gemini-app" && opts.exitCode === 0) {
        const metadata = this.getGeminiAttempt(row.attempt_id);
        const accepted = metadata && readAcceptedReply(metadata);
        if (accepted === null || accepted !== opts.replyText) throw new Error("Missing verified Gemini reply");
      }
      const finalized = this.finalizeActiveAttempt(row, opts);
      transitioned = !isActive(finalized);
      return finalized;
    }).immediate();
    if (transitioned) this.ensureCommittedReplyPublished(result);
    return result;
  }

  private finalizeActiveAttempt(row: AttemptRecord, opts: FinalizeOptions): AttemptRecord {
    const trimmedReply = opts.replyText.trim();
    let status: AttemptStatus;
    let exitCode = opts.exitCode;
    let errorMessage = opts.errorMessage ?? null;
    let verdict: string | null = null;

    if (exitCode !== 0) {
      status = "failed";
      errorMessage ||= "engine exited with code " + exitCode;
    } else if (!trimmedReply) {
      status = "failed";
      exitCode = 3;
      errorMessage ||= "EMPTY_REPLY: suspected false completion (engine exited 0 without a final reply)";
    } else {
      status = "completed";
      errorMessage = null;
      if (isReviewRole(row.role)) verdict = parseReviewVerdict(trimmedReply);
      if (row.engine !== "gemini-app") {
        fs.mkdirSync(path.dirname(row.reply_path), { recursive: true });
        const temporary = row.reply_path + "." + process.pid + ".tmp";
        fs.writeFileSync(temporary, trimmedReply + "\n", "utf8");
        fs.renameSync(temporary, row.reply_path);
      }
    }

    const updated = this.db.query(
      `UPDATE attempts SET status = ?, verdict = ?, exit_code = ?, error_message = ?,
          observed_model = COALESCE(?, observed_model), engine_session_id = COALESCE(?, engine_session_id),
          end_tree_hash = COALESCE(?, end_tree_hash), candidate_hash = COALESCE(?, candidate_hash),
          candidate_snapshot = COALESCE(?, candidate_snapshot), compacted_count = COALESCE(?, compacted_count),
          finished_at = ?
        WHERE attempt_id = ? AND status IN ('running', 'unknown')`,
    ).run(
      status, verdict, exitCode, errorMessage, opts.observedModel ?? null, opts.engineSessionId ?? null,
      opts.endTreeHash ?? null, opts.candidateHash ?? null, opts.candidateSnapshot ?? null, opts.compactedCount ?? null,
      new Date().toISOString(), opts.attemptId,
    );
    if (updated.changes === 1) this.db.query("DELETE FROM worktree_locks WHERE owner_id = ?").run(opts.attemptId);
    return this.getAttempt(opts.attemptId)!;
  }

  async cancel(attemptId: string): Promise<AttemptRecord> {
    const claim = this.db.transaction(() => {
      const row = this.getAttempt(attemptId);
      if (!row) throw new ArbGuardError("UNKNOWN_ATTEMPT", "attempt not found: " + attemptId);
      if (!isActive(row)) return { row, won: false };
      const changed = this.db.query(
        "UPDATE attempts SET status = 'cancelled', exit_code = 130, error_message = 'cancelled by operator', finished_at = ? WHERE attempt_id = ? AND status IN ('running', 'unknown')",
      ).run(new Date().toISOString(), attemptId);
      if (changed.changes === 1) this.db.query("DELETE FROM worktree_locks WHERE owner_id = ?").run(attemptId);
      return { row, won: changed.changes === 1 };
    }).immediate();

    const { row } = claim;
    if (!claim.won) {
      if (row.engine === "gemini-app") {
        this.ensureCommittedReplyPublished(row);
        this.retireGeminiLane(attemptId);
      } else {
        this.db.query("DELETE FROM worktree_locks WHERE owner_id = ?").run(attemptId);
      }
      return row;
    }

    const alive = () => isPidAlive(row.pid) || (row.engine !== "gemini-app" && isPidAlive(row.engine_pid));
    const signal = (sig: NodeJS.Signals) => {
      if (row.engine === "gemini-app") {
        if (row.pid && row.pid > 1 && row.pid !== process.pid) {
          try {
            process.kill(row.pid, sig);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
        return;
      }
      killProcessOrGroup(row.engine_pid, sig);
      killProcessOrGroup(row.pid, sig);
    };
    signal("SIGTERM");
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && alive()) await Bun.sleep(50);
    if (alive()) signal("SIGKILL");

    if (row.engine === "gemini-app") {
      const killedBy = Date.now() + 1500;
      while (Date.now() < killedBy && alive()) await Bun.sleep(50);
      this.retireGeminiLane(attemptId);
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
    repoRoot?: string;
    worktree: string;
    command: string;
    startTreeHash: string;
    treeHash: string;
    candidateHash?: string | null;
    candidateSnapshot?: string | null;
    logPath: string;
    startedAtMs: number;
  }): void {
    this.db
      .query(
        `INSERT INTO gates (
          gate_id, task_id, project_slug, repo_root, worktree, command, start_tree_hash, tree_hash,
          candidate_hash, candidate_snapshot,
          log_path, status, exit_code, fresh_reports, stale_reports,
          error_message, started_at_ms, finished_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, 0, 0, NULL, ?, NULL)`,
      )
      .run(
        opts.gateId,
        opts.taskId,
        opts.projectSlug,
        opts.repoRoot ?? null,
        opts.worktree,
        opts.command,
        opts.startTreeHash,
        opts.treeHash,
        opts.candidateHash ?? null,
        opts.candidateSnapshot ?? null,
        opts.logPath,
        opts.startedAtMs,
      );
  }

  finalizeGate(opts: {
    gateId: string;
    status: "passed" | "failed";
    exitCode: number;
    treeHash: string;
    candidateHash?: string | null;
    candidateSnapshot?: string | null;
    freshReports: number;
    staleReports: number;
    testsTotal?: number | null;
    testsPassed?: number | null;
    testsFailed?: number | null;
    testsSkipped?: number | null;
    errorMessage: string | null;
  }): GateRecord {
    this.db
      .query(
        `UPDATE gates
         SET status = ?, exit_code = ?, tree_hash = ?,
             candidate_hash = COALESCE(?, candidate_hash),
             candidate_snapshot = COALESCE(?, candidate_snapshot),
             fresh_reports = ?, stale_reports = ?,
             tests_total = ?, tests_passed = ?, tests_failed = ?, tests_skipped = ?,
             error_message = ?, finished_at_ms = ?
         WHERE gate_id = ?`,
      )
      .run(
        opts.status,
        opts.exitCode,
        opts.treeHash,
        opts.candidateHash ?? null,
        opts.candidateSnapshot ?? null,
        opts.freshReports,
        opts.staleReports,
        opts.testsTotal ?? null,
        opts.testsPassed ?? null,
        opts.testsFailed ?? null,
        opts.testsSkipped ?? null,
        opts.errorMessage,
        Date.now(),
        opts.gateId,
      );
    return this.db.query("SELECT * FROM gates WHERE gate_id = ?").get(opts.gateId) as GateRecord;
  }
}
