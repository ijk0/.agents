import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Exercise the installed CLI and its real Bash tool with a loopback Messages API.
// An exit code or final reply alone also succeeds when the tool returns EPERM.
const claude = Bun.which("claude");
test.skipIf(process.platform !== "darwin" || !claude)("Claude Bash reads a diff under both arb sandbox modes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arb-claude-"));
  const value = crypto.randomUUID();
  let diffSeen = false;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 64 });
      const body = await request.json() as { model: string; stream?: boolean; messages: { content: unknown }[] };
      const content = body.messages?.at(-1)?.content;
      const result = Array.isArray(content) && content.find(part => part.type === "tool_result");
      if (result && !result.is_error && JSON.stringify(result.content).includes("+" + value)) diffSeen = true;
      const block = result ? { type: "text", text: "Finished." } : {
        type: "tool_use", id: "toolu_diff", name: "Bash",
        input: { command: "git diff --no-ext-diff -- sample.txt", description: "Read the fixture diff" },
      };
      const reason = result ? "end_turn" : "tool_use";
      const message = { type: "message", id: "msg_local", role: "assistant", model: body.model,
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
  try {
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
    const file = path.join(repo, "sample.txt");
    fs.writeFileSync(file, "before\n");
    expect(spawnSync("git", ["-C", repo, "add", "sample.txt"]).status).toBe(0);
    fs.writeFileSync(file, value + "\n");
    for (const role of ["debug", "debug_fix"]) {
      diffSeen = false;
      const cfg = path.join(root, role, "config");
      for (const sub of ["projects", "sessions", "shell-snapshots", "debug"]) fs.mkdirSync(path.join(cfg, sub), { recursive: true });
      fs.writeFileSync(path.join(cfg, "settings.json"), "{}");
      fs.writeFileSync(path.join(cfg, ".claude.json"), JSON.stringify({
        hasCompletedOnboarding: true, projects: { [repo]: { hasTrustDialogAccepted: true } },
      }));
      const ledger = path.join(root, role, "arb");
      const brief = path.join(ledger, "briefs", "case.md");
      fs.mkdirSync(path.dirname(brief), { recursive: true });
      fs.writeFileSync(brief, "Use Bash to read the git diff of sample.txt.");
      const proc = Bun.spawn([process.execPath, path.resolve(import.meta.dir, "../bin/arb"), "run",
        "--role", role, "--brief", brief, "-C", repo, "--timeout", "30"], {
        cwd: repo, stdout: "pipe", stderr: "pipe",
        env: { PATH: process.env.PATH, SHELL: "/bin/zsh", TMPDIR: root, ARB_HOME: ledger,
          CLAUDE_CONFIG_DIR: cfg, ARB_CLAUDE_BIN: claude!, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1", ANTHROPIC_API_KEY: "local-fixture", ANTHROPIC_BASE_URL: server.url.origin,
          NO_PROXY: "localhost,127.0.0.1", HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1" },
      });
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(code, stderr).toBe(0);
      expect(diffSeen, role + " did not return the actual git diff").toBe(true);
    }
  } finally {
    server.stop(true);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 75_000);
