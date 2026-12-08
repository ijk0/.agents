import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexRuntime } from "../src/engines/codex-runtime.ts";

const codex = Bun.which("codex");
const arb = path.resolve(import.meta.dir, "../bin/arb");

test.skipIf(process.platform !== "darwin" || !codex)(
  "native Codex tools honor the role, frozen input and private ledger",
  () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "arb-codex-policy-")));
    try {
      const repo = path.join(root, "repo"),
        arbHome = path.join(root, "ledger"),
        client = path.join(root, "client");
      fs.mkdirSync(arbHome);
      fs.mkdirSync(client);
      expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
      const briefPath = path.join(arbHome, "brief.md"), privateFile = path.join(arbHome, "sibling.txt");
      fs.writeFileSync(briefPath, "current brief");
      fs.writeFileSync(privateFile, "fixture-only sibling");
      fs.writeFileSync(path.join(repo, "source"), "candidate");
      fs.mkdirSync(path.join(repo, "pkg"));
      fs.writeFileSync(path.join(repo, "pkg", ".mcp.json"), "{}");
      const config = path.join(repo, "pkg", ".claude", "deep");
      fs.mkdirSync(config, { recursive: true });
      fs.writeFileSync(path.join(config, "settings.json"), "{}");
      const embedded = path.join(repo, "pkg", "vendor");
      expect(spawnSync("git", ["init", "-q", embedded]).status).toBe(0);
      expect(spawnSync("git", ["-C", embedded, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
        "commit", "--allow-empty", "-qm", "fixture"]).status).toBe(0);
      fs.writeFileSync(path.join(embedded, ".git", "index"), "incomplete index");
      for (const permissionMode of ["read-only", "workspace-write"] as const) {
        const runtime = codexRuntime({
          attemptId: "att-" + permissionMode,
          arbHome,
          briefPath,
          worktree: repo,
          permissionMode,
        }, client);
        const probe = [
          'cat "$1/source" "$2" >/dev/null || exit 1',
          'cat "$3" >/dev/null 2>&1 && exit 2',
          'cat "$1/pkg/.mcp.json" >/dev/null 2>&1 && exit 3',
          'cat "$1/pkg/.claude/deep/settings.json" >/dev/null 2>&1 && exit 5',
          'if ( : >> "$1/pkg/.claude/deep/settings.json" ) 2>/dev/null; then exit 6; fi',
          'git -C "$1/pkg/vendor" rev-parse --verify HEAD >/dev/null || exit 7',
          'if ( : >> "$1/pkg/vendor/.git/config" ) 2>/dev/null; then exit 8; fi',
          'touch "$4/own-scratch" || exit 4',
          'if touch "$1/new-source" 2>/dev/null; then echo writable; else echo read-only; fi',
        ].join("\n");
        const run = spawnSync(codex!, [
          "sandbox",
          "-P",
          "arb-worker",
          "-C",
          runtime.cwd,
          ...runtime.args.slice(3),
          "/bin/sh",
          "-c",
          probe,
          "fixture",
          repo,
          briefPath,
          privateFile,
          runtime.scratch,
        ], {
          cwd: runtime.cwd,
          env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: runtime.home, TMPDIR: runtime.scratch },
          encoding: "utf8",
          timeout: 8000,
        });
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout.trim()).toBe(permissionMode === "workspace-write" ? "writable" : "read-only");
      }
      const head = spawnSync("git", ["-C", embedded, "rev-parse", "HEAD"], {encoding:"utf8"}).stdout.trim();
      expect(spawnSync("git", ["-C", repo, "update-index", "--add", "--cacheinfo", "160000", head, "pkg/vendor"]).status).toBe(0);
      expect(() => codexRuntime({ attemptId:"att-tracked", arbHome, briefPath, worktree:repo,
        permissionMode:"workspace-write" }, client)).toThrow(/index/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

// A real exec/resume/fork cycle with separate loopback catalog and inference routes.
test.skipIf(process.platform !== "darwin" || !codex)(
  "Codex restores the parent turn without syncing plugins or fetching the model catalog",
  async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "arb-codex-local-")));
    const repo = path.join(root, "repo");
    const ledger = path.join(root, "ledger");
    const client = path.join(root, "client");
    const replies: string[] = [];
    const histories: string[] = [];
    const catalogRequests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/models")) {
          catalogRequests.push(request.method + " " + pathname);
          return new Response("", { status: 404 });
        }
        if (!pathname.endsWith("/responses")) return new Response("", { status: 404 });
        const body = await request.json() as { input: unknown; model: string };
        histories.push(JSON.stringify(body.input));
        const reply = "fixture-" + crypto.randomUUID();
        replies.push(reply);
        const item = {
          type: "message",
          id: "msg_" + crypto.randomUUID(),
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: reply, annotations: [] }],
        };
        const response = {
          id: "resp_" + crypto.randomUUID(),
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          model: body.model,
          status: "completed",
          output: [item],
          usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
        };
        const events = [
          { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, status: "in_progress", content: [] },
          },
          {
            type: "response.output_text.delta",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: reply,
          },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response },
        ];
        return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), {
          headers: { "content-type": "text/event-stream", "X-Models-Etag": reply },
        });
      },
    });
    try {
      fs.mkdirSync(client);
      fs.mkdirSync(ledger);
      fs.writeFileSync(path.join(client, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "local-catalog-fixture" }));
      expect(spawnSync("git", ["init", "-q", repo]).status).toBe(0);
      fs.writeFileSync(
        path.join(client, "config.toml"),
        [
          'model_provider="fixture"',
          "[model_providers.fixture]",
          'name="OpenAI"',
          'wire_api="responses"',
          "requires_openai_auth=true",
          'base_url="' + server.url.origin + '/v1"',
          'model_catalog_url="' + server.url.origin + '/v1/models"',
          "request_max_retries=0",
          "stream_max_retries=0",
        ].join("\n"),
      );
      const environment = {
        PATH: process.env.PATH!,
        SHELL: "/bin/zsh",
        HOME: root,
        TMPDIR: root,
        CODEX_HOME: client,
        ARB_CODEX_BIN: codex!,
        ARB_HOME: ledger,
        NO_PROXY: "localhost,127.0.0.1",
        HTTP_PROXY: "http://127.0.0.1:1",
        HTTPS_PROXY: "http://127.0.0.1:1",
        OTEL_SDK_DISABLED: "true",
      };
      const run = async (name: string, extra: string[] = []) => {
        const brief = path.join(ledger, name + ".md");
        fs.writeFileSync(brief, "Respond with the test server's supplied result.");
        const proc = Bun.spawn([
          process.execPath,
          arb,
          "run",
          "--role",
          "explore",
          "--brief",
          brief,
          "--task",
          "continuity",
          "--json",
          "--timeout",
          "20",
          "--kill-on-timeout",
          "-C",
          repo,
          ...extra,
        ], { cwd: repo, env: environment, stdout: "pipe", stderr: "pipe" });
        const [exit, output, errors] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        const log = brief.replace(/\.md$/, ".result.md");
        expect(exit, errors + (fs.existsSync(log) ? fs.readFileSync(log, "utf8").slice(-3000) : output)).toBe(
          0,
        );
        const row = JSON.parse(output).attempts[0];
        const sessions = path.join(ledger, "sessions", "codex");
        const lineage = fs.readFileSync(path.join(sessions, row.attempt_id + ".lineage"), "utf8");
        // Codex acquires this lock before trying Git or either HTTP fallback.
        expect(fs.existsSync(path.join(sessions, lineage, ".tmp", "plugins.sync.lock"))).toBe(false);
        expect(JSON.parse(row.model_evidence)).toMatchObject({
          provider: "fixture",
          endpointOrigin: server.url.origin,
        });
        expect(fs.readFileSync(row.reply_path, "utf8").trim()).toBe(replies.at(-1)!);
        return row;
      };
      const first = await run("fresh");
      expect(catalogRequests).toEqual([]);
      const firstReply = replies.at(-1)!;
      const resumed = await run("resumed", ["--resume", first.attempt_id]);
      expect(resumed.engine_session_id).toBe(first.engine_session_id);
      expect(histories.at(-1)).toContain(firstReply);
      const secondReply = replies.at(-1)!;
      const fork = await run("fork", ["--fork", resumed.attempt_id]);
      expect(fork.engine_session_id).not.toBe(resumed.engine_session_id);
      expect(histories.at(-1)).toContain(secondReply);
      // A provider-specific local catalog still supplies model metadata for new workers.
      const catalog = JSON.parse(fs.readFileSync(
        path.join(ledger, "sessions", "codex", first.attempt_id, "bundled-models.json"), "utf8",
      ));
      const customInstruction = "Local provider catalog fixture instructions.";
      for (const model of catalog.models) {
        model.base_instructions = customInstruction;
        model.model_messages = null;
      }
      const customCatalog = path.join(client, "custom-models.json");
      fs.writeFileSync(customCatalog, JSON.stringify(catalog));
      const config = path.join(client, "config.toml");
      const localRoute = "model_catalog_json=" + JSON.stringify(customCatalog) + "\n";
      fs.writeFileSync(config, localRoute + fs.readFileSync(config, "utf8"));
      await run("custom");
      expect(histories.at(-1)).toContain(customInstruction);
      expect(catalogRequests).toEqual([]);
    } finally {
      server.stop(true);
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  80_000,
);
