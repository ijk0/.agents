import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { EngineName } from "./config.ts";

// Input includes cache reads and writes. Neither is added again to total.
export interface Tokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  total: number;
}

export interface Sample {
  time: number;
  tokens: Tokens;
  model: string | null;
  hourWrites: number;
}

function tokens(input: number, cacheRead: number, cacheWrite: number, output: number): Tokens {
  return { input, cacheRead, cacheWrite, output, total: input + output };
}

export function sumTokens(values: Iterable<Tokens | null>): Tokens | null {
  let sum: Tokens | null = null;
  for (const value of values) {
    if (!value) continue;
    sum ??= tokens(0, 0, 0, 0);
    sum.input += value.input;
    sum.cacheRead += value.cacheRead;
    sum.cacheWrite += value.cacheWrite;
    sum.output += value.output;
    sum.total += value.total;
  }
  return sum;
}

function counts(input: number, read: number, write: number, output: number, inclusive: boolean) {
  if (![input, read, write, output].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  return tokens(inclusive ? input : input + read + write, read, write, output);
}

// Keep only usage metadata, never prompts, replies or tool arguments.
export async function readUsageLog(file: string, engine: EngineName, id: string) {
  const samples = new Map<string | number, Sample>();
  let previous = tokens(0, 0, 0, 0);
  let turnModel: string | null = null;
  let incomplete = false;
  const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      incomplete = true;
      continue;
    }
    if (!row || typeof row !== "object") continue;
    let key: string | number = samples.size;
    let usage: Tokens | null;
    let model: unknown;
    let hourWrites = 0;
    if (engine === "codex") {
      const event = row.payload;
      if (row.type === "session_meta" && event?.id && event.id !== id) {
        throw new Error("session mismatch");
      }
      if (row.type === "turn_context") turnModel = event?.model ?? null;
      if (row.type !== "event_msg" || event?.type !== "token_count" || !event.info) continue;
      model = event.info.model ?? event.model ?? turnModel;
      // Codex repeats cumulative snapshots on rate-limit updates and on resume.
      // Difference before filtering by attempt, including the pre-fork history.
      const raw = event.info.total_token_usage;
      const current = raw && counts(raw.input_tokens, raw.cached_input_tokens ?? 0,
        raw.cache_write_input_tokens ?? 0, raw.output_tokens, true);
      if (!current) {
        incomplete = true;
        continue;
      }
      if (current.total === previous.total) continue;
      if (current.total < previous.total) previous = tokens(0, 0, 0, 0);
      usage = counts(current.input - previous.input, current.cacheRead - previous.cacheRead,
        current.cacheWrite - previous.cacheWrite, current.output - previous.output, true);
      previous = current;
    } else if (engine === "agy") {
      if (row.type !== "PLANNER_RESPONSE" || (row.input_tokens == null && row.output_tokens == null)) continue;
      model = row.model;
      key = row.step_index == null ? key : "step:" + row.step_index;
      usage = counts(row.input_tokens ?? 0, row.cache_read_tokens ?? 0,
        row.cache_write_tokens ?? 0, row.output_tokens ?? 0, false);
    } else {
      const msg = row.message;
      if (msg?.role !== "assistant" || !msg.usage) continue;
      const raw = msg.usage;
      model = msg.model;
      if (engine === "claude") {
        if (row.sessionId && row.sessionId !== id) continue;
        // Text and tool blocks of one assistant response repeat its request usage.
        if (msg.id) key = JSON.stringify([msg.id, row.requestId]);
        hourWrites = raw.cache_creation?.ephemeral_1h_input_tokens ?? 0;
        usage = counts(raw.input_tokens, raw.cache_read_input_tokens ?? 0,
          raw.cache_creation_input_tokens ?? 0, raw.output_tokens, false);
      } else if (engine === "pi") {
        key = row.id ?? key;
        usage = counts(raw.input, raw.cacheRead ?? 0, raw.cacheWrite ?? 0, raw.output, false);
      } else {
        continue;
      }
    }
    const time = Date.parse(row.created_at ?? row.timestamp);
    if (!usage || !Number.isFinite(time)) {
      incomplete = true;
      continue;
    }
    samples.set(key, {
      time: samples.get(key)?.time ?? time, tokens: usage, hourWrites,
      model: typeof model === "string" && model ? model : null,
    });
  }
  return { samples: [...samples.values()], incomplete, lastModel: turnModel };
}

/**
 * Scan an Antigravity host transcript for spawned subagent conversation IDs without
 * retaining prompt or message prose.
 */
export async function findSpawnedAgySubagents(transcriptFile: string): Promise<string[]> {
  if (!fs.existsSync(transcriptFile)) return [];
  const ids = new Set<string>();
  const lines = createInterface({ input: fs.createReadStream(transcriptFile), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.includes("subagent") && !line.includes("conversationId")) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row?.type !== "GENERIC" || typeof row.content !== "string") continue;
    const re = /Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([a-zA-Z0-9_-]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(row.content)) !== null) {
      if (m[1]) ids.add(m[1]);
    }
  }
  return [...ids];
}

export function usageFiles(arbHome: string, home: string, env: NodeJS.ProcessEnv, sessions: Set<string>) {
  const files = new Map<string, string>();
  const index = (engine: EngineName, root: string, glob: string) => {
    if (!fs.existsSync(root)) return;
    for (const name of new Bun.Glob(glob).scanSync({ cwd: root })) {
      const stem = path.basename(name, ".jsonl");
      const id = stem.replace(/^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-)?/, "").split("_").pop();
      const key = engine + ":" + id;
      if (sessions.has(key) && !files.has(key)) files.set(key, path.join(root, name));
    }
  };
  const engines = new Set([...sessions].map(s => s.split(":")[0]));
  if (engines.has("codex")) {
    const root = env.CODEX_HOME || path.join(home, ".codex");
    index("codex", path.join(root, "sessions"), "**/rollout-*.jsonl");
    index("codex", path.join(root, "archived_sessions"), "rollout-*.jsonl");
    // Older Arb workers ran in private CODEX_HOME directories.
    index("codex", path.join(arbHome, "sessions/codex"), "*/sessions/**/rollout-*.jsonl");
  }
  if (engines.has("claude")) {
    index("claude", path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects"), "*/*.jsonl");
  }
  if (engines.has("pi")) {
    index("pi", path.join(arbHome, "sessions/pi"), "**/*.jsonl");
    index("pi", path.join(env.PI_CODING_AGENT_DIR || path.join(home, ".pi/agent"), "sessions"), "**/*.jsonl");
  }
  for (const session of sessions) {
    if (!/^agy:[a-zA-Z0-9_-]+$/.test(session)) continue;
    const file = path.join(home, ".gemini/antigravity-cli/brain", session.slice(4),
      ".system_generated/logs/transcript_full.jsonl");
    if (fs.existsSync(file)) files.set(session, file);
  }
  return files;
}
