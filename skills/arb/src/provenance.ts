import type { AttemptRecord } from "./db.ts";
import path from "node:path";
import { classifyModelFamily, type ModelFamily } from "./config.ts";
import { fileChanges, type FileDelta, type FileMap } from "./inputs.ts";

export type WriterHistory =
  & Pick<
    AttemptRecord,
    | "attempt_id"
    | "worktree"
    | "task_id"
    | "requested_model"
    | "observed_model"
    | "status"
    | "start_tree_hash"
    | "end_tree_hash"
    | "base_rev"
    | "engine_pid"
    | "launch_pid"
  >
  & { changes: string | null; start_inputs: string | null; end_inputs: string | null };

// Rewind transitions when the exact baseline is seen again, even after several
// intermediate attempts. A writer that starts at the restored state is new work.
function retainedHistory(rows: WriterHistory[]): WriterHistory[] {
  const kept: WriterHistory[] = [];
  const atState = new Map<string, number>();
  function visit(tree: string | null, inputs: string | null) {
    if (!tree) return;
    const key = tree + "/" + (inputs ?? "");
    const index = atState.get(key);
    if (index !== undefined && index < kept.length) {
      kept.length = index;
      for (const [state, pos] of atState) if (pos > index) atState.delete(state);
    }
    atState.set(key, kept.length);
  }
  for (const row of rows) {
    visit(row.start_tree_hash, row.start_inputs);
    if (
      row.start_tree_hash && row.start_tree_hash === row.end_tree_hash && row.start_inputs === row.end_inputs
    ) continue;
    if (!row.start_tree_hash && !row.engine_pid && row.launch_pid && row.status !== "completed") continue;
    kept.push(row);
    visit(row.end_tree_hash, row.end_inputs);
  }
  return kept;
}

export function contributingFamilies(
  rows: WriterHistory[],
  latest: AttemptRecord,
  base: FileMap,
  current: FileMap,
) {
  const families = new Set<ModelFamily>();
  const unknown = new Map<string, { count: number; examples: string[] }>();
  const include = (w: Pick<WriterHistory, "attempt_id" | "requested_model" | "observed_model">, file: string) => {
    const requested = classifyModelFamily(w.requested_model);
    const observed = w.observed_model ? classifyModelFamily(w.observed_model) : "other";
    families.add(requested);
    families.add(observed);
    if (requested === "other" || observed === "other") {
      const entry = unknown.get(w.attempt_id) ?? { count: 0, examples: [] };
      entry.count++;
      if (entry.examples.length < 3) entry.examples.push(file);
      unknown.set(w.attempt_id, entry);
    }
  };
  include(latest, "(current writer)");
  type Step = { value: string | null; writer?: WriterHistory };
  const paths = new Map<string, Step[]>();
  for (const [name, old] of fileChanges(base, current)) paths.set(name, [{ value: old }]);
  function move(stack: Step[], value: string | null, writer?: WriterHistory) {
    const prior = stack.findIndex((step) => step.value === value);
    if (prior >= 0) stack.length = prior + 1;
    else stack.push({ value, writer });
  }
  // A submodule and its parent have separate snapshot hashes and rollback histories.
  const byRoot = new Map<string, WriterHistory[]>();
  for (const row of rows) {
    const group = byRoot.get(row.worktree);
    if (group) group.push(row);
    else byRoot.set(row.worktree, [row]);
  }
  const retained = new Set([...byRoot.values()].flatMap(retainedHistory));
  for (const row of rows) {
    if (!retained.has(row)) continue;
    if (row.changes === null) {
      // Historical or crashed attempts with no path evidence remain conservative.
      if (row.task_id === latest.task_id || paths.size) include(row, "(historical file evidence unavailable)");
      continue;
    }
    for (const [name, before, after] of JSON.parse(row.changes) as FileDelta[]) {
      const ignored = name.startsWith("\0");
      const file = path.resolve(row.worktree, ignored ? name.slice(1) : name);
      const rel = path.relative(latest.worktree, file);
      const stack = paths.get(ignored ? "\0" + rel : rel);
      if (stack) {
        move(stack, before);
        move(stack, after, row);
      }
    }
  }
  for (const [name, stack] of paths) {
    move(stack, current[name] ?? null);
    const label = name.startsWith("\0") ? "ignored input " + JSON.stringify(name.slice(1)) : JSON.stringify(name);
    for (const step of stack) if (step.writer) include(step.writer, label);
  }
  return { families, unknown };
}
