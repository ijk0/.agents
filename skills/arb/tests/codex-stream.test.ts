import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReviewBrief, deriveArtifactPaths } from "../src/brief.ts";
import { ArbDatabase } from "../src/db.ts";
import {
  createCodexOutput,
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

describe("Worker result log policy", () => {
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
});

describe("Codex result logging and session persistence", () => {
  test("a locked session update preserves the rest of the batch and finalizes from the stream", () => {
    const db = new ArbDatabase(workspaceRoot);
    const writer = new ArbDatabase(workspaceRoot);
    try {
      const paths = deriveArtifactPaths(path.join(workspaceRoot, "verify-task.md"));
      const attemptId = "verify-attempt";
      db.createAttempt({
        ...paths,
        attemptId,
        taskId: "verify-task",
        projectSlug: "verify-project",
        worktree: workspaceRoot,
        role: "implement",
        engine: "codex",
        requestedModel: "gpt-6.2-sol",
        requestedEffort: "max",
        permissionMode: "workspace-write",
      });

      const output = createCodexOutput({
        resultPath: paths.resultPath,
        lastMsgFile: path.join(db.logsDir, `${attemptId}.codex-last.md`),
        maxSummaryBytes: DEFAULT_COMMAND_SUMMARY_BYTES,
        onSession: (sid, model) => db.updateAttemptSession(attemptId, sid, model),
      });
      const command = "cat <<'EOF'\n" + "val row = 1234567890\n".repeat(1600) + "EOF";
      const item = { id: "item_1", type: "command_execution", command };
      const fullReply =
        "# Worker Final Report\n\n" + "- Completed contract table verification item.\n".repeat(120);
      const batch = [
        { type: "thread.started", thread_id: "session-1", model: "gpt-6.2-sol-20261201" },
        { type: "turn.started" },
        { type: "item.started", item: { ...item, status: "in_progress" } },
        { type: "item.completed", item: { ...item, status: "completed", exit_code: 0 } },
        { type: "item.completed", item: { type: "agent_message", text: fullReply } },
        { type: "turn.completed" },
      ];

      db.db.exec("PRAGMA busy_timeout = 0");
      writer.db.transaction(() => {
        output.onStdout(Buffer.from(batch.map((event) => JSON.stringify(event)).join("\n") + "\n"));
        expect(db.getAttempt(attemptId)?.engine_session_id).toBeNull();
      }).immediate();

      const result = output.finish(0);
      expect(result.exitCode).toBe(0);
      expect(result.errorMessage).toBeNull();
      const finalized = db.finalizeAttempt({ attemptId, ...result });
      expect(finalized.status).toBe("completed");
      expect(finalized.engine_session_id).toBe("session-1");
      expect(finalized.observed_model).toBe("gpt-6.2-sol-20261201");
      expect(fs.readFileSync(paths.replyPath, "utf8")).toBe(fullReply);

      const log = fs.readFileSync(paths.resultPath, "utf8");
      expect(Buffer.byteLength(log, "utf8")).toBeLessThan(2048);
      expect(log).toContain("[arb:codex] session update failed: database is locked");
      expect(log).toContain("[codex:thread.started] session=session-1 model=gpt-6.2-sol-20261201");
      expect(log).toContain("[codex:cmd] id=item_1 status=in_progress cmd=");
      expect(log).toContain("[codex:cmd] id=item_1 status=completed exit=0");
      expect(log).toContain("[codex:turn.completed]");
      expect(log).toContain("[arb:codex] done exit=0 session=session-1 observed=gpt-6.2-sol-20261201");
    } finally {
      writer.close();
      db.close();
    }
  });

  test("prefers the final message file and flushes an unterminated last event", () => {
    const lastMsgFile = path.join(workspaceRoot, "last.md");
    const resultPath = path.join(workspaceRoot, "verify.result.md");
    const output = createCodexOutput({
      resultPath,
      lastMsgFile,
      maxSummaryBytes: DEFAULT_COMMAND_SUMMARY_BYTES,
    });
    output.onStderr(Buffer.from("diagnostic notice\n"));
    output.onStdout(
      Buffer.from(
        '{"type":"item.completed","item":{"type":"agent_message","text":"progress"}}\n' +
          '{"type":"turn.completed"}',
      ),
    );
    fs.writeFileSync(lastMsgFile, "final report\n", "utf8");

    expect(output.finish(0).replyText).toBe("final report");
    expect(fs.existsSync(lastMsgFile)).toBe(false);
    const log = fs.readFileSync(resultPath, "utf8");
    expect(log).toContain("[codex:stderr] diagnostic notice");
    expect(log).toContain("[codex:turn.completed]");
  });
});
