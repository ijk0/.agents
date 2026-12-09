import fs from "node:fs";
import { spawn } from "node:child_process";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import { resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";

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
  fs.mkdirSync(ctx.piSessionsDir, { recursive: true, mode: 0o700 });

  const preamble =
    ctx.permissionMode === "read-only"
      ? `[Workspace: ${ctx.worktree}] [Mode: STRICT READ-ONLY -- do not modify repository files; write temporary compiler/test files ONLY under $TMPDIR]\n\n`
      : `[Workspace: ${ctx.worktree}]\n\n`;

  const excludedTools =
    ctx.permissionMode === "read-only" ? "edit,write,ask_question" : "ask_question";

  const slashIdx = ctx.model.indexOf("/");
  const modelFlags =
    slashIdx > 0
      ? ["--provider", ctx.model.slice(0, slashIdx), "--model", ctx.model.slice(slashIdx + 1)]
      : ["--model", ctx.model];

  const args: string[] = [
    ...modelFlags,
    "--thinking",
    ctx.effort,
    "--mode",
    "json",
    "--no-approve",
    "--no-extensions",
    "--no-mcp",
    "--no-context-files",
    "--no-skills",
    "--exclude-tools",
    excludedTools,
    "--session-dir",
    ctx.piSessionsDir,
  ];

  if (ctx.resumeSessionId) {
    args.push("--session", ctx.resumeSessionId);
  } else if (ctx.forkSessionId) {
    args.push("--fork", ctx.forkSessionId);
  }
  args.push("-p");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ARB_ACTIVE_WORKER: "1",
    PI_OFFLINE: "1",
  };
  if (process.env.ARB_PI_SOURCE_AGENT_DIR) {
    env.PI_CODING_AGENT_DIR = process.env.ARB_PI_SOURCE_AGENT_DIR;
  }

  appendResultLine(
    ctx.resultPath,
    `[arb:pi] spawn ${piBin} (model=${ctx.model}, thinking=${ctx.effort}, mode=${ctx.permissionMode})`,
  );

  let engineSessionId: string | null = ctx.resumeSessionId ?? null;
  let observedModel: string | null = null;
  let lastAssistantReply = "";
  let streamErrorMessage: string | null = null;
  let finished = false;
  const stderrChunks: string[] = [];

  const observeAssistant = (msg: Record<string, unknown>) => {
    if (msg.role !== "assistant") return;
    const configured = typeof msg.model === "string" ? msg.model : "";
    const provider = typeof msg.provider === "string" ? msg.provider : "";
    const responseModel =
      typeof msg.responseModel === "string" && msg.responseModel ? msg.responseModel : configured;
    if (responseModel) {
      observedModel =
        responseModel.includes("/") || !provider ? responseModel : `${provider}/${responseModel}`;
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
        const messages = ev.messages.filter(
          (m): m is Record<string, unknown> => !!m && typeof m === "object" && m.role === "assistant",
        );
        for (const message of messages) observeAssistant(message);
        const last = messages.at(-1);
        finished = last?.stopReason === "stop";
        if (last) {
          lastAssistantReply = extractPiAssistantText(last);
          if (last.errorMessage || !finished) {
            streamErrorMessage = String(
              last.errorMessage || `Pi stopped: ${last.stopReason ?? "unknown"}`,
            );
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
    const child = spawn(piBin, args, {
      cwd: ctx.worktree,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (child.pid) ctx.onSpawn?.(child.pid);
    child.stdin.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code !== "EPIPE") reject(err);
    });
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

  if (!finished) streamErrorMessage ||= "Pi stream ended without a successful agent_end";
  const finalExit = exitCode || (streamErrorMessage ? 1 : 0);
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
}
