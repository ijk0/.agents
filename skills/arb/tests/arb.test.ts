import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ArbDatabase, type GateRecord } from "../src/db.ts";

const SKILL_DIR = path.resolve(import.meta.dir, "..");
const ARB_BIN = path.join(SKILL_DIR, "bin", "arb");

let tempRoot = "";
let arbHome = "";
let repoDir = "";
let binDir = "";

function writeExecutable(filePath: string, script: string): string {
  fs.writeFileSync(filePath, script, { mode: 0o755 });
  return filePath;
}

function arbEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {
    ...process.env,
    ARB_HOME: arbHome,
    ARB_NO_COLOR: "1",
    ARB_CODEX_BIN: path.join(binDir, "mock-codex"),
    ARB_CLAUDE_BIN: path.join(binDir, "mock-claude"),
    ARB_AGY_BIN: path.join(binDir, "mock-agy"),
    ARB_PI_BIN: path.join(binDir, "mock-pi"),
  };
  delete clean.ARB_ACTIVE_WORKER;
  delete clean.ARB_AGY_WORKER;
  return { ...clean, ...extra };
}

function runArb(args: string[], extraEnv?: Record<string, string>, input?: string) {
  return spawnSync(process.execPath, [ARB_BIN, ...args], {
    cwd: repoDir,
    env: arbEnv(extraEnv),
    encoding: "utf8",
    input,
  });
}

function writeBrief(name: string, body = "# Task Brief\n\nDeliver the requested change.\n"): string {
  const dir = path.join(arbHome, "briefs", "test");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.md`);
  fs.writeFileSync(file, body, "utf8");
  return file;
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "arb-slim-"));
  arbHome = path.join(tempRoot, "arb-home");
  repoDir = path.join(tempRoot, "repo");
  binDir = path.join(tempRoot, "bin");
  fs.mkdirSync(arbHome, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  spawnSync("git", ["init", "-q"], { cwd: repoDir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  spawnSync("git", ["add", "."], { cwd: repoDir });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

  // Mock Codex CLI
  writeExecutable(
    path.join(binDir, "mock-codex"),
    `#!/usr/bin/env bun
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "debug" && args[1] === "models" && args.includes("--bundled")) {
  console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }, { slug: "gpt-6.2-astra" }] }));
  process.exit(0);
}
const stdin = await new Response(Bun.stdin.stream()).text();
const behavior = process.env.MOCK_BEHAVIOR || "ok";
if (behavior === "sleep") {
  await Bun.sleep(10000);
}
if (behavior === "fail") {
  console.error("mock codex error");
  process.exit(2);
}
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
const sid = process.env.MOCK_SESSION_ID || "11111111-2222-3333-4444-555555555555";
const model = process.env.MOCK_OBSERVED_MODEL || "gpt-6.2-relay-backend";
const reply = behavior === "empty"
  ? ""
  : (process.env.MOCK_REPLY ?? \`Codex done args=\${JSON.stringify(args)} promptLen=\${stdin.length}\\nARB-VERDICT: ACCEPT\`);

if (process.env.MOCK_EDIT_FILE) {
  fs.writeFileSync(process.env.MOCK_EDIT_FILE, "modified\\n", "utf8");
}

console.log(JSON.stringify({ type: "thread.started", thread_id: sid, model }));
console.log(JSON.stringify({ type: "turn.started" }));
if (reply) {
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: reply } }));
}
console.log(JSON.stringify({ type: "turn.completed" }));
if (outFile && reply) {
  fs.writeFileSync(outFile, reply, "utf8");
}
process.exit(0);
`,
  );

  // Mock Claude CLI
  writeExecutable(
    path.join(binDir, "mock-claude"),
    `#!/usr/bin/env bun
const args = process.argv.slice(2);
const stdin = await new Response(Bun.stdin.stream()).text();
const reply = process.env.MOCK_REPLY ?? \`Claude reply args=\${args.join(" ")} len=\${stdin.length}\`;
console.log(JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-sonnet-5-5-20261001" } }));
console.log(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  result: reply,
}));
`,
  );

  // Mock Antigravity (agy) CLI (supports both /usage and -p worker runs)
  writeExecutable(
    path.join(binDir, "mock-agy"),
    `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.includes("/usage")) {
  console.log(JSON.stringify({
    command: {
      data: {
        groups: [{
          name: "Gemini",
          buckets: [{
            id: "gemini-5h",
            name: "Gemini 5h",
            window: "5h",
            remaining_fraction: Number(process.env.MOCK_QUOTA_FRAC ?? "0.75"),
            reset_time: new Date(Date.now() + 1800_000).toISOString(),
          }]
        }]
      }
    }
  }));
  process.exit(0);
}
const reply = process.env.MOCK_REPLY ?? \`Agy reply args=\${args.join(" ")}\`;
console.log(JSON.stringify({ event: "init", init: { model: "gemini-4-carbon-high" } }));
console.log(JSON.stringify({
  event: "result",
  result: {
    status: "SUCCESS",
    conversation_id: "99999999-8888-7777-6666-555555555555",
    model: "gemini-4-carbon-high",
    response: reply,
  }
}));
`,
  );

  // Mock Pi CLI
  writeExecutable(
    path.join(binDir, "mock-pi"),
    `#!/usr/bin/env bun
const args = process.argv.slice(2);
const stdin = await new Response(Bun.stdin.stream()).text();
const reply = process.env.MOCK_REPLY ?? \`Pi reply args=\${args.join(" ")} len=\${stdin.length}\`;
console.log(JSON.stringify({ type: "session", id: "pi-sess-1" }));
console.log(JSON.stringify({
  type: "agent_end",
  messages: [{
    role: "assistant",
    provider: "custom-relay",
    model: "deepseek-v4-custom",
    stopReason: "stop",
    content: [{ type: "text", text: reply }],
  }]
}));
`,
  );
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("arb streamlined Fable-GPT orchestration", () => {
  test("config defaults all primary implementation & review roles to Codex (sol/astra)", () => {
    const res = runArb(["config", "--json"]);
    expect(res.status).toBe(0);
    const data = JSON.parse(res.stdout);
    expect(data.config.roles.implement).toEqual({
      engine: "codex",
      model: "gpt-6.2-sol",
      effort: "max",
      sandbox: "workspace-write",
    });
    expect(data.config.roles.explore).toEqual({
      engine: "codex",
      model: "gpt-6.2-astra",
      effort: "xhigh",
      sandbox: "read-only",
    });
    expect(data.config.roles.design_review).toEqual({
      engine: "codex",
      model: "gpt-6.2-astra",
      effort: "max",
      sandbox: "read-only",
    });
    expect(data.config.roles.cold_review).toEqual({
      engine: "codex",
      model: "gpt-6.2-astra",
      effort: "xhigh",
      sandbox: "read-only",
    });

    const bad = runArb(["set", "role", "implement", "codex:gpt-6.2-sol@ultra"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("ultra");
  });

  test("run dispatches Codex natively without model-mismatch or verdict-format policing", () => {
    // Relay reports a different backend model name and free-form prose without ARB-VERDICT
    const design = runArb(
      [
        "run",
        "--role",
        "design_review",
        "--task",
        "w1a",
        "--submit",
        "design.md",
        "--json",
      ],
      {
        MOCK_OBSERVED_MODEL: "gpt-6.2-astra-internal-20261201",
        MOCK_REPLY: "## P0\n- Fix epoch ABA check before implementing.\n(Free-form design review without marker)",
      },
      "# Design Review\nCheck the contract table.\n",
    );
    expect(design.status).toBe(0);
    const payload = JSON.parse(design.stdout);
    expect(payload.attempts).toHaveLength(1);
    const att = payload.attempts[0];
    expect(att.status).toBe("completed");
    expect(att.verdict).toBeNull();
    expect(att.observed_model).toBe("gpt-6.2-astra-internal-20261201");
    expect(fs.readFileSync(att.reply_path, "utf8")).toContain("Fix epoch ABA check");
  });

  test("run supports --input-file, --recover idempotency, --resume, --fork, and empty-reply exit 3", () => {
    const extraInput = path.join(tempRoot, "context.txt");
    fs.writeFileSync(extraInput, "CONTRACT_ROW_42", "utf8");
    const implBrief = writeBrief("impl", "# Implement W1\n");

    const first = runArb(
      [
        "run",
        "--role",
        "implement",
        "--task",
        "w1",
        "--brief",
        implBrief,
        "--input-file",
        extraInput,
        "--json",
      ],
      { MOCK_EDIT_FILE: path.join(repoDir, "feature.txt") },
    );
    expect(first.status).toBe(0);
    const firstAtt = JSON.parse(first.stdout).attempts[0];
    expect(firstAtt.status).toBe("completed");
    const firstReply = fs.readFileSync(firstAtt.reply_path, "utf8");
    expect(firstReply).toContain('"-s","workspace-write"');
    const cachedCatalog = path.join(arbHome, "cache", "codex-bundled-models.json");
    expect(fs.existsSync(cachedCatalog)).toBe(true);
    expect(firstReply).toContain(JSON.stringify(`model_catalog_json=${JSON.stringify(cachedCatalog)}`));

    // --recover attaches to the already-completed attempt without re-running
    const recovered = runArb(
      ["run", "--role", "implement", "--task", "w1", "--brief", implBrief, "--recover", "--json"],
      { MOCK_BEHAVIOR: "fail" },
    );
    expect(recovered.status).toBe(0);
    expect(JSON.parse(recovered.stdout).attempts[0].attempt_id).toBe(firstAtt.attempt_id);

    // --resume passes top-level -s workspace-write before resume <sid>
    const fixBrief = writeBrief("fix1", "# Fix 1\n");
    const resumed = runArb([
      "run",
      "--role",
      "implement",
      "--task",
      "w1",
      "--resume",
      firstAtt.attempt_id,
      "--brief",
      fixBrief,
      "--json",
    ]);
    expect(resumed.status).toBe(0);
    const resumedReply = fs.readFileSync(JSON.parse(resumed.stdout).attempts[0].reply_path, "utf8");
    expect(resumedReply).toContain('"resume"');
    expect(resumedReply).toContain(firstAtt.engine_session_id);

    // Empty reply triggers exit 3 false-completion guard
    const emptyBrief = writeBrief("empty", "# Empty test\n");
    const emptyRes = runArb(
      ["run", "--role", "explore", "--task", "w1-empty", "--brief", emptyBrief],
      { MOCK_BEHAVIOR: "empty" },
    );
    expect(emptyRes.status).toBe(3);
    expect(emptyRes.stderr).toContain("EMPTY_REPLY");
  });

  test("single-writer lock blocks concurrent writers, allows concurrent readers, and self-heals dead PIDs", async () => {
    const w1 = writeBrief("writer1");
    const w2 = writeBrief("writer2");
    const r1 = writeBrief("reader1");

    const detachRes = runArb(
      ["run", "--role", "implement", "--task", "t1", "--brief", w1, "--detach", "--json"],
      { MOCK_BEHAVIOR: "sleep" },
    );
    expect(detachRes.status).toBe(0);
    const activeWriter = JSON.parse(detachRes.stdout);

    // Second concurrent writer in same worktree is blocked
    const blocked = runArb(["run", "--role", "implement", "--task", "t2", "--brief", w2]);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain("WRITE_LOCKED");

    // Concurrent read-only explore succeeds while writer is running
    const reader = runArb(["run", "--role", "explore", "--task", "t-read", "--brief", r1]);
    expect(reader.status).toBe(0);

    // Cancel active writer and confirm worktree unlocks immediately
    const cancelRes = runArb(["cancel", activeWriter.attempt_id]);
    expect(cancelRes.status).toBe(0);

    const unblocked = runArb(["run", "--role", "implement", "--task", "t2", "--brief", w2]);
    expect(unblocked.status).toBe(0);
  });

  test("arb review runs single-leg Codex Astra (works without .reply.md) and enforces hard 2-round cap", () => {
    // Host-committed code with NO worker .reply.md file
    const implBrief = writeBrief("w1b-impl", "# W1B Motion Policy v6\n");
    expect(fs.existsSync(implBrief.replace(/\.md$/, ".reply.md"))).toBe(false);

    // Round 1: routine cold_review (xhigh)
    const r1 = runArb(
      ["review", "--task", "w1b", "--brief", implBrief, "--json"],
      { MOCK_REPLY: "1. Blocker: missing check.\nARB-VERDICT: REJECT" },
    );
    expect(r1.status).toBe(0);
    const r1Json = JSON.parse(r1.stdout);
    expect(r1Json.attempts).toHaveLength(1);
    expect(r1Json.attempts[0].role).toBe("cold_review");
    expect(r1Json.attempts[0].requested_effort).toBe("xhigh");
    expect(r1Json.attempts[0].verdict).toBe("REJECT");

    // A failed review attempt does NOT consume the round budget
    const failedAttempt = runArb(
      ["review", "--task", "w1b", "--brief", implBrief],
      { MOCK_BEHAVIOR: "fail" },
    );
    expect(failedAttempt.status).toBe(2);

    // Round 2: --important upgrades effort to max
    const r2 = runArb(
      ["review", "--task", "w1b", "--brief", implBrief, "--important", "--json"],
      { MOCK_REPLY: "Still 1 blocker on tracker.\nARB-VERDICT: REJECT" },
    );
    expect(r2.status).toBe(0);
    const r2Json = JSON.parse(r2.stdout);
    expect(r2Json.attempts[0].requested_effort).toBe("max");
    expect(r2Json.attempts[0].verdict).toBe("REJECT");

    // Round 3: automatically blocked by hard 2-round cap (exit 2, REVIEW_ROUND_LIMIT)
    const r3Blocked = runArb(["review", "--task", "w1b", "--brief", implBrief]);
    expect(r3Blocked.status).toBe(2);
    expect(r3Blocked.stderr).toContain("REVIEW_ROUND_LIMIT");

    // Direct `arb run --role cold_review` on the same task also honors the 2-round cap
    const directBlocked = runArb([
      "run",
      "--role",
      "cold_review",
      "--task",
      "w1b",
      "--brief",
      implBrief,
    ]);
    expect(directBlocked.status).toBe(2);
    expect(directBlocked.stderr).toContain("REVIEW_ROUND_LIMIT");

    // Explicit --max-rounds 3 override works when user explicitly authorizes another round
    const r3Allowed = runArb(
      ["review", "--task", "w1b", "--brief", implBrief, "--max-rounds", "3", "--json"],
      { MOCK_REPLY: "no blockers found\nARB-VERDICT: ACCEPT" },
    );
    expect(r3Allowed.status).toBe(0);
    expect(JSON.parse(r3Allowed.stdout).attempts[0].verdict).toBe("ACCEPT");

    // Standalone `arb run --role cold_review` on a fresh task works directly without REVIEW_NOT_STARTED
    const standalone = runArb(
      ["run", "--role", "cold_review", "--task", "standalone-audit", "--brief", implBrief, "--json"],
      { MOCK_REPLY: "Clean diff.\nARB-VERDICT: ACCEPT" },
    );
    expect(standalone.status).toBe(0);
    expect(JSON.parse(standalone.stdout).attempts[0].verdict).toBe("ACCEPT");
  });

  test("lightweight Claude, agy, and Pi engine adapters run without Seatbelt sandboxing", () => {
    const bClaude = writeBrief("claude-ro");
    const claudeRes = runArb([
      "run",
      "--role",
      "explore",
      "--engine",
      "claude",
      "--model",
      "claude-sonnet-5-5",
      "--effort",
      "max",
      "--brief",
      bClaude,
      "--json",
    ]);
    expect(claudeRes.status).toBe(0);
    const claudeReply = fs.readFileSync(JSON.parse(claudeRes.stdout).attempts[0].reply_path, "utf8");
    expect(claudeReply).toContain("--disallowedTools Edit,Write,NotebookEdit,Agent,Task");

    const bAgy = writeBrief("agy-ro");
    const agyRes = runArb([
      "run",
      "--role",
      "audit",
      "--engine",
      "agy",
      "--model",
      "gemini-4-carbon",
      "--effort",
      "high",
      "--brief",
      bAgy,
      "--json",
    ]);
    expect(agyRes.status).toBe(0);
    expect(JSON.parse(agyRes.stdout).attempts[0].status).toBe("completed");

    const bPi = writeBrief("pi-ro");
    const piRes = runArb([
      "run",
      "--role",
      "explore",
      "--engine",
      "pi",
      "--model",
      "deepseek/deepseek-flash",
      "--effort",
      "high",
      "--brief",
      bPi,
      "--json",
    ]);
    expect(piRes.status).toBe(0);
    const piAtt = JSON.parse(piRes.stdout).attempts[0];
    expect(piAtt.status).toBe("completed");
    expect(piAtt.observed_model).toBe("custom-relay/deepseek-v4-custom");
  });

  test("unsandboxed host gate inherits host env, verifies JUnit XML freshness, and enforces timeout", async () => {
    const externalDir = path.join(tempRoot, "external-cache");
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, "dep.txt"), "ok", "utf8");

    const reportDir = path.join(repoDir, "build", "test-results");
    fs.mkdirSync(reportDir, { recursive: true });

    // Passing gate reading outside repo + generating 2 fresh TEST-*.xml reports
    const passGate = runArb(
      [
        "gate",
        "--task",
        "w1",
        "--report-dir",
        "build/test-results",
        "--expect-reports",
        "2",
        "--json",
        "--",
        "sh",
        "-c",
        `cat "${path.join(externalDir, "dep.txt")}" >/dev/null && echo "<testsuite/>" > build/test-results/TEST-A.xml && echo "<testsuite/>" > build/test-results/TEST-B.xml && echo "BUILD SUCCESSFUL: 42 tests completed"`,
      ],
    );
    expect(passGate.status).toBe(0);
    const gateData = JSON.parse(passGate.stdout);
    expect(gateData.gate.status).toBe("passed");
    expect(gateData.gate.fresh_reports).toBe(2);
    expect(gateData.summaryLines.join("\n")).toContain("BUILD SUCCESSFUL");

    // Stale XML detection when --report-dir is requested and an old XML remains untouched
    const staleXml = path.join(reportDir, "TEST-Old.xml");
    fs.writeFileSync(staleXml, "<testsuite/>", "utf8");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(staleXml, past, past);

    const staleGate = runArb([
      "gate",
      "--task",
      "w1",
      "--report-dir",
      "build/test-results",
      "--expect-reports",
      "1",
      "--",
      "sh",
      "-c",
      "echo '<testsuite/>' > build/test-results/TEST-A.xml",
    ]);
    expect(staleGate.status).toBe(1);
    expect(staleGate.stderr).toContain("STALE_TEST_REPORT");

    // Without --report-dir / --expect-reports, targeted scripts do NOT fail on unrelated old XMLs
    const plainGate = runArb(["gate", "--task", "w1", "--", "sh", "-c", "echo 'targeted check ok'"]);
    expect(plainGate.status).toBe(0);

    // Timeout enforcement returns 124
    const timeoutGate = runArb([
      "gate",
      "--task",
      "w1",
      "--timeout",
      "0.3",
      "--",
      "sh",
      "-c",
      "sleep 5",
    ]);
    expect(timeoutGate.status).toBe(124);
    expect(timeoutGate.stderr).toContain("GATE_TIMEOUT");

    // Concurrent gate mutex
    const slowGate = spawn(
      process.execPath,
      [ARB_BIN, "gate", "--task", "w1", "--", "sh", "-c", "sleep 2"],
      { cwd: repoDir, env: arbEnv(), stdio: "ignore" },
    );
    await Bun.sleep(250);
    const lockedGate = runArb(["gate", "--task", "w1", "--", "sh", "-c", "echo hi"]);
    expect(lockedGate.status).toBe(1);
    expect(lockedGate.stderr).toContain("GATE_LOCKED");
    slowGate.kill("SIGTERM");
    await new Promise<void>((resolve) => slowGate.once("exit", () => resolve()));
  });

  test("quota, hooks, --fallback-codex, handoff, and legacy state.db compatibility work seamlessly", () => {
    // Seed a legacy-shaped state.db with extra historical tables/columns
    const dbPath = path.join(arbHome, "state.db");
    const legacy = new Database(dbPath, { create: true });
    legacy.exec(`
      CREATE TABLE tasks (task_id TEXT, project_slug TEXT, worktree TEXT, status TEXT, created_at TEXT, updated_at TEXT);
      CREATE TABLE defect_hits (id INTEGER PRIMARY KEY, project_slug TEXT, task_id TEXT, subsystem TEXT, kind TEXT, note TEXT, hit_count INTEGER, created_at TEXT);
    `);
    legacy.close();

    // Quota command
    const quota = runArb(["quota", "--json"], { MOCK_QUOTA_FRAC: "0.02" });
    expect(quota.status).toBe(0);
    expect(JSON.parse(quota.stdout).buckets[0].id).toBe("gemini-5h");

    // Pre-invocation hook warns below 4%
    const hook = runArb(
      ["hook", "pre-invocation"],
      { MOCK_QUOTA_FRAC: "0.02" },
      JSON.stringify({
        conversationId: "2258e3b0-f63a-4b38-835d-e03b27e65ef9",
        workspacePaths: [repoDir],
        modelName: "gemini-4-carbon-high",
      }),
    );
    expect(hook.status).toBe(0);
    expect(hook.stdout).toContain("ARB QUOTA GUARD");

    // --fallback-codex switches an agy role to Codex when 5h quota is 0%
    runArb(["set", "role", "audit", "agy-carbon-high"]);
    const bAudit = writeBrief("fallback-audit");
    const fallback = runArb(
      ["run", "--role", "audit", "--brief", bAudit, "--fallback-codex", "--json"],
      { MOCK_QUOTA_FRAC: "0" },
    );
    expect(fallback.status).toBe(0);
    expect(fallback.stderr).toContain("auto-routing");
    expect(JSON.parse(fallback.stdout).attempts[0].engine).toBe("codex");

    // Handoff bundle generation
    const handoff = runArb(["handoff", "codex-astra", "--no-launch", "--json"]);
    expect(handoff.status).toBe(0);
    const handoffData = JSON.parse(handoff.stdout);
    expect(fs.existsSync(handoffData.handoffPath)).toBe(true);
  });

  test("regression 1: blocks concurrent in-flight cold_review and normalizes wave-impl/fix1/fix2 to the same task", () => {
    const impl = writeBrief("20261209-wave-impl", "# Wave Impl\n");
    const fix1 = writeBrief("20261209-wave-fix1", "# Wave Fix 1\n");
    const fix2 = writeBrief("20261209-wave-fix2", "# Wave Fix 2\n");

    // Round 1 without --task -> inferred task_id = "wave"
    const r1 = runArb(["review", "--brief", impl, "--json"], {
      MOCK_REPLY: "Blocker: race in lock.\nARB-VERDICT: REJECT",
    });
    expect(r1.status).toBe(0);
    expect(JSON.parse(r1.stdout).attempts[0].task_id).toBe("wave");

    // Round 2 launched detached (still running) using wave-fix1.md without --task -> same "wave"
    const r2Detached = runArb(["review", "--brief", fix1, "--detach", "--json"], {
      MOCK_BEHAVIOR: "sleep",
    });
    expect(r2Detached.status).toBe(0);
    const r2Att = JSON.parse(r2Detached.stdout).attempt;
    expect(r2Att.task_id).toBe("wave");

    // Concurrent dispatch while Round 2 is in flight must be rejected (REVIEW_IN_FLIGHT)
    const concurrent = runArb(["review", "--brief", fix2]);
    expect(concurrent.status).toBe(2);
    expect(concurrent.stderr).toContain("REVIEW_IN_FLIGHT");

    // Cancel sleeping Round 2, then run Round 2 to completion
    expect(runArb(["cancel", r2Att.attempt_id]).status).toBe(0);
    const r2Done = runArb(["review", "--brief", fix1, "--json"], {
      MOCK_REPLY: "Blocker: second finding.\nARB-VERDICT: REJECT",
    });
    expect(r2Done.status).toBe(0);
    expect(JSON.parse(r2Done.stdout).attempts[0].task_id).toBe("wave");

    // Round 3 via wave-fix2.md without --task must hit REVIEW_ROUND_LIMIT
    const r3Blocked = runArb(["review", "--brief", fix2]);
    expect(r3Blocked.status).toBe(2);
    expect(r3Blocked.stderr).toContain("REVIEW_ROUND_LIMIT");

    // Custom --task on initial implement is inherited across --resume and arb review when --task is omitted
    const customImpl = writeBrief("20261209-alpha-v1", "# Alpha\n");
    const customFix = writeBrief("20261209-beta-patch", "# Alpha Patch\n");
    const w1 = runArb([
      "run",
      "--role",
      "implement",
      "--task",
      "custom-track",
      "--brief",
      customImpl,
      "--json",
    ]);
    expect(w1.status).toBe(0);
    const w1Att = JSON.parse(w1.stdout).attempts[0];
    const w2 = runArb([
      "run",
      "--role",
      "implement",
      "--resume",
      w1Att.attempt_id,
      "--brief",
      customFix,
      "--json",
    ]);
    expect(w2.status).toBe(0);
    expect(JSON.parse(w2.stdout).attempts[0].task_id).toBe("custom-track");
    const revInherited = runArb(["review", "--brief", customFix, "--json"]);
    expect(revInherited.status).toBe(0);
    expect(JSON.parse(revInherited.stdout).attempts[0].task_id).toBe("custom-track");
  });

  test("regression 2: Round 2 review brief automatically includes Round 1 findings, reproductions, and fix delta", () => {
    const impl = writeBrief("20261209-tracker-impl", "# Tracker Impl\n");
    const fix1 = writeBrief("20261209-tracker-fix1", "# Tracker Fix 1\nFix disk-skip bug.\n");

    const head1 = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).stdout.trim();
    const r1 = runArb(["review", "--task", "tracker", "--brief", impl, "--json"], {
      MOCK_REPLY:
        "1. Blocker — disk 6 skipped at 132 mm spacing with 1.8x response. Repro: run fixture 132mm.\nARB-VERDICT: REJECT",
    });
    expect(r1.status).toBe(0);

    // Commit a fix on HEAD before Round 2
    fs.writeFileSync(path.join(repoDir, "tracker.txt"), "fixed\n", "utf8");
    spawnSync("git", ["add", "tracker.txt"], { cwd: repoDir });
    spawnSync("git", ["commit", "-q", "-m", "fix tracker"], { cwd: repoDir });
    const head2 = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).stdout.trim();

    // Round 2 without --extra-file must automatically embed Round 1 findings and git diff head1..head2
    const r2 = runArb(["review", "--task", "tracker", "--brief", fix1, "--json"], {
      MOCK_REPLY: "Verified fixed.\nARB-VERDICT: ACCEPT",
    });
    expect(r2.status).toBe(0);
    const r2Data = JSON.parse(r2.stdout);
    const r2BriefText = fs.readFileSync(r2Data.reviewBrief, "utf8");
    expect(r2BriefText).toContain("Prior Review Round #1 Findings & Reproductions");
    expect(r2BriefText).toContain("disk 6 skipped at 132 mm spacing with 1.8x response");
    expect(r2BriefText).toContain(`git diff ${head1} ${head2}`);
    expect(r2BriefText).toContain("This is a follow-up review");
  });

  test("regression 3: read-only Codex worker gets a writable per-attempt TMPDIR while keeping repo read-only", () => {
    const brief = writeBrief("ro-probe", "# Read-only probe\n");
    // Mock Codex verifies TMPDIR exists, is writable, and permissions.arb-ro.filesystem grants write to it
    writeExecutable(
      path.join(binDir, "mock-codex"),
      `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const tmp = process.env.TMPDIR || "";
if (!tmp || !fs.existsSync(tmp)) throw new Error("missing TMPDIR");
const probeDir = path.join(tmp, "compiled-probe");
fs.mkdirSync(probeDir, { recursive: true });
fs.writeFileSync(path.join(probeDir, "out.txt"), "probe-ok", "utf8");
const outIdx = args.indexOf("-o");
const reply = JSON.stringify({ tmp, args });
console.log(JSON.stringify({ type: "thread.started", thread_id: "ro-sid" }));
console.log(JSON.stringify({ type: "turn.completed" }));
if (outIdx >= 0) fs.writeFileSync(args[outIdx + 1], reply, "utf8");
`,
    );

    const res = runArb(["run", "--role", "explore", "--task", "ro-check", "--brief", brief, "--json"]);
    expect(res.status).toBe(0);
    const att = JSON.parse(res.stdout).attempts[0];
    const info = JSON.parse(fs.readFileSync(att.reply_path, "utf8")) as {
      tmp: string;
      args: string[];
    };
    expect(info.args).toContain('default_permissions="arb-ro"');
    expect(info.args).not.toContain("read-only");
    expect(
      info.args.some(
        (a) =>
          a.includes('permissions.arb-ro.filesystem={":root"="read",') &&
          a.includes(`${JSON.stringify(info.tmp)}="write"`),
      ),
    ).toBe(true);
    // Dedicated scratch directory is cleaned up after attempt exits
    expect(fs.existsSync(info.tmp)).toBe(false);

    // Live macOS verification against the real codex sandbox binary if installed
    const realCodex = Bun.which("codex");
    if (process.platform === "darwin" && realCodex) {
      const liveScratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "arb-live-ro-")));
      try {
        const probe = spawnSync(
          realCodex,
          [
            "sandbox",
            "-C",
            fs.realpathSync(repoDir),
            "-P",
            "arb-ro",
            "-c",
            `permissions.arb-ro.filesystem={":root"="read",${JSON.stringify(liveScratch)}="write"}`,
            "-c",
            "permissions.arb-ro.network.enabled=false",
            "--",
            "/bin/sh",
            "-c",
            'mkdir -p "$TMPDIR/sub" && echo ok > "$TMPDIR/sub/f" && (touch ./repo-should-fail 2>/dev/null && exit 9 || true)',
          ],
          { env: { ...process.env, TMPDIR: liveScratch }, encoding: "utf8" },
        );
        expect(probe.status).toBe(0);
        expect(fs.readFileSync(path.join(liveScratch, "sub", "f"), "utf8").trim()).toBe("ok");
        expect(fs.existsSync(path.join(repoDir, "repo-should-fail"))).toBe(false);
      } finally {
        fs.rmSync(liveScratch, { recursive: true, force: true });
      }
    }
  });

  test("regression 4: gate invalidates result when HEAD advances before the gate exits", () => {
    const commitA = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).stdout.trim();

    // Gate command passes its assertion on commit A, then commits B before exiting 0
    const res = runArb([
      "gate",
      "--task",
      "head-drift",
      "--json",
      "--",
      "sh",
      "-c",
      'echo "assertion passed on A" && echo "b" > b.txt && git add b.txt && git commit -q -m "commit B"',
    ]);
    expect(res.status).toBe(1);
    const data = JSON.parse(res.stdout);
    const commitB = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).stdout.trim();
    expect(commitB).not.toBe(commitA);
    expect(data.gate.status).toBe("failed");
    expect(data.gate.start_tree_hash).toBe(commitA);
    expect(data.gate.tree_hash).toBe(commitB);
    expect(data.gate.error_message).toContain("HEAD_CHANGED");
  });
});

describe("gate process groups", () => {
  type LockRow = {
    worktree: string;
    lock_kind: "gate" | "write";
    owner_id: string;
    pid: number;
    pgid: number | null;
  };
  type GateChild = Bun.Subprocess<"ignore", "pipe", "pipe">;
  type ReadLock = () => LockRow | undefined;

  const testTimeout = 12_000;
  const dbPath = () => path.join(arbHome, "state.db");

  function readState<T>(read: (db: Database) => T): T {
    const db = new Database(dbPath(), { readonly: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  }

  function locks(): LockRow[] {
    return readState((db) => db.query<LockRow, []>("SELECT * FROM worktree_locks").all());
  }

  function recordedGate(gateId: string): GateRecord | null {
    return readState((db) => db.query<GateRecord, [string]>("SELECT * FROM gates WHERE gate_id = ?").get(gateId));
  }

  async function observe<T>(description: string, sample: () => T | null | undefined | false): Promise<T> {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      const value = sample();
      if (value) return value;
      await Bun.sleep(10);
    }
    throw new Error(`Timed out waiting for ${description}`);
  }

  function groupExists(pgid: number): boolean {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return false;
      if (code === "EPERM") return true;
      throw err;
    }
  }

  function fixturePid(file: string): number | null {
    if (!fs.existsSync(file)) return null;
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
  }

  function nestedRoot(): string {
    const sub = path.join(repoDir, "sub");
    expect(spawnSync("git", ["init", "-q", sub]).status).toBe(0);
    return fs.realpathSync(sub);
  }

  function gateArgs(command: string[], flags: string[] = []): string[] {
    return ["gate", "--json", ...flags, "--", ...command];
  }

  function passingGate(flags: string[] = []) {
    return runArb(gateArgs(["/usr/bin/true"], flags));
  }

  async function withGate(
    command: string[],
    verify: (child: GateChild, readLock: ReadLock) => Promise<void>,
    options: { flags?: string[]; holdFile?: string; groupFile?: string; preload?: string } = {},
  ): Promise<void> {
    new ArbDatabase(arbHome).close();
    const preloadArgs = options.preload ? ["--preload", options.preload] : [];
    const child = Bun.spawn([process.execPath, ...preloadArgs, ARB_BIN, ...gateArgs(command, options.flags)], {
      cwd: repoDir,
      env: arbEnv(options.holdFile ? { ARB_TEST_GATE_HOLD_FILE: options.holdFile } : undefined),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let pgid: number | null = null;
    const readLock = () => {
      const lock = locks().find((row) => row.lock_kind === "gate" && row.pid === child.pid);
      pgid = lock?.pgid ?? pgid;
      return lock;
    };
    try {
      await verify(child, readLock);
    } finally {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await child.exited;
      } finally {
        readLock();
        const groupFile = options.groupFile ?? (options.holdFile ? `${options.holdFile}.ready` : undefined);
        const group = pgid ?? (groupFile ? fixturePid(groupFile) : null);
        if (group !== null) {
          try {
            process.kill(-group, "SIGKILL");
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
          }
          await observe("fixture process group to exit", () => !groupExists(group));
        }
      }
    }
  }

  async function finishedGate(child: GateChild, cliStatus: number): Promise<GateRecord> {
    await observe("gate CLI to exit", () => child.exitCode !== null || child.signalCode !== null);
    expect(await child.exited).toBe(cliStatus);
    expect(child.signalCode).toBeNull();
    const output = JSON.parse(await new Response(child.stdout).text()) as { gate: GateRecord };
    return output.gate;
  }

  // The launcher is the group leader now. Ask the OS for the fixture's PGID.
  const printGroupId = `
import { dlopen } from "bun:ffi";
const library = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
const libc = dlopen(library, { getpgrp: { args: [], returns: "i32" } });
console.log(libc.symbols.getpgrp());
`;

  function heldBuild(resistTerm = false, reportGroup = true) {
    const ready = path.join(tempRoot, "build.ready");
    const release = path.join(tempRoot, "build.release");
    const termAck = path.join(tempRoot, "build.term");
    const script = [
      ...(resistTerm ? [`trap 'printf "TERM\n" > "$3"' TERM`] : []),
      reportGroup ? '"$4" --no-env-file --config=/dev/null -e "$5" > "$1" || exit 1' : 'printf "%s\\n" "$$" > "$1"',
      'while [ ! -e "$2" ]; do sleep 0.02; done',
    ].join("\n");
    const command = ["/bin/sh", "-c", script, "build", ready, release, termAck, process.execPath, printGroupId];
    return { ready, release, termAck, command };
  }

  function descendantBuild(leaderWaits: boolean, resistTerm = true) {
    const groupFile = path.join(tempRoot, "build.pgid");
    const descendant = heldBuild(resistTerm, false);
    const script = [
      '"$3" --no-env-file --config=/dev/null -e "$4" > "$1" || exit 1',
      'child_ready=$2',
      'shift 4',
      '"$@" </dev/null >/dev/null 2>&1 &',
      'while [ ! -s "$child_ready" ]; do sleep 0.02; done',
      leaderWaits ? "wait" : "exit 0",
    ].join("\n");
    const command = [
      "/bin/sh", "-c", script, "leader", groupFile, descendant.ready, process.execPath, printGroupId, ...descendant.command,
    ];
    return { groupFile, descendant, command };
  }

  function markerCommand(marker: string): string[] {
    return ["/bin/sh", "-c", ': > "$1"', "build", marker];
  }

  test("gate lock: overlapping-root second gate is GATE_LOCKED while first runs", async () => {
    const sub = nestedRoot();
    const build = heldBuild();
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("build readiness", () => fixturePid(build.ready));
      const lock = readLock()!;
      expect(lock).toMatchObject({ worktree: fs.realpathSync(repoDir), pid: child.pid, pgid });
      expect(lock.worktree).not.toBe(sub);
      expect(recordedGate(lock.owner_id)?.status).toBe("running");
      const second = passingGate(["-C", sub]);
      expect(second.status).toBe(1);
      expect(second.stderr).toContain("GATE_LOCKED");
      expect(readState((db) => db.query("SELECT gate_id FROM gates").all())).toHaveLength(1);
      fs.writeFileSync(build.release, "");
      expect((await finishedGate(child, 0)).status).toBe("passed");
    }, { groupFile: build.ready });
  }, testTimeout);

  test("gate launcher: command does not run before go", async () => {
    const holdFile = path.join(tempRoot, "hold");
    const marker = path.join(tempRoot, "ran");
    await withGate(markerCommand(marker), async (child, readLock) => {
      const launcher = await observe("launcher readiness", () => fixturePid(`${holdFile}.ready`));
      const lock = readLock()!;
      expect(lock).toMatchObject({ pid: child.pid, pgid: null });
      expect(recordedGate(lock.owner_id)?.status).toBe("running");
      expect(groupExists(launcher)).toBe(true);
      expect(fs.existsSync(marker)).toBe(false);
      fs.writeFileSync(holdFile, "");
      expect((await finishedGate(child, 0)).status).toBe("passed");
      expect(fs.existsSync(marker)).toBe(true);
    }, { holdFile });
  }, testTimeout);

  test("gate lock: lock row records build pgid after bind", async () => {
    const build = heldBuild();
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("build readiness", () => fixturePid(build.ready));
      const lock = readLock()!;
      expect(lock.pid).toBe(child.pid);
      expect(lock.pgid).toBe(pgid);
      expect(lock.pgid).not.toBe(lock.pid);
      expect(groupExists(pgid)).toBe(true);
      fs.writeFileSync(build.release, "");
      expect((await finishedGate(child, 0)).gate_id).toBe(lock.owner_id);
    }, { groupFile: build.ready });
  }, testTimeout);

  test("gate launcher: failed bind prevents command execution", async () => {
    const holdFile = path.join(tempRoot, "hold");
    const marker = path.join(tempRoot, "ran");
    await withGate(markerCommand(marker), async (child, readLock) => {
      const launcher = await observe("launcher readiness", () => fixturePid(`${holdFile}.ready`));
      const lock = readLock()!;
      const db = new Database(dbPath());
      try {
        expect(db.run("DELETE FROM worktree_locks WHERE owner_id = ?", [lock.owner_id]).changes).toBe(1);
      } finally {
        db.close();
      }
      fs.writeFileSync(holdFile, "");
      const gate = await finishedGate(child, 1);
      expect(gate).toMatchObject({ gate_id: lock.owner_id, status: "failed", exit_code: 1 });
      expect(gate.error_message).toStartWith("GATE_LOCK_LOST:");
      expect(recordedGate(lock.owner_id)).toEqual(gate);
      expect(fs.existsSync(marker)).toBe(false);
      expect(groupExists(launcher)).toBe(false);
    }, { holdFile });
  }, testTimeout);

  test("gate launcher: SIGKILL before bind prevents command execution", async () => {
    const sub = nestedRoot();
    const holdFile = path.join(tempRoot, "hold");
    const marker = path.join(tempRoot, "ran");
    await withGate(markerCommand(marker), async (child, readLock) => {
      const launcher = await observe("launcher readiness", () => fixturePid(`${holdFile}.ready`));
      const lock = readLock()!;
      expect(lock.pgid).toBeNull();
      child.kill("SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      await observe("launcher to exit on EOF", () => !groupExists(launcher));
      expect(readLock()).toEqual(lock);
      expect(passingGate(["-C", sub]).status).toBe(0);
      expect(readLock()).toBeUndefined();
      expect(fs.existsSync(marker)).toBe(false);
    }, { holdFile });
  }, testTimeout);

  test("gate launcher: interrupt after reservation prevents command execution", async () => {
    const holdFile = path.join(tempRoot, "hold");
    const marker = path.join(tempRoot, "ran");
    await withGate(markerCommand(marker), async (child, readLock) => {
      const launcher = await observe("launcher readiness", () => fixturePid(`${holdFile}.ready`));
      const lock = readLock()!;
      expect(lock.pgid).toBeNull();
      child.kill("SIGTERM");
      const gate = await finishedGate(child, 143);
      expect(gate).toMatchObject({ status: "failed", exit_code: 143, error_message: "GATE_INTERRUPTED: SIGTERM" });
      expect(recordedGate(lock.owner_id)).toEqual(gate);
      expect(groupExists(launcher)).toBe(false);
      expect(readLock()).toBeUndefined();
      expect(fs.existsSync(marker)).toBe(false);
    }, { holdFile });

    // Queue SIGTERM inside the reservation transaction to exercise the post-bind yield.
    const preload = path.join(tempRoot, "interrupt-reservation.ts");
    fs.writeFileSync(preload, `
import { ArbDatabase } from ${JSON.stringify(path.join(SKILL_DIR, "src", "db.ts"))};
const recordGateStart = ArbDatabase.prototype.recordGateStart;
ArbDatabase.prototype.recordGateStart = function(options) {
  recordGateStart.call(this, options);
  process.kill(process.pid, "SIGTERM");
};
`);
    await withGate(markerCommand(marker), async (child, readLock) => {
      const gate = await finishedGate(child, 143);
      expect(gate).toMatchObject({ status: "failed", exit_code: 143, error_message: "GATE_INTERRUPTED: SIGTERM" });
      expect(recordedGate(gate.gate_id)).toEqual(gate);
      expect(readLock()).toBeUndefined();
      expect(fs.existsSync(marker)).toBe(false);
    }, { preload });
  }, testTimeout);

  test("gate lock: no lock row remains after normal completion", () => {
    const result = runArb(gateArgs([
      "/bin/sh", "-c", 'printf "%s\\n" "$1"; printf "stderr\\n" >&2', "build", "two words",
    ]));
    expect(result.status).toBe(0);
    const { gate, summaryLines } = JSON.parse(result.stdout);
    expect(gate).toMatchObject({ status: "passed", exit_code: 0 });
    expect(fs.readFileSync(gate.log_path, "utf8")).toBe("two words\nstderr\n");
    expect(summaryLines).toEqual(["two words", "stderr"]);
    expect(locks()).toEqual([]);
  });

  test("gate lock: same-group descendant retains lock after leader exit", async () => {
    const sub = nestedRoot();
    const build = descendantBuild(false);
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("leader PID", () => fixturePid(build.groupFile));
      const descendantPid = await observe("descendant readiness", () => fixturePid(build.descendant.ready));
      expect(descendantPid).not.toBe(pgid);
      await observe("descendant to acknowledge TERM after leader exit", () => fs.existsSync(build.descendant.termAck));
      expect(groupExists(pgid)).toBe(true);
      expect(readLock()?.pgid).toBe(pgid);
      const overlapping = passingGate(["-C", sub]);
      expect(overlapping.status).toBe(1);
      expect(overlapping.stderr).toContain("GATE_LOCKED");
      expect(await finishedGate(child, 0)).toMatchObject({ status: "passed", exit_code: 0 });
      expect(groupExists(pgid)).toBe(false);
      expect(readLock()).toBeUndefined();
    }, { groupFile: build.groupFile });
  }, testTimeout);

  test("gate timeout: TERM-resistant descendant is killed before lock release", async () => {
    const build = descendantBuild(true);
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("leader PID", () => fixturePid(build.groupFile));
      await observe("descendant readiness", () => fixturePid(build.descendant.ready));
      await observe("descendant TERM acknowledgment", () => fs.existsSync(build.descendant.termAck));
      expect(groupExists(pgid)).toBe(true);
      expect(readLock()?.pgid).toBe(pgid);
      const gate = await finishedGate(child, 124);
      expect(gate).toMatchObject({ status: "failed", exit_code: 124, error_message: "GATE_TIMEOUT" });
      expect(groupExists(pgid)).toBe(false);
      expect(readLock()).toBeUndefined();
    }, { flags: ["--timeout", "0.6"], groupFile: build.groupFile });
  }, testTimeout);

  test("gate timeout: deadline stays armed while a TERM-resistant child outlives a wrapper that exited 0", async () => {
    const build = descendantBuild(false);
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("build PGID", () => fixturePid(build.groupFile));
      await observe("descendant TERM acknowledgment after wrapper exit", () => fs.existsSync(build.descendant.termAck));
      expect(readLock()?.pgid).toBe(pgid);
      expect(groupExists(pgid)).toBe(true);
      const gate = await finishedGate(child, 124);
      expect(gate).toMatchObject({ status: "failed", exit_code: 124, error_message: "GATE_TIMEOUT" });
      expect(groupExists(pgid)).toBe(false);
      expect(readLock()).toBeUndefined();
    }, { flags: ["--timeout", "0.6"], groupFile: build.groupFile });
  }, testTimeout);

  test.each([
    { signal: "SIGTERM", code: 143 },
    { signal: "SIGINT", code: 130 },
    { signal: "SIGHUP", code: 129 },
  ] as const)("gate lock: SIGTERM/SIGINT/SIGHUP to gate CLI kills build group then releases lock ($signal)", async ({
    signal, code,
  }) => {
    const build = descendantBuild(true, false);
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("leader PID", () => fixturePid(build.groupFile));
      await observe("descendant readiness", () => fixturePid(build.descendant.ready));
      const lock = readLock()!;
      expect(lock.pgid).toBe(pgid);
      expect(groupExists(pgid)).toBe(true);
      child.kill(signal);
      const gate = await finishedGate(child, code);
      expect(gate).toMatchObject({ status: "failed", exit_code: code, error_message: `GATE_INTERRUPTED: ${signal}` });
      expect(recordedGate(lock.owner_id)).toEqual(gate);
      expect(groupExists(pgid)).toBe(false);
      expect(readLock()).toBeUndefined();
    }, { groupFile: build.groupFile });
  }, testTimeout);

  test("gate lock: second signal escalates to SIGKILL for a build that ignores SIGTERM", async () => {
    const build = heldBuild(true);
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("build readiness", () => fixturePid(build.ready));
      expect(readLock()?.pgid).toBe(pgid);
      const termSentAt = performance.now();
      child.kill("SIGTERM");
      await observe("TERM acknowledgment", () => fs.existsSync(build.termAck));
      expect(groupExists(pgid)).toBe(true);
      expect(readLock()?.pgid).toBe(pgid);
      child.kill("SIGINT");
      const gate = await finishedGate(child, 143);
      expect(performance.now() - termSentAt).toBeLessThan(1200);
      expect(gate).toMatchObject({ status: "failed", exit_code: 143, error_message: "GATE_INTERRUPTED: SIGTERM" });
      expect(groupExists(pgid)).toBe(false);
      expect(readLock()).toBeUndefined();
    }, { groupFile: build.ready });
  }, testTimeout);

  test("gate shutdown: first shutdown cause wins", async () => {
    const build = heldBuild(true);
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("build readiness", () => fixturePid(build.ready));
      expect(readLock()?.pgid).toBe(pgid);
      await observe("TERM from timeout to reach the build", () => fs.existsSync(build.termAck));
      expect(groupExists(pgid)).toBe(true);
      child.kill("SIGHUP");
      const gate = await finishedGate(child, 124);
      expect(gate).toMatchObject({ status: "failed", exit_code: 124, error_message: "GATE_TIMEOUT" });
      expect(groupExists(pgid)).toBe(false);
      expect(readLock()).toBeUndefined();
    }, { flags: ["--timeout", "0.6"], groupFile: build.ready });
  }, testTimeout);

  test("gate shutdown: expired deadline beats a later SIGHUP", async () => {
    const build = descendantBuild(false);
    const timeoutSeconds = 0.6;
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("build PGID", () => fixturePid(build.groupFile));
      await observe("descendant TERM acknowledgment after wrapper exit", () => fs.existsSync(build.descendant.termAck));
      // The deadline was armed before the wrapper started. One timeout interval
      // after this acknowledgment puts SIGHUP past it, within the TERM grace period.
      const deadlinePassedBy = performance.now() + timeoutSeconds * 1000;
      await observe("gate deadline to have elapsed", () => performance.now() >= deadlinePassedBy);
      expect(groupExists(pgid)).toBe(true);
      expect(readLock()?.pgid).toBe(pgid);
      child.kill("SIGHUP");
      const gate = await finishedGate(child, 124);
      expect(gate).toMatchObject({ status: "failed", exit_code: 124, error_message: "GATE_TIMEOUT" });
      expect(groupExists(pgid)).toBe(false);
      expect(readLock()).toBeUndefined();
    }, { flags: ["--timeout", String(timeoutSeconds)], groupFile: build.groupFile });
  }, testTimeout);

  test("gate exit code: command exit 143 is not mapped as interruption", () => {
    const result = runArb(gateArgs(["/bin/sh", "-c", "exit 143"]));
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).gate).toMatchObject({
      status: "failed",
      exit_code: 143,
      error_message: "command exited with code 143",
    });
    expect(locks()).toEqual([]);
  });

  test("gate lock: SIGKILL of gate CLI keeps lock while orphaned build runs", async () => {
    const sub = nestedRoot();
    const build = heldBuild();
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("build readiness", () => fixturePid(build.ready));
      const lock = readLock()!;
      expect(lock.pgid).toBe(pgid);
      child.kill("SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      expect(groupExists(pgid)).toBe(true);
      const second = passingGate(["-C", sub]);
      expect(second.status).toBe(1);
      expect(second.stderr).toContain("GATE_LOCKED");
      expect(readLock()).toEqual(lock);
      expect(recordedGate(lock.owner_id)?.status).toBe("running");
    }, { groupFile: build.ready });
  }, testTimeout);

  test("gate lock: stale gate row is evicted once CLI and build are dead", async () => {
    const sub = nestedRoot();
    const build = heldBuild();
    await withGate(build.command, async (child, readLock) => {
      const pgid = await observe("build readiness", () => fixturePid(build.ready));
      const lock = readLock()!;
      expect(lock.pgid).toBe(pgid);
      child.kill("SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      expect(groupExists(pgid)).toBe(true);
      process.kill(-pgid, "SIGKILL");
      await observe("orphaned build group to be reaped", () => !groupExists(pgid));
      expect(readLock()).toEqual(lock);
      const beforeRetry = Date.now();
      expect(passingGate(["-C", sub]).status).toBe(0);
      expect(locks()).toEqual([]);
      const lost = recordedGate(lock.owner_id)!;
      expect(lost).toMatchObject({ status: "failed", exit_code: null });
      expect(lost.error_message).toStartWith("GATE_OWNER_LOST:");
      expect(lost.finished_at_ms).toBeGreaterThanOrEqual(beforeRetry);
    }, { groupFile: build.ready });
  }, testTimeout);

  test("gate status: include older lockless records without rewriting them, scoped to task and project", () => {
    const { gate } = JSON.parse(passingGate(["--task", "focus"]).stdout);
    const db = new Database(dbPath());
    try {
      db.run("UPDATE gates SET status='running', exit_code=NULL, finished_at_ms=NULL WHERE gate_id=?", [gate.gate_id]);
      for (let i = 0; i < 11; i++) {
        db.run(`INSERT INTO gates (gate_id, task_id, project_slug, worktree, command, log_path, status, started_at_ms, finished_at_ms)
                VALUES (?, 'focus', ?, ?, '[]', '', 'passed', ?, ?)`, [`done-${i}`, gate.project_slug, gate.worktree, i, i]);
      }
    } finally {
      db.close();
    }
    expect(passingGate(["--task", "other"]).status).toBe(0);
    expect(passingGate(["--task", "focus", "-C", nestedRoot()]).status).toBe(0);
    const args = ["status", "--task", "focus"];
    const { gates } = JSON.parse(runArb([...args, "--json"]).stdout);
    expect(gates.map((g: GateRecord) => g.gate_id)).toEqual([
      ...Array.from({ length: 10 }, (_, i) => `done-${10 - i}`), gate.gate_id,
    ]);
    expect(gates.at(-1)).toMatchObject({ status: "running", missing_lock: true, finished_at_ms: null });
    expect(runArb(args).stdout).toContain("unverified (missing lock)");
    expect(recordedGate(gate.gate_id)?.status).toBe("running");
  });

  test("gate lock: stale status snapshot preserves bound group", async () => {
    const state = new ArbDatabase(arbHome);
    const writer = new Database(dbPath());
    const build = heldBuild();
    const group = Bun.spawn(build.command, { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    try {
      const pgid = await observe("detached group readiness", () => fixturePid(build.ready));
      expect(pgid).toBe(group.pid);
      const deadPid = spawnSync("/usr/bin/true").pid;
      const worktree = fs.realpathSync(repoDir);
      const owner = "gate-stale-snapshot";
      writer.run(
        "INSERT INTO worktree_locks (worktree, lock_kind, owner_id, pid, acquired_at) VALUES (?, 'gate', ?, ?, ?)",
        [worktree, owner, deadPid, new Date().toISOString()],
      );
      const kill = process.kill;
      let binds = 0;
      try {
        // Advance the row after status has fetched it and just before the PID probe.
        process.kill = (pid, signal) => {
          if (pid === deadPid && signal === 0) {
            binds += writer.run("UPDATE worktree_locks SET pgid = ? WHERE owner_id = ?", [pgid, owner]).changes;
          }
          return kill.call(process, pid, signal);
        };
        state.refreshStaleRunningStates(worktree);
      } finally {
        process.kill = kill;
      }
      expect(binds).toBe(1);
      expect(groupExists(pgid)).toBe(true);
      expect(locks()).toMatchObject([{ worktree, owner_id: owner, pid: deadPid, pgid }]);
    } finally {
      state.close();
      writer.close();
      try {
        process.kill(-group.pid, "SIGKILL");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
      }
      await group.exited;
      await observe("snapshot fixture group to exit", () => !groupExists(group.pid));
    }
  }, testTimeout);

  test("gate lock: legacy five-column lock table migrates and its dead row is evicted", () => {
    const legacy = new Database(dbPath(), { create: true });
    try {
      legacy.exec(`
        CREATE TABLE worktree_locks (
          worktree TEXT NOT NULL,
          lock_kind TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          pid INTEGER NOT NULL,
          acquired_at TEXT NOT NULL,
          PRIMARY KEY (worktree, lock_kind)
        );
      `);
      const deadPid = spawnSync("/usr/bin/true").pid;
      legacy.run(
        "INSERT INTO worktree_locks VALUES (?, 'gate', 'gate-legacy', ?, ?)",
        [fs.realpathSync(repoDir), deadPid, new Date().toISOString()],
      );
    } finally {
      legacy.close();
    }
    new ArbDatabase(arbHome).close();
    expect(readState((db) => db.query("PRAGMA table_info(worktree_locks)").all())).toMatchObject([
      { name: "worktree" }, { name: "lock_kind" }, { name: "owner_id" }, { name: "pid" },
      { name: "acquired_at" }, { name: "pgid", type: "INTEGER", notnull: 0 },
    ]);
    expect(locks()).toMatchObject([{ owner_id: "gate-legacy", pgid: null }]);
    expect(passingGate().status).toBe(0);
    expect(locks()).toEqual([]);
  });

  test("gate launcher: nonexistent command fails and releases lock", () => {
    const missingCommand = path.join(tempRoot, "missing-gate-command");
    const result = runArb(gateArgs([missingCommand]));
    expect(result.status).toBe(1);
    const { gate } = JSON.parse(result.stdout);
    expect(gate).toMatchObject({ status: "failed", exit_code: 1 });
    expect(gate.error_message).toContain("ENOENT");
    const log = fs.readFileSync(gate.log_path, "utf8");
    expect(log).toContain(missingCommand);
    expect(log).toContain("ENOENT");
    expect(locks()).toEqual([]);
    expect(passingGate().status).toBe(0);
  });

  test("gate launcher: nonexistent bare command name fails with ENOENT", () => {
    const missingCommand = `arb-missing-gate-command-${crypto.randomUUID()}`;
    const result = runArb(gateArgs([missingCommand]));
    expect(result.status).toBe(1);
    const { gate } = JSON.parse(result.stdout);
    expect(gate).toMatchObject({ status: "failed", exit_code: 1 });
    expect(gate.error_message).toContain("ENOENT");
    expect(gate.error_message).toContain(missingCommand);
    expect(locks()).toEqual([]);
  });

  test("gate launcher: shebang-less executable script fails like base", () => {
    const marker = path.join(tempRoot, "no-shebang-ran");
    const script = writeExecutable(path.join(tempRoot, "no-shebang"), 'printf "ran\\n" > "$1"\nexit 0\n');
    const result = runArb(gateArgs([script, marker]));
    expect(result.status).toBe(1);
    const { gate } = JSON.parse(result.stdout);
    expect(gate).toMatchObject({ status: "failed", exit_code: 1 });
    expect(gate.error_message).toMatch(/ENOEXEC|exec format error/i);
    expect(fs.existsSync(marker)).toBe(false);
    expect(locks()).toEqual([]);
  });

  test("gate launcher: non-executable file fails with EACCES", () => {
    const script = path.join(tempRoot, "no-exec-permission");
    fs.writeFileSync(script, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    const result = runArb(gateArgs([script]));
    expect(result.status).toBe(1);
    const { gate } = JSON.parse(result.stdout);
    expect(gate).toMatchObject({ status: "failed", exit_code: 1 });
    expect(gate.error_message).toContain("EACCES");
    expect(locks()).toEqual([]);
  });

  test("gate launcher: DYLD_LIBRARY_PATH and custom env reach the command unchanged", () => {
    const libraryPath = path.join(tempRoot, "libraries");
    const customValue = "value with spaces\nand a newline";
    fs.mkdirSync(libraryPath);
    fs.writeFileSync(path.join(repoDir, ".env"), "ARB_TEST_GATE_DOTENV=project-value\n");
    const env = arbEnv({ DYLD_LIBRARY_PATH: libraryPath, ARB_TEST_CUSTOM_VAR: customValue });
    delete env.ARB_TEST_GATE_DOTENV;
    const command = [
      process.execPath, "--no-env-file", "-e",
      "console.log(JSON.stringify([process.env.DYLD_LIBRARY_PATH, process.env.ARB_TEST_CUSTOM_VAR, process.env.ARB_TEST_GATE_DOTENV]))",
    ];
    const result = spawnSync(process.execPath, ["--no-env-file", ARB_BIN, ...gateArgs(command)], {
      cwd: repoDir, env, encoding: "utf8",
    });
    expect(result.status).toBe(0);
    const { gate } = JSON.parse(result.stdout);
    expect(gate).toMatchObject({ status: "passed", exit_code: 0 });
    expect(JSON.parse(fs.readFileSync(gate.log_path, "utf8"))).toEqual([libraryPath, customValue, null]);
  });

  test("gate launcher: command killed by signal is reported like base", () => {
    const result = runArb(gateArgs([process.execPath, "-e", 'process.kill(process.pid, "SIGUSR1")']));
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).gate).toMatchObject({
      status: "failed",
      exit_code: 1,
      error_message: "gate terminated by SIGUSR1",
    });
    expect(locks()).toEqual([]);
  });

  test("gate launcher: command killed by SIGPIPE is reported like base", () => {
    const result = runArb(gateArgs(["/bin/sh", "-c", "kill -PIPE $$"]));
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).gate).toMatchObject({
      status: "failed",
      exit_code: 1,
      error_message: "gate terminated by SIGPIPE",
    });
    expect(locks()).toEqual([]);
  });

  test("gate launcher: command that exits 141 keeps its exit code", () => {
    const result = runArb(gateArgs(["/bin/sh", "-c", "exit 141"]));
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).gate).toMatchObject({
      status: "failed",
      exit_code: 141,
      error_message: "command exited with code 141",
    });
    expect(locks()).toEqual([]);
  });

  test("gate launcher: malformed target package.json does not reach the log", () => {
    const target = nestedRoot();
    fs.writeFileSync(path.join(target, "package.json"), '{\n<<<<<<< HEAD\n  "name": "left"\n=======\n  "name": "right"\n>>>>>>> other\n}\n');
    const result = runArb(gateArgs(["/bin/sh", "-c", "echo gate-ok; pwd"], ["-C", target]));
    expect(result.status).toBe(0);
    const { gate } = JSON.parse(result.stdout);
    expect(gate).toMatchObject({ status: "passed", exit_code: 0 });
    expect(fs.readFileSync(gate.log_path, "utf8")).toBe(`gate-ok\n${target}\n`);
  });

  test("gate lock: writer and gate locks are independent in both acquisition orders", async () => {
    const build = heldBuild();
    const writerReady = path.join(tempRoot, "writer.ready");
    const writerRelease = path.join(tempRoot, "writer.release");
    const heldCodex = writeExecutable(path.join(binDir, "held-codex"), `#!/bin/sh
if [ "$1" = exec ]; then
  : > "$ARB_TEST_WRITER_READY"
  while [ ! -e "$ARB_TEST_WRITER_RELEASE" ]; do sleep 0.02; done
fi
exec "$ARB_TEST_WRITER_MOCK" "$@"
`);
    const writerBrief = writeBrief("gate-writer");
    const writerArgs = ["run", "--role", "implement", "--task", "gate-writer", "--brief", writerBrief];
    await withGate(build.command, async (child, readLock) => {
      await observe("first build readiness", () => fixturePid(build.ready));
      expect(readLock()?.lock_kind).toBe("gate");
      try {
        const detached = runArb([...writerArgs, "--detach", "--json"], {
          ARB_CODEX_BIN: heldCodex,
          ARB_TEST_WRITER_MOCK: path.join(binDir, "mock-codex"),
          ARB_TEST_WRITER_READY: writerReady,
          ARB_TEST_WRITER_RELEASE: writerRelease,
        });
        expect(detached.status).toBe(0);
        const writerId = JSON.parse(detached.stdout).attempt_id as string;
        await observe("writer readiness", () => fs.existsSync(writerReady));
        expect(locks()).toContainEqual(expect.objectContaining({ lock_kind: "write", owner_id: writerId }));
        expect(readLock()?.lock_kind).toBe("gate");
        const blockedWriter = runArb(writerArgs);
        expect(blockedWriter.status).toBe(1);
        expect(blockedWriter.stderr).toContain("WRITE_LOCKED");
        fs.writeFileSync(build.release, "");
        expect((await finishedGate(child, 0)).status).toBe("passed");
        expect(locks()).toMatchObject([{ lock_kind: "write", owner_id: writerId }]);
        expect(passingGate().status).toBe(0);
        expect(locks()).toMatchObject([{ lock_kind: "write", owner_id: writerId }]);
        fs.writeFileSync(writerRelease, "");
        const waited = runArb(["wait", writerId, "--timeout", "3", "--kill-on-timeout"]);
        expect(waited.status, JSON.stringify({
          writerId, signal: waited.signal, error: waited.error?.message,
          stdout: waited.stdout?.slice(-1500), stderr: waited.stderr?.slice(-1500),
        })).toBe(0);
        expect(locks()).toEqual([]);
      } finally {
        const writer = locks().find((row) => row.lock_kind === "write");
        if (writer) {
          try {
            runArb(["cancel", writer.owner_id]);
          } finally {
            try {
              process.kill(-writer.pid, "SIGKILL");
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
            }
          }
        }
      }
    }, { groupFile: build.ready });
  }, testTimeout);
});
