import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import { parseAgyModelAndEffort } from "../config.ts";
import { verifyModelMatch } from "../db.ts";
import { createEngineSandbox } from "../sandbox.ts";
import { resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";

function copyConversation(source: string, dest: string, id: string): boolean {
  if (!/^[\w-]{1,128}$/.test(id)) throw new Error("invalid agy conversation identity");
  if (!fs.existsSync(source)) return false;
  const root = fs.realpathSync(source);
  let copied = false;
  for (const rel of [`brain/${id}`, `conversations/${id}.db`, `conversations/${id}.db-wal`]) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file) || fs.realpathSync(file) !== file) continue;
    fs.mkdirSync(path.dirname(path.join(dest, rel)), {recursive:true, mode:0o700});
    fs.cpSync(file, path.join(dest, rel), {recursive:true, filter: (item) => {
      const st = fs.lstatSync(item);
      if (fs.realpathSync(item) !== item) return false;
      if (st.isDirectory()) return true;
      if (!st.isFile() || st.nlink !== 1) return false;
      copied = true;
      return true;
    }});
  }
  return copied;
}

export async function runAgyEngine(ctx: EngineRunContext): Promise<EngineRunResult> {
  const agyBin = resolveExecutable("ARB_AGY_BIN", "agy");
  const { slug } = parseAgyModelAndEffort(ctx.model, ctx.effort);

  const sandbox = createEngineSandbox({ ...ctx, engine: "agy" });

  try {
    const privateHome = path.join(sandbox.roTmpDir, "home");
    const privateState = path.join(privateHome, ".gemini", "antigravity-cli");
    const shared = path.resolve(process.env.ARB_AGY_SOURCE_STATE || path.join(os.homedir(), ".gemini/antigravity-cli"));
    const archives = path.join(ctx.arbHome, "sessions", "agy");
    fs.mkdirSync(privateState, { recursive: true, mode: 0o700 });
    for (const name of ["bin", "builtin", "settings.json", "installation_id", "antigravity-oauth-token", "jetski_state.pbtxt"]) {
      const src = path.join(shared, name);
      if (fs.existsSync(src)) fs.symlinkSync(fs.realpathSync(src), path.join(privateState, name));
    }
    if (ctx.resumeSessionId && ctx.parentAttemptId) {
      const saved = path.join(archives, ctx.parentAttemptId);
      if (!copyConversation(fs.existsSync(saved) ? saved : shared, privateState, ctx.resumeSessionId)) {
        throw new Error("MISSING_SESSION_ARCHIVE: agy resume requires the parent conversation records");
      }
    }

    const preamble =
      ctx.permissionMode === "read-only"
        ? `[Workspace: ${ctx.worktree}] [Mode: STRICT READ-ONLY -- write temporary compiler/test files ONLY under ${sandbox.roTmpDir}]\n\n`
        : `[Workspace: ${ctx.worktree}]\n\n`;

    const prompt = `${preamble}Read and carry out the full task brief at ${JSON.stringify(ctx.briefPath)}.${reviewSuffix(ctx.role)}`;

    // Never pass --effort alongside suffixed slug: agy 1.4.1 rejects mismatches
    // and can silently fall back when given base model + unsupported effort.
    const rawCmd: string[] = [
      agyBin,
      "-p",
      prompt,
      "--model",
      slug,
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--dangerously-skip-permissions",
      "--add-dir",
      path.dirname(ctx.briefPath),
      "--log-file",
      "/dev/fd/3",
    ];

    if (ctx.resumeSessionId) {
      rawCmd.push("--conversation", ctx.resumeSessionId);
    }

    const env: NodeJS.ProcessEnv = { ...process.env, HOME: privateHome, ARB_AGY_WORKER: "1" };
    delete env.ANTIGRAVITY_APP_DATA_DIR;
    delete env.ANTIGRAVITY_CONFIG_REL_DIR;
    delete env.ANTIGRAVITY_GEMINI_DIR;
    const wrapped = sandbox.wrapCommand(rawCmd, env);

    appendResultLine(
      ctx.resultPath,
      `[arb:agy] spawn ${wrapped.cmd[0]} (slug=${slug}, mode=${ctx.permissionMode})`,
    );

    const reported = new Set<string>();
    const labels = new Set<string>();
    let flagFailed = false;
    let malformed = false;
    let result: Record<string, unknown> | undefined;
    const stderrChunks: string[] = [];
    const child = spawn(wrapped.cmd[0]!, wrapped.cmd.slice(1), {
      cwd: ctx.worktree,
      env: wrapped.env as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    if (child.pid) ctx.onSpawn?.(child.pid);
    const closed = new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      const txt = chunk.toString("utf8");
      stderrChunks.push(txt);
      for (const ln of txt.split(/\r?\n/)) {
        if (ln.trim()) appendResultLine(ctx.resultPath, `[agy:stderr] ${ln}`);
      }
    });
    const events = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    events.on("line", line => {
      if (!line.trim()) return;
      try {
        const event = JSON.parse(line);
        if (result) { malformed = true; return; }
        if (event.event === "init" && typeof event.init?.model === "string" && event.init.model) {
          reported.add(event.init.model);
        } else if (event.event === "result") {
          if (!event.result || typeof event.result.status !== "string") { malformed = true; return; }
          result = event.result;
          if (typeof event.result.model === "string" && event.result.model) reported.add(event.result.model);
        }
      } catch { malformed = true; }
    });
    // Diagnostics can disqualify a turn. Only a structured CLI event can supply
    // the positive identity; tool output and scratch files never do so.
    const diagnostics = createInterface({ input: child.stdio[3] as Readable, crlfDelay: Infinity });
    diagnostics.on("line", line => {
      if (/Failed to resolve model flag/.test(line)) flagFailed = true;
      const match = /Propagating selected model override to backend:\s*label="([^"]+)"/.exec(line);
      if (match) labels.add(match[1]!);
    });
    let finalExit = await closed;
    const mismatch = [...reported, ...labels].find(model => !verifyModelMatch("agy", ctx.model, ctx.effort, model).ok);
    const observedModel = mismatch ?? reported.values().next().value ?? null;
    const engineSessionId = typeof result?.conversation_id === "string" && result.conversation_id
      ? result.conversation_id : ctx.resumeSessionId ?? null;
    const replyText = typeof result?.response === "string" ? result.response.trim() : "";
    let errorMessage: string | null = null;
    if (malformed || !result) {
      finalExit ||= 1;
      errorMessage = "invalid agy final JSON";
    } else if (result.status !== "SUCCESS" || result.error) {
      finalExit ||= 1;
      errorMessage = String(result.error || "agy returned no successful final status");
    } else if (flagFailed || mismatch || !reported.size) {
      finalExit ||= 4;
      errorMessage = "MODEL_MISMATCH: " + (flagFailed ? "agy failed to resolve the model flag"
        : mismatch ? `agy reported ${mismatch} for ${slug}` : "agy supplied no model in its response stream");
    }
    if (engineSessionId) ctx.onSession?.(engineSessionId, observedModel);
    if (engineSessionId) copyConversation(privateState, path.join(archives, ctx.attemptId), engineSessionId);
    if (finalExit !== 0 && !errorMessage) {
      errorMessage = stderrChunks.join("").trim().slice(-600) || `agy exited with code ${finalExit}`;
    }

    appendResultLine(
      ctx.resultPath,
      `[arb:agy] done exit=${finalExit} session=${engineSessionId ?? "none"} observed=${observedModel ?? "unknown"}`,
    );

    return {
      exitCode: finalExit,
      replyText,
      engineSessionId,
      observedModel,
      modelEvidence: {
        provider: "agy-cli", model: slug, responseModel: observedModel,
        reportedModels: [...reported], resolutionLabels: [...labels],
        turnCompleted: !malformed && result?.status === "SUCCESS" && !result.error,
      },
      errorMessage,
    };
  } finally {
    sandbox.cleanup();
  }
}
