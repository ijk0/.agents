import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import { endpointOrigin, resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";
import { codexRuntime } from "./codex-runtime.ts";
import { workerEnvironment } from "../sandbox.ts";
import { verifyModelMatch } from "../db.ts";

function findCodexRollout(sessionId: string, codexHome: string): string | null {
  const sessionsRoot = path.join(codexHome, "sessions");
  if (!fs.existsSync(sessionsRoot)) return null;

  // Walk newest year/month/day directories first to locate rollout-*<sessionId>.jsonl quickly
  const walkNewest = (dir: string, depth: number): string | null => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        b.name.localeCompare(a.name),
      );
    } catch {
      return null;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name.endsWith(`-${sessionId}.jsonl`)) {
        return full;
      } else if (ent.isDirectory() && depth < 4) {
        const hit = walkNewest(full, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };

  return walkNewest(sessionsRoot, 0);
}

// A resumed session contains older turns as well. Inspect only bytes appended by
// this invocation. Embedded messages are not model declarations.
export async function readCodexTurnModel(file: string, offset = 0, sinceMs = 0, observe?: (model: string) => void): Promise<string | null> {
  const stream = fs.createReadStream(file, { start: offset, encoding: "utf8" });
  let model: string | null = null;
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line.includes('"turn_context"')) continue;
      try {
        const event = JSON.parse(line);
        if (event.type === "turn_context" && (!sinceMs || Date.parse(event.timestamp) >= sinceMs)) {
          if (typeof event.payload?.model === "string" && event.payload.model) {
            model = event.payload.model;
            observe?.(event.payload.model);
          }
        }
      } catch { /* a partially flushed record is not evidence */ }
    }
  } finally {
    stream.destroy();
  }
  return model;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

export async function runCodexEngine(ctx: EngineRunContext): Promise<EngineRunResult> {
  const codexBin = resolveExecutable("ARB_CODEX_BIN", "codex");
  const runtime = codexRuntime(ctx);
  const env = {
    ...workerEnvironment(process.env),
    CODEX_HOME: runtime.home,
    TMPDIR: runtime.scratch,
    ARB_ACTIVE_WORKER: "1",
    ARB_WORKSPACE: ctx.worktree,
  };
  if (!runtime.configuredCatalog) {
    // An explicit local catalog keeps every auth mode and ETag refresh offline.
    // Pin the binary's own metadata for this lineage, including older resumes.
    const catalog = path.join(runtime.home, "bundled-models.json");
    if (!fs.existsSync(catalog)) {
      const bundled = spawnSync(codexBin, ["debug", "models", "--bundled"], {
        cwd: runtime.cwd, env, encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
      });
      if (bundled.error) throw bundled.error;
      if (bundled.status !== 0) {
        throw new Error("Codex could not export its bundled model catalog: " + bundled.stderr.trim());
      }
      const temporary = path.join(runtime.scratch, "bundled-models.tmp");
      fs.writeFileSync(temporary, bundled.stdout, { mode: 0o600 });
      fs.renameSync(temporary, catalog);
    }
    runtime.args.push("-c", "model_catalog_json=" + JSON.stringify(catalog));
  }
  const sourceSession = ctx.resumeSessionId ?? ctx.forkSessionId;
  if (runtime.legacyParent && sourceSession) {
    const old = findCodexRollout(sourceSession, runtime.source);
    if (!old) throw new Error("MISSING_SESSION_ARCHIVE: no matching historical Codex rollout");
    const dest = path.join(runtime.home,path.relative(runtime.source,old));
    fs.mkdirSync(path.dirname(dest),{recursive:true}); fs.copyFileSync(old,dest);
  }
  const promptText = `Candidate working directory: ${JSON.stringify(ctx.worktree)}. Use this directory as the workdir of repository tools.\n\n` + fs.readFileSync(ctx.briefPath, "utf8");
  const lastMsgFile = path.join(ctx.logsDir, `${ctx.attemptId}.codex-last.md`);
  try {
    fs.rmSync(lastMsgFile, { force: true });
  } catch {
    // Ignore missing file
  }

  let args: string[];
  if (ctx.resumeSessionId) {
    args = [
      "exec",
      "resume",
      "-m",
      ctx.model,
      "-c",
      `model_reasoning_effort="${ctx.effort}"`,
      ...runtime.args,
      "--json",
      "-o",
      lastMsgFile,
      ctx.resumeSessionId,
      "-",
    ];
  } else if (ctx.forkSessionId) {
    args = [
      "exec",
      "fork",
      "-m",
      ctx.model,
      "-c",
      `model_reasoning_effort="${ctx.effort}"`,
      ...runtime.args,
      "--json",
      "-o",
      lastMsgFile,
      ctx.forkSessionId,
      "-",
    ];
  } else {
    args = [
      "exec",
      "-C",
      runtime.cwd,
      ...runtime.args,
      "-m",
      ctx.model,
      "-c",
      `model_reasoning_effort="${ctx.effort}"`,
      "--json",
      "-o",
      lastMsgFile,
      "-",
    ];
  }

  appendResultLine(ctx.resultPath, `[arb:codex] spawn ${codexBin} ${args.join(" ")}`);

  let engineSessionId: string | null = ctx.resumeSessionId ?? null;
  let observedModel: string | null = null;
  const reportedModels = new Set<string>();
  const observeModel = (model: string) => {
    reportedModels.add(model);
    if (!observedModel || verifyModelMatch("codex", ctx.model, ctx.effort, observedModel).ok) {
      observedModel = model;
    }
  };
  let lastStreamReply = "";
  let turnCompleted = false;
  let turnFailure: string | null = null;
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
      if (type === "turn.started") {
        turnCompleted = false;
        lastStreamReply = "";
      }
      if (type === "turn.failed") {
        const failure = ev.error as { message?: string } | undefined;
        turnFailure = failure?.message || "Codex reported turn.failed";
      }
      if (type === "turn.completed") turnCompleted = true;

      if (typeof ev.thread_id === "string" && ev.thread_id) {
        engineSessionId = ev.thread_id;
        ctx.onSession?.(engineSessionId, observedModel);
      }
      if (typeof ev.model === "string" && ev.model) {
        observeModel(ev.model);
      }

      const payload =
        ev.payload && typeof ev.payload === "object"
          ? (ev.payload as Record<string, unknown>)
          : null;
      if (payload) {
        if (typeof payload.id === "string" && type === "session_meta") {
          engineSessionId = payload.id;
          ctx.onSession?.(engineSessionId, observedModel);
        }
        if (typeof payload.model === "string" && payload.model) {
          observeModel(payload.model);
          if (engineSessionId) ctx.onSession?.(engineSessionId, observedModel);
        }
      }

      // codex exec --json item events
      const item =
        ev.item && typeof ev.item === "object" ? (ev.item as Record<string, unknown>) : null;
      if (item) {
        const itemType = String(item.type || "");
        if (type === "item.completed" && itemType === "agent_message" && typeof item.text === "string") {
          lastStreamReply = item.text;
          appendResultLine(ctx.resultPath, `[codex:agent_message] (${item.text.length} chars)`);
          return;
        }
        if (itemType === "command_execution") {
          appendResultLine(
            ctx.resultPath,
            `[codex:cmd] ${String(item.command || "")} -> exit=${String(item.exit_code ?? "running")}`,
          );
          return;
        }
      }

      if (payload && payload.type === "message" && payload.role === "assistant") {
        const txt = extractTextFromContent(payload.content);
        if (txt) lastStreamReply = txt;
      }

      if (type === "error" || type === "turn.failed") {
        appendResultLine(ctx.resultPath, `[codex:${type}] ${trimmed}`);
      } else if (type) {
        appendResultLine(ctx.resultPath, `[codex:${type}]`);
      }
    } catch {
      appendResultLine(ctx.resultPath, trimmed);
    }
  };

  const previousRollout = ctx.resumeSessionId ? findCodexRollout(ctx.resumeSessionId,runtime.home) : null;
  const previousBytes = previousRollout ? fs.statSync(previousRollout).size : 0;
  const startedAt = Date.now();
  const exitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(codexBin, args, {
      cwd: runtime.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    if (child.pid) ctx.onSpawn?.(child.pid);
    child.stdin.on("error", err => { if ((err as NodeJS.ErrnoException).code !== "EPIPE") reject(err); });
    child.stdin.write(promptText + reviewSuffix(ctx.role));
    child.stdin.end();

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
        if (ln.trim()) appendResultLine(ctx.resultPath, `[codex:stderr] ${ln}`);
      }
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
      resolve(code ?? 1);
    });
  });

  let replyText = "";
  if (fs.existsSync(lastMsgFile)) {
    replyText = fs.readFileSync(lastMsgFile, "utf8").trim();
    try {
      fs.rmSync(lastMsgFile, { force: true });
    } catch {
      // Ignore cleanup error
    }
  }
  if (!replyText && lastStreamReply) {
    replyText = lastStreamReply.trim();
  }

  if (engineSessionId) {
    const file = findCodexRollout(engineSessionId,runtime.home);
    if (file) await readCodexTurnModel(file, file === previousRollout ? previousBytes : 0, startedAt, observeModel);
  }

  const errorMessage = turnFailure || (
    exitCode !== 0
      ? stderrChunks.join("").trim().slice(-600) || `codex exited with code ${exitCode}`
      : !turnCompleted ? "Codex stream ended without turn.completed" : null);

  return {
    exitCode: exitCode || (errorMessage ? 1 : 0),
    replyText,
    engineSessionId,
    observedModel,
    modelEvidence: {provider:runtime.provider, model:ctx.model, responseModel:observedModel,
      reportedModels:[...reportedModels], turnCompleted:turnCompleted && !turnFailure, endpointOrigin:endpointOrigin(runtime.endpoint)},
    errorMessage,
  };
}
