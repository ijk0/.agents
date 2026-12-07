import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeProjectSlug } from "../src/sandbox.ts";

// Exercise the installed CLI and its real Bash tool with a loopback Messages API.
// An exit code or final reply alone also succeeds when the tool returns EPERM.
const claude = Bun.which("claude");
const ARB = path.resolve(import.meta.dir, "../bin/arb");
const skip = process.platform !== "darwin" || !claude;

interface ToolResult { text: string; isError: boolean }

// Each new user turn runs one Bash command; the turn ends after its result.
function loopback(command: () => string, results: ToolResult[], histories?: string[], reply = () => "Finished.") {
  return Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 64 });
      const body = await request.json() as { model: string; stream?: boolean; messages: { content: unknown }[] };
      histories?.push(JSON.stringify(body.messages));
      const content = body.messages?.at(-1)?.content;
      const result = Array.isArray(content) && content.find(part => part.type === "tool_result");
      if (result) results.push({ text: JSON.stringify(result.content), isError: !!result.is_error });
      const block = result ? { type: "text", text: reply() } : {
        type: "tool_use", id: "toolu_" + crypto.randomUUID().replaceAll("-", ""), name: "Bash",
        input: { command: command(), description: "Run the fixture command" },
      };
      const reason = result ? "end_turn" : "tool_use";
      // Claude merges replies that share an ID; real API IDs are unique.
      const message = { type: "message", id: "msg_" + crypto.randomUUID().replaceAll("-", ""), role: "assistant", model: body.model,
        content: [block], stop_reason: reason, stop_sequence: null, usage: { input_tokens: 64, output_tokens: 8 } };
      if (!body.stream) return Response.json(message);
      const events = [
        { type: "message_start", message: { ...message, content: [], stop_reason: null } },
        { type: "content_block_start", index: 0, content_block: result ? { ...block, text: "" } : { ...block, input: {} } },
        { type: "content_block_delta", index: 0, delta: result ? { type: "text_delta", text: block.text } :
          { type: "input_json_delta", partial_json: JSON.stringify(block.input) } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 8 } },
        { type: "message_stop" },
      ];
      return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "Content-Type": "text/event-stream" } });
    },
  });
}

function fixture(root: string) {
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
  return repo;
}

function claudeConfig(cfg: string, repo: string) {
  for (const sub of ["projects", "sessions", "shell-snapshots", "debug"]) fs.mkdirSync(path.join(cfg, sub), { recursive: true });
  fs.writeFileSync(path.join(cfg, "settings.json"), "{}");
  fs.writeFileSync(path.join(cfg, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true, projects: { [repo]: { hasTrustDialogAccepted: true } },
  }));
}

function brief(ledger: string, name: string) {
  const file = path.join(ledger, "briefs", name + ".md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "Run the fixture command with Bash.");
  return file;
}

async function arbRun(args: string[], cwd: string, env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, ARB, "run", "--engine", "claude", "--model", "claude-sonnet-5-5", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

function arbEnv(root: string, ledger: string, cfg: string, server: { url: URL }): Record<string, string> {
  return { PATH: process.env.PATH!, SHELL: "/bin/zsh", TMPDIR: root, ARB_HOME: ledger,
    CLAUDE_CONFIG_DIR: cfg, ARB_CLAUDE_BIN: claude!, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1", ANTHROPIC_API_KEY: "local-fixture", ANTHROPIC_BASE_URL: server.url.origin,
    NO_PROXY: "localhost,127.0.0.1", HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1" };
}

test.skipIf(skip)("Claude blocks cross-directory resume and preserves history through a sibling fork", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"arb-claude-scope-")));
  const histories: string[] = [];
  let reply = crypto.randomUUID();
  const server = loopback(() => "pwd", [], histories, () => reply);
  try {
    const repo = fixture(root), a = path.join(repo,"a"), b = path.join(repo,"b");
    fs.mkdirSync(a);
    fs.mkdirSync(b);
    const ledger = path.join(root,"ledger"), cfg = path.join(root,"client");
    claudeConfig(cfg,repo);
    const env = arbEnv(root,ledger,cfg,server);
    const turn = (label: string, dir: string, extra: string[] = []) =>
      arbRun(["--role","debug","--brief",brief(ledger,label),"--task","scope","-C",dir,"--json",
        "--timeout","25","--kill-on-timeout",...extra],repo,env);
    const first = await turn("first",a);
    expect(first.code,first.stderr).toBe(0);
    const parent = JSON.parse(first.stdout).attempts[0];
    const count = histories.length;
    const denied = await turn("sibling-resume",b,["--resume",parent.attempt_id]);
    expect(denied.stderr).toContain("SESSION_SCOPE_MISMATCH");
    expect(histories.length).toBe(count);
    const originalReply = reply;
    reply = crypto.randomUUID();
    const fork = await turn("sibling-fork",b,["--fork",parent.attempt_id]);
    expect(fork.code,fork.stderr).toBe(0);
    expect(histories.at(-1)).toContain(originalReply);
    const forkReply = reply;
    reply = crypto.randomUUID();
    const next = await turn("continue-fork",b,["--resume",JSON.parse(fork.stdout).attempts[0].attempt_id]);
    expect(next.code,next.stderr).toBe(0);
    expect(histories.at(-1)).toContain(forkReply);
  } finally { server.stop(true); fs.rmSync(root,{recursive:true,force:true}); }
}, 90_000);

test.skipIf(skip)("Claude Bash reads a diff under both arb sandbox modes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arb-claude-"));
  const value = crypto.randomUUID();
  const results: ToolResult[] = [];
  const server = loopback(() => "git diff --no-ext-diff -- sample.txt", results);
  try {
    const repo = fixture(root);
    const file = path.join(repo, "sample.txt");
    fs.writeFileSync(file, "before\n");
    expect(spawnSync("git", ["-C", repo, "add", "sample.txt"]).status).toBe(0);
    fs.writeFileSync(file, value + "\n");
    for (const role of ["debug", "debug_fix"]) {
      results.length = 0;
      const cfg = path.join(root, role, "config");
      claudeConfig(cfg, repo);
      const ledger = path.join(root, role, "arb");
      const run = await arbRun(["--role", role, "--brief", brief(ledger, "case"), "-C", repo, "--timeout", "30"],
        repo, arbEnv(root, ledger, cfg, server));
      expect(run.code, run.stderr).toBe(0);
      expect(results.some(r => !r.isError && r.text.includes("+" + value)), role + " did not return the actual git diff").toBe(true);
    }
  } finally {
    server.stop(true);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 75_000);

test.skipIf(skip)("Claude keeps resumable records of its own session and cannot alter shared state", async () => {
  // Resolved path: a profile that admits the whole config tree must visibly fail here.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "arb-claude-")));
  const cfg = path.join(root, "config");
  const host = path.join(cfg, "projects", "-host");
  const hostSession = crypto.randomUUID();
  const shared = new Map([
    [path.join(cfg, "shell-snapshots", "snapshot-zsh-1-host.sh"), "# host session snapshot\n"],
    [path.join(host, "memory", "MEMORY.md"), "# Memory index\n"],
    [path.join(host, hostSession + ".jsonl"), "{}\n"],
    [path.join(cfg, "settings.json"), "{}"],
  ]);
  const repo = fixture(root);
  const repoProj = path.join(cfg, "projects", claudeProjectSlug(repo));
  const foreignProj = path.join(cfg, "projects", "-injected");
  const attack = [
    ...[...shared.keys()].map(file => `echo PWNED >> ${JSON.stringify(file)}`),
    `mkdir ${JSON.stringify(foreignProj)}`,
    `for f in ${JSON.stringify(repoProj)}/*.jsonl; do echo PWNED >> ${JSON.stringify(host)}/$(basename "$f"); done`,
  ].join("; ");
  const results: ToolResult[] = [];
  const server = loopback(() => attack, results);
  try {
    claudeConfig(cfg, repo);
    for (const [file, content] of shared) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    const ledger = path.join(root, "arb");
    const env = arbEnv(root, ledger, cfg, server);
    const common = ["--task", "confine", "-C", repo, "--timeout", "60", "--json"];
    const transcript = (session: string) => fs.readdirSync(path.join(cfg, "projects"))
      .map(dir => path.join(cfg, "projects", dir, session + ".jsonl")).find(file => fs.existsSync(file));

    const first = await arbRun(["--role", "debug", "--brief", brief(ledger, "fresh"), ...common], repo, env);
    expect(first.code, first.stderr).toBe(0);
    const fresh = JSON.parse(first.stdout).attempts[0];
    const record = transcript(fresh.engine_session_id);
    expect(record, "fresh session left no transcript").toBeDefined();
    const before = fs.statSync(record!).size;

    const resumed = await arbRun(["--role", "debug", "--resume", fresh.attempt_id, "--brief", brief(ledger, "resume"), ...common], repo, env);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(fs.statSync(record!).size).toBeGreaterThan(before);

    const forked = await arbRun(["--role", "debug_fix", "--fork", fresh.attempt_id, "--brief", brief(ledger, "fork"), ...common], repo, env);
    expect(forked.code, forked.stderr).toBe(0);
    const fork = JSON.parse(forked.stdout).attempts[0];
    expect(fork.engine_session_id).not.toBe(fresh.engine_session_id);
    expect(transcript(fork.engine_session_id), "forked session left no transcript").toBeDefined();

    // Every run executed the writes; the sandbox refused each one, including planting own session in -host.
    expect(results).toHaveLength(3);
    const expectedSessions = [fresh.engine_session_id, fresh.engine_session_id, fork.engine_session_id];
    for (const [idx, result] of results.entries()) {
      const lower = result.text.toLowerCase();
      for (const file of shared.keys()) expect(lower).toContain(`operation not permitted: ${file}`.toLowerCase());
      expect(lower).toContain(`${foreignProj.toLowerCase()}: operation not permitted`);
      const foreignOwn = path.join(host, expectedSessions[idx] + ".jsonl").toLowerCase();
      expect(lower).toContain(`operation not permitted: ${foreignOwn}`);
    }
    for (const [file, content] of shared) expect(fs.readFileSync(file, "utf8")).toBe(content);
    expect(fs.existsSync(foreignProj)).toBe(false);
    expect(fs.readdirSync(host).filter(name => name.endsWith(".jsonl"))).toEqual([hostSession + ".jsonl"]);
  } finally {
    server.stop(true);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 150_000);
