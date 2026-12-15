import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ArbDatabase, type AttemptHost } from "../src/db.ts";
import { recordAgySessionMetadata } from "../src/quota.ts";
import { dispatchHost } from "../src/usage.ts";

const bin = path.resolve(import.meta.dir, "../bin/arb");
const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
let home: string;
let arbHome: string;
let repo: string;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "arb-usage-")));
  arbHome = path.join(home, ".arb");
  repo = path.join(home, "repo");
  fs.mkdirSync(repo);
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function cli(...args: string[]) {
  return spawnSync(process.execPath, [bin, "usage", ...args], {
    cwd: repo, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, ARB_HOME: arbHome, ARB_NO_COLOR: "1" },
  });
}

function report(...args: string[]) {
  const result = cli(...args, "--json");
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

function writeLog(relative: string, rows: object[]) {
  const file = path.join(home, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

function snapshot(second: number, input: number, cache: number, output: number, write = 0) {
  return {
    type: "event_msg", timestamp: time(second),
    payload: { type: "token_count", info: { total_token_usage: {
      input_tokens: input, cached_input_tokens: cache, cache_write_input_tokens: write, output_tokens: output,
      reasoning_output_tokens: 1, total_tokens: input + output,
    } } },
  };
}

function attempt(db: ArbDatabase, id: string, sessionId: string | null, start: number,
  host?: AttemptHost, resumeFrom?: string) {
  db.createAttempt({
    attemptId: id, taskId: id, worktree: repo, projectSlug: "repo", host, resumeFrom,
    role: "explore", engine: "codex", requestedModel: "gpt", requestedEffort: "high",
    permissionMode: "read-only", briefPath: path.join(home, id + ".md"),
    replyPath: path.join(home, id + ".reply.md"), resultPath: path.join(home, id + ".result.md"),
  });
  db.finalizeAttempt({ attemptId: id, exitCode: 0, replyText: "done", engineSessionId: sessionId });
  db.db.query("UPDATE attempts SET started_at=?, finished_at=? WHERE attempt_id=?")
    .run(time(start), time(start + 8), id);
}

test("resume uses attempt deltas, even under task filters; shared cross-worktree host counts once", () => {
  const host = dispatchHost(arbHome, home, { CODEX_THREAD_ID: "host" }, Date.now());
  const db = new ArbDatabase(arbHome);
  attempt(db, "original", "worker", 10, host);
  attempt(db, "fix", "worker", 20, host, "original");
  db.close();
  writeLog(".arb/sessions/codex/original/sessions/2026/01/01/rollout-worker.jsonl", [
    snapshot(1, 100, 20, 10), snapshot(11, 300, 100, 20), snapshot(12, 300, 100, 20),
    snapshot(21, 300, 100, 20), snapshot(22, 350, 130, 23), snapshot(31, 500, 180, 50),
  ]);
  writeLog(".codex/archived_sessions/rollout-host.jsonl", [snapshot(4, 1000, 600, 40)]);
  const both = report("-C", home);
  expect(both.coverage.measured).toBe(2);
  expect(both.hosts).toHaveLength(1);
  expect(both.totals.host.total).toBe(1040);
  expect(both.totals.workers).toEqual({ input: 250, cacheRead: 110, cacheWrite: 0, output: 13, total: 263 });
  expect(both.totals.combined.total).toBe(1303);
  const fix = report("--task", "fix");
  expect(fix.tasks[0].attempts[0].tokens.total).toBe(53);
  expect(fix.totals.host.total).toBe(1040);
  expect(report("--all", "--host", "none").totals.host).toBeNull();
  expect(report("--host", "codex:worker").totals.combined.total).toBe(263);
});

test("AGY hook is workspace scoped, includes cache, and can report without creating a ledger", () => {
  const transcriptPath = writeLog("agy/transcript_full.jsonl", [
    { type: "PLANNER_RESPONSE", step_index: 1, created_at: time(1), input_tokens: 30, output_tokens: 2 },
    { type: "PLANNER_RESPONSE", step_index: 4, created_at: time(4), input_tokens: 10, cache_read_tokens: 30, output_tokens: 3 },
    { type: "GENERIC", created_at: time(5), content: "private output" },
  ]);
  recordAgySessionMetadata({ conversationId: "current", workspacePaths: [repo], transcriptPath }, arbHome);
  recordAgySessionMetadata({ conversationId: "other", workspacePaths: [home], transcriptPath }, arbHome);
  const current = report();
  expect(current.hosts[0].session).toBe("agy:current");
  expect(current.totals.host).toEqual({ input: 70, cacheRead: 30, cacheWrite: 0, output: 5, total: 75 });
  expect(current.totals.workers).toBeNull();
  expect(JSON.stringify(current)).not.toContain("private output");
  expect(fs.existsSync(path.join(arbHome, "state.db"))).toBe(false);
  expect(dispatchHost(arbHome, repo, {}, Date.now())?.session).toBe("agy:current");
  expect(dispatchHost(arbHome, repo, {}, Date.now() + 600_000)).toBeUndefined();
  expect(dispatchHost(arbHome, home, { ARB_HOST_SESSION: "pi:manual" }, Date.now())?.session).toBe("pi:manual");
});

test("Claude message blocks deduplicate, Pi reads and writes are part of the input", () => {
  const block = { type: "assistant", sessionId: "chat", message: { id: "msg", role: "assistant",
    usage: { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 10, cache_creation_input_tokens: 20 } } };
  writeLog(".claude/projects/project/chat.jsonl", [
    { ...block, timestamp: time(1) }, { ...block, timestamp: time(2) },
  ]);
  writeLog(".pi/agent/sessions/project/date_chat.jsonl", [
    { type: "message", timestamp: time(3), id: "answer", message: { role: "assistant",
      usage: { input: 5, output: 6, cacheRead: 10, cacheWrite: 20, totalTokens: 41 } } },
  ]);
  for (const session of ["claude:chat", "pi:chat"]) {
    expect(report("--host", session).totals.host)
      .toEqual({ input: 35, output: 6, cacheRead: 10, cacheWrite: 20, total: 41 });
  }
});

test("legacy ledgers are read-only; absent or truncated logs stay visible as coverage gaps", () => {
  const db = new ArbDatabase(arbHome);
  attempt(db, "no-id", null, 10);
  attempt(db, "gone", "missing", 20);
  attempt(db, "live", "partial", 30);
  db.db.exec("DROP TABLE attempt_hosts");
  db.close();
  const file = writeLog(".codex/sessions/rollout-partial.jsonl", [snapshot(31, 100, 60, 10)]);
  fs.appendFileSync(file, '{"type":');
  const original = fs.readFileSync(path.join(arbHome, "state.db"));
  const result = report();
  expect(result.coverage).toMatchObject({ measured: 1, attempts: 3, partial: 1, unlinked: 3 });
  expect(result.totals.workers.total).toBe(110);
  expect(result.tasks[1].tokens).toBeNull();
  expect(cli("--task", "no-id").stdout).toContain("missing session id");
  expect(fs.readFileSync(path.join(arbHome, "state.db"))).toEqual(original);
  expect(cli("--host", "agy:../invalid").status).toBe(1);
  expect(cli("--all", "-C", repo).status).toBe(1);
});

test("an overlapping session event stays unassigned even with a single task selected", () => {
  const db = new ArbDatabase(arbHome);
  attempt(db, "first", "shared", 1);
  attempt(db, "second", "shared", 6);
  db.close();
  writeLog(".codex/sessions/rollout-shared.jsonl", [
    snapshot(2, 10, 0, 1), snapshot(7, 20, 0, 2), snapshot(12, 30, 0, 3),
  ]);
  const both = report();
  expect(both.totals.workers.total).toBe(22);
  expect(both.coverage.partial).toBe(2);
  const one = report("--task", "second");
  expect(one.totals.workers.total).toBe(11);
  expect(one.tasks[0].attempts[0].issue).toBe("overlapping attempts");
});

test("same task name in two target worktrees remains distinguishable for its dispatching host", () => {
  const db = new ArbDatabase(arbHome);
  const host = dispatchHost(arbHome, home, { CODEX_THREAD_ID: "host" }, Date.now());
  attempt(db, "task", null, 1, host);
  attempt(db, "other", null, 6, host);
  db.db.query("UPDATE attempts SET task_id='task', project_slug='other', worktree=? WHERE attempt_id='other'").run(home);
  db.close();
  expect(report("-C", home, "--task", "task").tasks).toHaveLength(2);
  expect(report("--task", "task").tasks).toHaveLength(1);
  const text = cli("-C", home).stdout;
  expect(text).toContain("repo/task");
  expect(text).toContain("other/task");
});

test("USD prices each Codex turn once and combines distinct worker and host charges", () => {
  const db = new ArbDatabase(arbHome);
  const host = dispatchHost(arbHome, repo, { ARB_HOST_SESSION: "agy:main" }, Date.now());
  attempt(db, "one", "worker", 0, host);
  attempt(db, "two", "worker", 10, host, "one");
  db.close();

  const first = snapshot(1, 1_000_000, 400_000, 100_000, 100_000);
  writeLog(".codex/sessions/rollout-worker.jsonl", [
    { type: "turn_context", payload: { model: "gpt-6.2-sol" } },
    first, first,
    { type: "turn_context", payload: { model: "gpt-6.3-astra" } },
    snapshot(11, 1_100_000, 420_000, 110_000, 100_000),
  ]);
  writeLog(".gemini/antigravity-cli/brain/main/.system_generated/logs/transcript_full.jsonl", [
    { type: "PLANNER_RESPONSE", model: "gemini-4-carbon-high", created_at: time(2),
      input_tokens: 10_000, cache_read_tokens: 30_000, output_tokens: 1_000 },
  ]);
  const all = report("--all");
  expect(all.tasks.map((t: { costUsd: number }) => t.costUsd)).toEqual([1.048, 2.29]);
  expect(all.costs.workers).toEqual({ costUsd: 3.338, unpricedTokens: 0 });
  expect(all.costs.host.costUsd).toBe(0.066);
  expect(all.costs.combined.costUsd).toBe(3.404);
  expect(report("--task", "two").tasks[0].attempts[0].costUsd).toBe(1.048);
  expect(cli("--all").stdout).toContain("$3.40");
});

test("Claude write TTLs and mixed model sessions preserve sub-cent costs and missing prices", () => {
  const row = { type: "assistant", timestamp: time(1), message: {
    id: "msg", model: "claude-sonnet-5-5-20261001", role: "assistant",
    usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 100,
      cache_creation_input_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 20 } },
  } };
  writeLog(".claude/projects/project/chat.jsonl", [
    row, row, { ...row, message: { ...row.message, id: "other", model: "unknown" } },
  ]);
  const cost = report("--host", "claude:chat").costs.combined;
  expect(cost).toEqual({ costUsd: 0.000465, unpricedTokens: 260 });
  const text = cli("--host", "claude:chat").stdout;
  expect(text).toContain("<$0.01*");
  expect(text).toContain("260 unpriced tokens");
  writeLog(".pi/agent/sessions/project/date_new.jsonl", [
    { type: "message", timestamp: time(3), message: { role: "assistant", model: "unknown",
      usage: { input: 5, output: 6 } } },
  ]);
  expect(report("--host", "pi:new").costs.host).toEqual({ costUsd: null, unpricedTokens: 11 });
});

test("worker model fallback uses the observed route only when the log has no model", () => {
  const db = new ArbDatabase(arbHome);
  attempt(db, "fallback", "worker", 0);
  db.db.exec("UPDATE attempts SET observed_model='openai/gpt-6.2-sol', requested_model='gpt-6.3-astra'");
  db.close();
  writeLog(".codex/sessions/rollout-worker.jsonl", [
    snapshot(1, 1_000_000, 0, 0),
    { type: "turn_context", payload: { model: "unknown" } },
    snapshot(2, 2_000_000, 0, 0),
  ]);
  expect(report().costs.workers).toEqual({ costUsd: 2, unpricedTokens: 1_000_000 });
});

test("full JSON output is not clipped to status history or pipe buffer size", () => {
  const db = new ArbDatabase(arbHome);
  for (let i = 0; i < 140; i++) attempt(db, "task-" + i, null, i);
  db.close();
  expect(report("--all").tasks).toHaveLength(140);
});
