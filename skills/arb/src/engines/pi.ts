import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { appendResultLine } from "../brief.ts";
import { createReadOnlySandbox, type ReadOnlySandboxSpec } from "../sandbox.ts";
import { resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";

function prepareIsolatedPiAgentDir(targetDir: string, worktree: string): void {
  fs.mkdirSync(targetDir, { recursive: true });
  const srcAgentDir =
    process.env.ARB_PI_SOURCE_AGENT_DIR ||
    process.env.PI_CODING_AGENT_DIR ||
    path.join(os.homedir(), ".pi", "agent");

  // Copy byte-for-byte with copyFileSync because ~/.pi/agent/models.json uses JSONC with trailing commas,
  // and models-store.json holds pi 1.6+'s synced custom provider model catalog!
  for (const fname of ["models.json", "models-store.json", "auth.json", "settings.json"]) {
    const src = path.join(srcAgentDir, fname);
    const dst = path.join(targetDir, fname);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
    }
  }

  const realWorktree = fs.realpathSync(worktree);
  const trustMap: Record<string, string> = {
    [worktree]: "trusted",
    [realWorktree]: "trusted",
  };
  fs.writeFileSync(path.join(targetDir, "trust.json"), `${JSON.stringify(trustMap, null, 2)}\n`, "utf8");
}

function copyDirectoryFiles(srcDir: string, dstDir: string): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyDirectoryFiles(s, d);
    } else if (ent.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function extractPiAssistantText(msg: Record<string, unknown>): string {
  const content = msg.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object") {
      const b = block as Record<string, unknown>;
      if ((b.type === "text" || !b.type) && typeof b.text === "string") {
        chunks.push(b.text);
      }
    }
  }
  return chunks.join("\n");
}

export async function runPiEngine(ctx: EngineRunContext): Promise<EngineRunResult> {
  const piBin = resolveExecutable("ARB_PI_BIN", "pi");
  const briefRaw = fs.readFileSync(ctx.briefPath, "utf8");

  let roSandbox: ReadOnlySandboxSpec | null = null;
  let cleanupWriteAgentDir: string | null = null;

  if (ctx.permissionMode === "read-only") {
    roSandbox = createReadOnlySandbox({
      attemptId: ctx.attemptId,
      skillDir: ctx.skillDir,
      worktree: ctx.worktree,
      briefsRootDir: ctx.briefsRootDir,
      briefPath: ctx.briefPath,
    });
  }

  try {
    const agentDir = roSandbox
      ? path.join(roSandbox.roTmpDir, "pi-agent")
      : path.join(ctx.logsDir, `pi-agent-${ctx.attemptId}`);
    if (!roSandbox) cleanupWriteAgentDir = agentDir;

    prepareIsolatedPiAgentDir(agentDir, ctx.worktree);

    const sessionDir = roSandbox
      ? path.join(roSandbox.roTmpDir, "pi-sessions")
      : ctx.piSessionsDir;
    fs.mkdirSync(sessionDir, { recursive: true });

    if (roSandbox && (ctx.resumeSessionId || ctx.forkSessionId)) {
      copyDirectoryFiles(ctx.piSessionsDir, sessionDir);
    }

    const preamble =
      ctx.permissionMode === "read-only"
        ? `[Workspace: ${ctx.worktree}] [Mode: STRICT READ-ONLY -- write temporary compiler/test files ONLY under ${roSandbox!.roTmpDir}]\n\n`
        : `[Workspace: ${ctx.worktree}]\n\n`;

    const excludedTools =
      ctx.permissionMode === "read-only" ? "edit,write,ask_question" : "ask_question";

    const slashIdx = ctx.model.indexOf("/");
    const modelFlags =
      slashIdx > 0
        ? ["--provider", ctx.model.slice(0, slashIdx), "--model", ctx.model.slice(slashIdx + 1)]
        : ["--model", ctx.model];

    const rawCmd: string[] = [
      piBin,
      ...modelFlags,
      "--thinking",
      ctx.effort,
      "--mode",
      "json",
      "--approve",
      "--no-skills",
      "--exclude-tools",
      excludedTools,
      "--session-dir",
      sessionDir,
    ];

    if (ctx.resumeSessionId) {
      rawCmd.push("--session", ctx.resumeSessionId);
    } else if (ctx.forkSessionId) {
      rawCmd.push("--fork", ctx.forkSessionId);
    }

    rawCmd.push("-p", "--", `${preamble}${briefRaw}`);

    const baseEnv: Record<string, string | undefined> = {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
    };

    const wrapped = roSandbox
      ? roSandbox.wrapCommand(rawCmd, baseEnv)
      : { cmd: rawCmd, env: baseEnv };

    appendResultLine(
      ctx.resultPath,
      `[arb:pi] spawn ${wrapped.cmd[0]} (model=${ctx.model}, thinking=${ctx.effort}, mode=${ctx.permissionMode})`,
    );

    let engineSessionId: string | null = ctx.resumeSessionId ?? null;
    let observedModel: string | null = null;
    let lastAssistantReply = "";
    let streamErrorMessage: string | null = null;
    const stderrChunks: string[] = [];

    const handleJsonLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (!trimmed.startsWith("{")) {
        appendResultLine(ctx.resultPath, trimmed);
        return;
      }
      try {
        const ev = JSON.parse(trimmed) as Record<string, unknown>;
        const type = String(ev.type || "");

        if (type === "session" && typeof ev.id === "string") {
          engineSessionId = ev.id;
          ctx.onSession?.(engineSessionId, observedModel);
          return;
        }
        if (typeof ev.session_id === "string" && ev.session_id) {
          engineSessionId = ev.session_id;
          ctx.onSession?.(engineSessionId, observedModel);
        }

        if (typeof ev.model === "string" && ev.model) {
          observedModel = ev.model;
        }
        if (typeof ev.response === "string" && ev.response.trim()) {
          lastAssistantReply = ev.response;
        }

        const msg =
          ev.message && typeof ev.message === "object"
            ? (ev.message as Record<string, unknown>)
            : null;
        if (msg) {
          if (typeof msg.model === "string" && msg.model) {
            observedModel = msg.model;
            if (engineSessionId) ctx.onSession?.(engineSessionId, observedModel);
          }
          if (msg.role === "assistant") {
            const txt = extractPiAssistantText(msg);
            if (txt.trim()) lastAssistantReply = txt;
            if (typeof msg.errorMessage === "string" && msg.errorMessage) {
              streamErrorMessage = msg.errorMessage;
            }
          }
        }

        if (type === "agent_end" && Array.isArray(ev.messages)) {
          for (const m of ev.messages) {
            if (m && typeof m === "object") {
              const rec = m as Record<string, unknown>;
              if (rec.role === "assistant") {
                if (typeof rec.model === "string" && rec.model) observedModel = rec.model;
                const txt = extractPiAssistantText(rec);
                if (txt.trim()) lastAssistantReply = txt;
                if (typeof rec.errorMessage === "string" && rec.errorMessage) {
                  streamErrorMessage = rec.errorMessage;
                }
              }
            }
          }
        }

        if (type === "tool_execution_start") {
          appendResultLine(ctx.resultPath, `[pi:tool] ${String(ev.toolName || "")}`);
        } else if (type === "error" && typeof ev.error === "string") {
          streamErrorMessage = ev.error;
          appendResultLine(ctx.resultPath, `[pi:error] ${ev.error}`);
        }
      } catch {
        appendResultLine(ctx.resultPath, trimmed);
      }
    };

    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(wrapped.cmd[0]!, wrapped.cmd.slice(1), {
        cwd: ctx.worktree,
        env: wrapped.env as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdoutBuf = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const ln of lines) handleJsonLine(ln);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        const txt = chunk.toString("utf8");
        stderrChunks.push(txt);
        for (const ln of txt.split(/\r?\n/)) {
          if (ln.trim()) appendResultLine(ctx.resultPath, `[pi:stderr] ${ln}`);
        }
      });

      child.on("error", reject);
      child.on("close", (code) => {
        if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
        resolve(code ?? 1);
      });
    });

    // Archive read-only session logs back outside sandbox so --fork works later
    if (roSandbox) {
      copyDirectoryFiles(sessionDir, ctx.piSessionsDir);
    }

    const finalExit = streamErrorMessage && exitCode === 0 ? 1 : exitCode;
    const errorMessage =
      finalExit !== 0
        ? streamErrorMessage || stderrChunks.join("").trim().slice(-600) || `pi exited with code ${finalExit}`
        : null;

    appendResultLine(
      ctx.resultPath,
      `[arb:pi] done exit=${finalExit} session=${engineSessionId ?? "none"} observed=${observedModel ?? "unknown"}`,
    );

    return {
      exitCode: finalExit,
      replyText: lastAssistantReply.trim(),
      engineSessionId,
      observedModel,
      errorMessage,
    };
  } finally {
    roSandbox?.cleanup();
    if (cleanupWriteAgentDir) {
      try {
        fs.rmSync(cleanupWriteAgentDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}
