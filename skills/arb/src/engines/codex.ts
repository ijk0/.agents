import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { appendResultLine, reviewSuffix } from "../brief.ts";
import {
  DEFAULT_COMMAND_SUMMARY_BYTES,
  buildWorkerPreamble,
  resolveExecutable,
  type EngineRunContext,
  type EngineRunResult,
} from "./types.ts";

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

const SHELL_LAUNCHER_RE =
  /^(?:\/usr\/bin\/env\s+)?(?:\/bin\/|\/usr\/bin\/)?(?:zsh|bash|sh)\s+-(?:l|c|lc|cl)\s+/;

export function stripShellLauncher(rawCommand: string): string {
  const trimmed = rawCommand.trim();
  const match = SHELL_LAUNCHER_RE.exec(trimmed);
  if (!match) return trimmed;

  const rest = trimmed.slice(match[0].length);
  if (rest.length >= 2 && rest.startsWith("'") && rest.endsWith("'")) {
    const inner = rest.slice(1, -1);
    if (!inner.replace(/'\\''|'"'"'/g, "").includes("'")) {
      return inner.replace(/'\\''|'"'"'/g, "'");
    }
    return rest;
  }

  if (rest.length >= 2 && rest.startsWith('"') && rest.endsWith('"')) {
    for (let i = 1; i < rest.length - 1; i += 1) {
      if (rest[i] === "\\" && i + 1 < rest.length - 1) {
        i += 1;
        continue;
      }
      if (rest[i] === '"') return rest;
    }
    return rest.slice(1, -1).replace(/\\([\\"$`])/g, "$1");
  }

  return rest;
}

/**
 * Truncate on whole Unicode codepoint boundaries so the returned string never
 * exceeds `maxBytes` UTF-8 bytes or splits a multi-byte sequence.
 */
export function truncateUtf8Bytes(
  input: string,
  maxBytes: number,
): { text: string; omittedBytes: number } {
  const totalBytes = Buffer.byteLength(input, "utf8");
  if (totalBytes <= maxBytes) return { text: input, omittedBytes: 0 };
  if (maxBytes <= 0) return { text: "", omittedBytes: totalBytes };
  if (maxBytes <= 3) return { text: ".".repeat(maxBytes), omittedBytes: totalBytes };

  const budget = maxBytes - 3;
  let usedBytes = 0;
  let cutIndex = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (usedBytes + chBytes > budget) break;
    usedBytes += chBytes;
    cutIndex += ch.length;
  }
  return {
    text: `${input.slice(0, cutIndex)}…`,
    omittedBytes: totalBytes - usedBytes,
  };
}

export function summarizeCodexCommand(
  rawCommand: string,
  maxBytes: number,
): { summary: string; omittedBytes: number } {
  const unwrapped = stripShellLauncher(rawCommand);
  const singleLine = unwrapped.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  const { text, omittedBytes } = truncateUtf8Bytes(singleLine, maxBytes);
  return { summary: text, omittedBytes };
}

export interface CodexStreamState {
  engineSessionId: string | null;
  observedModel: string | null;
  compactedCount: number;
  lastStreamReply: string;
  turnCompleted: boolean;
  sawJsonEvent: boolean;
  turnFailure: string | null;
}

function inspectCodexRolloutLog(sessionId: string): {
  observedModel: string | null;
  compactedCount: number;
} {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
    return { observedModel: null, compactedCount: 0 };
  }
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const roots = [path.join(codexHome, "sessions"), path.join(codexHome, "archived_sessions")];
  let rolloutFile: string | null = null;
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const rel of new Bun.Glob(`**/rollout-*${sessionId}.jsonl`).scanSync({ cwd: root })) {
      const stem = path.basename(rel, ".jsonl");
      const tailId = stem.replace(/^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-)?/, "").split("_").pop();
      if (tailId === sessionId) {
        rolloutFile = path.join(root, rel);
        break;
      }
    }
    if (rolloutFile) break;
  }
  if (!rolloutFile) return { observedModel: null, compactedCount: 0 };

  let observedModel: string | null = null;
  let compactedCount = 0;
  try {
    const raw = fs.readFileSync(rolloutFile, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        if (row.type === "compacted") {
          compactedCount += 1;
        } else if (row.type === "turn_context" && row.payload && typeof row.payload === "object") {
          const m = (row.payload as Record<string, unknown>).model;
          if (typeof m === "string" && m.trim()) observedModel = m.trim();
        }
      } catch {
        // Ignore partial or malformed rollout lines.
      }
    }
  } catch {
    return { observedModel: null, compactedCount: 0 };
  }
  return { observedModel, compactedCount };
}

interface CodexStreamOptions {
  maxSummaryBytes: number;
  initialSessionId?: string | null;
  onSession?: (sessionId: string, observedModel: string | null) => void;
}

export function createCodexStreamTracker(opts: CodexStreamOptions) {
  let engineSessionId: string | null = opts.initialSessionId ?? null;
  let observedModel: string | null = null;
  let compactedCount = 0;
  let lastStreamReply = "";
  let turnCompleted = false;
  let sawJsonEvent = false;
  let turnFailure: string | null = null;
  let syntheticCmdSeq = 0;
  const startedCommands = new Set<string>();
  const pendingSyntheticIds = new Map<string, string[]>();

  const resolveCommandId = (eventType: string, explicitId: string, rawCommand: string): string => {
    if (explicitId) return explicitId;
    if (eventType === "item.started") {
      const generated = `cmd_${++syntheticCmdSeq}`;
      const queue = pendingSyntheticIds.get(rawCommand);
      if (queue) queue.push(generated);
      else pendingSyntheticIds.set(rawCommand, [generated]);
      return generated;
    }
    const queue = pendingSyntheticIds.get(rawCommand);
    if (queue && queue.length > 0) {
      const matched = queue.shift()!;
      if (queue.length === 0) pendingSyntheticIds.delete(rawCommand);
      return matched;
    }
    return `cmd_${++syntheticCmdSeq}`;
  };

  const formatFileChangeItem = (item: Record<string, unknown>): string => {
    const idToken = typeof item.id === "string" && item.id.trim() ? ` id=${item.id.trim()}` : "";
    const status =
      typeof item.status === "string" && item.status.trim()
        ? item.status.trim().replace(/\s+/g, "_")
        : "completed";
    const changes = Array.isArray(item.changes)
      ? item.changes
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
          .map((c) => {
            const kind = typeof c.kind === "string" && c.kind ? c.kind : "edit";
            const file = typeof c.path === "string" ? c.path : "?";
            return `${kind}:${file}`;
          })
          .join(", ")
      : "";
    if (!changes) return `[codex:file_change]${idToken} status=${status}`;
    const { text, omittedBytes } = truncateUtf8Bytes(changes, opts.maxSummaryBytes);
    const tail = omittedBytes > 0 ? ` (+${omittedBytes}B)` : "";
    return `[codex:file_change]${idToken} status=${status} files=${JSON.stringify(text)}${tail}`;
  };

  const consumeLine = (line: string): string[] => {
    const trimmed = line.trim();
    if (!trimmed) return [];
    if (!trimmed.startsWith("{")) return [trimmed];

    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return [trimmed];
    }

    sawJsonEvent = true;
    const type = typeof ev.type === "string" ? ev.type : "";
    if (type === "turn.started") {
      turnCompleted = false;
      lastStreamReply = "";
    } else if (type === "turn.failed") {
      const failure = ev.error as { message?: unknown } | undefined;
      turnFailure =
        typeof failure?.message === "string" && failure.message
          ? failure.message
          : "Codex reported turn.failed";
    } else if (type === "turn.completed") {
      turnCompleted = true;
    } else if (type === "compacted" || type === "context.compacted") {
      compactedCount += 1;
    }

    let sessionUpdated = false;
    if (typeof ev.thread_id === "string" && ev.thread_id) {
      engineSessionId = ev.thread_id;
      sessionUpdated = true;
    }
    if (typeof ev.model === "string" && ev.model) {
      observedModel = ev.model;
      if (engineSessionId) sessionUpdated = true;
    }

    const payload =
      ev.payload && typeof ev.payload === "object"
        ? (ev.payload as Record<string, unknown>)
        : null;
    if (payload) {
      if (typeof payload.id === "string" && payload.id && type === "session_meta") {
        engineSessionId = payload.id;
        sessionUpdated = true;
      }
      if (typeof payload.model === "string" && payload.model) {
        observedModel = payload.model;
        if (engineSessionId) sessionUpdated = true;
      }
      if (payload.type === "message" && payload.role === "assistant") {
        const txt = extractTextFromContent(payload.content);
        if (txt) lastStreamReply = txt;
      }
    }

    const lines = consumeEvent(type, ev, trimmed);
    if (!sessionUpdated || !engineSessionId || !opts.onSession) return lines;

    // finalizeAttempt persists the snapshot again, even if this early write fails.
    try {
      opts.onSession(engineSessionId, observedModel);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const { text } = truncateUtf8Bytes(message.replace(/\s+/g, " ").trim(), opts.maxSummaryBytes);
      lines.push(`[arb:codex] session update failed: ${text}`);
    }
    return lines;
  };

  const consumeEvent = (type: string, ev: Record<string, unknown>, trimmed: string): string[] => {
    const item =
      ev.item && typeof ev.item === "object" ? (ev.item as Record<string, unknown>) : null;
    if (item) {
      const itemType = typeof item.type === "string" ? item.type : "";
      if (itemType === "agent_message") {
        if (type === "item.completed" && typeof item.text === "string") {
          lastStreamReply = item.text;
          return [`[codex:agent_message] (${item.text.length} chars)`];
        }
        return [];
      }

      if (itemType === "command_execution") {
        if (type === "item.updated") return [];
        const rawCommand = typeof item.command === "string" ? item.command : "";
        const explicitId = typeof item.id === "string" ? item.id.trim() : "";
        const cmdId = resolveCommandId(type, explicitId, rawCommand);
        const exitCode =
          typeof item.exit_code === "number" && Number.isFinite(item.exit_code)
            ? item.exit_code
            : null;
        const rawStatus = typeof item.status === "string" ? item.status.trim() : "";
        const status = rawStatus
          ? rawStatus.replace(/\s+/g, "_")
          : type === "item.completed"
            ? exitCode === 0
              ? "completed"
              : "failed"
            : "in_progress";

        const { summary, omittedBytes } = summarizeCodexCommand(rawCommand, opts.maxSummaryBytes);
        const cmdField = `cmd=${JSON.stringify(summary)}${omittedBytes > 0 ? ` (+${omittedBytes}B)` : ""}`;

        if (type !== "item.completed") {
          startedCommands.add(cmdId);
          return [`[codex:cmd] id=${cmdId} status=${status} ${cmdField}`];
        }

        const sawStart = startedCommands.delete(cmdId);
        const exitToken = exitCode !== null ? String(exitCode) : "-";
        const isCleanCompletion = sawStart && exitCode === 0 && status === "completed";
        return [
          isCleanCompletion
            ? `[codex:cmd] id=${cmdId} status=${status} exit=${exitToken}`
            : `[codex:cmd] id=${cmdId} status=${status} exit=${exitToken} ${cmdField}`,
        ];
      }

      if (itemType === "file_change") {
        return type === "item.completed" ? [formatFileChangeItem(item)] : [];
      }

      if (itemType === "mcp_tool_call") {
        if (type !== "item.completed") return [];
        const status =
          typeof item.status === "string" && item.status.trim() ? item.status.trim() : "completed";
        const tool =
          typeof item.tool === "string" && item.tool
            ? item.tool
            : typeof item.name === "string" && item.name
              ? item.name
              : "unknown";
        return [`[codex:mcp_tool] status=${status} tool=${tool}`];
      }

      if (itemType === "error") {
        return [`[codex:item.error] ${trimmed}`];
      }

      if (type.startsWith("item.")) return [];
    }

    if (type === "error" || type === "turn.failed") {
      return [`[codex:${type}] ${trimmed}`];
    }
    if (type === "thread.started" || type === "session_meta") {
      return [
        `[codex:${type}] session=${engineSessionId ?? "unknown"} model=${observedModel ?? "unknown"}`,
      ];
    }
    if (type === "event_msg" || type === "response_item" || type === "turn_context" || !type) {
      return [];
    }
    return [`[codex:${type}]`];
  };

  return {
    consumeLine,
    snapshot(): CodexStreamState {
      return {
        engineSessionId,
        observedModel,
        compactedCount,
        lastStreamReply,
        turnCompleted,
        sawJsonEvent,
        turnFailure,
      };
    },
  };
}

export function createCodexOutput(opts: CodexStreamOptions & {
  resultPath: string;
  lastMsgFile: string;
}) {
  const { resultPath, lastMsgFile } = opts;
  const tracker = createCodexStreamTracker(opts);
  const stderrChunks: string[] = [];
  let stdoutBuf = "";

  function flushJsonLine(line: string) {
    for (const entry of tracker.consumeLine(line)) appendResultLine(resultPath, entry);
  }

  function onStdout(chunk: Buffer) {
    stdoutBuf += chunk.toString("utf8");
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? "";
    for (const line of lines) flushJsonLine(line);
  }

  function onStderr(chunk: Buffer) {
    const text = chunk.toString("utf8");
    stderrChunks.push(text);
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) appendResultLine(resultPath, `[codex:stderr] ${line}`);
    }
  }

  function finish(exitCode: number): EngineRunResult {
    if (stdoutBuf.trim()) flushJsonLine(stdoutBuf);
    const state = tracker.snapshot();
    const rollout = state.engineSessionId
      ? inspectCodexRolloutLog(state.engineSessionId)
      : { observedModel: null, compactedCount: 0 };
    const finalObservedModel = state.observedModel ?? rollout.observedModel;
    const finalCompactedCount = Math.max(state.compactedCount, rollout.compactedCount);
    let replyText = "";
    if (fs.existsSync(lastMsgFile)) {
      replyText = fs.readFileSync(lastMsgFile, "utf8").trim();
      try {
        fs.rmSync(lastMsgFile, { force: true });
      } catch {
        // Ignore cleanup error.
      }
    }
    if (!replyText && state.lastStreamReply) {
      replyText = state.lastStreamReply.trim();
    }

    const errorMessage =
      state.turnFailure ||
      (exitCode !== 0
        ? stderrChunks.join("").trim().slice(-600) || `codex exited with code ${exitCode}`
        : state.sawJsonEvent && !state.turnCompleted && !replyText
          ? "Codex stream ended without turn.completed"
          : null);
    const finalExit = exitCode || (errorMessage ? 1 : 0);

    const compactSuffix = finalCompactedCount > 0 ? ` compacted=${finalCompactedCount}` : "";
    appendResultLine(
      resultPath,
      `[arb:codex] done exit=${finalExit} session=${state.engineSessionId ?? "none"} observed=${finalObservedModel ?? "unknown"}${compactSuffix}`,
    );

    return {
      exitCode: finalExit,
      replyText,
      engineSessionId: state.engineSessionId,
      observedModel: finalObservedModel,
      compactedCount: finalCompactedCount,
      errorMessage,
    };
  }

  return { onStdout, onStderr, finish };
}

export async function runCodexEngine(ctx: EngineRunContext): Promise<EngineRunResult> {
  const codexBin = resolveExecutable("ARB_CODEX_BIN", "codex");
  const isWrite = ctx.permissionMode === "workspace-write";
  const summaryMaxBytes = ctx.commandSummaryBytes ?? DEFAULT_COMMAND_SUMMARY_BYTES;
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

    const preamble = buildWorkerPreamble({
      worktree: ctx.worktree,
      permissionMode: ctx.permissionMode,
      scratchDir,
    });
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

    const lineageTag = ctx.resumeSessionId
      ? `, resume=${ctx.resumeSessionId}`
      : ctx.forkSessionId
        ? `, fork=${ctx.forkSessionId}`
        : "";
    appendResultLine(
      ctx.resultPath,
      `[arb:codex] spawn ${codexBin} (model=${ctx.model}, effort=${ctx.effort}, mode=${ctx.permissionMode}${lineageTag})`,
    );

    const output = createCodexOutput({
      resultPath: ctx.resultPath,
      lastMsgFile,
      maxSummaryBytes: summaryMaxBytes,
      initialSessionId: ctx.resumeSessionId ?? null,
      onSession: ctx.onSession,
    });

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

      child.stdout.on("data", output.onStdout);
      child.stderr.on("data", output.onStderr);
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });

    return output.finish(exitCode);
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
