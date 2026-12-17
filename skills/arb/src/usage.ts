import fs from "node:fs";
import path from "node:path";
import { getArbPaths, type EngineName } from "./config.ts";
import { openReadonlyDatabase, type AttemptHost, type AttemptRecord } from "./db.ts";
import { detectAgySubagentParent, getAgySessionsIndexPath, type AgySessionRef } from "./quota.ts";
import { repoHasCommit, resolveRepoRoot } from "./tree.ts";
import {
  findSpawnedAgySubagents,
  readUsageLog,
  sumTokens,
  usageFiles,
  type Sample,
  type Tokens,
} from "./usage-log.ts";
import { estimateCost, PRICE_DATE, sumCosts, type Cost } from "./usage-cost.ts";

const sessionPattern = /^(codex|agy|claude|pi):[a-zA-Z0-9_-]+$/;

function hostIndex(arbHome: string): Record<string, AgySessionRef> {
  try {
    const index = JSON.parse(fs.readFileSync(getAgySessionsIndexPath(arbHome), "utf8"));
    return Object.fromEntries(
      Object.entries<AgySessionRef>(index).filter(
        ([, ref]) =>
          typeof ref?.conversationId === "string" && sessionPattern.test("agy:" + ref.conversationId),
      ),
    );
  } catch {
    return {};
  }
}

function safeRepoRoot(dir: string): string | null {
  try {
    return fs.existsSync(dir) ? resolveRepoRoot(dir) : null;
  } catch {
    return null;
  }
}

export function dispatchHost(
  arbHome: string,
  worktree: string,
  env: NodeJS.ProcessEnv,
  now: number,
  targetWorktree?: string,
): AttemptHost | undefined {
  const session =
    env.ARB_HOST_SESSION ||
    (env.AGY_CONVERSATION_ID && "agy:" + env.AGY_CONVERSATION_ID) ||
    (env.CLAUDE_CODE_SESSION_ID && "claude:" + env.CLAUDE_CODE_SESSION_ID) ||
    (env.PI_SESSION_ID && "pi:" + env.PI_SESSION_ID) ||
    (env.CODEX_THREAD_ID && "codex:" + env.CODEX_THREAD_ID) ||
    (env.CODEX_SESSION_ID && "codex:" + env.CODEX_SESSION_ID);
  if (session) {
    return sessionPattern.test(session) ? { worktree, session, source: "environment" } : undefined;
  }

  // Pre-invocation hooks refresh the workspace entry. Don't bind old terminal
  // dispatches to a session left over from an earlier day.
  const index = hostIndex(arbHome);
  const candidates = [
    worktree,
    targetWorktree ?? null,
    targetWorktree ? safeRepoRoot(targetWorktree) : null,
    safeRepoRoot(worktree),
  ].filter((v): v is string => Boolean(v));
  const seen = new Set<string>();

  for (const key of candidates) {
    if (seen.has(key)) continue;
    seen.add(key);
    const ref = index[key];
    if (!ref) continue;
    const age = now - Date.parse(ref.updatedAt);
    if (age >= 0 && age < 5 * 60_000) {
      const parentId = detectAgySubagentParent(ref.transcriptPath);
      const effectiveId = parentId && sessionPattern.test("agy:" + parentId) ? parentId : ref.conversationId;
      return { worktree: key, session: "agy:" + effectiveId, source: "agy-index" };
    }
  }
}

interface Scope {
  arbHome: string;
  worktree: string | null;
  taskId: string | null;
}

type RawWorkerRow = Pick<
  AttemptRecord,
  | "attempt_id"
  | "task_id"
  | "project_slug"
  | "worktree"
  | "role"
  | "engine"
  | "engine_session_id"
  | "requested_model"
  | "observed_model"
  | "status"
  | "started_at"
  | "finished_at"
> & {
  repo_root: string | null;
  start_tree_hash: string | null;
  hostSession: string | null;
  hostSource: string | null;
  hostWorktree: string | null;
};

type Worker = RawWorkerRow & { selected: number; inferredRepo: boolean };

function isMainGitCheckout(dir: string): boolean {
  try {
    const dotGit = path.join(dir, ".git");
    return fs.existsSync(dotGit) && fs.lstatSync(dotGit).isDirectory();
  } catch {
    return false;
  }
}

// A report must not create/migrate a ledger, reconcile a live job or inherit status's 30-row limit.
function readWorkers({ arbHome, worktree, taskId }: Scope): Worker[] {
  const file = getArbPaths(arbHome).dbPath;
  if (!fs.existsSync(file)) return [];
  const db = openReadonlyDatabase(file);
  try {
    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all();
    if (!tables.some((t) => t.name === "attempts")) return [];
    const hasHosts = tables.some((t) => t.name === "attempt_hosts");
    const attemptCols = new Set(
      db.query<{ name: string }, []>("PRAGMA table_info(attempts)").all().map((c) => c.name),
    );
    const hasRepoRoot = attemptCols.has("repo_root");
    const hasStartTree = attemptCols.has("start_tree_hash");

    const allRows = db
      .query<RawWorkerRow, []>(`
        SELECT a.attempt_id, a.task_id, a.project_slug, a.worktree, a.role, a.engine, a.engine_session_id,
               a.requested_model, a.observed_model, a.status, a.started_at, a.finished_at,
               ${hasRepoRoot ? "a.repo_root" : "NULL AS repo_root"},
               ${hasStartTree ? "a.start_tree_hash" : "NULL AS start_tree_hash"},
               ${hasHosts ? "h.session AS hostSession, h.source AS hostSource, h.worktree AS hostWorktree" : "NULL AS hostSession, NULL AS hostSource, NULL AS hostWorktree"}
        FROM attempts a
        ${hasHosts ? "LEFT JOIN attempt_hosts h ON h.attempt_id = a.attempt_id" : ""}
        ORDER BY a.rowid DESC
      `)
      .all();

    const mainRepoQuery = worktree !== null && isMainGitCheckout(worktree);
    const worktreeOwnershipCache = new Map<string, { matches: boolean; inferred: boolean }>();

    const evaluateMainRepoOwnership = (targetWt: string): { matches: boolean; inferred: boolean } => {
      if (!worktree || !mainRepoQuery) return { matches: false, inferred: false };
      const cached = worktreeOwnershipCache.get(targetWt);
      if (cached !== undefined) return cached;

      let decision: { matches: boolean; inferred: boolean };
      if (fs.existsSync(targetWt)) {
        decision = { matches: safeRepoRoot(targetWt) === worktree, inferred: false };
      } else {
        const siblings = allRows.filter((r) => r.worktree === targetWt);
        const explicitRepoRoots = [
          ...new Set(siblings.map((r) => r.repo_root).filter((v): v is string => Boolean(v))),
        ];
        if (explicitRepoRoots.length > 0) {
          // Explicit recorded repository identity is authoritative; never fall through to commit heuristics.
          decision = { matches: explicitRepoRoots.includes(worktree), inferred: false };
        } else {
          const explicitHostRoots = [
            ...new Set(
              siblings
                .map((r) => r.hostWorktree)
                .filter((v): v is string => Boolean(v))
                .map((hw) => safeRepoRoot(hw) ?? hw),
            ),
          ];
          if (explicitHostRoots.length > 0) {
            decision = { matches: explicitHostRoots.includes(worktree), inferred: false };
          } else {
            // Pure legacy pre-repo_root / pre-attempt_hosts deleted worktree: infer cautiously and mark as inferred.
            const sampleSha = siblings.find((r) => r.start_tree_hash)?.start_tree_hash;
            const matchesCommit = Boolean(sampleSha && repoHasCommit(worktree, sampleSha));
            decision = { matches: matchesCommit, inferred: matchesCommit };
          }
        }
      }
      worktreeOwnershipCache.set(targetWt, decision);
      return decision;
    };

    const evaluateScope = (row: RawWorkerRow): { selected: boolean; inferredRepo: boolean } => {
      if (taskId !== null && row.task_id !== taskId) {
        return { selected: false, inferredRepo: false };
      }
      if (worktree === null) {
        return { selected: true, inferredRepo: false };
      }
      if (row.worktree === worktree || row.hostWorktree === worktree) {
        return { selected: true, inferredRepo: false };
      }
      if (!mainRepoQuery) {
        return { selected: false, inferredRepo: false };
      }
      // If the row itself records an explicit `repo_root`, honor it directly and never infer across clones.
      if (row.repo_root) {
        return { selected: row.repo_root === worktree, inferredRepo: false };
      }
      const res = evaluateMainRepoOwnership(row.worktree);
      return { selected: res.matches, inferredRepo: res.inferred };
    };

    const selectedSessions = new Set<string>();
    const annotated: Worker[] = allRows.map((row) => {
      const { selected, inferredRepo } = evaluateScope(row);
      const sel = selected ? 1 : 0;
      if (sel && row.engine_session_id) {
        selectedSessions.add(`${row.engine}:${row.engine_session_id}`);
      }
      return { ...row, selected: sel, inferredRepo };
    });

    // Preserve other users of the same session for overlap checks, even under --task.
    return annotated.filter(
      (row) =>
        row.selected ||
        (row.engine_session_id !== null && selectedSessions.has(`${row.engine}:${row.engine_session_id}`)),
    );
  } finally {
    db.close();
  }
}

interface Measurement extends Cost {
  session: string | null;
  tokens: Tokens | null;
  issue: string | null;
  observedModel?: string | null;
}

function measurement(session: string | null): Measurement {
  return {
    session,
    tokens: null,
    issue: session ? "missing log" : "missing session id",
    costUsd: null,
    unpricedTokens: 0,
  };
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
  const values = new Map(windows.map((w) => [w, [] as Sample[]]));
  for (const sample of log.samples) {
    const owners = windows.filter((w) => w.start <= sample.time && sample.time <= w.end);
    if (owners.length === 1) {
      values.get(owners[0]!)!.push(sample);
    } else {
      for (const w of owners) w.result.issue = "overlapping attempts";
    }
  }
  for (const [{ result, model }, samples] of values) {
    result.tokens = sumTokens(samples.map((s) => s.tokens));
    Object.assign(result, sumCosts(samples.map((s) => estimateCost(s, model))));
    const loggedModel = samples.findLast((s) => s.model)?.model ?? log.lastModel ?? null;
    if (!result.observedModel && loggedModel) {
      result.observedModel = loggedModel;
    }
    if (result.issue === "overlapping attempts") continue;
    result.issue = log.incomplete ? "incomplete log" : result.tokens ? null : "no usage in window";
  }
}

function resolveAgyTranscriptPath(
  home: string,
  index: Record<string, AgySessionRef>,
  convId: string,
): string | null {
  for (const ref of Object.values(index)) {
    if (
      ref.conversationId === convId &&
      typeof ref.transcriptPath === "string" &&
      fs.statSync(ref.transcriptPath, { throwIfNoEntry: false })?.isFile()
    ) {
      return ref.transcriptPath;
    }
  }
  const standard = path.join(
    home,
    ".gemini/antigravity-cli/brain",
    convId,
    ".system_generated/logs/transcript_full.jsonl",
  );
  return fs.statSync(standard, { throwIfNoEntry: false })?.isFile() ? standard : null;
}

export async function usageReport(
  opts: Scope & {
    home: string;
    env: NodeJS.ProcessEnv;
    current: AttemptHost | undefined;
    host: string | undefined;
    now: number;
  },
) {
  if (opts.host !== undefined && opts.host !== "none" && !sessionPattern.test(opts.host)) {
    throw new Error("--host requires codex:<id>, agy:<id>, claude:<id>, pi:<id> or none");
  }
  const rows = readWorkers(opts);
  const index = hostIndex(opts.arbHome);
  const windows = new Map<string, Window[]>();
  const hostSources = new Map<string, string>();

  const normalizeDispatchedHost = (rawSession: string | null): string | null => {
    if (!rawSession || !rawSession.startsWith("agy:")) return rawSession;
    const convId = rawSession.slice(4);
    const transcript = resolveAgyTranscriptPath(opts.home, index, convId);
    const parentId = transcript ? detectAgySubagentParent(transcript) : null;
    return parentId && sessionPattern.test("agy:" + parentId) ? "agy:" + parentId : rawSession;
  };

  const attempts = rows.flatMap((row) => {
    const appEngine = row.engine === "gemini-app";
    const session = appEngine ? null : row.engine_session_id && row.engine + ":" + row.engine_session_id;
    const normalizedHost = normalizeDispatchedHost(row.hostSession);
    const result = {
      attemptId: row.attempt_id,
      taskId: row.task_id,
      projectSlug: row.project_slug,
      engine: row.engine,
      model: row.requested_model,
      observedModel: appEngine ? null : row.observed_model,
      role: row.role,
      status: row.status,
      hostSession: normalizedHost,
      inferredRepo: row.inferredRepo,
      ...measurement(session),
    };
    if (appEngine) result.issue = "unmetered app engine";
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
    if (normalizedHost) hostSources.set(normalizedHost, "dispatch/" + row.hostSource);
    return [result];
  });

  if (opts.host) {
    hostSources.clear();
    if (opts.host !== "none") hostSources.set(opts.host, "explicit");
  } else if (opts.worktree && !opts.taskId) {
    if (opts.current?.worktree === opts.worktree) {
      const normalized = normalizeDispatchedHost(opts.current.session) ?? opts.current.session;
      hostSources.set(normalized, opts.current.source);
    } else {
      const ref = index[opts.worktree];
      if (ref) {
        const normalized =
          normalizeDispatchedHost("agy:" + ref.conversationId) ?? "agy:" + ref.conversationId;
        hostSources.set(normalized, "latest agy-index");
      }
    }
  }

  const hosts = Array.from(hostSources, ([session, source]) => {
    const result = { source, ...measurement(session) };
    if (windows.has(session)) result.issue = "also a worker; excluded";
    else windows.set(session, [{ start: 0, end: opts.now, model: null, result }]);
    return result;
  });

  // Discover AGY subagents spawned by selected hosts and measure them separately without double-counting.
  const subagents: (Measurement & { parentSession: string; source: string })[] = [];
  const seenSubagents = new Set<string>();
  const agyHostQueue: { convId: string; rootHostSession: string }[] = [];
  for (const h of hosts) {
    if (h.session?.startsWith("agy:") && h.issue !== "also a worker; excluded") {
      agyHostQueue.push({ convId: h.session.slice(4), rootHostSession: h.session });
    }
  }
  while (agyHostQueue.length > 0) {
    const { convId, rootHostSession } = agyHostQueue.shift()!;
    const transcript = resolveAgyTranscriptPath(opts.home, index, convId);
    if (!transcript) continue;
    const childIds = await findSpawnedAgySubagents(transcript);
    for (const childId of childIds) {
      const childSession = "agy:" + childId;
      if (!sessionPattern.test(childSession) || seenSubagents.has(childSession)) continue;
      seenSubagents.add(childSession);
      const result = {
        parentSession: rootHostSession,
        source: `subagent/${rootHostSession}`,
        ...measurement(childSession),
      };
      if (windows.has(childSession)) {
        result.issue = hostSources.has(childSession)
          ? "also a host; excluded"
          : "also a worker; excluded";
      } else {
        windows.set(childSession, [{ start: 0, end: opts.now, model: null, result }]);
        agyHostQueue.push({ convId: childId, rootHostSession });
      }
      subagents.push(result);
    }
  }

  const files = usageFiles(opts.arbHome, opts.home, opts.env, new Set(windows.keys()));
  for (const ref of Object.values(index)) {
    const key = "agy:" + ref.conversationId;
    if (
      windows.has(key) &&
      typeof ref.transcriptPath === "string" &&
      fs.statSync(ref.transcriptPath, { throwIfNoEntry: false })?.isFile()
    ) {
      files.set(key, ref.transcriptPath);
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
  const tasks = Array.from(groups.values(), (group) => ({
    projectSlug: group[0]!.projectSlug,
    taskId: group[0]!.taskId,
    inferredRepo: group.some((a) => a.inferredRepo),
    attempts: group,
    tokens: sumTokens(group.map((a) => a.tokens)),
    ...sumCosts(group),
  }));
  const workers = sumTokens(tasks.map((t) => t.tokens));
  const host = sumTokens(hosts.map((h) => h.tokens));
  const subagentTokens = sumTokens(subagents.map((s) => s.tokens));
  const workerCost = sumCosts(tasks);
  const hostCost = sumCosts(hosts);
  const subagentCost = sumCosts(subagents);
  return {
    worktree: opts.worktree,
    taskId: opts.taskId,
    hosts,
    subagents,
    tasks,
    pricing: { basis: "standard-api", asOf: PRICE_DATE },
    coverage: {
      attempts: attempts.length,
      measured: attempts.filter((a) => a.tokens).length,
      partial: attempts.filter((a) => a.tokens && a.issue).length,
      running: attempts.filter((a) => a.status === "running").length,
      unlinked: attempts.filter((a) => !a.hostSession).length,
      inferred: attempts.filter((a) => a.inferredRepo).length,
    },
    totals: {
      workers,
      host,
      subagents: subagentTokens,
      combined: sumTokens([workers, host, subagentTokens]),
    },
    costs: {
      workers: workerCost,
      host: hostCost,
      subagents: subagentCost,
      combined: sumCosts([workerCost, hostCost, subagentCost]),
    },
  };
}
