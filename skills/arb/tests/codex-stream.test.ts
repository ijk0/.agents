import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReviewBrief } from "../src/brief.ts";
import { ArbDatabase } from "../src/db.ts";
import {
  createCodexStreamTracker,
  stripShellLauncher,
  summarizeCodexCommand,
  truncateUtf8Bytes,
} from "../src/engines/codex.ts";
import {
  DEFAULT_COMMAND_SUMMARY_BYTES,
  RESULT_LOG_WORKER_RULE,
  buildWorkerPreamble,
} from "../src/engines/types.ts";

const SKILL_DIR = path.resolve(import.meta.dir, "..");
const ARB_BIN = path.join(SKILL_DIR, "bin", "arb");

let workspaceRoot = "";

beforeEach(() => {
  workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "arb-result-log-")));
});

afterEach(() => {
  fs.rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("Codex command single-line summary and UTF-8 byte budget", () => {
  test("unwraps single- and double-quoted shell launcher prefixes without breaking multi-segment quotes", () => {
    expect(stripShellLauncher("/bin/zsh -lc 'cat CLAUDE.md'")).toBe("cat CLAUDE.md");
    expect(
      stripShellLauncher("/bin/zsh -lc 'rg '\\''M4T|换片'\\'' docs/plan.md'"),
    ).toBe("rg 'M4T|换片' docs/plan.md");
    expect(
      stripShellLauncher('/bin/bash -lc "echo \\"hello\\" && ls -la"'),
    ).toBe('echo "hello" && ls -la');
    expect(
      stripShellLauncher("/bin/zsh -lc '/path/with space/java' -cp 'a.jar:b.jar'"),
    ).toBe("'/path/with space/java' -cp 'a.jar:b.jar'");
    expect(stripShellLauncher("git status -sb")).toBe("git status -sb");
  });

  test("truncates strictly within 160 UTF-8 bytes on whole Unicode codepoint boundaries", () => {
    const chineseCmd = `/bin/zsh -lc "rg -n 'M4T实验室近场作业整改方案|黑匣子写盘隔离与换片容量预算校验|超时退役判定' ${"docs/2026-12-14-M4T实验室近场作业整改方案.md ".repeat(4)}"`;
    for (let budget = 24; budget <= DEFAULT_COMMAND_SUMMARY_BYTES; budget += 1) {
      const { summary, omittedBytes } = summarizeCodexCommand(chineseCmd, budget);
      expect(Buffer.byteLength(summary, "utf8")).toBeLessThanOrEqual(budget);
      expect(summary.includes("\uFFFD")).toBe(false);
      expect(summary.includes("\n")).toBe(false);
      expect(omittedBytes).toBeGreaterThan(0);
      expect(summary.endsWith("…")).toBe(true);
    }

    const emojiInput = `echo ${"🚀".repeat(60)}`;
    const truncated = truncateUtf8Bytes(emojiInput, 25);
    expect(Buffer.byteLength(truncated.text, "utf8")).toBeLessThanOrEqual(25);
    expect(truncated.text.includes("\uFFFD")).toBe(false);
  });

  test("collapses multi-kilobyte heredocs into a single bounded 160-byte summary", () => {
    const heredocBody = Array.from(
      { length: 400 },
      (_, idx) => `    fun probeStep${idx}(payload: String): Boolean = payload.isNotEmpty()`,
    ).join("\n");
    const raw = `/bin/zsh -lc "cat > /private/tmp/probe.kt <<'EOF'\n${heredocBody}\nEOF"`;

    const { summary, omittedBytes } = summarizeCodexCommand(raw, DEFAULT_COMMAND_SUMMARY_BYTES);
    expect(summary.includes("\n")).toBe(false);
    expect(summary.startsWith("cat > /private/tmp/probe.kt <<'EOF' fun probeStep0")).toBe(true);
    expect(Buffer.byteLength(summary, "utf8")).toBeLessThanOrEqual(DEFAULT_COMMAND_SUMMARY_BYTES);
    expect(omittedBytes).toBeGreaterThan(20_000);
  });
});

describe("Codex stream tracker lifecycle deduplication and signal preservation", () => {
  test("deduplicates clean command completions while retaining ID, status, exit code, and failure context", () => {
    const sessions: Array<{ sid: string; model: string | null }> = [];
    const tracker = createCodexStreamTracker({
      maxSummaryBytes: DEFAULT_COMMAND_SUMMARY_BYTES,
      onSession: (sid, model) => sessions.push({ sid, model }),
    });

    const longClasspathCmd = `/bin/zsh -lc 'kotlinc -cp "${"/Users/dev/.gradle/caches/modules-2/files-2.1/org.jetbrains.kotlin/kotlin-stdlib.jar:".repeat(30)}" ProbeTest.kt'`;

    const lines: string[] = [];
    const feed = (event: unknown) => {
      lines.push(...tracker.consumeLine(typeof event === "string" ? event : JSON.stringify(event)));
    };

    feed({ type: "thread.started", thread_id: "sess-001", model: "gpt-6.3-astra" });
    feed({ type: "item.started", item: { id: "rs_1", type: "reasoning" } });
    feed({ type: "item.completed", item: { id: "rs_1", type: "reasoning" } });
    feed({ type: "turn.started" });

    // Clean command: started -> updated -> completed (exit=0)
    feed({
      type: "item.started",
      item: {
        id: "item_10",
        type: "command_execution",
        command: longClasspathCmd,
        status: "in_progress",
      },
    });
    feed({
      type: "item.updated",
      item: {
        id: "item_10",
        type: "command_execution",
        command: longClasspathCmd,
        aggregated_output: "compiling...\n",
        status: "in_progress",
      },
    });
    feed({
      type: "item.completed",
      item: {
        id: "item_10",
        type: "command_execution",
        command: longClasspathCmd,
        exit_code: 0,
        status: "completed",
      },
    });

    // Failing command: completed line retains cmd summary for single-line rg diagnosis
    feed({
      type: "item.started",
      item: {
        id: "item_11",
        type: "command_execution",
        command: "/bin/zsh -lc 'java -cp out ProbeRunner'",
        status: "in_progress",
      },
    });
    feed({
      type: "item.completed",
      item: {
        id: "item_11",
        type: "command_execution",
        command: "/bin/zsh -lc 'java -cp out ProbeRunner'",
        exit_code: 2,
        status: "failed",
      },
    });

    // File change + agent message + turn completion
    feed({
      type: "item.completed",
      item: {
        id: "fc_1",
        type: "file_change",
        status: "completed",
        changes: [{ kind: "update", path: "src/engines/codex.ts" }],
      },
    });
    const fullReply = `Detailed conclusion:\n${"- verified row\n".repeat(120)}ARB-VERDICT: ACCEPT`;
    feed({ type: "item.started", item: { id: "msg_1", type: "agent_message", text: "" } });
    feed({
      type: "item.completed",
      item: { id: "msg_1", type: "agent_message", text: fullReply },
    });
    feed({ type: "turn.completed" });

    expect(sessions).toEqual([{ sid: "sess-001", model: "gpt-6.3-astra" }]);
    expect(lines).toContain("[codex:thread.started] session=sess-001 model=gpt-6.3-astra");
    expect(lines).toContain("[codex:turn.started]");
    expect(lines).toContain("[codex:turn.completed]");
    expect(lines).toContain(`[codex:agent_message] (${fullReply.length} chars)`);

    // Bare reasoning / agent_message item.started lines are filtered out
    expect(lines.some((l) => l === "[codex:item.started]" || l === "[codex:item.completed]")).toBe(
      false,
    );

    const item10Lines = lines.filter((l) => l.includes("id=item_10"));
    expect(item10Lines).toHaveLength(2);
    expect(item10Lines[0]).toMatch(/^\[codex:cmd\] id=item_10 status=in_progress cmd="kotlinc -cp .*…" \(\+\d+B\)$/);
    expect(item10Lines[1]).toBe("[codex:cmd] id=item_10 status=completed exit=0");

    const item11Lines = lines.filter((l) => l.includes("id=item_11"));
    expect(item11Lines).toHaveLength(2);
    expect(item11Lines[0]).toBe('[codex:cmd] id=item_11 status=in_progress cmd="java -cp out ProbeRunner"');
    expect(item11Lines[1]).toBe(
      '[codex:cmd] id=item_11 status=failed exit=2 cmd="java -cp out ProbeRunner"',
    );

    expect(lines).toContain(
      '[codex:file_change] id=fc_1 status=completed files="update:src/engines/codex.ts"',
    );
    expect(tracker.snapshot().lastStreamReply).toBe(fullReply);
    expect(tracker.snapshot().turnCompleted).toBe(true);
  });

  test("preserves error events, turn.failed messages, and pairs synthetic command IDs when item.id is absent", () => {
    const tracker = createCodexStreamTracker({ maxSummaryBytes: DEFAULT_COMMAND_SUMMARY_BYTES });
    const out = [
      ...tracker.consumeLine(
        JSON.stringify({
          type: "item.started",
          item: { type: "command_execution", command: "ls -la" },
        }),
      ),
      ...tracker.consumeLine(
        JSON.stringify({
          type: "item.completed",
          item: { type: "command_execution", command: "ls -la", exit_code: 0 },
        }),
      ),
      ...tracker.consumeLine(JSON.stringify({ type: "error", message: "sandbox socket denied" })),
      ...tracker.consumeLine(
        JSON.stringify({ type: "turn.failed", error: { message: "rate limit reached" } }),
      ),
    ];

    expect(out[0]).toBe('[codex:cmd] id=cmd_1 status=in_progress cmd="ls -la"');
    expect(out[1]).toBe("[codex:cmd] id=cmd_1 status=completed exit=0");
    expect(out[2]).toContain("[codex:error]");
    expect(out[2]).toContain("sandbox socket denied");
    expect(out[3]).toContain("[codex:turn.failed]");
    expect(tracker.snapshot().turnFailure).toBe("rate limit reached");
  });
});

describe("Worker .result.md prohibition and end-to-end arb run integration", () => {
  test("worker preambles and review briefs forbid default .result.md reads while allowing targeted rg on failures", () => {
    const roPreamble = buildWorkerPreamble({
      worktree: "/repo/tree",
      permissionMode: "read-only",
      scratchDir: "/tmp/arb-ro-1",
    });
    const rwPreamble = buildWorkerPreamble({
      worktree: "/repo/tree",
      permissionMode: "workspace-write",
    });

    expect(roPreamble).toContain("STRICT READ-ONLY");
    expect(roPreamble).toContain("$TMPDIR (/tmp/arb-ro-1)");
    expect(roPreamble).toContain(RESULT_LOG_WORKER_RULE);
    expect(rwPreamble).not.toContain("STRICT READ-ONLY");
    expect(rwPreamble).toContain(RESULT_LOG_WORKER_RULE);

    const briefsDir = path.join(workspaceRoot, "briefs");
    fs.mkdirSync(briefsDir, { recursive: true });
    const implBrief = path.join(briefsDir, "impl.md");
    const reviewBrief = path.join(briefsDir, "impl-review.md");
    fs.writeFileSync(implBrief, "# Feature Brief\n\nDeliver change.\n", "utf8");

    buildReviewBrief({
      skillDir: SKILL_DIR,
      implBriefPath: implBrief,
      scope: "working tree changes",
      outPath: reviewBrief,
    });

    const reviewContent = fs.readFileSync(reviewBrief, "utf8");
    expect(reviewContent).toContain("Do not read `*.result.md` execution logs by default");
    expect(reviewContent).toContain("-g '!*.result.md'");
    expect(reviewContent).toContain("targeted `rg`");
  });

  test("arb run keeps .result.md compact on 30KB heredoc commands while preserving full .reply.md and model/error metadata", () => {
    const arbHome = path.join(workspaceRoot, "arb-home");
    const repoDir = path.join(workspaceRoot, "repo");
    const binDir = path.join(workspaceRoot, "bin");
    fs.mkdirSync(arbHome, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    spawnSync("git", ["init", "-q"], { cwd: repoDir });
    spawnSync("git", ["config", "user.email", "verify@example.com"], { cwd: repoDir });
    spawnSync("git", ["config", "user.name", "Verify"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Integration Repo\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: repoDir });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const promptCaptureFile = path.join(workspaceRoot, "captured-prompt.txt");
    const codexReplayBin = path.join(binDir, "codex-stream-fixture");
    fs.writeFileSync(
      codexReplayBin,
      `#!/usr/bin/env bun
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "debug" && args[1] === "models") {
  console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }, { slug: "gpt-6.3-astra" }] }));
  process.exit(0);
}
const prompt = await new Response(Bun.stdin.stream()).text();
fs.writeFileSync(${JSON.stringify(promptCaptureFile)}, prompt, "utf8");

const bigHeredoc = "/bin/zsh -lc \\"cat > /private/tmp/chunk.kt <<'EOF'\\n" + "val row = 1234567890 // M4T实验室黑匣子写盘隔离\\n".repeat(650) + "EOF\\"";
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
const fullReply = "# Worker Final Report\\n\\n" + "- Completed contract table verification item.\\n".repeat(120) + "\\nARB-VERDICT: ACCEPT";

console.error("codex diagnostic notice: warming sandbox");
console.log(JSON.stringify({ type: "thread.started", thread_id: "01a2-real-session", model: "gpt-6.2-sol-20261201" }));
console.log(JSON.stringify({ type: "turn.started" }));
console.log(JSON.stringify({ type: "item.started", item: { id: "item_1", type: "command_execution", command: bigHeredoc, status: "in_progress" } }));
console.log(JSON.stringify({ type: "item.updated", item: { id: "item_1", type: "command_execution", command: bigHeredoc, aggregated_output: "writing...", status: "in_progress" } }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: bigHeredoc, exit_code: 0, status: "completed" } }));
console.log(JSON.stringify({ type: "item.started", item: { id: "item_2", type: "command_execution", command: "/bin/zsh -lc 'kotlinc Missing.kt'", status: "in_progress" } }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "command_execution", command: "/bin/zsh -lc 'kotlinc Missing.kt'", exit_code: 1, status: "failed" } }));
console.log(JSON.stringify({ type: "item.completed", item: { id: "msg_1", type: "agent_message", text: fullReply } }));
console.log(JSON.stringify({ type: "turn.completed" }));
if (outFile) fs.writeFileSync(outFile, fullReply, "utf8");
`,
      { mode: 0o755 },
    );

    const briefPath = path.join(arbHome, "briefs", "verify-task.md");
    fs.mkdirSync(path.dirname(briefPath), { recursive: true });
    fs.writeFileSync(briefPath, "# Verify Task\n\nRun checks.\n", "utf8");

    const res = spawnSync(
      process.execPath,
      [ARB_BIN, "run", "--role", "implement", "--task", "verify-task", "--brief", briefPath, "-C", repoDir, "--json"],
      {
        cwd: repoDir,
        encoding: "utf8",
        env: {
          ...process.env,
          ARB_HOME: arbHome,
          ARB_NO_COLOR: "1",
          ARB_CODEX_BIN: codexReplayBin,
        },
      },
    );

    expect(res.status).toBe(0);
    const capturedPrompt = fs.readFileSync(promptCaptureFile, "utf8");
    expect(capturedPrompt).toContain(RESULT_LOG_WORKER_RULE);

    const resultPath = briefPath.replace(/\.md$/, ".result.md");
    const replyPath = briefPath.replace(/\.md$/, ".reply.md");
    const resultContent = fs.readFileSync(resultPath, "utf8");
    const replyContent = fs.readFileSync(replyPath, "utf8");

    // 30+ KB heredoc command (previously >60 KB duplicated) now produces a <2 KB .result.md
    expect(Buffer.byteLength(resultContent, "utf8")).toBeLessThan(2048);
    expect(resultContent).toContain("[arb] attempt-id:");
    expect(resultContent).toContain("model=gpt-6.2-sol effort=max mode=workspace-write");
    expect(resultContent).toContain("[arb:codex] spawn ");
    expect(resultContent).toContain("[codex:thread.started] session=01a2-real-session model=gpt-6.2-sol-20261201");
    expect(resultContent).toContain("[codex:stderr] codex diagnostic notice: warming sandbox");
    expect(resultContent).toContain("[codex:cmd] id=item_1 status=completed exit=0");
    expect(resultContent).toContain('[codex:cmd] id=item_2 status=failed exit=1 cmd="kotlinc Missing.kt"');
    expect(resultContent).toContain(
      "[arb:codex] done exit=0 session=01a2-real-session observed=gpt-6.2-sol-20261201",
    );
    expect(resultContent).toContain("[arb] finished attempt=");

    // Full .reply.md is completely untouched and untruncated (finalizeAttempt appends trailing newline)
    const expectedReply =
      "# Worker Final Report\n\n" +
      "- Completed contract table verification item.\n".repeat(120) +
      "\nARB-VERDICT: ACCEPT\n";
    expect(replyContent).toBe(expectedReply);
    expect(Buffer.byteLength(replyContent, "utf8")).toBeGreaterThan(5000);

    const db = new ArbDatabase(arbHome);
    const attempts = db.listAttempts({ taskId: "verify-task" });
    db.close();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.observed_model).toBe("gpt-6.2-sol-20261201");
    expect(attempts[0]!.engine_session_id).toBe("01a2-real-session");
  });
});
