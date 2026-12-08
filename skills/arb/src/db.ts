import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  classifyModelFamily,
  ensureArbDirs,
  getArbHome,
  loadConfig,
  parseAgyModelAndEffort,
  type EngineName,
  type ModelFamily,
  type PermissionMode,
} from "./config.ts";
import { canonicalBriefPath, contractAppendix, hashFileSha256, isAcceptanceReview, parseReviewVerdict, type ReviewVerdict } from "./brief.ts";
import { attemptProcesses, birthStamp, type ProcessIdentity } from "./process-tree.ts";
import { computeProjectSlug, computeTreeHash, containsPath, overlappingTrees, resolveWorktree, reviewBase } from "./tree.ts";
import type { EngineRunResult } from "./engines/types.ts";
import { gzipSync, gunzipSync } from "node:zlib";
import { captureTree, type CandidateTree } from "./tree.ts";
import { candidateDirectories, declaredDigest, digestInputs, evidenceFingerprint, fileChanges, gateViewHash, ignoredInputs, revisionFiles, type FileMap, type FileDelta } from "./inputs.ts";
import { contributingFamilies, type WriterHistory } from "./provenance.ts";

export type AttemptStatus = "running" | "completed" | "failed" | "unknown" | "cancelled";

export interface AttemptEvidence {
  path: string;
  start_fingerprint: string | null;
  end_fingerprint: string | null;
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
  brief_sha256: string | null;
  base_rev: string | null;
  model_evidence: string | null;
  result_path: string;
  reply_path: string;
  pid: number | null;
  launch_pid: number | null;
  engine_pid: number | null;
  engine_stamp: string | null;
  cancel_requested: number;
  live_read: number;
  run_dir: string | null;
  review_round: string | null;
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

export interface ReviewLegRecord {
  review_round: string;
  project_slug: string;
  task_id: string;
  role: string;
  brief_path: string;
  brief_sha256: string;
  write_attempt_id: string | null;
  family: ModelFamily | null;
  min_effort: string | null;
  candidate_tree_hash: string | null;
  created_at: string;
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
  required_reviews: number;
  review_round: string | null;
  created_at: string;
  updated_at: string;
}

export interface GateRecord {
  gate_id: string;
  task_id: string;
  project_slug: string;
  worktree: string;
  command: string;
  policy: string | null;
  is_required: number;
  replace_required: number;
  tree_hash: string;
  start_tree_hash: string | null;
  write_attempt_id: string | null;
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
  if (!pid || !Number.isSafeInteger(pid) || pid === -1) return false;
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

// Detached _worker and its engine inherit one POSIX process group. A vanished
// worker PID alone says nothing about whether the engine can still write.
function groupAlive(row: AttemptRecord): boolean {
  return !!row.pid && row.pid > 1 && isPidAlive(-row.pid);
}

function processStamp(pid: number): string | null {
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "pgid=,lstart="], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

interface AttemptCompletion {
  attemptId: string;
  exitCode: number;
  replyText: string;
  observedModel?: string | null;
  engineSessionId?: string | null;
  errorMessage?: string | null;
  endTreeHash: string;
  modelEvidence?: EngineRunResult["modelEvidence"];
  changes?: FileDelta[];
  ignoredHash?: string;
}

export function verifyModelMatch(
  engine: EngineName,
  requestedModel: string,
  requestedEffort: string,
  observedModel: string | null | undefined,
): { ok: boolean; reason?: string } {
  if (!observedModel || !observedModel.trim()) {
    return { ok: false, reason: "engine supplied no model identity for this attempt" };
  }
  const obs = observedModel.trim();
  if (requestedModel.includes("/") && obs.includes("/") && requestedModel.split("/")[0] !== obs.split("/")[0]) {
    return { ok: false, reason: `observed provider differs from requested provider for ${obs}` };
  }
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

  const revision = obsBare.slice(reqBare.length);
  if (obsBare === reqBare || (obsBare.startsWith(reqBare) && /^-\d{4}-?\d{2}-?\d{2}$/.test(revision))) {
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

// Schema 6 stored only the last Codex model and no agy evidence. Those
// historical rows remain readable but cannot establish a new approval.
function hasTurnIdentity(row: AttemptRecord): boolean {
  if (row.engine !== "agy" && row.engine !== "codex") return true;
  if (!row.model_evidence || row.error_message?.startsWith("MODEL_MISMATCH:")) return false;
  let evidence: EngineRunResult["modelEvidence"];
  try { evidence = JSON.parse(row.model_evidence); }
  catch { return false; }
  if (!Array.isArray(evidence?.reportedModels) || !evidence.reportedModels.length) return false;
  // Old successful receipts predate the explicit terminal marker. A failed
  // receipt can identify surviving edits only if its engine finished the turn.
  if ((evidence.turnCompleted ?? (row.status === "completed")) !== true) return false;
  const matches = (model: unknown) => typeof model === "string" &&
    verifyModelMatch(row.engine, row.requested_model, row.requested_effort, model).ok;
  const labels = evidence.resolutionLabels;
  return evidence.reportedModels.every(matches) && (row.engine !== "agy" || labels === undefined ||
    (Array.isArray(labels) && labels.every(matches)));
}

// A required policy solidifies only after passing. A passing --replace-required
// gate supersedes earlier required policies while allowing later --required stages.
const requiredGateCutoff = `COALESCE((
  SELECT MAX(r.rowid) FROM gates r
  WHERE r.project_slug=?1 AND r.task_id=?2 AND r.replace_required=1 AND r.status='passed'
), 0)`;
const requiredGatePolicies = `SELECT DISTINCT g.policy FROM gates g
  WHERE g.project_slug=?1 AND g.task_id=?2 AND g.is_required=1 AND g.status='passed'
    AND g.policy IS NOT NULL AND g.rowid >= ${requiredGateCutoff}`;

function effortMeets(actual: string, minimum: string | null): boolean {
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const floor = minimum ? levels.indexOf(minimum) : -1;
  return floor >= 0 && levels.indexOf(actual) >= floor;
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
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
      const deadline = Date.now() + 5000;
      for (let delay = 10; ; delay = Math.min(200, delay * 2)) {
        try {
          const mode = this.db.query("PRAGMA journal_mode=WAL").get() as { journal_mode: string };
          if (mode.journal_mode !== "wal") throw new Error("SQLite WAL is unavailable");
          break;
        } catch (err) {
          if (!["SQLITE_BUSY", "SQLITE_LOCKED"].includes((err as {code:string}).code) || Date.now() >= deadline) throw err;
          Bun.sleepSync(delay);
        }
      }
      this.db.transaction(() => this.initSchema()).immediate();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  rawReplyBackupPath(attemptId: string): string {
    return path.join(this.logsDir, `${attemptId}.raw-reply.md`);
  }

  frozenBrief(row: AttemptRecord): string {
    const stored = this.db.query("SELECT content FROM attempt_inputs WHERE attempt_id=?").get(row.attempt_id) as {content: Uint8Array} | null;
    if (!stored || !row.brief_sha256 || crypto.createHash("sha256").update(stored.content).digest("hex") !== row.brief_sha256) {
      throw new ArbGuardError("MISSING_BRIEF_EVIDENCE", "dispatch a new writer to capture the original requirements");
    }
    const dir = path.join(this.logsDir, "inputs", row.attempt_id);
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const file = path.join(dir, "brief.md");
    if (!fs.existsSync(file)) {
      const staging = path.join(dir, crypto.randomUUID() + ".tmp");
      try {
        fs.writeFileSync(staging, stored.content, {flag: "wx", mode: 0o400});
        fs.renameSync(staging, file);
      } finally { fs.rmSync(staging, {force: true}); }
    }
    if (hashFileSha256(file) !== row.brief_sha256) throw new ArbGuardError("BRIEF_MISMATCH", file);
    return file;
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

      CREATE TABLE IF NOT EXISTS attempt_members (
        attempt_id TEXT NOT NULL, pid INTEGER NOT NULL, born TEXT NOT NULL,
        PRIMARY KEY (attempt_id, pid, born)
      );

      CREATE TABLE IF NOT EXISTS attempt_inputs (attempt_id TEXT PRIMARY KEY, content BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS review_resolutions (attempt_id TEXT PRIMARY KEY, note TEXT NOT NULL, resolved_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS gate_processes (gate_id TEXT PRIMARY KEY, owner_born TEXT, command_pid INTEGER, command_born TEXT);
      CREATE TABLE IF NOT EXISTS rejection_decisions (
        project_slug TEXT NOT NULL, decision_id TEXT NOT NULL, hit_id INTEGER NOT NULL, PRIMARY KEY(project_slug,decision_id)
      );

      CREATE TABLE IF NOT EXISTS worktree_locks (
        worktree TEXT NOT NULL,
        lock_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        acquired_at TEXT NOT NULL,
        PRIMARY KEY (worktree, lock_kind)
      );

      CREATE TABLE IF NOT EXISTS review_legs (
        review_round TEXT NOT NULL,
        project_slug TEXT NOT NULL,
        task_id TEXT NOT NULL,
        role TEXT NOT NULL,
        brief_path TEXT NOT NULL,
        brief_sha256 TEXT NOT NULL,
        write_attempt_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (review_round, role)
      );
    `);
    const version = this.db.query("PRAGMA user_version").get() as { user_version: number };
    if (version.user_version === 0) {
      this.db.exec(`
        ALTER TABLE tasks ADD COLUMN required_reviews INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE tasks ADD COLUMN review_round TEXT;
        ALTER TABLE attempts ADD COLUMN review_round TEXT;
        ALTER TABLE attempts ADD COLUMN run_dir TEXT;
        ALTER TABLE attempts ADD COLUMN launch_pid INTEGER;
        ALTER TABLE attempts ADD COLUMN engine_pid INTEGER;
        ALTER TABLE attempts ADD COLUMN engine_stamp TEXT;
        ALTER TABLE attempts ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE gates ADD COLUMN start_tree_hash TEXT;
        ALTER TABLE gates ADD COLUMN write_attempt_id TEXT;
        UPDATE attempts SET run_dir=worktree;
      `);
      this.migrateWorktreePaths();
      this.db.exec(`UPDATE tasks SET required_reviews=3, important=1 WHERE EXISTS (
        SELECT 1 FROM attempts a WHERE a.project_slug=tasks.project_slug AND a.task_id=tasks.task_id
        AND a.role='cross_review_alt' AND (a.brief_path GLOB '*-third-review.md' OR a.brief_path GLOB '*-third-review-r[0-9]*.md')
      )`);
      this.db.exec("PRAGMA user_version = 1");
    }
    if (version.user_version < 2) {
      this.db.exec("ALTER TABLE attempts ADD COLUMN live_read INTEGER NOT NULL DEFAULT 0; PRAGMA user_version=2;");
    }
    if (version.user_version < 3) {
      this.db.exec("ALTER TABLE attempts ADD COLUMN brief_sha256 TEXT; PRAGMA user_version=3;");
    }
    if (version.user_version < 4) {
      this.db.exec(`
        ALTER TABLE attempts ADD COLUMN base_rev TEXT;
        ALTER TABLE attempts ADD COLUMN model_evidence TEXT;
        ALTER TABLE review_legs ADD COLUMN family TEXT;
        ALTER TABLE review_legs ADD COLUMN min_effort TEXT;
        ALTER TABLE gates ADD COLUMN policy TEXT;
        ALTER TABLE gates ADD COLUMN is_required INTEGER NOT NULL DEFAULT 0;
        PRAGMA user_version=4;
      `);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS writer_snapshots (
        attempt_id TEXT PRIMARY KEY, initial_files BLOB, changes TEXT, start_inputs TEXT, end_inputs TEXT
      );
      CREATE TABLE IF NOT EXISTS gate_inputs (
        gate_id TEXT PRIMARY KEY, outputs TEXT NOT NULL, reads TEXT NOT NULL,
        dependencies TEXT NOT NULL, input_hash TEXT NOT NULL, end_inputs TEXT
      );
    `);
    if (version.user_version < 5) this.db.exec("PRAGMA user_version=5");
    if (version.user_version < 6) this.db.exec(`
      ALTER TABLE gate_inputs ADD COLUMN visible_hash TEXT;
      ALTER TABLE gate_inputs ADD COLUMN guard_hash TEXT;
      ALTER TABLE gate_inputs ADD COLUMN hidden_outputs TEXT NOT NULL DEFAULT '[]';
      CREATE TABLE task_contracts (
        revision INTEGER PRIMARY KEY, project_slug TEXT NOT NULL, task_id TEXT NOT NULL,
        brief_path TEXT NOT NULL, content BLOB NOT NULL, sha256 TEXT NOT NULL, base_rev TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
      ALTER TABLE review_legs ADD COLUMN candidate_tree_hash TEXT;
      PRAGMA user_version=6;
    `);
    if (version.user_version < 7) this.db.exec(`
      CREATE TABLE IF NOT EXISTS review_contracts (review_round TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
      PRAGMA user_version=7;
    `);
    if (version.user_version < 8) this.db.exec(`
      CREATE TABLE IF NOT EXISTS attempt_evidence (
        attempt_id TEXT NOT NULL, path TEXT NOT NULL, start_fingerprint TEXT, end_fingerprint TEXT,
        PRIMARY KEY (attempt_id, path)
      );
      CREATE INDEX IF NOT EXISTS idx_attempts_brief ON attempts(brief_path);
      PRAGMA user_version=8;
    `);
    if (version.user_version < 9) {
      const gateCols = new Set(
        (this.db.query("PRAGMA table_info(gates)").all() as { name: string }[]).map((c) => c.name),
      );
      if (!gateCols.has("replace_required")) {
        this.db.exec("ALTER TABLE gates ADD COLUMN replace_required INTEGER NOT NULL DEFAULT 0;");
      }
      this.db.exec("PRAGMA user_version=9;");
    }
  }

  rootWriter(project: string, task: string): AttemptRecord | null {
    return this.db.query(`SELECT a.* FROM attempts a JOIN attempt_inputs i USING(attempt_id)
      LEFT JOIN writer_snapshots s USING(attempt_id)
      WHERE a.project_slug=? AND a.task_id=? AND a.permission_mode='workspace-write'
        AND (a.status='completed' OR (a.engine_pid IS NOT NULL AND (s.changes IS NULL OR s.changes!='[]')))
      ORDER BY a.rowid LIMIT 1`).get(project, task) as AttemptRecord | null;
  }

  currentContract(project: string, task: string) {
    const row = this.db.query(`SELECT brief_path, content, sha256, base_rev FROM task_contracts
      WHERE project_slug=? AND task_id=? ORDER BY revision DESC LIMIT 1`).get(project,task) as
      {brief_path:string;content:Uint8Array;sha256:string;base_rev:string}|null;
    if (!row) return null;
    if (crypto.createHash("sha256").update(row.content).digest("hex") !== row.sha256) {
      throw new ArbGuardError("BRIEF_MISMATCH", "the stored replacement contract failed its hash check");
    }
    return {path:row.brief_path,text:Buffer.from(row.content).toString("utf8"),sha256:row.sha256,base:row.base_rev};
  }

  private provenanceFiles(tree: CandidateTree, ignored: FileMap, worktree: string): FileMap {
    const files = Object.assign(Object.create(null), tree.files);
    for (const [file, id] of Object.entries(ignored)) files["\0" + path.relative(worktree, file)] = id;
    return files;
  }

  startWriter(row: AttemptRecord, tree: CandidateTree, ignored: FileMap): void {
    const initial = gzipSync(JSON.stringify(this.provenanceFiles(tree, ignored, row.worktree)), {level:1});
    this.db.query("INSERT INTO writer_snapshots(attempt_id,initial_files,start_inputs) VALUES(?,?,?)")
      .run(row.attempt_id, initial, digestInputs(ignored));
  }

  writerEvidence(row: AttemptRecord, tree: CandidateTree, ignored: FileMap) {
    const result = this.db.query("SELECT initial_files FROM writer_snapshots WHERE attempt_id=?").get(row.attempt_id) as {initial_files:Uint8Array|null}|null;
    if (!result?.initial_files) return {};
    const before = Object.assign(Object.create(null), JSON.parse(gunzipSync(result.initial_files).toString()));
    return {changes:fileChanges(before, this.provenanceFiles(tree, ignored, row.worktree)), ignoredHash:digestInputs(ignored)};
  }

  assertCandidate(writer: AttemptRecord, tree: CandidateTree, ignored: FileMap, activeGate = false, retryPolicy?: string): void {
    if (writer.end_tree_hash !== tree.hash) throw new ArbGuardError("TREE_HASH_DRIFT", "worktree changed since implementation");
    const baseline = this.db.query("SELECT end_inputs FROM writer_snapshots WHERE attempt_id=?")
      .get(writer.attempt_id) as {end_inputs:string|null}|null;
    if (!baseline?.end_inputs) throw new ArbGuardError("MISSING_INPUT_EVIDENCE", "dispatch a new writer to capture build inputs");
    const previous = this.db.query(`SELECT i.end_inputs FROM gates g JOIN gate_inputs i USING(gate_id)
      WHERE g.write_attempt_id=? AND i.end_inputs IS NOT NULL ORDER BY g.rowid DESC LIMIT 1`).get(writer.attempt_id) as {end_inputs:string}|null;
    if (digestInputs(ignored) === (previous?.end_inputs ?? baseline.end_inputs)) return;
    if (retryPolicy) {
      // Only reconcile can mark an interrupted command after all its processes
      // have drained. A newly supplied output scope cannot authorize existing drift.
      const last = this.db.query(`SELECT g.policy,g.start_tree_hash,g.error_message,i.outputs,i.input_hash,i.guard_hash,i.reads,i.dependencies
        FROM gates g JOIN gate_inputs i USING(gate_id) WHERE g.write_attempt_id=?
        ORDER BY g.rowid DESC LIMIT 1`).get(writer.attempt_id) as
        {policy:string;start_tree_hash:string;error_message:string;outputs:string;input_hash:string;guard_hash:string|null;reads:string;dependencies:string}|null;
      if (last?.policy === retryPolicy && last.start_tree_hash === tree.hash &&
          last.error_message === "gate owner exited without completion") {
        const outputs = JSON.parse(last.outputs) as string[];
        const guardMatches = last.guard_hash
          ? gateViewHash(ignored, candidateDirectories(writer.worktree), outputs, []) === last.guard_hash
          : digestInputs(ignored, outputs) === last.input_hash;
        if (guardMatches && declaredDigest(JSON.parse(last.reads), last.guard_hash === null) === last.dependencies) return;
      }
    }
    if (activeGate) {
      const live = this.db.query(`SELECT i.* FROM gates g JOIN gate_inputs i USING(gate_id)
        WHERE g.write_attempt_id=? AND g.status='running' ORDER BY g.rowid DESC LIMIT 1`).get(writer.attempt_id) as {outputs:string;input_hash:string}|null;
      if (live && live.input_hash === digestInputs(ignored, JSON.parse(live.outputs))) return;
    }
    throw new ArbGuardError("INPUT_DRIFT", "ignored build inputs differ from the verified candidate");
  }

  checkReviewCandidate(attempt: AttemptRecord, tree: CandidateTree, inputs: FileMap): void {
    const task = this.getTask(attempt.project_slug, attempt.task_id);
    if (!task || task.review_round !== attempt.review_round || ["stopped","rejected"].includes(task.status)) {
      throw new ArbGuardError("REVIEW_SUPERSEDED", "task or review round changed");
    }
    if (task.latest_write_attempt_id) this.assertCandidate(this.getAttempt(task.latest_write_attempt_id)!, tree, inputs, true);
  }

  private migrateWorktreePaths(): void {
    const tasks = this.db.query("SELECT * FROM tasks").all() as TaskRecord[];
    for (const task of tasks) {
      if (!fs.existsSync(task.worktree)) continue;
      const root = resolveWorktree(task.worktree);
      if (root === task.worktree) continue;
      const slug = computeProjectSlug(root);
      const args = [slug, root, task.project_slug, task.task_id];
      // Preserve rejection history when two package-local task names collide.
      this.db.query(`INSERT INTO tasks
        (project_slug, worktree, task_id, status, latest_write_attempt_id, latest_impl_family,
         latest_tree_hash, important, created_at, updated_at)
        SELECT ?, ?, task_id, status, latest_write_attempt_id, latest_impl_family,
         latest_tree_hash, important, created_at, updated_at FROM tasks WHERE project_slug=? AND task_id=?
        ON CONFLICT(project_slug, task_id) DO UPDATE SET
          important=MAX(tasks.important, excluded.important),
          status=CASE WHEN 'stopped' IN (tasks.status, excluded.status) THEN 'stopped'
                      WHEN 'rejected' IN (tasks.status, excluded.status) THEN 'rejected' ELSE 'open' END,
          latest_write_attempt_id=NULL, latest_tree_hash=NULL`).run(...args);
      for (const table of ["attempts", "gates"]) {
        this.db.query(`UPDATE ${table} SET project_slug=?, worktree=? WHERE project_slug=? AND task_id=?`).run(...args);
      }
      this.db.query("UPDATE defect_hits SET project_slug=? WHERE project_slug=? AND task_id=?")
        .run(slug, task.project_slug, task.task_id);
      this.db.query("UPDATE review_legs SET project_slug=? WHERE project_slug=? AND task_id=?")
        .run(slug, task.project_slug, task.task_id);
      this.db.query("DELETE FROM tasks WHERE project_slug=? AND task_id=?").run(task.project_slug, task.task_id);
    }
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
      if ((row.pid && !isPidAlive(row.pid)) || (!row.pid && !isPidAlive(row.launch_pid))) {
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

  evidenceFor(attemptId: string): AttemptEvidence[] {
    return this.db.query(`SELECT path, start_fingerprint, end_fingerprint FROM attempt_evidence
      WHERE attempt_id=? ORDER BY path`).all(attemptId) as AttemptEvidence[];
  }

  private recordedDispatch(project: string, task: string, worktree: string, brief: string): AttemptRecord | null {
    const key = canonicalBriefPath(brief);
    const candidates = this.db.query(`SELECT attempt_id, brief_path, task_id, worktree FROM attempts WHERE
      (project_slug=? AND task_id=?) OR brief_path IN (?, ?) ORDER BY rowid DESC`).all(project, task, brief, key) as
      Pick<AttemptRecord, "attempt_id" | "brief_path" | "task_id" | "worktree">[];
    const matches = candidates.filter(row => canonicalBriefPath(row.brief_path) === key);
    const local = matches.filter(row => row.worktree === worktree && row.task_id === task);
    if (local.length > 1) {
      throw new ArbGuardError("AMBIGUOUS_DISPATCH", "use arb wait with the intended attempt ID: " +
        local.map(row => row.attempt_id).join(", "));
    }
    if (local.length) return this.getAttempt(local[0]!.attempt_id);
    const other = matches[0];
    if (other && other.worktree !== worktree) {
      throw new ArbGuardError("DISPATCH_WORKTREE_MISMATCH", `attempt ${other.attempt_id} belongs to ${other.worktree}; use its original -C directory`);
    }
    if (other) throw new ArbGuardError("DISPATCH_MISMATCH", `brief already used by task ${other.task_id}; use a fresh filename`);
    return null;
  }

  checkEvidence(attemptId: string, phase: "start" | "end"): void {
    for (const evidence of this.evidenceFor(attemptId)) {
      let fingerprint: string;
      try {
        fingerprint = evidenceFingerprint(evidence.path);
      } catch (error) {
        const code = phase === "start" ? "EVIDENCE_UNAVAILABLE" : "EVIDENCE_CHANGED";
        throw new ArbGuardError(code, `${evidence.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.db.query(`UPDATE attempt_evidence SET ${phase}_fingerprint=? WHERE attempt_id=? AND path=?`)
        .run(fingerprint, attemptId, evidence.path);
      if (phase === "end" && evidence.start_fingerprint !== fingerprint) {
        throw new ArbGuardError("EVIDENCE_CHANGED", evidence.path);
      }
    }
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
    runDir?: string;
    engine: EngineName;
    permissionMode: PermissionMode;
    liveRead?: boolean;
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

    const source = resumeTarget ?? forkTarget;
    if (source && (source.engine !== opts.engine || source.worktree !== opts.worktree)) {
      throw new ArbGuardError("SESSION_SCOPE_MISMATCH", "resume/fork requires the same engine and worktree");
    }
    if (resumeTarget?.engine === "claude" && (resumeTarget.run_dir ?? resumeTarget.worktree) !== (opts.runDir ?? opts.worktree)) {
      throw new ArbGuardError("SESSION_SCOPE_MISMATCH", "resume Claude from its original directory, or fork a new session here");
    }
    if (!opts.liveRead) this.assertNoWriter(opts.worktree);
    if (opts.permissionMode === "workspace-write") {
      this.assertNoGate(opts.worktree);
      const reader = this.activeWorktrees("read-only").some(w => overlappingTrees(w, opts.worktree));
      if (reader) throw new ArbGuardError("READER_ACTIVE", "wait for active read-only attempts");
    }
    return { resumeTarget, forkTarget };
  }

  private assertNoWriter(worktree: string): void {
    const active = this.activeWorktrees("workspace-write").find(w => overlappingTrees(w, worktree));
    if (active) throw new ArbGuardError("WRITE_LOCKED", `worktree has a reserved writer at ${active}`);
  }

  private activeWorktrees(mode: PermissionMode): string[] {
    return this.db.query(`SELECT DISTINCT worktree FROM attempts WHERE permission_mode=?
      AND live_read=0 AND status IN ('running','unknown')`).all(mode).map(row => (row as {worktree:string}).worktree);
  }

  createAttempt(opts: {
    attemptId?: string;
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
    briefSha256?: string;
    inputFiles?: string[];
    evidencePaths?: string[];
    resultPath: string;
    replyPath: string;
    startTreeHash?: string;
    liveRead?: boolean;
    runDir?: string;
    reviewRound?: string;
    important?: boolean;
  }): AttemptRecord {
    if (opts.liveRead && (opts.permissionMode !== "read-only" || !["explore", "audit"].includes(opts.role))) {
      throw new ArbGuardError("INVALID_LIVE_READ", "--live is available for read-only explore and audit only");
    }
    const evidencePaths = [...new Set(opts.evidencePaths ?? [])].sort();
    const writer = opts.permissionMode === "workspace-write";
    const reviewer = isAcceptanceReview(opts.role);
    if (evidencePaths.length && (writer || reviewer)) {
      throw new ArbGuardError("INVALID_EVIDENCE_SCOPE", "--evidence requires an advisory read-only task");
    }
    const attachments = (opts.inputFiles ?? []).map(file => {
      const name = fs.realpathSync(file);
      if (!fs.statSync(name).isFile()) throw new Error("expected a text input file: " + file);
      return Buffer.concat([Buffer.from("\n\n## Host-supplied input " + JSON.stringify(name) + "\n\n"), fs.readFileSync(name)]);
    });
    const tx = this.db.transaction(() => {
      const dispatch = fs.readFileSync(opts.briefPath);
      const contract = writer ? this.currentContract(opts.projectSlug, opts.taskId) : null;
      const parts = [dispatch, ...attachments];
      if (evidencePaths.length) {
        parts.push(Buffer.from("\n\n## Declared evidence for this analysis\n" + JSON.stringify(evidencePaths) + "\n"));
      }
      if (contract && crypto.createHash("sha256").update(dispatch).digest("hex") !== contract.sha256) {
        parts.push(Buffer.from(contractAppendix(contract.text)));
      }
      const content = Buffer.concat(parts);
      const briefSha256 = crypto.createHash("sha256").update(content).digest("hex");
      if (opts.recover) {
        const previous = this.recordedDispatch(opts.projectSlug, opts.taskId, opts.worktree, opts.briefPath);
        if (previous) {
          const savedPaths = this.evidenceFor(previous.attempt_id).map(row => row.path).sort();
          if (previous.brief_sha256 !== briefSha256 || previous.role !== opts.role ||
              (previous.run_dir ?? previous.worktree) !== (opts.runDir ?? opts.worktree) ||
              previous.engine !== opts.engine || previous.requested_model !== opts.requestedModel ||
              previous.requested_effort !== opts.requestedEffort || previous.permission_mode !== opts.permissionMode ||
              previous.resume_from !== (opts.resumeFrom ?? null) || previous.fork_from !== (opts.forkFrom ?? null) ||
              Boolean(previous.live_read) !== Boolean(opts.liveRead) ||
              JSON.stringify(savedPaths) !== JSON.stringify(evidencePaths) ||
              (opts.important && !this.getTask(opts.projectSlug, opts.taskId)?.important)) {
            throw new ArbGuardError("DISPATCH_MISMATCH", `use arb wait ${previous.attempt_id} for the original request or give the new request a fresh brief path`);
          }
          this.refreshStaleRunningStates(opts.worktree);
          return this.getAttempt(previous.attempt_id)!;
        }
      }
      this.assertCanStartAttempt({
        runDir: opts.runDir,
        liveRead: opts.liveRead,
        engine: opts.engine,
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
      if (reviewer && (opts.resumeFrom || opts.forkFrom)) {
        throw new ArbGuardError("REVIEW_REQUIRES_FRESH_SESSION", "adjudication reviews start a new engine session");
      }
      if (opts.reviewRound && opts.reviewRound !== task.review_round) {
        throw new ArbGuardError("REVIEW_SUPERSEDED", "a new write or review round started during dispatch");
      }
      if (this.db.query(`SELECT 1 FROM attempts WHERE reply_path=?
        AND status IN ('running','unknown') LIMIT 1`).get(opts.replyPath)) {
        throw new ArbGuardError("BRIEF_IN_USE", "use a unique brief for each concurrent attempt");
      }
      let round: string | null = null;
      if (reviewer && attachments.length) throw new ArbGuardError("REVIEW_BRIEF_MISMATCH", "attach review inputs when generating the registered brief");
      if (reviewer) {
        round = opts.reviewRound ?? task.review_round;
        if (!round) {
          throw new ArbGuardError(
            "REVIEW_NOT_STARTED",
            "acceptance review roles must be started with 'arb review' (or retry a generated leg brief from an active review round)",
          );
        }
        const reg = this.db.query(`SELECT * FROM review_legs WHERE review_round=?
          AND project_slug=? AND task_id=? AND role=?`).get(round, opts.projectSlug, opts.taskId, opts.role) as ReviewLegRecord | null;
        if (!reg) {
          throw new ArbGuardError(
            "UNREGISTERED_REVIEW_LEG",
            `role ${opts.role} is not registered for review round ${round}; start a new round with 'arb review'`,
          );
        }
        if (!reg.candidate_tree_hash) throw new ArbGuardError("MISSING_REVIEW_PROVENANCE", "run arb review to capture the host's protected-file evidence");
        if (canonicalBriefPath(opts.briefPath) !== canonicalBriefPath(reg.brief_path) || briefSha256 !== reg.brief_sha256) {
          throw new ArbGuardError(
            "REVIEW_BRIEF_MISMATCH",
            `acceptance review ${opts.role} must use the unmodified brief generated by 'arb review' (${reg.brief_path})`,
          );
        }
        this.checkReviewerRoute(opts.role, opts.engine, opts.requestedModel, opts.requestedEffort);
        if (!reg.family || reg.family !== family || !effortMeets(opts.requestedEffort, reg.min_effort)) {
          throw new ArbGuardError("REVIEW_ROUTE_MISMATCH", "retry the registered family and minimum effort or start a new review round");
        }
      }
      this.db.query("INSERT INTO attempt_inputs VALUES (?,?)").run(attemptId, content);
      for (const file of evidencePaths) {
        this.db.query("INSERT INTO attempt_evidence (attempt_id, path) VALUES (?, ?)").run(attemptId, file);
      }
      if (writer || reviewer) {
        this.db.query(`UPDATE tasks SET review_round=?, status=CASE
          WHEN status='accepted' OR (status='rejected' AND ?) THEN 'open' ELSE status END
          WHERE project_slug=? AND task_id=?`).run(writer ? null : round, writer ? 1 : 0, opts.projectSlug, opts.taskId);
      }

      this.db
        .query(
          `INSERT INTO attempts (
            attempt_id, task_id, project_slug, worktree, role, engine,
            requested_model, requested_effort, observed_model, model_family,
            permission_mode, resume_from, fork_from, engine_session_id,
            brief_path, brief_sha256, result_path, reply_path, pid, status, verdict,
            start_tree_hash, end_tree_hash, exit_code, error_message,
            started_at, finished_at, heartbeat_at, review_round, run_dir, launch_pid, live_read
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, 'running', NULL, ?, NULL, NULL, NULL, ?, NULL, ?, ?, ?, ?, ?)`,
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
          briefSha256,
          opts.resultPath,
          opts.replyPath,
          opts.startTreeHash ?? null,
          now,
          now,
          round,
          opts.runDir ?? opts.worktree,
          process.pid,
          opts.liveRead ? 1 : 0,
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

    return tx.immediate();
  }

  bindAttemptPid(attemptId: string, pid: number): boolean {
    const changed = this.db.query(`UPDATE attempts SET pid=?, heartbeat_at=? WHERE attempt_id=?
      AND status='running' AND cancel_requested=0 AND (pid IS NULL OR pid=?)`)
      .run(pid, new Date().toISOString(), attemptId, pid);
    if (!changed.changes) return false;
    this.rememberProcess(attemptId, pid);
    this.db.query("UPDATE worktree_locks SET pid=? WHERE owner_id=?").run(pid, attemptId);
    return true;
  }

  private rememberProcess(attemptId: string, pid: number): void {
    const born = birthStamp(pid);
    if (born) this.db.query("INSERT OR IGNORE INTO attempt_members VALUES (?,?,?)").run(attemptId, pid, born);
  }

  private members(attemptId: string): ProcessIdentity[] {
    return this.db.query("SELECT pid, born FROM attempt_members WHERE attempt_id=?").all(attemptId) as ProcessIdentity[];
  }

  private hasLiveProcesses(row: AttemptRecord): boolean {
    return !!row.pid && (groupAlive(row) || attemptProcesses(row.pid, this.members(row.attempt_id)).length > 0);
  }

  registerWitness(attemptId: string, pid: number): void {
    const born = birthStamp(pid);
    if (!born) throw new ArbGuardError("WORKER_START_FAILED", "cannot identify the session witness");
    this.db.query("INSERT OR IGNORE INTO attempt_members VALUES (?,?,?)").run(attemptId, pid, born);
  }

  async waitForChildren(row: AttemptRecord, witness?: number): Promise<void> {
    // The worker remains the reservation owner until its engine's helpers drain.
    const worker = process.pid;
    while (true) {
      const members = attemptProcesses(worker, this.members(row.attempt_id)).filter(p => p.pid !== worker && p.pid !== witness);
      if (!members.length) return;
      for (const p of members) this.db.query("INSERT OR IGNORE INTO attempt_members VALUES (?,?,?)").run(row.attempt_id, p.pid, p.born);
      await Bun.sleep(200);
    }
  }

  bindEnginePid(attemptId: string, pid: number): void {
    this.rememberProcess(attemptId, pid);
    this.db.query("UPDATE attempts SET engine_pid=?, engine_stamp=? WHERE attempt_id=?")
      .run(pid, processStamp(pid), attemptId);
  }

  async cancel(attemptId: string): Promise<AttemptRecord> {
    const row = this.db.transaction(() => {
      const target = this.getAttempt(attemptId);
      if (!target) throw new ArbGuardError("UNKNOWN_ATTEMPT", attemptId);
      if (target.status === "running" || target.status === "unknown") {
        this.db.query("UPDATE attempts SET cancel_requested=1, status='unknown' WHERE attempt_id=?").run(attemptId);
      }
      return this.getAttempt(attemptId)!;
    }).immediate();
    if (row.status !== "unknown" || !row.cancel_requested) return row;

    if (row.pid) {
      // Pre-upgrade attempts may only have an engine stamp or a live worker argv.
      if (!this.members(attemptId).length) {
        const cmd = spawnSync("/bin/ps", ["-ww", "-p", String(row.pid), "-o", "command="], { encoding: "utf8" });
        if (cmd.status === 0 && cmd.stdout.trim().endsWith(` _worker ${attemptId}`)) {
          this.rememberProcess(attemptId, row.pid);
        }
        if (row.engine_pid && row.engine_stamp && processStamp(row.engine_pid) === row.engine_stamp) {
          this.rememberProcess(attemptId, row.engine_pid);
        }
      }

      const deadline = Date.now() + 6000;
      while (true) {
        const saved = this.members(attemptId);
        const live = attemptProcesses(row.pid, saved);
        if (!live.length) break;
        if (Date.now() >= deadline) throw new ArbGuardError("CANCEL_PENDING", "attempt processes remain; lock retained");
        const known = new Map(saved.map(p => [p.pid, p.born]));
        if (!live.some(p => known.get(p.pid) === p.born) ||
            live.some(p => p.pid === row.pid && known.get(p.pid) !== p.born)) {
          throw new ArbGuardError("GROUP_IDENTITY_UNKNOWN", "could not verify process ownership; lock retained");
        }
        const allFrozen = live.every(p => p.state.includes("T") && known.get(p.pid) === p.born);
        // Cancel is already fenced in SQLite. Terminate the verified ledger
        // writer directly: SIGSTOP can suspend it holding a WAL lock after this
        // transaction commits. Freeze engine descendants for the ownership sweep.
        this.db.transaction(() => {
          for (const p of live) this.db.query("INSERT OR IGNORE INTO attempt_members VALUES (?,?,?)")
            .run(attemptId, p.pid, p.born);
          for (const p of live) {
            const terminate = allFrozen || p.pid === row.pid;
            if ((!terminate && p.state.includes("T")) || birthStamp(p.pid) !== p.born) continue;
            try { process.kill(p.pid, terminate ? "SIGKILL" : "SIGSTOP"); }
            catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
          }
        }).immediate();
        await Bun.sleep(35);
      }
    }
    if (!this.finishDeadAttempt(row, "cancelled") && this.getAttempt(attemptId)?.status === "unknown") {
      throw new ArbGuardError("CANCEL_PENDING", "another live process or startup race retained the lock");
    }
    return this.getAttempt(attemptId)!;
  }

  private finishDeadAttempt(row: AttemptRecord, status: "failed" | "cancelled"): boolean {
    // The active attempt still holds its worktree reservation during hashing.
    if (this.hasLiveProcesses(row)) return false;
    const tree = fs.existsSync(row.worktree) ? captureTree(row.worktree) : null;
    const endTreeHash = tree?.hash ?? null;
    const evidence = tree && row.permission_mode === "workspace-write" ? this.writerEvidence(row, tree, tree.git ? ignoredInputs(row.worktree,tree.submodules) : {}) : {};
    return this.db.transaction(() => {
      // Reread under the write transaction: a worker may have claimed a pending launch.
      const current = this.getAttempt(row.attempt_id);
      if (!current || !["running", "unknown"].includes(current.status) || groupAlive(current) || isPidAlive(current.pid)) return false;
      const changed = this.db.query(`UPDATE attempts SET status=?, exit_code=1, end_tree_hash=?, error_message=?,
        finished_at=? WHERE attempt_id=?`).run(status, endTreeHash,
          status === "cancelled" ? "cancelled by operator" : "worker exited without a completion record",
          new Date().toISOString(), row.attempt_id);
      if (changed.changes) this.db.query("DELETE FROM worktree_locks WHERE owner_id=?").run(row.attempt_id);
      if (changed.changes && evidence.changes) this.db.query("UPDATE writer_snapshots SET initial_files=NULL, changes=?,end_inputs=? WHERE attempt_id=?")
        .run(JSON.stringify(evidence.changes), evidence.ignoredHash!, row.attempt_id);
      return changed.changes === 1;
    }).immediate();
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

  finalizeAttempt(opts: AttemptCompletion): AttemptRecord {
    return this.db.transaction(() => this.finishAttempt(opts)).immediate();
  }

  private finishAttempt(opts: AttemptCompletion): AttemptRecord {
    const row = this.getAttempt(opts.attemptId);
    if (!row) {
      throw new Error(`attempt not found: ${opts.attemptId}`);
    }

    if (row.cancel_requested || (row.status !== "running" && row.status !== "unknown")) return row;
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
    if (opts.exitCode !== 0) {
      finalStatus = "failed";
      finalError = finalError || `engine exited with code ${opts.exitCode}`;
    } else if (!modelCheck.ok) {
      finalStatus = "failed";
      finalExitCode = finalExitCode || 4;
      finalError = `MODEL_MISMATCH: ${modelCheck.reason}`;
    } else if (!trimmedReply) {
      // Hard Guard 3b (Fault Probe 2): exit 0 with empty reply -> FALSE_COMPLETION
      finalStatus = "failed";
      finalExitCode = 3;
      finalError = "FALSE_COMPLETION: engine exited 0 but produced an empty final reply";
    } else if (row.permission_mode === "read-only" && row.start_tree_hash && row.start_tree_hash !== opts.endTreeHash) {
      finalStatus = "failed";
      finalExitCode = 5;
      finalError = `TREE_HASH_DRIFT: worktree changed during read-only attempt (${row.start_tree_hash} -> ${opts.endTreeHash})`;
    }

    if (finalStatus === "completed") {
      const unchecked = this.evidenceFor(row.attempt_id).find(input =>
        !input.start_fingerprint || input.start_fingerprint !== input.end_fingerprint);
      if (unchecked) {
        finalStatus = "failed";
        finalExitCode = 1;
        finalError = "EVIDENCE_UNVERIFIED: " + unchecked.path;
      }
    }

    if (finalStatus === "completed") {
      // Persist durable raw backup first, then atomic write to .reply.md
      const backupPath = this.rawReplyBackupPath(row.attempt_id);
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.writeFileSync(backupPath, `${trimmedReply}\n`, "utf8");
      const receipt = path.join(this.logsDir, `${row.attempt_id}.completion.json`);
      fs.writeFileSync(receipt + ".tmp", JSON.stringify({ ...opts, observedModel: effectiveObserved }), { mode: 0o600 });
      fs.renameSync(receipt + ".tmp", receipt);

      fs.mkdirSync(path.dirname(row.reply_path), { recursive: true });
      const tmpReply = `${row.reply_path}.tmp-${process.pid}`;
      fs.writeFileSync(tmpReply, `${trimmedReply}\n`, "utf8");
      fs.renameSync(tmpReply, row.reply_path);

      if (row.role.includes("review")) {
        verdict = parseReviewVerdict(trimmedReply, isAcceptanceReview(row.role));
        if (verdict === "INVALID_FORMAT" && isAcceptanceReview(row.role)) {
          finalStatus = "failed";
          finalExitCode = 6;
          finalError = "INVALID_VERDICT_FORMAT: expected one ARB-VERDICT line; full reply saved";
        }
      }
    }

    this.db
      .query(
        `UPDATE attempts
         SET observed_model = COALESCE(?, observed_model),
             engine_session_id = COALESCE(?, engine_session_id),
             model_evidence = ?,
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
        opts.modelEvidence ? JSON.stringify(opts.modelEvidence) : null,
        finalStatus,
        verdict,
        row.live_read ? null : opts.endTreeHash,
        finalExitCode,
        finalError,
        now,
        now,
        row.attempt_id,
      );

    if (row.permission_mode === "workspace-write") {
      if (opts.changes) this.db.query("UPDATE writer_snapshots SET initial_files=NULL, changes=?, end_inputs=? WHERE attempt_id=?")
        .run(JSON.stringify(opts.changes), opts.ignoredHash ?? null, row.attempt_id);
      this.db
        .query("DELETE FROM worktree_locks WHERE lock_kind='write' AND owner_id=?")
        .run(row.attempt_id);

      if (finalStatus === "completed") {
        this.db
          .query(
            `UPDATE tasks
             SET latest_write_attempt_id = ?,
                 latest_impl_family = ?,
                 latest_tree_hash = ?,
                 updated_at = ?
             WHERE project_slug = ? AND task_id = ? AND status NOT IN ('stopped','rejected')`,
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
    return this.getAttempt(row.attempt_id)!;
  }

  reconcile(opts?: { worktree?: string; abandonDead?: boolean }): {
    recovered: string[];
    abandoned: string[];
    stillUnknown: string[];
    stillRunning: string[];
  } {
    this.refreshStaleRunningStates(opts?.worktree);
    this.db.transaction(() => this.reconcileGateLocks(opts?.worktree)).immediate();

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
      if (isPidAlive(row.pid) || (!row.pid && isPidAlive(row.launch_pid) && !row.cancel_requested)) {
        stillRunning.push(row.attempt_id);
        continue;
      }
      if (this.hasLiveProcesses(row)) {
        stillUnknown.push(row.attempt_id);
        continue;
      }

      const receipt = path.join(this.logsDir, `${row.attempt_id}.completion.json`);
      if (!row.cancel_requested && fs.existsSync(receipt)) {
        const completion = JSON.parse(fs.readFileSync(receipt, "utf8")) as AttemptCompletion;
        if (completion.attemptId !== row.attempt_id) throw new ArbGuardError("INVALID_RECEIPT", row.attempt_id);
        const finalized = this.finalizeAttempt(completion);
        if (finalized.status === "completed") recovered.push(row.attempt_id);
        else stillUnknown.push(row.attempt_id);
      } else if (row.cancel_requested || opts?.abandonDead || row.permission_mode === "read-only") {
        if (this.finishDeadAttempt(row, row.cancel_requested ? "cancelled" : "failed")) abandoned.push(row.attempt_id);
        else stillRunning.push(row.attempt_id);
      } else {
        stillUnknown.push(row.attempt_id);
      }
    }

    return { recovered, abandoned, stillUnknown, stillRunning };
  }

  private reconcileGateLocks(worktree?: string): string | undefined {
    let active: string | undefined;
    const locks = this.db.query("SELECT worktree, owner_id, pid FROM worktree_locks WHERE lock_kind='gate'")
      .all() as { worktree: string; owner_id: string; pid: number }[];
    for (const lock of locks) {
      if (worktree && !overlappingTrees(lock.worktree, worktree)) continue;
      const owner = this.db.query("SELECT * FROM gate_processes WHERE gate_id=?").get(lock.owner_id) as
        {owner_born:string|null; command_pid:number|null; command_born:string|null} | null;
      const ownerAlive = isPidAlive(lock.pid);
      const actualBirth = ownerAlive ? birthStamp(lock.pid) : null;
      if ((ownerAlive && (!owner?.owner_born || !actualBirth || actualBirth === owner.owner_born)) ||
          (owner?.command_pid && this.gateMembersAlive(lock.owner_id, owner.command_pid))) {
        active = lock.owner_id;
        continue;
      }
      this.db.query(`UPDATE gates SET status='failed', exit_code=1, error_message='gate owner exited without completion',
        finished_at_ms=? WHERE gate_id=? AND status='running'`).run(Date.now(), lock.owner_id);
      this.releaseGateLock(lock.worktree, lock.owner_id);
    }
    return active;
  }

  private assertNoGate(worktree: string): void {
    const gate = this.reconcileGateLocks(worktree);
    if (gate) throw new ArbGuardError("GATE_LOCKED", `worktree already has a running host gate (${gate})`);
  }

  bindGateCommand(gateId: string, pid: number): void {
    const born = birthStamp(pid);
    if (!born) throw new ArbGuardError("GATE_START_FAILED", "cannot identify the gated command");
    this.db.transaction(() => {
      this.db.query("UPDATE gate_processes SET command_pid=?, command_born=? WHERE gate_id=?").run(pid, born, gateId);
      this.db.query("INSERT OR IGNORE INTO attempt_members VALUES (?,?,?)").run(gateId, pid, born);
    }).immediate();
  }

  gateMembersAlive(gateId: string, session: number): boolean {
    const members = this.members(gateId);
    const known = new Map(members.map(p => [p.pid, p.born]));
    const live = attemptProcesses(session, members);
    if (live.some(p => known.get(p.pid) === p.born) && !live.some(p => p.pid === session && known.get(session) !== p.born)) {
      for (const p of live) this.db.query("INSERT OR IGNORE INTO attempt_members VALUES (?,?,?)").run(gateId, p.pid, p.born);
    }
    return live.length > 0;
  }

  stopGateCommand(gateId: string, session: number): void {
    const known = this.members(gateId);
    const live = attemptProcesses(session,known);
    if (!live.length) return;
    if (!live.some(p => known.some(k => k.pid === p.pid && k.born === p.born)) ||
        live.some(p => p.pid === session && !known.some(k => k.pid === session && k.born === p.born))) {
      throw new ArbGuardError("GROUP_IDENTITY_UNKNOWN", "gate ownership is uncertain; reservation retained");
    }
    for (const p of live) {
      if (birthStamp(p.pid) !== p.born) continue;
      try { process.kill(p.pid,"SIGKILL"); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
    }
  }

  acquireGateLock(worktree: string, gateId: string): void {
    this.db.transaction(() => {
      this.assertNoWriter(worktree);
      this.assertNoGate(worktree);
      this.db.query(`INSERT INTO worktree_locks (worktree, lock_kind, owner_id, pid, acquired_at)
        VALUES (?, 'gate', ?, ?, ?)`).run(worktree, gateId, process.pid, new Date().toISOString());
      this.db.query("INSERT INTO gate_processes(gate_id,owner_born) VALUES (?,?)").run(gateId, birthStamp(process.pid));
    }).immediate();
  }

  releaseGateLock(worktree: string, gateId: string): void {
    this.db.query("DELETE FROM attempt_members WHERE attempt_id=?").run(gateId);
    this.db.query("DELETE FROM gate_processes WHERE gate_id=?").run(gateId);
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
    policy: string;
    required?: boolean;
    replaceRequired?: boolean;
    logPath: string;
    startedAtMs: number;
  }): void {
    const task = this.upsertTask(opts);
    if (task.status === "accepted") {
      this.db.query("UPDATE tasks SET status=\x27open\x27 WHERE project_slug=? AND task_id=?").run(opts.projectSlug, opts.taskId);
    }
    this.db
      .query(
        `INSERT INTO gates (
          gate_id, task_id, project_slug, worktree, command, tree_hash, log_path,
          status, exit_code, fresh_reports, stale_reports, error_message, started_at_ms, finished_at_ms, start_tree_hash, write_attempt_id, policy, is_required, replace_required
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', NULL, 0, 0, NULL, ?, NULL, ?, ?, ?, ?, ?)`,
      )
      .run(
        opts.gateId,
        opts.taskId,
        opts.projectSlug,
        opts.worktree,
        opts.command,
        "",
        opts.logPath,
        opts.startedAtMs,
        null,
        task.latest_write_attempt_id,
        opts.policy,
        opts.required || opts.replaceRequired ? 1 : 0,
        opts.replaceRequired ? 1 : 0,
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

  writerFamilies(projectSlug: string, taskId: string, tree?: CandidateTree, ignored?: FileMap): Set<ModelFamily> {
    const task = this.getTask(projectSlug, taskId);
    const latest = task?.latest_write_attempt_id ? this.getAttempt(task.latest_write_attempt_id) : null;
    if (!latest) return new Set();
    if (!hasTurnIdentity(latest)) {
      throw new ArbGuardError("MISSING_MODEL_EVIDENCE", `dispatch a fresh writer for ${latest.attempt_id} to verify the turn's model`);
    }
    const candidate = tree ?? captureTree(latest.worktree);
    const root = this.rootWriter(projectSlug, taskId);
    const revision = this.currentContract(projectSlug,taskId)?.base || root?.base_rev || latest.base_rev;
    const base = candidate.git && revision ? revisionFiles(latest.worktree, revision, new Set(candidate.submodules)) : Object.create(null);
    const rows = this.db.query(`SELECT a.*, s.changes, s.start_inputs, s.end_inputs FROM attempts a
      LEFT JOIN writer_snapshots s USING(attempt_id) WHERE a.permission_mode='workspace-write' AND
      (a.worktree=?1 OR substr(a.worktree,1,length(?1)+1)=?1||'/' OR substr(?1,1,length(a.worktree)+1)=a.worktree||'/')
      ORDER BY a.rowid`).all(latest.worktree) as (WriterHistory & AttemptRecord)[];
    for (const row of rows) {
      if (!hasTurnIdentity(row)) row.observed_model = null;
    }
    const inputs = ignored ?? (candidate.git ? ignoredInputs(latest.worktree,candidate.submodules) : {});
    const { families, unknown } = contributingFamilies(rows, latest, base, this.provenanceFiles(candidate, inputs, latest.worktree));
    if (unknown.size) {
      const detail = [...unknown].map(([id, entry]) => {
        const more = entry.count - entry.examples.length;
        return id + " " + entry.examples.join(", ") + (more ? ` (+${more} more)` : "");
      }).join("; ");
      throw new ArbGuardError("UNKNOWN_WRITER_FAMILY", "unidentified contributions remain: " + detail);
    }
    return families;
  }
  private checkReviewerRoute(role: string, engine: EngineName, model: string, effort: string): void {
    const configured = loadConfig(this.arbHome).roles[role];
    if (!configured || configured.engine !== engine || configured.model !== model ||
        (role === "cross_review" && configured.effort !== effort)) {
      throw new ArbGuardError("REVIEW_ROUTE_MISMATCH", `use the configured ${role} model and effort; start a fresh review after changing reviewer configuration`);
    }
  }

  beginReview(opts: {
    projectSlug: string;
    taskId: string;
    worktree: string;
    important?: boolean;
    writerId: string | null;
    treeHash: string;
    legs: { role: string; briefPath: string; briefSha256: string; route: {model: string; effort: string} }[];
  }): string {
    if (opts.legs.length !== 2 || !["cold_review", "cross_review"].every(role => opts.legs.some(leg => leg.role === role))) {
      throw new ArbGuardError("INVALID_REVIEW_ROUND", "register one cold reviewer and one cross reviewer");
    }
    return this.db.transaction(() => {
      this.assertNoWriter(opts.worktree);
      const task = this.upsertTask(opts);
      if (task.latest_write_attempt_id !== opts.writerId) {
        throw new ArbGuardError("REVIEW_SUPERSEDED", "implementation changed during dispatch");
      }
      if (opts.writerId && this.getAttempt(opts.writerId)?.end_tree_hash !== opts.treeHash) {
        throw new ArbGuardError("TREE_HASH_DRIFT", "the review snapshot differs from the writer's candidate");
      }
      const now = new Date().toISOString();
      const round = generateId("review");
      const contract = this.currentContract(opts.projectSlug, opts.taskId)?.sha256 ??
        this.rootWriter(opts.projectSlug, opts.taskId)?.brief_sha256 ?? "";
      this.db.query("INSERT INTO review_contracts VALUES (?,?)").run(round, contract);
      for (const leg of opts.legs) {
        this.db.query(`INSERT INTO review_legs
          (review_round, project_slug, task_id, role, brief_path, brief_sha256, write_attempt_id, created_at, family, min_effort, candidate_tree_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          round,
          opts.projectSlug,
          opts.taskId,
          leg.role,
          canonicalBriefPath(leg.briefPath),
          leg.briefSha256,
          opts.writerId,
          now,
          classifyModelFamily(leg.route.model),
          leg.route.effort,
          opts.treeHash,
        );
      }
      this.db.query(`UPDATE tasks SET review_round=?, required_reviews=2, important=MAX(important,?),
        status=CASE WHEN status='accepted' THEN 'open' ELSE status END WHERE project_slug=? AND task_id=?`)
        .run(round, opts.important ? 1 : 0, opts.projectSlug, opts.taskId);
      return round;
    }).immediate();
  }

  verifyAndAcceptTask(opts: { projectSlug: string; taskId: string; worktree: string; important?: boolean }) {
    const reservation = generateId("accept");
    this.acquireGateLock(opts.worktree, reservation);
    try {
      const tree = captureTree(opts.worktree, true);
      const inputs = tree.git ? ignoredInputs(opts.worktree,tree.submodules) : {};
      const task = this.getTask(opts.projectSlug, opts.taskId);
      if (task?.latest_write_attempt_id && !["rejected","stopped"].includes(task.status)) {
        this.assertCandidate(this.getAttempt(task.latest_write_attempt_id)!, tree, inputs);
        const dirs = candidateDirectories(opts.worktree);
        for (const gate of this.applicableGates(task)) {
          if (gate.status !== "passed") continue;
          const proof = this.db.query("SELECT * FROM gate_inputs WHERE gate_id=?").get(gate.gate_id) as
            {reads:string; outputs:string; hidden_outputs:string; dependencies:string; visible_hash:string|null; end_inputs:string|null}|null;
          // The receipt can exclude only paths hidden when this command ran.
          const hidden: string[] = JSON.parse(proof?.hidden_outputs ?? "[]");
          const reads: string[] = JSON.parse(proof?.reads ?? "[]");
          const policy = gate.policy ? JSON.parse(gate.policy) : [];
          const declaredReads = Array.isArray(policy[5]) ? policy[5] as string[] : [];
          if (!proof?.end_inputs || !proof.visible_hash ||
              declaredReads.some(dir => !reads.includes(path.resolve(policy[0], dir))) ||
              gateViewHash(inputs, dirs, hidden, [...JSON.parse(proof.outputs), ...reads]) !== proof.visible_hash ||
              declaredDigest(reads) !== proof.dependencies) {
            throw new ArbGuardError("MISSING_FRESH_GATE", `rerun gate ${gate.gate_id} with its registered arguments ${gate.command}`);
          }
        }
      }
      const writers = this.writerFamilies(opts.projectSlug,opts.taskId,tree,inputs);
      return this.db.transaction(() => this.acceptSnapshot(opts, tree.hash, writers)).immediate();
    } finally {
      this.releaseGateLock(opts.worktree, reservation);
    }
  }

  laterGateOutputs(task: TaskRecord, policy: string): string[] {
    if (!task.latest_write_attempt_id || process.platform !== "darwin") return [];
    // Registration order is stable across retries. Consumers can see producer
    // outputs. A producer cannot read a later stage's private files on a retry.
    const rows = this.db.query(`WITH cutoff(id) AS (
      SELECT COALESCE(
        (SELECT g.rowid FROM gates g WHERE g.project_slug=?1 AND g.task_id=?2 AND g.status='running' AND g.replace_required=1 ORDER BY g.rowid DESC LIMIT 1),
        (${requiredGateCutoff})
      )
    ), stages AS (
      SELECT policy,MIN(rowid) AS first_run FROM gates, cutoff
      WHERE project_slug=?1 AND task_id=?2 AND rowid>=cutoff.id GROUP BY policy
    ) SELECT DISTINCT g.policy=?3 AS own, i.outputs FROM gates g JOIN gate_inputs i USING(gate_id) JOIN stages s ON s.policy=g.policy, cutoff
      WHERE g.project_slug=?1 AND g.task_id=?2 AND g.write_attempt_id=?4 AND g.rowid>=cutoff.id
      AND s.first_run>=(SELECT first_run FROM stages WHERE policy=?3)`)
      .all(task.project_slug, task.task_id, policy, task.latest_write_attempt_id) as {own:number; outputs:string}[];
    const owned = rows.filter(row => row.own).flatMap(row => JSON.parse(row.outputs) as string[]);
    const later = rows.filter(row => !row.own).flatMap(row => JSON.parse(row.outputs) as string[]);
    // Reusing a shared build directory on a diagnostic gate never removes it
    // from its original producer. Both gates bind its bytes in their receipts.
    return [...new Set(later)].filter(dir => !owned.some(owner => containsPath(owner, dir)));
  }

  private applicableGates(task: TaskRecord): GateRecord[] {
    // Check identities persist across fix rounds. Receipts belong to one writer.
    return this.db.query(`SELECT * FROM gates WHERE rowid IN (
      SELECT MAX(rowid) FROM gates WHERE project_slug=?1 AND task_id=?2 AND write_attempt_id=?3 GROUP BY policy
        HAVING policy IN (${requiredGatePolicies})
      UNION SELECT MAX(rowid) FROM gates WHERE project_slug=?1 AND task_id=?2
    )`).all(task.project_slug, task.task_id, task.latest_write_attempt_id) as GateRecord[];
  }

  private acceptSnapshot(opts: { projectSlug: string; taskId: string; worktree: string; important?: boolean }, currentTree: string, writers: Set<ModelFamily>) {
    const task = this.getTask(opts.projectSlug, opts.taskId);
    if (!task) throw new ArbGuardError("UNKNOWN_TASK", `task not found: ${opts.taskId}`);
    if (task.status === "stopped" || task.status === "rejected") {
      throw new ArbGuardError("TASK_REJECTED", `task is ${task.status}`);
    }

    const key = [opts.projectSlug, opts.taskId];
    const writer = this.db.query(`SELECT * FROM attempts WHERE project_slug=? AND task_id=?
      AND permission_mode='workspace-write' ORDER BY rowid DESC LIMIT 1`).get(...key) as AttemptRecord | null;
    if (!writer || writer.status !== "completed" || writer.attempt_id !== task.latest_write_attempt_id ||
        !verifyModelMatch(writer.engine, writer.requested_model, writer.requested_effort, writer.observed_model).ok) {
      throw new ArbGuardError("MISSING_IMPLEMENTATION", "latest write must have completed with a verified model");
    }
    if (writer.end_tree_hash !== currentTree) throw new ArbGuardError("TREE_HASH_DRIFT", "worktree changed since implementation");
    if (!writer.brief_sha256) throw new ArbGuardError("MISSING_BRIEF_EVIDENCE", "a fresh write must capture the original brief");

    if (!task.review_round) {
      throw new ArbGuardError("MISSING_COLD_REVIEW", "run 'arb review' on the current implementation");
    }
    const registeredLegs = this.db.query(`SELECT * FROM review_legs WHERE review_round=?
      AND project_slug=? AND task_id=?`).all(task.review_round, ...key) as ReviewLegRecord[];
    if (registeredLegs.length === 0) {
      throw new ArbGuardError("MISSING_REVIEW_PROVENANCE", "current review round has no registered arb review briefs; run 'arb review' again");
    }
    const registeredByRole = new Map(registeredLegs.map((leg) => [leg.role, leg]));
    for (const reg of registeredLegs) {
      if (reg.candidate_tree_hash !== currentTree) throw new ArbGuardError("MISSING_REVIEW_PROVENANCE", "run arb review to capture the current host snapshot");
      if (reg.write_attempt_id !== writer.attempt_id) {
        throw new ArbGuardError("MISSING_REVIEW_PROVENANCE", "review round is not bound to the latest implementation; run 'arb review' again");
      }
    }

    const reviews = this.db.query(`SELECT * FROM attempts WHERE project_slug=? AND task_id=?
      AND review_round=? ORDER BY rowid DESC`).all(...key, task.review_round) as AttemptRecord[];
    const latest = new Map<string, AttemptRecord>();
    for (const review of reviews) if (!latest.has(review.role)) latest.set(review.role, review);
    const cold = latest.get("cold_review");
    if (!cold) throw new ArbGuardError("MISSING_COLD_REVIEW", "run a cold review of the current implementation");
    for (const reg of registeredLegs) {
      if (!latest.has(reg.role)) {
        throw new ArbGuardError("REVIEW_NOT_ACCEPTED", `registered review leg ${reg.role} has no completed attempt`);
      }
    }
    for (const leg of latest.values()) {
      const reg = registeredByRole.get(leg.role);
      if (!reg || canonicalBriefPath(leg.brief_path) !== canonicalBriefPath(reg.brief_path) || leg.brief_sha256 !== reg.brief_sha256) {
        throw new ArbGuardError("REVIEW_BRIEF_MISMATCH", `latest ${leg.role} ${leg.attempt_id} does not match the registered arb review brief`);
      }
      if (reg.family !== leg.model_family || reg.family !== classifyModelFamily(leg.observed_model ?? "") ||
          !hasTurnIdentity(leg) ||
          !effortMeets(leg.requested_effort, reg.min_effort) ||
          leg.live_read || leg.status !== "completed" || leg.permission_mode !== "read-only" || leg.verdict !== "ACCEPT" ||
          leg.start_tree_hash !== currentTree || leg.end_tree_hash !== currentTree ||
          !verifyModelMatch(leg.engine, leg.requested_model, leg.requested_effort, leg.observed_model).ok) {
        throw new ArbGuardError("REVIEW_NOT_ACCEPTED", `latest ${leg.role} ${leg.attempt_id} is ${leg.status}, verdict=${leg.verdict ?? "none"}`);
      }
    }
    const rulings = this.candidateDissent(writer);
    const unresolved = rulings.find(row => row.note === null);
    if (unresolved) throw new ArbGuardError("UNRESOLVED_REVIEW", `fix the candidate or record a host ruling for ${unresolved.attempt_id}`);
    const cross = latest.get("cross_review");
    if (!cross || latest.size !== 2 || registeredLegs.length !== 2) {
      throw new ArbGuardError("MISSING_CROSS_REVIEW", "run arb review to obtain the configured pair on this candidate");
    }
    const pair = [cold, cross];
    for (const leg of pair) this.checkReviewerRoute(leg.role, leg.engine, leg.requested_model, leg.requested_effort);
    const families = pair.map(leg => classifyModelFamily(leg.observed_model!));
    if (families.includes("other") || writers.has("other") || families[0] === families[1]) {
      throw new ArbGuardError("MISSING_CROSS_REVIEW", "two distinct identified reviewer families must approve the complete candidate");
    }

    const gate = this.db.query(`SELECT * FROM gates WHERE project_slug=? AND task_id=?
      ORDER BY rowid DESC LIMIT 1`).get(...key) as GateRecord | null;
    if (gate?.status !== "passed" || !gate.policy || gate.start_tree_hash !== currentTree || gate.tree_hash !== currentTree ||
        gate.write_attempt_id !== writer.attempt_id) {
      throw new ArbGuardError("MISSING_FRESH_GATE", "latest host gate must pass on this implementation and tree");
    }
    const pending = this.db.query(`SELECT r.policy, (
        SELECT g2.command FROM gates g2
        WHERE g2.project_slug=?1 AND g2.task_id=?2 AND g2.policy=r.policy
        ORDER BY g2.rowid DESC LIMIT 1
      ) AS command
      FROM (${requiredGatePolicies}) r
      WHERE NOT EXISTS (SELECT 1 FROM gates g WHERE g.rowid=(
        SELECT MAX(rowid) FROM gates WHERE project_slug=?1 AND task_id=?2 AND policy=r.policy AND write_attempt_id=?3)
        AND g.status='passed' AND g.tree_hash=?4 AND g.start_tree_hash=?4)
      ORDER BY (SELECT MIN(g3.rowid) FROM gates g3 WHERE g3.project_slug=?1 AND g3.task_id=?2 AND g3.policy=r.policy AND g3.rowid>=${requiredGateCutoff})
      LIMIT 1`)
      .get(...key, writer.attempt_id, currentTree) as { policy: string; command: string } | null;
    if (pending) {
      throw new ArbGuardError(
        "MISSING_FRESH_GATE",
        `a host-required check has not passed for this candidate: ${pending.command} (rerun it, or pass --replace-required on a passing replacement gate)`,
      );
    }
    const unsolidifiedRequired = !this.db.query(`SELECT 1 FROM (${requiredGatePolicies}) LIMIT 1`).get(...key) &&
      this.db.query(`SELECT 1 FROM gates g JOIN gate_inputs i USING(gate_id)
        WHERE g.project_slug=?1 AND g.task_id=?2 AND g.is_required=1 LIMIT 1`).get(...key);
    if (unsolidifiedRequired) {
      throw new ArbGuardError("MISSING_FRESH_GATE", "a host-required check has not passed for this candidate");
    }
    this.db.query("UPDATE tasks SET status='accepted', important=MAX(important,?), updated_at=? WHERE project_slug=? AND task_id=?")
      .run(opts.important ? 1 : 0, new Date().toISOString(), ...key);
    return { treeHash: currentTree, coldReviewId: cold.attempt_id, crossReviewId: cross.attempt_id, hostRulings: rulings,
      reviewIds: [...latest.values()].map(leg => leg.attempt_id), gateId: gate.gate_id };
  }

  private candidateDissent(writer: AttemptRecord) {
    const rootContract = this.rootWriter(writer.project_slug, writer.task_id)?.brief_sha256 ?? "";
    const contract = this.currentContract(writer.project_slug, writer.task_id)?.sha256 ?? rootContract;
    // A host gate may transform its declared outputs without changing the candidate.
    // Connect those verified input hashes, including through consecutive no-op writers.
    // A writer's independent change to an ignored input establishes a new candidate.
    return this.db.query(`WITH RECURSIVE writers AS (
        SELECT a.attempt_id, s.end_inputs FROM attempts a LEFT JOIN writer_snapshots s USING(attempt_id)
        WHERE a.project_slug=?1 AND a.task_id=?2 AND a.end_tree_hash=?3
          AND a.permission_mode='workspace-write' AND a.status='completed'
      ), gate_versions AS (
        SELECT w.end_inputs AS baseline, i.end_inputs AS produced FROM writers w
        JOIN gates g ON g.write_attempt_id=w.attempt_id JOIN gate_inputs i USING(gate_id)
        WHERE g.start_tree_hash=?3 AND g.tree_hash=?3 AND i.end_inputs IS NOT NULL
      ), edges(src,dst) AS (
        SELECT baseline,produced FROM gate_versions UNION SELECT produced,baseline FROM gate_versions
      ), equivalent(hash) AS (
        SELECT end_inputs FROM writers WHERE attempt_id=?4
        UNION SELECT e.dst FROM edges e JOIN equivalent v ON e.src=v.hash
      )
      SELECT a.attempt_id, d.note, d.resolved_at, a.requested_model, a.requested_effort
      FROM attempts a JOIN review_legs r ON r.review_round=a.review_round AND r.role=a.role
      JOIN writers w ON w.attempt_id=r.write_attempt_id
      LEFT JOIN review_resolutions d ON d.attempt_id=a.attempt_id
      LEFT JOIN review_contracts c ON c.review_round=r.review_round
      WHERE a.project_slug=?1 AND a.task_id=?2 AND a.end_tree_hash=?3 AND a.status='completed'
        AND a.verdict IN ('REJECT','ACCEPT-WITH-FIXES')
        AND (w.attempt_id=?4 OR w.end_inputs IS NULL OR w.end_inputs IN (SELECT hash FROM equivalent))
        AND COALESCE(c.sha256,(SELECT t.sha256 FROM task_contracts t
          WHERE t.project_slug=?1 AND t.task_id=?2 AND t.recorded_at<=r.created_at
          ORDER BY t.revision DESC LIMIT 1),?5)=?6
      ORDER BY d.resolved_at,a.rowid`).all(writer.project_slug, writer.task_id, writer.end_tree_hash,
        writer.attempt_id, rootContract, contract) as {
          attempt_id: string; note: string | null; resolved_at: string | null; requested_model: string; requested_effort: string;
        }[];
  }

  resolveReview(attemptId: string, note: string, taskId?: string, projectSlug?: string): void {
    if (!note.trim()) throw new ArbGuardError("MISSING_RULING", "supply the evidence and reason with --note");
    const row = this.getAttempt(attemptId);
    if (!row || !row.review_round || row.status !== "completed" ||
        !["REJECT", "ACCEPT-WITH-FIXES"].includes(row.verdict ?? "")) {
      throw new ArbGuardError("INVALID_RULING", "expected a completed dissenting review attempt");
    }
    if ((taskId && row.task_id !== taskId) || (projectSlug && row.project_slug !== projectSlug)) {
      throw new ArbGuardError("RULING_SCOPE_MISMATCH", "dissent belongs to another task or worktree");
    }
    this.db.transaction(() => {
      const prior = this.db.query("SELECT note FROM review_resolutions WHERE attempt_id=?").get(attemptId) as {note:string}|null;
      if (prior && prior.note !== note.trim()) throw new ArbGuardError("DECISION_CONFLICT", "this dissent already has a different host ruling");
      this.db.query("INSERT OR IGNORE INTO review_resolutions VALUES (?,?,?)").run(attemptId, note.trim(), new Date().toISOString());
    }).immediate();
  }

  recordRejection(opts: {
    projectSlug: string;
    taskId: string;
    worktree: string;
    subsystem: string;
    kind: string;
    note: string;
    decisionId?: string;
  }): { hitCount: number; stopRuleTriggered: boolean } {
    return this.db.transaction(() => {
    const writer = this.db.query(`SELECT attempt_id FROM attempts WHERE project_slug=? AND task_id=?
      AND permission_mode='workspace-write' ORDER BY rowid DESC LIMIT 1`).get(opts.projectSlug, opts.taskId) as {attempt_id:string} | null;
    const decision = opts.decisionId ? "id:" + opts.decisionId : "auto:" + crypto.createHash("sha256")
      .update(JSON.stringify([opts.taskId, writer?.attempt_id, opts.subsystem, opts.kind, opts.note])).digest("hex");
    const prior = this.db.query(`SELECT h.* FROM rejection_decisions d JOIN defect_hits h ON h.id=d.hit_id
      WHERE d.project_slug=? AND d.decision_id=?`).get(opts.projectSlug, decision) as
      {task_id:string;subsystem:string;kind:string;note:string;hit_count:number} | null;
    if (prior) {
      if (prior.task_id !== opts.taskId || prior.subsystem !== opts.subsystem || prior.kind !== opts.kind || prior.note !== opts.note) {
        throw new ArbGuardError("DECISION_CONFLICT", "this decision ID already identifies another ruling");
      }
      return { hitCount: prior.hit_count, stopRuleTriggered: prior.hit_count >= 2 };
    }
    const active = this.db.query(`SELECT 1 FROM attempts WHERE project_slug=? AND task_id=?
      AND permission_mode='workspace-write' AND status IN ('running','unknown') LIMIT 1`).get(opts.projectSlug,opts.taskId);
    if (active) throw new ArbGuardError("WRITE_LOCKED", "wait for or cancel this task's writer before rejecting its candidate");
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

    const inserted = this.db
      .query(
        `INSERT INTO defect_hits (project_slug, task_id, subsystem, kind, note, hit_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(opts.projectSlug, opts.taskId, opts.subsystem, opts.kind, opts.note, hitCount, now);
    this.db.query("INSERT INTO rejection_decisions VALUES (?,?,?)").run(opts.projectSlug, decision, inserted.lastInsertRowid);

    const stopRuleTriggered = hitCount >= 2;
    this.db
      .query("UPDATE tasks SET status = CASE WHEN status='stopped' THEN status ELSE ? END, review_round=NULL, latest_write_attempt_id=NULL, updated_at = ? WHERE project_slug = ? AND task_id = ?")
      .run(stopRuleTriggered ? "stopped" : "rejected", now, opts.projectSlug, opts.taskId);

    return { hitCount, stopRuleTriggered };
    }).immediate();
  }

  resetStopRule(projectSlug: string, taskId: string, replacement?: string): void {
    const file = replacement ? fs.realpathSync(replacement) : undefined;
    const bytes = file ? fs.readFileSync(file) : undefined;
    if (bytes && !bytes.toString("utf8").trim()) throw new ArbGuardError("MISSING_BRIEF", "the replacement contract is empty");
    const task = this.getTask(projectSlug,taskId);
    const base = bytes && task ? this.currentContract(projectSlug,taskId)?.base ||
      this.rootWriter(projectSlug,taskId)?.base_rev || reviewBase(task.worktree) : "";
    this.db.transaction(() => {
      const now = new Date().toISOString();
      const reset = this.db.query(`UPDATE tasks SET status='open', important=1, latest_write_attempt_id=NULL,
        review_round=NULL, updated_at=? WHERE project_slug=? AND task_id=? AND status='stopped'`)
        .run(now, projectSlug, taskId);
      if (!reset.changes) throw new ArbGuardError("TASK_NOT_STOPPED", taskId);
      if (file && bytes) this.db.query(`INSERT INTO task_contracts(project_slug,task_id,brief_path,content,sha256,base_rev,recorded_at)
        VALUES(?,?,?,?,?,?,?)`).run(projectSlug,taskId,file,bytes,crypto.createHash("sha256").update(bytes).digest("hex"),base,now);
    }).immediate();
  }
}
