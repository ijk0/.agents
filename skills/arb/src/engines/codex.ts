import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import { resolveExecutable, type EngineRunContext, type EngineRunResult } from "./types.ts";

function hasUserModelCatalog(): boolean {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const cfgPath = path.join(codexHome, "config.toml");
  if (!fs.existsSync(cfgPath)) return false;
  try {
    const parsed = Bun.TOML.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    return typeof parsed.model_catalog_json === "string" && parsed.model_catalog_json.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Cache Codex's own bundled model catalog under ~/.arb/cache so workers do not
 * hit network timeouts refreshing `/models` on startup. Best-effort: returns
 * undefined if the user already configured `model_catalog_json` or the binary
 * does not support `debug models --bundled`.
 */
function ensureBundledModelCatalog(codexBin: string, arbHome: string): string | undefined {
  if (hasUserModelCatalog()) return undefined;
  const cacheDir = path.join(arbHome, "cache");
  const catalogPath = path.join(cacheDir, "codex-bundled-models.json");
  try {
    const binStat = fs.statSync(fs.realpathSync(codexBin));
    if (fs.existsSync(catalogPath)) {
      const cacheStat = fs.statSync(catalogPath);
      if (cacheStat.size > 0 && cacheStat.mtimeMs >= binStat.mtimeMs) {
        return catalogPath;
      }
    }
    const res = spawnSync(codexBin, ["debug", "models", "--bundled"], {
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.status !== 0 || !res.stdout || !res.stdout.trimStart().startsWith("{")) {
      return fs.existsSync(catalogPath) ? catalogPath : undefined;
    }
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const tmp = `${catalogPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, res.stdout, { mode: 0o600 });
    fs.renameSync(tmp, catalogPath);
    return catalogPath;
  } catch {
    return fs.existsSync(catalogPath) ? catalogPath : undefined;
  }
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
  const isWrite = ctx.permissionMode === "workspace-write";
  const scratchDir = isWrite
    ? undefined
    : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `arb-ro-${ctx.attemptId}-`)));

  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ARB_ACTIVE_WORKER: "1",
      ARB_WORKSPACE: ctx.worktree,
      ...(scratchDir ? { TMPDIR: scratchDir } : {}),
    };

    const preamble = isWrite
      ? `[Workspace: ${ctx.worktree}]\n\n`
      : `[Workspace: ${ctx.worktree}] [Mode: READ-ONLY -- repository is read-only; write any temporary compiler/test probe files ONLY under $TMPDIR (${scratchDir})]\n\n`;
    const promptText = `${preamble}${fs.readFileSync(ctx.briefPath, "utf8")}${reviewSuffix(ctx.role)}`;

    const lastMsgFile = path.join(ctx.logsDir, `${ctx.attemptId}.codex-last.md`);
    try {
      fs.rmSync(lastMsgFile, { force: true });
    } catch {
      // Ignore missing file.
    }

    // Native `-s read-only` blocks writes to $TMPDIR too, preventing reviewers from compiling probes.
    // Give read-only Codex workers a dedicated writable scratch dir while keeping the repo read-only.
    const sandboxFlags = isWrite
      ? ["-s", "workspace-write"]
      : [
          "-c",
          'default_permissions="arb-ro"',
          "-c",
          `permissions.arb-ro.filesystem={":root"="read",${JSON.stringify(scratchDir)}="write"}`,
          "-c",
          "permissions.arb-ro.network.enabled=false",
        ];

    const bundledCatalog = ensureBundledModelCatalog(codexBin, ctx.arbHome);

    const commonFlags = [
      "--skip-git-repo-check",
      "-c",
      "features.plugins=false",
      ...(bundledCatalog ? ["-c", `model_catalog_json=${JSON.stringify(bundledCatalog)}`] : []),
      "-m",
      ctx.model,
      "-c",
      `model_reasoning_effort="${ctx.effort}"`,
      "--json",
      "-o",
      lastMsgFile,
    ];

    let args: string[];
    if (ctx.resumeSessionId) {
      args = [
        "exec",
        "-C",
        ctx.worktree,
        ...sandboxFlags,
        "resume",
        ...commonFlags,
        ctx.resumeSessionId,
        "-",
      ];
    } else if (ctx.forkSessionId) {
      args = [
        "exec",
        "-C",
        ctx.worktree,
        ...sandboxFlags,
        "fork",
        ...commonFlags,
        ctx.forkSessionId,
        "-",
      ];
    } else {
      args = ["exec", "-C", ctx.worktree, ...sandboxFlags, ...commonFlags, "-"];
    }

    appendResultLine(ctx.resultPath, `[arb:codex] spawn ${codexBin} ${args.join(" ")}`);

    let engineSessionId: string | null = ctx.resumeSessionId ?? null;
    let observedModel: string | null = null;
    let lastStreamReply = "";
    let turnCompleted = false;
    let sawJsonEvent = false;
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
        sawJsonEvent = true;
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
          observedModel = ev.model;
          if (engineSessionId) ctx.onSession?.(engineSessionId, observedModel);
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
            observedModel = payload.model;
            if (engineSessionId) ctx.onSession?.(engineSessionId, observedModel);
          }
        }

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

    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(codexBin, args, {
        cwd: ctx.worktree,
        env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      if (child.pid) ctx.onSpawn?.(child.pid);
      child.stdin.on("error", (err) => {
        if ((err as NodeJS.ErrnoException).code !== "EPIPE") reject(err);
      });
      child.stdin.write(promptText);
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
        // Ignore cleanup error.
      }
    }
    if (!replyText && lastStreamReply) {
      replyText = lastStreamReply.trim();
    }

    const errorMessage =
      turnFailure ||
      (exitCode !== 0
        ? stderrChunks.join("").trim().slice(-600) || `codex exited with code ${exitCode}`
        : sawJsonEvent && !turnCompleted && !replyText
          ? "Codex stream ended without turn.completed"
          : null);

    return {
      exitCode: exitCode || (errorMessage ? 1 : 0),
      replyText,
      engineSessionId,
      observedModel,
      errorMessage,
    };
  } finally {
    if (scratchDir) {
      try {
        fs.rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of probe scratch space.
      }
    }
  }
}
