import { Database } from "bun:sqlite";
import fs from "node:fs";
import { getArbPaths, type EngineName } from "./config.ts";
import type { AttemptHost, AttemptRecord } from "./db.ts";
import { getAgySessionsIndexPath, type AgySessionRef } from "./quota.ts";
import { readUsageLog, sumTokens, usageFiles, type Sample, type Tokens } from "./usage-log.ts";
import { estimateCost, PRICE_DATE, sumCosts, type Cost } from "./usage-cost.ts";

const sessionPattern = /^(codex|agy|claude|pi):[a-zA-Z0-9_-]+$/;

function hostIndex(arbHome: string): Record<string, AgySessionRef> {
  try {
    const index = JSON.parse(fs.readFileSync(getAgySessionsIndexPath(arbHome), "utf8"));
    return Object.fromEntries(Object.entries<AgySessionRef>(index).filter(([, ref]) =>
      typeof ref?.conversationId === "string" && sessionPattern.test("agy:" + ref.conversationId)));
  } catch {
    return {};
  }
}

export function dispatchHost(
  arbHome: string, worktree: string, env: NodeJS.ProcessEnv, now: number,
): AttemptHost | undefined {
  const session = env.ARB_HOST_SESSION ||
    (env.AGY_CONVERSATION_ID && "agy:" + env.AGY_CONVERSATION_ID) ||
    (env.CLAUDE_CODE_SESSION_ID && "claude:" + env.CLAUDE_CODE_SESSION_ID) ||
    (env.PI_SESSION_ID && "pi:" + env.PI_SESSION_ID) ||
    (env.CODEX_THREAD_ID && "codex:" + env.CODEX_THREAD_ID) ||
    (env.CODEX_SESSION_ID && "codex:" + env.CODEX_SESSION_ID);
  if (session) return sessionPattern.test(session) ? { worktree, session, source: "environment" } : undefined;

  // Pre-invocation hooks refresh the workspace entry. Don't bind old terminal
  // dispatches to a session left over from an earlier day.
  const ref = hostIndex(arbHome)[worktree];
  if (!ref) return;
  const age = now - Date.parse(ref.updatedAt);
  if (age >= 0 && age < 5 * 60_000) return { worktree, session: "agy:" + ref.conversationId, source: "agy-index" };
}

interface Scope {
  arbHome: string;
  worktree: string | null;
  taskId: string | null;
}

type Worker = Pick<AttemptRecord, "attempt_id" | "task_id" | "project_slug" | "role" | "engine" |
  "engine_session_id" | "requested_model" | "observed_model" | "status" | "started_at" | "finished_at"> & {
  hostSession: string | null;
  hostSource: string | null;
  selected: number;
};

// A report must not create/migrate a ledger, reconcile a live job or inherit status's 30-row limit.
function readWorkers({ arbHome, worktree, taskId }: Scope): Worker[] {
  const file = getArbPaths(arbHome).dbPath;
  if (!fs.existsSync(file)) return [];
  const db = new Database(file, { readonly: true });
  try {
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all();
    if (!tables.some(t => t.name === "attempts")) return [];
    const hasHosts = tables.some(t => t.name === "attempt_hosts");
    // Preserve other users of the same session for overlap checks, even under --task.
    return db.query<Worker, [string | null, string | null]>(`
      WITH windows AS (
        SELECT a.rowid AS n, a.attempt_id, a.task_id, a.project_slug, a.role, a.engine, a.engine_session_id,
               a.requested_model, a.observed_model, a.status, a.started_at, a.finished_at,
               ${hasHosts ? "h.session AS hostSession, h.source AS hostSource" : "NULL AS hostSession, NULL AS hostSource"},
               ((?1 IS NULL OR a.worktree = ?1 ${hasHosts ? "OR h.worktree = ?1" : ""})
                AND (?2 IS NULL OR a.task_id = ?2)) AS selected
        FROM attempts a
        ${hasHosts ? "LEFT JOIN attempt_hosts h ON h.attempt_id = a.attempt_id" : ""}
      )
      SELECT * FROM windows WHERE selected OR (engine, engine_session_id) IN (
        SELECT engine, engine_session_id FROM windows WHERE selected AND engine_session_id IS NOT NULL
      ) ORDER BY n DESC
    `).all(worktree, taskId);
  } finally {
    db.close();
  }
}

interface Measurement extends Cost {
  session: string | null;
  tokens: Tokens | null;
  issue: string | null;
}

function measurement(session: string | null): Measurement {
  return { session, tokens: null, issue: session ? "missing log" : "missing session id",
    costUsd: null, unpricedTokens: 0 };
}

interface Window {
  start: number;
  end: number;
  model: string | null;
  result: Measurement;
}

async function measure(session: string, file: string, windows: Window[]) {
  const [engine, id] = session.split(":") as [EngineName, string];
  let log;
  try {
    log = await readUsageLog(file, engine, id);
  } catch {
    for (const { result } of windows) result.issue = "unreadable or mismatched log";
    return;
  }
  const values = new Map(windows.map(w => [w, [] as Sample[]]));
  for (const sample of log.samples) {
    const owners = windows.filter(w => w.start <= sample.time && sample.time <= w.end);
    if (owners.length === 1) {
      values.get(owners[0]!)!.push(sample);
    } else {
      for (const w of owners) w.result.issue = "overlapping attempts";
    }
  }
  for (const [{ result, model }, samples] of values) {
    result.tokens = sumTokens(samples.map(s => s.tokens));
    Object.assign(result, sumCosts(samples.map(s => estimateCost(s, model))));
    if (result.issue === "overlapping attempts") continue;
    result.issue = log.incomplete ? "incomplete log" : result.tokens ? null : "no usage in window";
  }
}

export async function usageReport(opts: Scope & {
  home: string;
  env: NodeJS.ProcessEnv;
  current: AttemptHost | undefined;
  host: string | undefined;
  now: number;
}) {
  if (opts.host !== undefined && opts.host !== "none" && !sessionPattern.test(opts.host)) {
    throw new Error("--host requires codex:<id>, agy:<id>, claude:<id>, pi:<id> or none");
  }
  const rows = readWorkers(opts);
  const index = hostIndex(opts.arbHome);
  const windows = new Map<string, Window[]>();
  const hostSources = new Map<string, string>();
  const attempts = rows.flatMap(row => {
    const session = row.engine_session_id && row.engine + ":" + row.engine_session_id;
    const result = {
      attemptId: row.attempt_id, taskId: row.task_id, projectSlug: row.project_slug,
      engine: row.engine, model: row.requested_model, role: row.role, status: row.status,
      hostSession: row.hostSession, ...measurement(session),
    };
    if (session) {
      const group = windows.get(session) ?? [];
      const start = Date.parse(row.started_at);
      group.push({
        // AGY timestamps have second precision, while the ledger stores milliseconds.
        start: row.engine === "agy" ? Math.floor(start / 1000) * 1000 : start,
        end: row.finished_at ? Date.parse(row.finished_at) : opts.now,
        model: row.observed_model || row.requested_model,
        result,
      });
      windows.set(session, group);
    }
    if (!row.selected) return [];
    if (row.hostSession) hostSources.set(row.hostSession, "dispatch/" + row.hostSource);
    return [result];
  });

  if (opts.host) {
    hostSources.clear();
    if (opts.host !== "none") hostSources.set(opts.host, "explicit");
  } else if (opts.worktree && !opts.taskId) {
    if (opts.current?.worktree === opts.worktree) {
      hostSources.set(opts.current.session, opts.current.source);
    } else {
      const ref = index[opts.worktree];
      if (ref) hostSources.set("agy:" + ref.conversationId, "latest agy-index");
    }
  }
  const hosts = Array.from(hostSources, ([session, source]) => {
    const result = { source, ...measurement(session) };
    if (windows.has(session)) result.issue = "also a worker; excluded";
    else windows.set(session, [{ start: 0, end: opts.now, model: null, result }]);
    return result;
  });

  const files = usageFiles(opts.arbHome, opts.home, opts.env, new Set(windows.keys()));
  for (const ref of Object.values(index)) {
    if (hostSources.has("agy:" + ref.conversationId) && typeof ref.transcriptPath === "string"
        && fs.statSync(ref.transcriptPath, { throwIfNoEntry: false })?.isFile()) {
      files.set("agy:" + ref.conversationId, ref.transcriptPath);
    }
  }
  for (const [session, group] of windows) {
    const file = files.get(session);
    if (file) await measure(session, file, group);
  }

  const groups = new Map<string, typeof attempts>();
  for (const attempt of attempts) {
    const key = JSON.stringify([attempt.projectSlug, attempt.taskId]);
    const group = groups.get(key) ?? [];
    group.push(attempt);
    groups.set(key, group);
  }
  const tasks = Array.from(groups.values(), group => ({
    projectSlug: group[0]!.projectSlug, taskId: group[0]!.taskId,
    attempts: group, tokens: sumTokens(group.map(a => a.tokens)), ...sumCosts(group),
  }));
  const workers = sumTokens(tasks.map(t => t.tokens));
  const host = sumTokens(hosts.map(h => h.tokens));
  const workerCost = sumCosts(tasks);
  const hostCost = sumCosts(hosts);
  return {
    worktree: opts.worktree, taskId: opts.taskId, hosts, tasks,
    pricing: { basis: "standard-api", asOf: PRICE_DATE },
    coverage: {
      attempts: attempts.length, measured: attempts.filter(a => a.tokens).length,
      partial: attempts.filter(a => a.tokens && a.issue).length,
      running: attempts.filter(a => a.status === "running").length,
      unlinked: attempts.filter(a => !a.hostSession).length,
    },
    totals: { workers, host, combined: sumTokens([workers, host]) },
    costs: { workers: workerCost, host: hostCost, combined: sumCosts([workerCost, hostCost]) },
  };
}
