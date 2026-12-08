import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseReviewVerdict } from "../brief.ts";
import { parseAgyModelAndEffort, type RoleRoute } from "../config.ts";
import type { ArbDatabase, AttemptRecord } from "../db.ts";
import type { EngineRunResult } from "./types.ts";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function conversationId(value: unknown): string {
  if (typeof value !== "string" || !uuid.test(value)) throw new Error("expected an agy conversation UUID");
  return value;
}

export function agyState(): string {
  return process.env.ARB_AGY_SOURCE_STATE || path.join(os.homedir(), ".gemini", "antigravity-cli");
}

export interface NativeHost { id: string; generationModel: string }

export function nativeParent(value: unknown, route: RoleRoute, role: string): NativeHost | undefined {
  if (route.engine !== "agy" || !["cross_review", "cross_review_alt"].includes(role)) return;
  const id = value ?? process.env.ANTIGRAVITY_CONVERSATION_ID;
  if (id) {
    const parent = conversationId(id);
    const required = parseAgyModelAndEffort(route.model, route.effort).slug;
    const evidence = conversationModels(agyState(), parent, true);
    const actual = evidence.selected[0];
    if (actual !== required) {
      throw new Error("AGY_HOST_MODEL_MISMATCH: current host " + actual + ", required " + required +
        ". Switch the host model with /model to " + required + " and retry.");
    }
    if (evidence.selected.length !== 1 || evidence.generated.length !== 1 ||
      evidence.labels.some(label => label !== required)) throw new Error("could not verify the current agy host generation model");
    return { id: parent, generationModel: evidence.generated[0]! };
  }
  if (process.env.ANTIGRAVITY_AGENT || process.env.ANTIGRAVITY_LS_ADDRESS) {
    throw new Error("pass --agy-host <current conversation UUID> to dispatch the cross-review subagent");
  }
}

export function nativeRequest(host: NativeHost, row: AttemptRecord, frozenBrief: string) {
  const prompt = [
    "Independently review the candidate at " + JSON.stringify(row.worktree) + " read-only.",
    "Read the complete frozen review brief at " + JSON.stringify(frozenBrief) + ".",
    "Send the full report to your parent in one send_message, ending with the required ARB-VERDICT line.",
    "Arb attempt " + row.attempt_id + ", brief SHA-256 " + row.brief_sha256 + ".",
  ].join(" ");
  return {
    parent: host.id, generationModel: host.generationModel, tool: "invoke_subagent",
    args: { TypeName: "research", Role: "Independent cross reviewer", Model: "inherit", Workspace: "inherit", Prompt: prompt },
    wait: "arb wait " + row.attempt_id + " --agy-child <conversationId>",
  };
}
export type NativeReview = ReturnType<typeof nativeRequest>;

export function readNativeRequest(logs: string, attempt: AttemptRecord): NativeReview | undefined {
  const file = path.join(logs, attempt.attempt_id + ".agy-native.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

export function bindNativeChild(db: ArbDatabase, attemptId: string, id: unknown): void {
  const child = conversationId(id);
  const row = db.getAttempt(attemptId);
  const request = row && readNativeRequest(db.logsDir, row);
  if (!row || !request) throw new Error("this is not a host-native agy review");
  if (row.engine_session_id === child) return;
  if (row.status !== "running" || row.engine_session_id) throw new Error("native review is closed or bound to a different child");
  const state = agyState();
  const summary = childSummary(state, request, child);
  if (!summary && !fs.existsSync(childTranscript(state, child))) {
    throw new Error("agy has not recorded this child yet; check the conversationId and retry arb wait");
  }
  const bound = db.db.query("UPDATE attempts SET engine_session_id=? WHERE attempt_id=? AND status='running' AND engine_session_id IS NULL")
    .run(child, attemptId);
  if (!bound.changes && db.getAttempt(attemptId)?.engine_session_id !== child) throw new Error("native review is closed or bound to a different child");
}

export async function awaitNativeReview(db: ArbDatabase, attempt: AttemptRecord, request: NativeReview): Promise<EngineRunResult> {
  for (;;) {
    const current = db.getAttempt(attempt.attempt_id);
    if (current?.status !== "running" || current.cancel_requested) throw new Error("native review cancelled");
    if (current.engine_session_id) {
      const result = nativeResult(agyState(), request, current.engine_session_id);
      if (result) {
        const required = parseAgyModelAndEffort(attempt.requested_model, attempt.requested_effort).slug;
        if (result.observedModel !== required) {
          return { ...result, exitCode: 4, errorMessage: "MODEL_MISMATCH: child used " + result.observedModel +
            ". Switch the agy host with /model to " + required + " and redispatch the cross review." };
        }
        return result;
      }
    }
    await Bun.sleep(1000);
  }
}

// agy 1.4.1 stores the resolved model slug in executor_metadata field 10.1.28.
// Walk only that protobuf path. Free text in a prompt or reply is never model evidence.
function bytesAt(message: Uint8Array, number: number): Uint8Array[] {
  const result: Uint8Array[] = [];
  let offset = 0;
  function readVarint(): number {
    let value = 0;
    for (let shift = 0; shift < 70 && offset < message.length; shift += 7) {
      const byte = message[offset++]!;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("invalid agy model metadata");
  }
  while (offset < message.length) {
    const tag = readVarint();
    switch (tag % 8) {
      case 0: readVarint(); break;
      case 1: offset += 8; break;
      case 2: {
        const size = readVarint();
        if (Math.floor(tag / 8) === number) result.push(message.subarray(offset, offset + size));
        offset += size;
        break;
      }
      case 5: offset += 4; break;
      default: throw new Error("unsupported agy model metadata");
    }
    if (offset > message.length) throw new Error("truncated agy model metadata");
  }
  return result;
}

function openAgyDatabase(file: string): Database {
  // agy checkpoints and removes WAL sidecars. Reading a checkpoint must not
  // recreate them in the user's profile. Read an active WAL with normal locking.
  const uri = pathToFileURL(file);
  if (!fs.existsSync(file + "-wal")) uri.searchParams.set("immutable", "1");
  return new Database(uri.href, { readonly: true });
}

function conversationModels(state: string, id: string, latest: boolean) {
  const db = openAgyDatabase(path.join(state, "conversations", conversationId(id) + ".db"));
  try {
    const order = " ORDER BY idx DESC" + (latest ? " LIMIT 1" : "");
    const executor = db.query("SELECT data FROM executor_metadata" + order).all() as { data: Uint8Array }[];
    const generations = db.query("SELECT data FROM gen_metadata" + order).all() as { data: Uint8Array }[];
    function strings(rows: typeof executor, fields: number[]) {
      return [...new Set(rows.flatMap(({data}) => fields.reduce<Uint8Array[]>(
        (parts, number) => parts.flatMap(part => bytesAt(part, number)), [data],
      ).map(value => Buffer.from(value).toString("utf8"))))];
    }
    // 1.19 names the backend route. Its identifier may differ from the CLI slug.
    return { selected: strings(executor, [10, 1, 28]), generated: strings(generations, [1, 19]), labels: strings(generations, [3, 28]) };
  } finally { db.close(); }
}

interface NativeStep {
  source: string;
  type: string;
  status: string;
  content?: string;
  tool_calls?: { name: string; args: { Recipient?: string; Message?: string } }[];
}

function childTranscript(state: string, child: string): string {
  return path.join(state, "brain", child, ".system_generated", "logs", "transcript_full.jsonl");
}

function childSummary(state: string, request: NativeReview, child: string) {
  const summaries = openAgyDatabase(path.join(state, "conversation_summaries.db"));
  let entry;
  try {
    entry = summaries.query("SELECT parent_conversation_id, agent_name, status, not_fully_idle, killed FROM conversation_summaries WHERE conversation_id=?")
      .get(child) as { parent_conversation_id: string; agent_name: string; status: string; not_fully_idle: number; killed: number } | null;
  } finally { summaries.close(); }
  if (!entry) return;
  if (entry.parent_conversation_id !== request.parent || entry.agent_name !== request.args.TypeName) {
    throw new Error("native review belongs to another parent or agent type");
  }
  if (entry.killed) throw new Error("native review subagent was stopped");
  return entry;
}

export function nativeResult(state: string, request: NativeReview, childId: string): EngineRunResult | undefined {
  const child = conversationId(childId);
  const entry = childSummary(state, request, child);
  if (!entry) return;
  if (entry.status !== "CASCADE_RUN_STATUS_IDLE" || entry.not_fully_idle) return;
  const file = childTranscript(state, child);
  if (!fs.existsSync(file)) return;
  const transcript = fs.readFileSync(file, "utf8");
  if (!transcript.trim()) return;
  const lines = transcript.trimEnd().split("\n");
  const steps: NativeStep[] = [];
  for (const [i, line] of lines.entries()) {
    try { steps.push(JSON.parse(line)); }
    catch (error) {
      if (i === lines.length - 1 && !transcript.endsWith("\n")) return;
      throw error;
    }
  }
  const initial = steps[0];
  if (initial?.source !== "SYSTEM" || initial.type !== "SYSTEM_MESSAGE" || initial.status !== "DONE" ||
      !initial.content?.includes("sender=" + request.parent + " priority=") ||
      !initial.content.includes("content=" + request.args.Prompt + "\n</SYSTEM_MESSAGE>")) {
    throw new Error("native subagent did not receive this attempt's frozen review brief");
  }
  const final = steps.at(-1);
  if (final?.type !== "PLANNER_RESPONSE" || final.source !== "MODEL" || final.status !== "DONE" || final.tool_calls?.length) {
    // agy can publish IDLE between tool steps while the child is still working.
    return;
  }
  const messages = steps.filter(step => step.type === "PLANNER_RESPONSE" && step.source === "MODEL" && step.status === "DONE")
    .flatMap(step => step.tool_calls || []).filter(call => call.name === "send_message" && call.args.Recipient === request.parent)
    .map(call => call.args.Message || "").filter(message => parseReviewVerdict(message, true) !== "INVALID_FORMAT");
  if (messages.length !== 1) throw new Error("expected one native review report addressed to the parent with an ARB-VERDICT");
  const delivered = steps.some(step => step.type === "GENERIC" && step.source === "MODEL" && step.status === "DONE" &&
    step.content?.split("\n").includes("Message sent to " + JSON.stringify(request.parent) + "."));
  if (!delivered) throw new Error("agy did not confirm delivery of the native review report");
  const { selected, generated, labels } = conversationModels(state, child, false);
  const observed = selected[0] || null;
  const verified = selected.length === 1 && labels.every(label => label === observed) &&
    generated.length === 1 && generated[0] === request.generationModel;
  return { exitCode: verified ? 0 : 4, replyText: messages[0]!, engineSessionId: child, observedModel: observed,
    errorMessage: verified ? null : "MODEL_MISMATCH: native generation metadata differs from the verified host route",
    modelEvidence: { provider: "agy-native", model: observed || "", responseModel: generated[0] || null,
      reportedModels: selected, resolutionLabels: labels, turnCompleted: true } };
}
