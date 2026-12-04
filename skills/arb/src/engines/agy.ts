import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import { parseAgyModelAndEffort } from "../config.ts";
import { createEngineSandbox } from "../sandbox.ts";
import { parseFinalObject, resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";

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
    const agyLogFile = path.join(sandbox.roTmpDir, "agy.log");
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
      "json",
      "--disable-slash-commands",
      "--dangerously-skip-permissions",
      "--add-dir",
      path.dirname(ctx.briefPath),
      "--log-file",
      agyLogFile,
    ];

    if (ctx.resumeSessionId) {
      rawCmd.push("--conversation", ctx.resumeSessionId);
    }
    if (ctx.originalBriefPath && path.dirname(ctx.originalBriefPath) !== path.dirname(ctx.briefPath)) {
      rawCmd.push("--add-dir", path.dirname(ctx.originalBriefPath));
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

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(wrapped.cmd[0]!, wrapped.cmd.slice(1), {
        cwd: ctx.worktree,
        env: wrapped.env as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      if (child.pid) ctx.onSpawn?.(child.pid);
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutChunks.push(chunk.toString("utf8"));
      });

      child.stderr.on("data", (chunk: Buffer) => {
        const txt = chunk.toString("utf8");
        stderrChunks.push(txt);
        for (const ln of txt.split(/\r?\n/)) {
          if (ln.trim()) appendResultLine(ctx.resultPath, `[agy:stderr] ${ln}`);
        }
      });

      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });

    const stdoutText = stdoutChunks.join("").trim();
    let engineSessionId: string | null = ctx.resumeSessionId ?? null;
    let observedModel: string | null = null;
    let replyText = "";
    let errorMessage: string | null = null;
    let finalExit = exitCode;

    // Inspect agy internal log for model resolution truth & silent fallback detection
    if (fs.existsSync(agyLogFile)) {
      const logContent = fs.readFileSync(agyLogFile, "utf8");
      const failFlagMatch = logContent.match(/Failed to resolve model flag[^\n]*/);
      if (failFlagMatch && !logContent.includes("Propagating selected model override")) {
        finalExit = finalExit || 4;
        errorMessage = `agy model flag error: ${failFlagMatch[0]}`;
      }
      const labelMatches = [
        ...logContent.matchAll(/Propagating selected model override to backend:\s*label="([^"]+)"/g),
      ];
      if (labelMatches.length > 0) {
        observedModel = labelMatches[labelMatches.length - 1]![1] ?? null;
      }
    }

    if (stdoutText) {
        try {
          const parsed = parseFinalObject(stdoutText, item => typeof item.status === "string" && ("response" in item || "error" in item || "conversation_id" in item));
          if (typeof parsed.conversation_id === "string" && parsed.conversation_id) {
            engineSessionId = parsed.conversation_id;
          }
          if (typeof parsed.model === "string" && parsed.model) {
            observedModel = parsed.model;
          }
          if (typeof parsed.response === "string") {
            replyText = parsed.response.trim();
          }
          if (parsed.status !== "SUCCESS" || (typeof parsed.error === "string" && parsed.error)) {
            finalExit = finalExit || 1;
            errorMessage = String(parsed.error || "agy returned no successful final status");
          }
          if (engineSessionId) {
            ctx.onSession?.(engineSessionId, observedModel);
          }
        } catch {
          finalExit ||= 1;
          errorMessage = "invalid agy final JSON";
        }
    }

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
      errorMessage,
    };
  } finally {
    sandbox.cleanup();
  }
}
