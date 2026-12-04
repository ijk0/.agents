import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import { createEngineSandbox } from "../sandbox.ts";
import { verifyModelMatch } from "../db.ts";
import { resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";

function prepareIsolatedPiAgentDir(targetDir: string, worktree: string): void {
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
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

function copyDirectoryFiles(srcDir: string, dstDir: string, legacySession?: string): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory() && !ent.name.startsWith("att-")) {
      copyDirectoryFiles(s, d, legacySession);
    } else if (ent.isFile() && (!legacySession || ent.name.endsWith(legacySession + ".jsonl"))) {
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

  const sandbox = createEngineSandbox({ ...ctx, engine: "pi" });

  try {
    const agentDir = path.join(sandbox.roTmpDir, "pi-agent");
    prepareIsolatedPiAgentDir(agentDir, ctx.worktree);

    // Publish only into this attempt's archive. A reviewer must never replace
    // another session through the host's copy-back after sandbox exit.
    const archive = path.join(ctx.piSessionsDir, ctx.attemptId);
    const sessionDir = path.join(sandbox.roTmpDir, "pi-sessions");
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

    const sourceSession = ctx.resumeSessionId ?? ctx.forkSessionId;
    if (ctx.parentAttemptId && sourceSession) {
      const parent = path.join(ctx.piSessionsDir, ctx.parentAttemptId);
      if (fs.existsSync(parent)) copyDirectoryFiles(parent, sessionDir);
      else copyDirectoryFiles(ctx.piSessionsDir, sessionDir, sourceSession);
    }

    const preamble =
      ctx.permissionMode === "read-only"
        ? `[Workspace: ${ctx.worktree}] [Mode: STRICT READ-ONLY -- write temporary compiler/test files ONLY under ${sandbox.roTmpDir}]\n\n`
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

    rawCmd.push("-p");

    const baseEnv: Record<string, string | undefined> = {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
    };

    const wrapped = sandbox.wrapCommand(rawCmd, baseEnv);

    appendResultLine(
      ctx.resultPath,
      `[arb:pi] spawn ${wrapped.cmd[0]} (model=${ctx.model}, thinking=${ctx.effort}, mode=${ctx.permissionMode})`,
    );

    let engineSessionId: string | null = ctx.resumeSessionId ?? null;
    let observedModel: string | null = null;
    let lastAssistantReply = "";
    let streamErrorMessage: string | null = null;
    let finished = false;
    let modelEvidence: EngineRunResult["modelEvidence"];
    let identityMismatch = false;
    const stderrChunks: string[] = [];

    const observeAssistant = (msg: Record<string, unknown>) => {
      if (msg.role !== "assistant") return;
      if (typeof msg.model !== "string" || !msg.model) {
        identityMismatch = true;
        return;
      }
      const configured = msg.model;
      const provider = typeof msg.provider === "string" ? msg.provider : configured.split("/").slice(0, -1).join("/");
      const responseModel = typeof msg.responseModel === "string" && msg.responseModel ? msg.responseModel : null;
      const effective = responseModel ?? configured;
      const observed = effective.includes("/") ? effective : provider ? provider + "/" + effective : null;
      // A later message cannot erase an earlier backend change in this turn.
      if (!identityMismatch) {
        modelEvidence = { provider, model: configured, responseModel };
        observedModel = observed;
        identityMismatch = provider !== ctx.model.split("/")[0] ||
          !verifyModelMatch("pi", ctx.model, ctx.effort, observed).ok;
        if (engineSessionId) ctx.onSession?.(engineSessionId, observedModel);
      }
    };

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

        const msg =
          ev.message && typeof ev.message === "object"
            ? (ev.message as Record<string, unknown>)
            : null;
        if (msg && type === "message_end") observeAssistant(msg);

        if (type === "agent_end" && Array.isArray(ev.messages)) {
          const messages = ev.messages.filter((m): m is Record<string, unknown> =>
            !!m && typeof m === "object" && m.role === "assistant");
          for (const message of messages) observeAssistant(message);
          const last = messages.at(-1);
          finished = last?.stopReason === "stop";
          if (last) {
            lastAssistantReply = extractPiAssistantText(last);
            if (last.errorMessage || !finished) streamErrorMessage = String(last.errorMessage || `Pi stopped: ${last.stopReason ?? "unknown"}`);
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
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (child.pid) ctx.onSpawn?.(child.pid);
      child.stdin.on("error", err => { if ((err as NodeJS.ErrnoException).code !== "EPIPE") reject(err); });
      child.stdin.end(`${preamble}${briefRaw}${reviewSuffix(ctx.role)}`);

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
    copyDirectoryFiles(sessionDir, archive);

    if (!finished) streamErrorMessage ||= "Pi stream ended without a successful agent_end";
    const finalExit = exitCode || (streamErrorMessage ? 1 : identityMismatch ? 4 : 0);
    const errorMessage =
      finalExit !== 0
        ? streamErrorMessage || (identityMismatch ? "MODEL_MISMATCH: Pi provider or response model differs from the request" : null) || stderrChunks.join("").trim().slice(-600) || `pi exited with code ${finalExit}`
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
      modelEvidence,
      errorMessage,
    };
  } finally {
    sandbox.cleanup();
  }
}
