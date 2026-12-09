import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import { parseAgyModelAndEffort } from "../config.ts";
import { resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";

export async function runAgyEngine(ctx: EngineRunContext): Promise<EngineRunResult> {
  const agyBin = resolveExecutable("ARB_AGY_BIN", "agy");
  const { slug } = parseAgyModelAndEffort(ctx.model, ctx.effort);

  const preamble =
    ctx.permissionMode === "read-only"
      ? `[Workspace: ${ctx.worktree}] [Mode: STRICT READ-ONLY -- do not modify, create, or delete repository files; write temporary compiler/test probe files ONLY under $TMPDIR]\n\n`
      : `[Workspace: ${ctx.worktree}]\n\n`;
  const prompt = `${preamble}Read and carry out the full task brief at ${JSON.stringify(ctx.briefPath)}.${reviewSuffix(ctx.role)}`;

  const args: string[] = [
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
  ];

  if (ctx.resumeSessionId) {
    args.push("--conversation", ctx.resumeSessionId);
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ARB_ACTIVE_WORKER: "1",
    ARB_AGY_WORKER: "1",
  };

  appendResultLine(
    ctx.resultPath,
    `[arb:agy] spawn ${agyBin} (slug=${slug}, mode=${ctx.permissionMode})`,
  );

  let observedModel: string | null = null;
  let malformed = false;
  let result: Record<string, unknown> | undefined;
  const stderrChunks: string[] = [];

  const child = spawn(agyBin, args, {
    cwd: ctx.worktree,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (child.pid) ctx.onSpawn?.(child.pid);

  const closed = new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });

  child.stderr.on("data", (chunk: Buffer) => {
    const txt = chunk.toString("utf8");
    stderrChunks.push(txt);
    for (const ln of txt.split(/\r?\n/)) {
      if (ln.trim()) appendResultLine(ctx.resultPath, `[agy:stderr] ${ln}`);
    }
  });

  const events = createInterface({ input: child.stdout, crlfDelay: Infinity });
  events.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith("{")) {
      appendResultLine(ctx.resultPath, trimmed);
      return;
    }
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>;
      if (event.event === "init") {
        const init = event.init as Record<string, unknown> | undefined;
        if (typeof init?.model === "string" && init.model) observedModel = init.model;
      } else if (event.event === "result") {
        const res = event.result as Record<string, unknown> | undefined;
        if (!res || typeof res.status !== "string") {
          malformed = true;
          return;
        }
        result = res;
        if (typeof res.model === "string" && res.model) observedModel = res.model;
      }
    } catch {
      malformed = true;
    }
  });

  let finalExit = await closed;
  const engineSessionId =
    typeof result?.conversation_id === "string" && result.conversation_id
      ? result.conversation_id
      : (ctx.resumeSessionId ?? null);
  const replyText = typeof result?.response === "string" ? result.response.trim() : "";
  let errorMessage: string | null = null;

  if (malformed || !result) {
    finalExit ||= 1;
    errorMessage = stderrChunks.join("").trim().slice(-600) || "invalid agy final JSON";
  } else if (result.status !== "SUCCESS" || result.error) {
    finalExit ||= 1;
    errorMessage = String(result.error || "agy returned no successful final status");
  }

  if (engineSessionId) ctx.onSession?.(engineSessionId, observedModel);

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
}
