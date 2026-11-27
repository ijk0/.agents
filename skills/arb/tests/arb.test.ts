import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SKILL_DIR = path.resolve(import.meta.dir, "..");
const ARB_BIN = path.join(SKILL_DIR, "bin", "arb");

let tempRoot = "";
let arbHome = "";
let repoDir = "";
let mockBinDir = "";

function runArb(args: string[], extraEnv?: Record<string, string>) {
  return spawnSync(process.execPath, [ARB_BIN, ...args], {
    cwd: repoDir,
    env: {
      ...process.env,
      ARB_HOME: arbHome,
      ARB_CODEX_BIN: path.join(mockBinDir, "mock-codex"),
      ARB_CLAUDE_BIN: path.join(mockBinDir, "mock-claude"),
      ARB_AGY_BIN: path.join(mockBinDir, "mock-agy"),
      ARB_PI_BIN: path.join(mockBinDir, "mock-pi"),
      ARB_PI_SOURCE_AGENT_DIR: path.join(tempRoot, "pi-source-agent"),
      ...extraEnv,
    },
    encoding: "utf8",
  });
}

function writeExecutable(filePath: string, content: string) {
  fs.writeFileSync(filePath, content, "utf8");
  fs.chmodSync(filePath, 0o755);
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "arb-unit-"));
  arbHome = path.join(tempRoot, "arb-home");
  repoDir = path.join(tempRoot, "repo");
  mockBinDir = path.join(tempRoot, "mock-bin");

  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(mockBinDir, { recursive: true });

  // Seed a real git repo in repoDir
  spawnSync("git", ["init"], { cwd: repoDir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "app.txt"), "v1\n", "utf8");
  spawnSync("git", ["add", "."], { cwd: repoDir });
  spawnSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  // Seed JSONC models.json with trailing commas to verify copyFileSync safety
  const piSrc = path.join(tempRoot, "pi-source-agent");
  fs.mkdirSync(piSrc, { recursive: true });
  fs.writeFileSync(
    path.join(piSrc, "models.json"),
    '{\n  "providers": {\n    "deepseek": { "baseUrl": "https://example.invalid", },\n  },\n}\n',
    "utf8",
  );

  // Mock codex binary
  writeExecutable(
    path.join(mockBinDir, "mock-codex"),
    `#!/usr/bin/env bun
import fs from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("-o");
const outFile = outIdx >= 0 ? args[outIdx + 1] : "";
const modelIdx = args.indexOf("-m");
const requestedModel = modelIdx >= 0 ? args[modelIdx + 1] : "gpt-6.2-sol";
const mode = process.env.MOCK_CODEX_BEHAVIOR || "ok";

if (mode === "sleep") {
  await Bun.sleep(600);
}
if (mode === "write_file") {
  fs.writeFileSync("app.txt", "v2-implemented\\n", "utf8");
}
const reportedModel = process.env.MOCK_OBSERVED_MODEL || requestedModel;
const sessionId = args[1] === "resume" ? args[args.length - 2] : "codex-sess-1234";
console.log(JSON.stringify({ type: "thread.started", thread_id: sessionId, model: reportedModel }));

const reply = mode === "empty"
  ? ""
  : (process.env.MOCK_REPLY || "- **Verdict**: ACCEPT\\nNo findings.");
if (outFile && mode !== "empty") {
  fs.writeFileSync(outFile, reply + "\\n", "utf8");
}
process.exit(mode === "fail" ? 1 : 0);
`,
  );

  // Mock claude binary (Official Claude Code CLI 2.1+)
  writeExecutable(
    path.join(mockBinDir, "mock-claude"),
    `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const mIdx = args.indexOf("--model");
const model = mIdx >= 0 ? args[mIdx + 1] : "claude-sonnet-5-5";
const eIdx = args.indexOf("--effort");
const effort = eIdx >= 0 ? args[eIdx + 1] : "high";
const mode = process.env.MOCK_CLAUDE_BEHAVIOR || "ok";

if (process.env.CLAUDE_CODE_SUBAGENT_MODEL || process.env.CLAUDECODE) {
  console.error("env leak: CLAUDECODE or CLAUDE_CODE_SUBAGENT_MODEL was not stripped");
  process.exit(1);
}

if (mode === "probe_ro") {
  if (effort !== "max") {
    console.error("expected claude --effort max, got " + effort);
    process.exit(1);
  }
  const probeOut = path.join(process.env.TMPDIR || "/tmp", "claude-probe.out");
  fs.writeFileSync(probeOut, "ok", "utf8");
  let blocked = false;
  try {
    fs.writeFileSync(path.join(process.cwd(), "claude-illegal.txt"), "bad", "utf8");
  } catch (e: any) {
    if (e && (e.code === "EPERM" || e.code === "EACCES")) blocked = true;
  }
  if (!blocked) {
    console.error("claude worktree write was NOT blocked by ro-probe.sb!");
    process.exit(1);
  }
}

const isFork = args.includes("--fork-session");
const sessId = isFork ? "claude-forked-sess-888" : "claude-sess-555";
const canonical = process.env.MOCK_CLAUDE_OBSERVED || (model === "sonnet" ? "claude-sonnet-5-5" : model);
const reply = process.env.MOCK_REPLY || "- **Verdict**: ACCEPT\\nOfficial Sonnet 5.5 max review clean.";
console.log(JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: sessId,
  result: reply,
  modelUsage: {
    [canonical]: { canonicalModel: canonical, provider: "firstParty" }
  }
}));
`,
  );

  // Mock agy binary
  writeExecutable(
    path.join(mockBinDir, "mock-agy"),
    `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const modelIdx = args.indexOf("--model");
const slug = modelIdx >= 0 ? args[modelIdx + 1] : "claude-sonnet-5-5-high";
const logIdx = args.indexOf("--log-file");
const logFile = logIdx >= 0 ? args[logIdx + 1] : "";
const mode = process.env.MOCK_AGY_BEHAVIOR || "ok";

if (logFile) {
  const label = process.env.MOCK_AGY_LABEL || slug;
  fs.writeFileSync(logFile, \`I1126 10:00:00 1 model_config_manager.go:340] Propagating selected model override to backend: label="\${label}"\\n\`, "utf8");
}

if (mode === "probe_ro") {
  // 1. Writing inside TMPDIR must succeed
  const probeOut = path.join(process.env.TMPDIR || "/tmp", "probe-compile.out");
  fs.writeFileSync(probeOut, "compiled-ok", "utf8");
  // 2. Attempting to write inside the worktree must fail with EPERM under sandbox-exec
  let blocked = false;
  try {
    fs.writeFileSync(path.join(process.cwd(), "illegal-mutation.txt"), "bad", "utf8");
  } catch (e: any) {
    if (e && (e.code === "EPERM" || e.code === "EACCES")) blocked = true;
  }
  if (!blocked) {
    console.log(JSON.stringify({ conversation_id: "agy-conv-1", status: "ERROR", error: "worktree write was NOT blocked by ro-probe.sb!" }));
    process.exit(1);
  }
}

const reply = mode === "empty" ? "" : (process.env.MOCK_REPLY || "- **Verdict**: ACCEPT\\nNo findings.");
console.log(JSON.stringify({
  conversation_id: "agy-conv-999",
  status: "SUCCESS",
  response: reply,
  duration_seconds: 0.1,
  num_turns: 1
}));
`,
  );

  // Mock pi binary
  writeExecutable(
    path.join(mockBinDir, "mock-pi"),
    `#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
const agentDir = process.env.PI_CODING_AGENT_DIR || "";
// Simulate @earendil-works/pi-coding-agent immediate trust.json.lock mkdirSync
if (agentDir) {
  const lockDir = path.join(agentDir, "trust.json.lock");
  fs.mkdirSync(lockDir, { recursive: true });
  fs.rmdirSync(lockDir);
  // Ensure JSONC models.json was copied intact without corruption
  const modelsRaw = fs.readFileSync(path.join(agentDir, "models.json"), "utf8");
  if (!modelsRaw.includes("example.invalid")) {
    console.error("models.json missing in isolated PI_CODING_AGENT_DIR");
    process.exit(1);
  }
}

if (process.env.MOCK_PI_BEHAVIOR === "probe_ro") {
  const probeFile = path.join(process.env.TMPDIR || "/tmp", "pi-probe.txt");
  fs.writeFileSync(probeFile, "ok", "utf8");
  let blocked = false;
  try {
    fs.writeFileSync(path.join(process.cwd(), "pi-illegal.txt"), "nope", "utf8");
  } catch (e: any) {
    if (e && (e.code === "EPERM" || e.code === "EACCES")) blocked = true;
  }
  if (!blocked) {
    console.error("pi worktree write was NOT blocked");
    process.exit(1);
  }
}

const args = process.argv.slice(2);
const pIdx = args.indexOf("--provider");
const mIdx = args.indexOf("--model");
const prov = pIdx >= 0 ? args[pIdx + 1] : "";
const rawM = mIdx >= 0 ? args[mIdx + 1] : "deepseek-flash";
const model = prov && !rawM.includes("/") ? \`\${prov}/\${rawM}\` : rawM;
const reply = process.env.MOCK_REPLY || "- **Verdict**: ACCEPT\\nExploratory check clean.";
console.log(JSON.stringify({ type: "session", id: "pi-sess-777" }));
console.log(JSON.stringify({
  type: "agent_end",
  messages: [{ role: "assistant", model, content: [{ type: "text", text: reply }] }]
}));
`,
  );
});

afterEach(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
});

describe("arb pure-CLI control plane & 4 hard fault probes", () => {
  test("validates agy model effort ceilings, excludes agy-opus from defaults, and keeps DeepSeek strictly as backup", () => {
    const ok = runArb(["config", "--json"]);
    expect(ok.status).toBe(0);
    const cfgData = JSON.parse(ok.stdout);
    expect(cfgData.config.default_host).toBe("agy-carbon");
    expect(cfgData.config.hosts["agy-opus"]).toBeUndefined();
    expect(cfgData.presets["agy-opus-high"]).toBeUndefined();
    expect(cfgData.presets["agy-sonnet-high"]).toBe("agy:claude-sonnet-5-5-high");

    // Verify zero primary roles default to deepseek or agy claude
    for (const route of Object.values(cfgData.config.roles) as any[]) {
      expect(String(route.model)).not.toContain("deepseek");
      if (route.engine === "agy") {
        expect(String(route.model)).toStartWith("gemini-");
      }
    }

    const badCarbon = runArb(["set", "host", "agy-carbon", "--effort", "xhigh"]);
    expect(badCarbon.status).toBe(1);
    expect(badCarbon.stderr).toContain("does not support effort \"xhigh\"");

    const badSonnet = runArb(["set", "role", "cross_review", "agy:claude-sonnet-5-5@max"]);
    expect(badSonnet.status).toBe(1);
    expect(badSonnet.stderr).toContain("does not support effort \"max\"");

    const okNeon = runArb(["set", "host", "agy-neon", "--effort", "xhigh"]);
    expect(okNeon.status).toBe(0);

    const badUltra = runArb(["set", "role", "implement", "codex:gpt-6.2-sol@ultra"]);
    expect(badUltra.status).toBe(1);
    expect(badUltra.stderr).toContain("ultra");

    // Verify `arb set role <role> codex` resolves canonical Sol/Astra per role
    expect(runArb(["set", "role", "debug", "codex"]).status).toBe(0);
    expect(runArb(["set", "role", "debug_fix", "codex"]).status).toBe(0);
    const updatedCfg = JSON.parse(runArb(["config", "--json"]).stdout).config;
    expect(updatedCfg.roles.debug.model).toBe("gpt-6.2-astra");
    expect(updatedCfg.roles.debug_fix.model).toBe("gpt-6.2-sol");
  });

  test("resolves symlinked arb entrypoint accurately via realpathSync", () => {
    const symlinkBin = path.join(tempRoot, "symlinked-arb");
    fs.symlinkSync(ARB_BIN, symlinkBin);
    const res = spawnSync(process.execPath, [symlinkBin, "config", "--json"], {
      cwd: repoDir,
      env: { ...process.env, ARB_HOME: arbHome },
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.config.default_host).toBe("agy-carbon");
  });

  test("Probe 1: killing parent watcher mid-flight blocks duplicate writes and arb wait recovers .reply.md", async () => {
    const briefPath = path.join(arbHome, "briefs", "proj", "W1-impl.md");
    fs.mkdirSync(path.dirname(briefPath), { recursive: true });
    fs.writeFileSync(briefPath, "# Implement W1\nUpdate app.txt\n", "utf8");

    // Start foreground arb run (which spawns detached _worker + watches)
    const watcher = spawn(
      process.execPath,
      [ARB_BIN, "run", "--role", "implement", "--task", "W1", "--brief", briefPath, "-C", repoDir],
      {
        cwd: repoDir,
        env: {
          ...process.env,
          ARB_HOME: arbHome,
          ARB_CODEX_BIN: path.join(mockBinDir, "mock-codex"),
          MOCK_CODEX_BEHAVIOR: "sleep",
          MOCK_REPLY: "Implemented W1 cleanly.",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let attemptId = "";
    await new Promise<void>((resolve) => {
      watcher.stdout.on("data", (chunk: Buffer) => {
        const m = chunk.toString("utf8").match(/attempt-id:\s*(att-[a-z0-9-]+)/);
        if (m && m[1]) {
          attemptId = m[1];
          resolve();
        }
      });
    });
    expect(attemptId).toStartWith("att-");

    // Kill the parent watcher mid-run!
    watcher.kill("SIGKILL");
    await Bun.sleep(100);

    // Attempting to dispatch a duplicate write while detached worker is still running MUST fail with WRITE_LOCKED
    const dup = runArb(["run", "--role", "implement", "--task", "W1-dup", "--brief", briefPath, "-C", repoDir]);
    expect(dup.status).toBe(1);
    expect(dup.stderr).toContain("WRITE_LOCKED");

    // Re-attaching with `arb wait <attemptId>` recovers completion and .reply.md!
    const waited = runArb(["wait", attemptId]);
    expect(waited.status).toBe(0);
    expect(waited.stdout).toContain("Implemented W1 cleanly.");

    const replyPath = briefPath.replace(/\.md$/, ".reply.md");
    expect(fs.existsSync(replyPath)).toBe(true);
    expect(fs.readFileSync(replyPath, "utf8").trim()).toBe("Implemented W1 cleanly.");

    // Also test crash-recovery via `arb reconcile` when a dead write attempt left a raw backup
    const recRes = runArb(["reconcile", "-C", repoDir, "--json"]);
    expect(recRes.status).toBe(0);
  }, 15_000);

  test("Probe 2: engine exit 0 with empty reply or silent model mismatch is rejected", () => {
    const briefPath = path.join(arbHome, "briefs", "proj", "W2-empty.md");
    fs.mkdirSync(path.dirname(briefPath), { recursive: true });
    fs.writeFileSync(briefPath, "# Empty test\n", "utf8");

    const emptyRes = runArb(
      ["run", "--role", "implement", "--task", "W2", "--brief", briefPath, "-C", repoDir],
      { MOCK_CODEX_BEHAVIOR: "empty" },
    );
    expect(emptyRes.status).toBe(3);
    expect(emptyRes.stderr).toContain("FALSE_COMPLETION");
    expect(fs.existsSync(briefPath.replace(/\.md$/, ".reply.md"))).toBe(false);

    const mismatchRes = runArb(
      ["run", "--role", "implement", "--task", "W2b", "--brief", briefPath, "-C", repoDir],
      { MOCK_OBSERVED_MODEL: "gpt-5-fallback", MOCK_REPLY: "Done" },
    );
    expect(mismatchRes.status).toBe(1);
    expect(mismatchRes.stderr).toContain("MODEL_MISMATCH");
  });

  test("Probe 3: ro-probe.sb allows /private/tmp/arb-ro-* probes & pi trust lock while blocking repo writes", () => {
    const briefPath = path.join(arbHome, "briefs", "proj", "W3-ro.md");
    fs.mkdirSync(path.dirname(briefPath), { recursive: true });
    fs.writeFileSync(briefPath, "# Read-only probe\n", "utf8");

    const agyRo = runArb(
      ["run", "--role", "debug", "--engine", "agy", "--model", "claude-sonnet-5-5-high", "--task", "W3-agy", "--brief", briefPath, "-C", repoDir],
      { MOCK_AGY_BEHAVIOR: "probe_ro" },
    );
    expect(agyRo.status).toBe(0);
    expect(fs.existsSync(path.join(repoDir, "illegal-mutation.txt"))).toBe(false);

    const claudeRo = runArb(
      ["run", "--role", "debug", "--task", "W3-claude", "--brief", briefPath, "-C", repoDir, "--json"],
      { MOCK_CLAUDE_BEHAVIOR: "probe_ro", CLAUDECODE: "1", CLAUDE_CODE_SUBAGENT_MODEL: "haiku" },
    );
    expect(claudeRo.status).toBe(0);
    expect(fs.existsSync(path.join(repoDir, "claude-illegal.txt"))).toBe(false);
    const claudeAttId = JSON.parse(claudeRo.stdout).attempts[0].attempt_id as string;

    // Forking read-only official claude debug session into writable debug_fix via --fork-session
    const claudeForkFix = runArb([
      "run",
      "--role",
      "debug_fix",
      "--task",
      "W3-claude",
      "--fork",
      claudeAttId,
      "--brief",
      briefPath,
      "-C",
      repoDir,
      "--json",
    ]);
    expect(claudeForkFix.status).toBe(0);
    expect(JSON.parse(claudeForkFix.stdout).attempts[0].engine_session_id).toBe("claude-forked-sess-888");

    const piRo = runArb(
      ["run", "--role", "explore", "--engine", "pi", "--model", "deepseek/deepseek-flash", "--task", "W3-pi", "--brief", briefPath, "-C", repoDir],
      { MOCK_PI_BEHAVIOR: "probe_ro" },
    );
    expect(piRo.status).toBe(0);
    expect(fs.existsSync(path.join(repoDir, "pi-illegal.txt"))).toBe(false);

    // Also verify `--codex` flag routes non-codex roles (`audit`) to canonical Codex Astra
    const codexOverride = runArb([
      "run",
      "--role",
      "audit",
      "--codex",
      "--task",
      "W3-codex-override",
      "--brief",
      briefPath,
      "-C",
      repoDir,
      "--json",
    ]);
    expect(codexOverride.status).toBe(0);
    expect(JSON.parse(codexOverride.stdout).attempts[0].engine).toBe("codex");
    expect(JSON.parse(codexOverride.stdout).attempts[0].requested_model).toBe("gpt-6.2-astra");
  });

  test("Probe 4: blocks read-only --resume --write, self-family review, stale TEST-*.xml gate, and enforces full tree_hash accept + 2nd-hit stop rule", () => {
    const briefPath = path.join(arbHome, "briefs", "proj", "W4.md");
    fs.mkdirSync(path.dirname(briefPath), { recursive: true });
    fs.writeFileSync(briefPath, "# W4 task\n", "utf8");

    // 1. Run a read-only explore on codex, then try to --resume it with write -> FORBIDDEN
    const roRun = runArb([
      "run",
      "--role",
      "design_review",
      "--task",
      "W4",
      "--brief",
      briefPath,
      "-C",
      repoDir,
      "--json",
    ]);
    expect(roRun.status).toBe(0);
    const roAttemptId = JSON.parse(roRun.stdout).attempts[0].attempt_id as string;

    const badResume = runArb([
      "run",
      "--role",
      "implement",
      "--task",
      "W4",
      "--resume",
      roAttemptId,
      "--brief",
      briefPath,
      "-C",
      repoDir,
    ]);
    expect(badResume.status).toBe(1);
    expect(badResume.stderr).toContain("READONLY_RESUME_FORBIDDEN");

    // Forking the read-only attempt into implement succeeds and mutates app.txt
    const forkedWrite = runArb(
      [
        "run",
        "--role",
        "implement",
        "--task",
        "W4",
        "--fork",
        roAttemptId,
        "--brief",
        briefPath,
        "-C",
        repoDir,
      ],
      { MOCK_CODEX_BEHAVIOR: "write_file", MOCK_REPLY: "Applied W4 changes." },
    );
    expect(forkedWrite.status).toBe(0);

    // 2. Attempting cross-family review with the SAME family (gpt) as implementer -> FORBIDDEN
    const selfFamilyRev = runArb([
      "review",
      "--task",
      "W4",
      "--brief",
      briefPath,
      "-C",
      repoDir,
      "--important",
      "--cross-model",
      "codex:gpt-6.2-astra@max",
    ]);
    expect(selfFamilyRev.status).toBe(1);
    expect(selfFamilyRev.stderr).toContain("SELF_FAMILY_REVIEW_FORBIDDEN");

    // Valid important review runs cold_review (gpt) + cross_review (claude)
    const validRev = runArb([
      "review",
      "--task",
      "W4",
      "--brief",
      briefPath,
      "-C",
      repoDir,
      "--important",
    ]);
    expect(validRev.status).toBe(0);

    // 3. Stale TEST-*.xml report fails arb gate even when command exits 0
    const reportsDir = path.join(repoDir, "build", "test-results");
    fs.mkdirSync(reportsDir, { recursive: true });
    const xmlFile = path.join(reportsDir, "TEST-AppTest.xml");
    fs.writeFileSync(xmlFile, "<testsuite tests='1'/>\n", "utf8");
    const pastTime = new Date(Date.now() - 60_000);
    fs.utimesSync(xmlFile, pastTime, pastTime);
    // Note: adding untracked build/test-results changes tree_hash unless ignored; add build/ to .gitignore!
    fs.writeFileSync(path.join(repoDir, ".gitignore"), "build/\n", "utf8");

    // Re-run write + review cleanly on tree with .gitignore
    const cleanWrite = runArb(
      ["run", "--role", "implement", "--task", "W4", "--brief", briefPath, "-C", repoDir],
      { MOCK_REPLY: "Clean W4 implementation." },
    );
    expect(cleanWrite.status).toBe(0);
    const cleanRev = runArb([
      "review",
      "--task",
      "W4",
      "--brief",
      briefPath,
      "-C",
      repoDir,
      "--important",
    ]);
    expect(cleanRev.status).toBe(0);

    const staleGate = runArb([
      "gate",
      "--task",
      "W4",
      "-C",
      repoDir,
      "--",
      "echo 'tests completed (cached)'",
    ]);
    expect(staleGate.status).toBe(1);
    expect(staleGate.stderr).toContain("STALE_TEST_REPORT");

    // Accept before fresh gate -> fails MISSING_FRESH_GATE
    const prematureAccept = runArb(["accept", "--task", "W4", "-C", repoDir, "--important"]);
    expect(prematureAccept.status).toBe(1);
    expect(prematureAccept.stderr).toContain("MISSING_FRESH_GATE");

    // Fresh gate that updates TEST-AppTest.xml mtime -> passes, then accept succeeds!
    const freshGate = runArb([
      "gate",
      "--task",
      "W4",
      "-C",
      repoDir,
      "--expect-reports",
      "1",
      "--",
      `touch "${xmlFile}" && echo "BUILD SUCCESSFUL"`,
    ]);
    expect(freshGate.status).toBe(0);

    const accepted = runArb(["accept", "--task", "W4", "-C", repoDir, "--important"]);
    expect(accepted.status).toBe(0);
    expect(accepted.stdout).toContain("ACCEPTED task=W4");

    // 4. 2nd-hit Stop Rule on same (subsystem, kind) returns exit code 2
    const rej1 = runArb([
      "reject",
      "--task",
      "W4-next",
      "-C",
      repoDir,
      "--subsystem",
      "telemetry",
      "--kind",
      "race",
      "--note",
      "late callback after stop",
    ]);
    expect(rej1.status).toBe(0);

    const rej2 = runArb([
      "reject",
      "--task",
      "W4-next",
      "-C",
      repoDir,
      "--subsystem",
      "telemetry",
      "--kind",
      "race",
      "--note",
      "second race on restart",
    ]);
    expect(rej2.status).toBe(2);
    expect(rej2.stderr).toContain("STOP_RULE_TRIGGERED");
  }, 15_000);

  test("supports pi third-party relay GPT & Claude models and auto-switches cross_review_alt when Claude implements", () => {
    const briefPath = path.join(arbHome, "briefs", "proj", "W5-relay.md");
    fs.mkdirSync(path.dirname(briefPath), { recursive: true });
    fs.writeFileSync(briefPath, "# W5 relay test\n", "utf8");

    // 1. Switch implement -> pi-sol-max (pi:openai/gpt-6.2-sol@max) and cross_review -> pi-sonnet-max (pi:anthropic/claude-sonnet-5-5@max)
    expect(runArb(["set", "role", "implement", "pi-sol-max"]).status).toBe(0);
    expect(runArb(["set", "role", "cross_review", "pi-sonnet-max"]).status).toBe(0);

    const implGpt = runArb(["run", "--role", "implement", "--task", "W5-gpt", "--brief", briefPath, "-C", repoDir, "--json"]);
    expect(implGpt.status).toBe(0);
    expect(JSON.parse(implGpt.stdout).attempts[0].model_family).toBe("gpt");

    const revGpt = runArb(["review", "--task", "W5-gpt", "--brief", briefPath, "-C", repoDir, "--three-way", "--json"]);
    expect(revGpt.status).toBe(0);
    const revAttempts = JSON.parse(revGpt.stdout).attempts;
    expect(revAttempts).toHaveLength(3);
    expect(revAttempts.find((a: any) => a.role === "cold_review")?.model_family).toBe("gpt");
    expect(revAttempts.find((a: any) => a.role === "cross_review")?.model_family).toBe("claude");
    expect(revAttempts.find((a: any) => a.role === "cross_review_alt")?.model_family).toBe("gemini");

    // 2. Deep architecture audit role runs on Gemini 4 Carbon high
    const auditRes = runArb(["run", "--role", "audit", "--task", "W5-audit", "--brief", briefPath, "-C", repoDir, "--json"]);
    expect(auditRes.status).toBe(0);
    expect(JSON.parse(auditRes.stdout).attempts[0].model_family).toBe("gemini");

    // 3. When Claude implements (e.g. pi-opus-max), important review automatically switches Leg 2 to cross_review_alt (gemini-4-carbon-high)
    expect(runArb(["set", "role", "implement", "pi-opus-max"]).status).toBe(0);
    const implClaude = runArb(["run", "--role", "implement", "--task", "W5-claude", "--brief", briefPath, "-C", repoDir, "--json"]);
    expect(implClaude.status).toBe(0);
    expect(JSON.parse(implClaude.stdout).attempts[0].model_family).toBe("claude");

    const revClaude = runArb(["review", "--task", "W5-claude", "--brief", briefPath, "-C", repoDir, "--important", "--json"]);
    expect(revClaude.status).toBe(0);
    const claudeRevAttempts = JSON.parse(revClaude.stdout).attempts;
    expect(claudeRevAttempts).toHaveLength(2);
    const altLeg = claudeRevAttempts.find((a: any) => a.role === "cross_review_alt");
    expect(altLeg).toBeDefined();
    expect(altLeg.model_family).toBe("gemini");
  }, 15_000);

  test("handles agy 5h quota guard (PreInvocation 4% schedule warning, Mode A Stop auto-continue + Ctrl+C cancel, --fallback-codex, and arb handoff)", async () => {
    const futureIso = new Date(Date.now() + 1800_000).toISOString();
    const makeQuotaJson = (rem: number) =>
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remaining_fraction: rem,
                    reset_time: futureIso,
                  },
                ],
              },
            ],
          },
        },
      });

    // Seed a mock agy transcript.jsonl to verify `arb handoff` context extraction
    const mockTranscript = path.join(tempRoot, "transcript.jsonl");
    fs.writeFileSync(
      mockTranscript,
      [
        JSON.stringify({
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<USER_REQUEST>Refactor telemetry session lock</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "Dispatched W1 implementation and preparing cold review.",
          tool_calls: [{ name: "run_command" }],
        }),
        JSON.stringify({
          step_index: 3,
          source: "SYSTEM",
          type: "ERROR_MESSAGE",
          error: "429 RESOURCE_EXHAUSTED: Five Hour Limit Remaining 0%",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // 1. PreInvocation at 3% remaining injects ephemeralMessage for native `schedule` tool & records session index
    const preHookPayload = JSON.stringify({
      conversationId: "conv-quota-test-1",
      workspacePaths: [repoDir],
      transcriptPath: mockTranscript,
      modelName: "gemini-4-carbon-high",
    });

    const preLow = spawnSync(process.execPath, [ARB_BIN, "hook", "pre-invocation"], {
      cwd: repoDir,
      input: preHookPayload,
      env: { ...process.env, ARB_HOME: arbHome, ARB_MOCK_QUOTA_JSON: makeQuotaJson(0.03) },
      encoding: "utf8",
    });
    expect(preLow.status).toBe(0);
    const preOut = JSON.parse(preLow.stdout);
    expect(preOut.injectSteps[0].ephemeralMessage).toContain("schedule");
    expect(preOut.injectSteps[0].ephemeralMessage).toContain("DurationSeconds=");

    // 2. Mode A Stop hook: starts at 0% on ERROR, waits in-place, sees replenished quota, and emits {"decision":"continue"}
    const quotaFile = path.join(tempRoot, "live-quota.json");
    fs.writeFileSync(quotaFile, makeQuotaJson(0), "utf8");

    const stopHookPayload = JSON.stringify({
      conversationId: "conv-quota-test-1",
      workspacePaths: [repoDir],
      transcriptPath: mockTranscript,
      modelName: "gemini-4-carbon-high",
      terminationReason: "ERROR",
      error: "429 RESOURCE_EXHAUSTED: quota exceeded",
    });

    const stopContinueProc = spawn(process.execPath, [ARB_BIN, "hook", "stop"], {
      cwd: repoDir,
      env: {
        ...process.env,
        ARB_HOME: arbHome,
        ARB_MOCK_QUOTA_FILE: quotaFile,
        ARB_MOCK_WAIT_MS: "250",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    stopContinueProc.stdin.write(stopHookPayload);
    stopContinueProc.stdin.end();

    await Bun.sleep(100);
    fs.writeFileSync(quotaFile, makeQuotaJson(1.0), "utf8");

    const stopContinueStdout = await new Response(stopContinueProc.stdout as any).text();
    const stopContinueCode = await new Promise<number>((resolve) =>
      stopContinueProc.on("close", (c) => resolve(c ?? 1)),
    );
    expect(stopContinueCode).toBe(0);
    const stopDecision = JSON.parse(stopContinueStdout);
    expect(stopDecision.decision).toBe("continue");
    expect(stopDecision.reason).toContain("ARB QUOTA RECOVERY");

    // 3. Pressing Ctrl+C (SIGINT) during Mode A Stop wait cancels cleanly and prints `arb handoff` hint
    fs.writeFileSync(quotaFile, makeQuotaJson(0), "utf8");
    const stopProc = spawn(process.execPath, [ARB_BIN, "hook", "stop"], {
      cwd: repoDir,
      env: {
        ...process.env,
        ARB_HOME: arbHome,
        ARB_MOCK_QUOTA_FILE: quotaFile,
        ARB_MOCK_WAIT_MS: "10000",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    stopProc.stdin.write(stopHookPayload);
    stopProc.stdin.end();

    let stopStderr = "";
    await new Promise<void>((resolve) => {
      stopProc.stderr.on("data", (chunk: Buffer) => {
        stopStderr += chunk.toString("utf8");
        if (stopStderr.includes("Mode A active")) resolve();
      });
    });
    stopProc.kill("SIGINT");
    const stopStdout = await new Response(stopProc.stdout as any).text();
    expect(JSON.parse(stopStdout)).toEqual({});

    // 4. `arb handoff` extracts the interrupted agy transcript + ledger and prepares Codex Astra launch
    const handoffRes = runArb(["handoff", "codex-astra", "-C", repoDir, "--json"]);
    expect(handoffRes.status).toBe(0);
    const handoffData = JSON.parse(handoffRes.stdout);
    expect(handoffData.conversationId).toBe("conv-quota-test-1");
    const handoffMd = fs.readFileSync(handoffData.handoffPath, "utf8");
    expect(handoffMd).toContain("Refactor telemetry session lock");
    expect(handoffMd).toContain("429 RESOURCE_EXHAUSTED");

    // 5. `--fallback-codex` automatically routes `implement_fast` (Gemini Neon) to Codex Sol when gemini-5h is 0%
    const briefPath = path.join(arbHome, "briefs", "proj", "W6-fb.md");
    fs.mkdirSync(path.dirname(briefPath), { recursive: true });
    fs.writeFileSync(briefPath, "# W6 fallback test\n", "utf8");

    const fbRun = runArb(
      [
        "run",
        "--role",
        "implement_fast",
        "--fallback-codex",
        "--task",
        "W6",
        "--brief",
        briefPath,
        "-C",
        repoDir,
        "--json",
      ],
      { ARB_MOCK_QUOTA_JSON: makeQuotaJson(0) },
    );
    expect(fbRun.status).toBe(0);
    expect(fbRun.stderr).toContain("auto-routing role \"implement_fast\" to Codex");
    const fbAtt = JSON.parse(fbRun.stdout).attempts[0];
    expect(fbAtt.engine).toBe("codex");
    expect(fbAtt.requested_model).toBe("gpt-6.2-sol");
  }, 15_000);

  test("renders ANSI colors when enabled (--color) while keeping column alignment and --no-color / --json clean", () => {
    const colored = runArb(["config", "--color"]);
    expect(colored.status).toBe(0);
    expect(colored.stdout).toContain("\x1b[");

    const plain = runArb(["config", "--no-color"]);
    expect(plain.status).toBe(0);
    expect(plain.stdout).not.toContain("\x1b[");

    // Visible text after stripping ANSI must match plain column alignment line-for-line
    const stripped = colored.stdout.replace(/\x1b\[[0-9;]*m/g, "");
    expect(stripped).toBe(plain.stdout);

    const jsonColoredFlag = runArb(["config", "--color", "--json"]);
    expect(jsonColoredFlag.status).toBe(0);
    expect(() => JSON.parse(jsonColoredFlag.stdout)).not.toThrow();
  });
});
