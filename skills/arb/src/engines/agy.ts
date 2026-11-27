import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { appendResultLine } from "../brief.ts";
import { parseAgyModelAndEffort } from "../config.ts";
import { createReadOnlySandbox, type ReadOnlySandboxSpec } from "../sandbox.ts";
import { resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";

export async function runAgyEngine(ctx: EngineRunContext): Promise<EngineRunResult> {
  const agyBin = resolveExecutable("ARB_AGY_BIN", "agy");
  const { slug } = parseAgyModelAndEffort(ctx.model, ctx.effort);
  const briefRaw = fs.readFileSync(ctx.briefPath, "utf8");

  let roSandbox: ReadOnlySandboxSpec | null = null;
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
    const agyLogFile = roSandbox
      ? path.join(roSandbox.roTmpDir, "agy.log")
      : path.join(ctx.logsDir, `${ctx.attemptId}.agy.log`);

    const preamble =
      ctx.permissionMode === "read-only"
        ? `[Workspace: ${ctx.worktree}] [Mode: STRICT READ-ONLY -- write temporary compiler/test files ONLY under ${roSandbox!.roTmpDir}]\n\n`
        : `[Workspace: ${ctx.worktree}]\n\n`;

    const fullPrompt = `${preamble}${briefRaw}`;

    // Never pass --effort alongside suffixed slug: agy 1.4.1 rejects mismatches
    // and can silently fall back when given base model + unsupported effort.
    const rawCmd: string[] = [
      agyBin,
      "-p",
      fullPrompt,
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

    const wrapped = roSandbox
      ? roSandbox.wrapCommand(rawCmd, process.env)
      : { cmd: rawCmd, env: { ...process.env } };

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
      // Find JSON payload on stdout
      const jsonCandidate = stdoutText.startsWith("{")
        ? stdoutText
        : (stdoutText
            .split(/\r?\n/)
            .reverse()
            .find((ln) => ln.trim().startsWith("{")) ?? "");

      if (jsonCandidate) {
        try {
          const parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
          if (typeof parsed.conversation_id === "string" && parsed.conversation_id) {
            engineSessionId = parsed.conversation_id;
          }
          if (typeof parsed.model === "string" && parsed.model) {
            observedModel = parsed.model;
          }
          if (typeof parsed.response === "string") {
            replyText = parsed.response.trim();
          }
          if (parsed.status === "ERROR" || (typeof parsed.error === "string" && parsed.error)) {
            finalExit = finalExit || 1;
            errorMessage = String(parsed.error || "agy returned status=ERROR");
          }
          if (engineSessionId) {
            ctx.onSession?.(engineSessionId, observedModel);
          }
        } catch {
          replyText = stdoutText;
        }
      } else {
        replyText = stdoutText;
      }
    }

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
    roSandbox?.cleanup();
  }
}
