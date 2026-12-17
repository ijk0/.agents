import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  AGY_MODEL_EFFORTS,
  CLAUDE_ALLOWED_EFFORTS,
  CODEX_ALLOWED_EFFORTS,
  ConfigValidationError,
  PI_ALLOWED_EFFORTS,
  ROLE_BACKUPS,
  ROLE_CODEX_ROUTES,
  ROUTE_PRESETS,
  classifyModelFamily,
  ensureArbDirs,
  getArbHome,
  getArbPaths,
  loadConfig,
  parseAgyModelAndEffort,
  parseRouteShorthand,
  saveConfig,
  syncAgySettingsModel,
  validateHostPreset,
  validateRoleRoute,
  type EngineName,
  type KnownRole,
  type PermissionMode,
  type RoleRoute,
} from "./config.ts";
import {
  DEFAULT_MAX_REVIEW_ROUNDS,
  appendResultHeader,
  appendResultLine,
  buildReviewBrief,
  deriveArtifactPaths,
  nextReviewBriefPath,
  publishBrief,
} from "./brief.ts";
import {
  colorEngineOrFamily,
  colorSandbox,
  colorStatus,
  colorVerdict,
  padAnsi,
  renderQuotaBar,
  style,
} from "./color.ts";
import {
  ArbDatabase,
  ArbGuardError,
  assertArtifactPathsAvailable,
  generateId,
  openReadonlyDatabase,
  queryAttemptsSummary,
  queryGateSummaries,
  type AttemptRecord,
  type GateSummaryRow,
} from "./db.ts";
import { runHostGate } from "./gate.ts";
import { buildHandoffBundle } from "./handoff.ts";
import {
  computeTaskReviewCoverage,
  parseCandidateSnapshot,
  serializeCandidateSnapshot,
  type ReviewCoverageSummary,
} from "./review-coverage.ts";
import { dispatchHost, usageReport } from "./usage.ts";
import type { Tokens } from "./usage-log.ts";
import type { Cost } from "./usage-cost.ts";
import {
  fetchAgyQuotaLive,
  formatDurationCompact,
  handlePreInvocationHook,
  handleStopHook,
  readQuotaCache,
  resolveActive5hBucketId,
} from "./quota.ts";
import {
  auditTestMutations,
  captureCandidateSnapshot,
  computeProjectSlug,
  containsPath,
  currentGitHead,
  defaultReviewScope,
  diffCandidateSnapshots,
  formatTestMutationSection,
  overlappingTrees,
  resolveGitCommit,
  resolveRepoRoot,
  resolveWorktree,
} from "./tree.ts";
import { runAgyEngine } from "./engines/agy.ts";
import { runClaudeEngine } from "./engines/claude.ts";
import { runCodexEngine } from "./engines/codex.ts";
import { runPiEngine } from "./engines/pi.ts";
import {
  appendGeminiLog, canonicalPath, geminiReplyPath, guardGeminiArtifacts, prepareGeminiDispatch,
  readGeminiChannel, setupGeminiLane, validateGeminiLane, type GeminiDispatch,
} from "./engines/gemini-app.ts";
import { resolveExecutable } from "./engines/types.ts";

export interface CliContext {
  skillDir: string;
}

function pad(str: string, width: number): string {
  return str.length >= width ? str : str + " ".repeat(width - str.length);
}

function printHelp(): void {
  const h = style.boldCyan;
  const c = style.green;
  const text = `${style.bold("arb")} - lightweight multi-engine orchestration driver (Fable-GPT workflow)

${h("Usage:")}
  ${c("arb")} [config] [--json] [--color | --no-color]
  ${c("arb project")} [-C <dir>] [--json]
  ${c("arb set host")} <profile> [--effort <tier>] [--sync-agy]
  ${c("arb set role")} <role> <preset-or-codex-or-engine:model[@effort]> [--sandbox <read-only|workspace-write>]
  ${c("arb host")} [profile] [--print-cmd] [-- <extra-args...>]

  ${c("arb quota")} [--json]
  ${c("arb usage")} [-C <dir> | --all] [--task <id>] [--host <engine:id|none>] [--json]
  ${c("arb handoff")} [codex-astra|codex-sol|claude-opus|...] [-C <dir>] [--no-launch] [--print-cmd] [--json]

  ${c("arb run")} [--role <role>] (--brief <file.md> | --submit <name.md> < brief.txt)
          [--input-file <text-file>]... [--task <id>] [-C <dir>] [--write]
          [--codex | --fallback-codex] [--engine <codex|claude|agy|pi|gemini-app>] [--model <id>] [--effort <tier>]
          [--lane <name> --scope-file <path> [--claim-timeout <sec>]]
          [--max-rounds <N>] [--recover] [--resume <attempt-id> | --fork <attempt-id>]
          [--timeout <sec>] [--kill-on-timeout] [--detach] [--json]

  ${c("arb gemini setup")} --lane <name> [--json]
  ${c("arb review")} --brief <impl-brief.md> [--task <id>] [-C <dir>]
             [--reply <reply.md>] [--scope <text>] [--base <git-rev>] [--extra-file <file.md>]
             [--important] [--effort <tier>] [--max-rounds <N>]
             [--timeout <sec>] [--kill-on-timeout] [--no-launch] [--detach] [--json]

  ${c("arb gate")} [--task <id>] [-C <dir>] [--report-dir <dir>] [--expect-reports <N>] [--timeout <sec>] [--json] -- <command...>

  ${c("arb wait")} <attempt-id...> [--timeout <sec>] [--kill-on-timeout] [--json]
  ${c("arb cancel")} <attempt-id> [--json]
  ${c("arb status")} [--task <id>] [-C <dir>] [--all] [--json]
  ${c("arb reconcile")} [-C <dir>] [--all] [--json]
`;
  process.stdout.write(text);
}

function parseFlags(argv: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
  passthrough: string[];
  inputFiles: string[];
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let passthrough: string[] = [];
  const inputFiles: string[] = [];

  const booleanFlags = new Set([
    "json",
    "detach",
    "recover",
    "kill-on-timeout",
    "foreground",
    "important",
    "codex",
    "fallback-codex",
    "refresh-quiet",
    "no-launch",
    "sync-agy",
    "all",
    "abandon-dead",
    "print-cmd",
    "write",
    "color",
    "no-color",
    "help",
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      passthrough = argv.slice(i + 1);
      break;
    }
    if (arg === "-C") {
      const val = argv[i + 1];
      if (!val) throw new Error("-C requires a directory argument");
      flags.C = val;
      i += 1;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (/^--input-file(?:=|$)/.test(arg)) {
      const file = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[++i];
      if (!file || file.startsWith("--")) throw new Error("--input-file requires a path");
      inputFiles.push(file);
      continue;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
        continue;
      }
      const key = arg.slice(2);
      if (booleanFlags.has(key)) {
        flags[key] = true;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) {
          throw new Error(`flag --${key} requires a value`);
        }
        flags[key] = next;
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags, passthrough, inputFiles };
}

function inferTaskIdFromBrief(briefPath: string): string {
  let stem = path.basename(briefPath, ".md").replace(/^\d{8,14}[-_]?/, "");
  const suffixRe =
    /[-_](?:impl|fix|patch|round|rev|recheck|cold[-_]?review|cross[-_]?review|design[-_]?review|review)(?:[-_]?r?\d+)?$/i;
  let prev = "";
  while (stem && stem !== prev) {
    prev = stem;
    stem = stem.replace(suffixRe, "");
  }
  return stem || "task";
}

function parseMaxRounds(value: string | boolean | undefined): number {
  if (value === undefined) return DEFAULT_MAX_REVIEW_ROUNDS;
  const n = typeof value === "string" ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new ArbGuardError("INVALID_MAX_ROUNDS", "--max-rounds requires a positive integer");
  }
  return n;
}

function timeoutSeconds(value: string | boolean | undefined): number {
  if (value === undefined) return 3600;
  const seconds = typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new ArbGuardError("INVALID_TIMEOUT", "--timeout requires a positive number of seconds");
  }
  return seconds;
}

function allowedEffortText(engine: EngineName, model: string): string {
  if (engine === "agy") {
    const allowed = AGY_MODEL_EFFORTS[model];
    return allowed ? allowed.join("|") : "low|medium|high";
  }
  if (engine === "claude") return CLAUDE_ALLOWED_EFFORTS.join("|");
  if (engine === "codex") return CODEX_ALLOWED_EFFORTS.join("|");
  if (engine === "gemini-app") return "app-default";
  return PI_ALLOWED_EFFORTS.join("|");
}

function projectPaths(directory: string) {
  const worktree = resolveWorktree(directory);
  const projectSlug = computeProjectSlug(worktree);
  const briefsDir = path.join(getArbPaths().briefsRoot, projectSlug);
  return { worktree, projectSlug, briefsDir };
}

function cmdConfig(asJson: boolean): number {
  const paths = getArbPaths();
  const cfg = loadConfig(paths.arbHome);

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify({ paths, config: cfg, presets: ROUTE_PRESETS }, null, 2)}\n`,
    );
    return 0;
  }

  const lines: string[] = [
    `${style.boldCyan("arb control plane")} ${style.dim(`(${paths.arbHome})`)}`,
    `  ${style.dim("config :")} ${paths.configPath}`,
    `  ${style.dim("db     :")} ${paths.dbPath}`,
    `  ${style.dim("briefs :")} ${paths.briefsRoot}`,
    "",
    style.boldCyan("Host Presets:"),
    `  ${style.bold(pad("ACTIVE", 6))}  ${style.bold(pad("PROFILE", 14))}  ${style.bold(pad("CLI", 7))}  ${style.bold(pad("EFFECTIVE SLUG / MODEL", 30))}  ${style.bold(pad("EFFORT", 8))}  ${style.bold("ALLOWED")}`,
    `  ${style.dim("-".repeat(92))}`,
  ];

  for (const [name, host] of Object.entries(cfg.hosts)) {
    const isActive = name === cfg.default_host;
    const activeCell = isActive
      ? padAnsi(style.boldGreen("[x]"), 6)
      : padAnsi(style.dim("[ ]"), 6);
    const profileCell = isActive ? padAnsi(style.boldGreen(name), 14) : pad(name, 14);
    const effective =
      host.cli === "agy" ? parseAgyModelAndEffort(host.model, host.effort).slug : host.model;
    const fam = classifyModelFamily(host.model, host.cli);
    const cliCell = padAnsi(colorEngineOrFamily(host.cli, host.cli), 7);
    const modelCell = padAnsi(colorEngineOrFamily(effective, fam), 30);
    const effortCell = padAnsi(
      host.effort === "max" || host.effort === "xhigh"
        ? style.boldMagenta(host.effort)
        : style.bold(host.effort),
      8,
    );
    const allowed = allowedEffortText(host.cli as EngineName, host.model);
    lines.push(
      `  ${activeCell}  ${profileCell}  ${cliCell}  ${modelCell}  ${effortCell}  ${style.dim(allowed)}`,
    );
  }

  lines.push(
    "",
    style.boldCyan("Role Routing Matrix:"),
    `  ${style.bold(pad("ROLE", 17))}  ${style.bold(pad("PRIMARY (ENGINE:MODEL@EFFORT)", 34))}  ${style.bold(pad("SANDBOX", 15))}  ${style.bold(pad("CODEX (SOL/ASTRA)", 18))}  ${style.bold("BACKUPS")}`,
    `  ${style.dim("-".repeat(122))}`,
  );

  for (const [role, route] of Object.entries(cfg.roles)) {
    const effectiveModel =
      route.engine === "agy" ? parseAgyModelAndEffort(route.model, route.effort).slug : route.model;
    const primaryStr =
      route.engine === "agy"
        ? `agy:${effectiveModel}`
        : `${route.engine}:${effectiveModel}@${route.effort}`;
    const fam = classifyModelFamily(route.model, route.engine);
    const codexAlias =
      role in ROLE_CODEX_ROUTES ? ROLE_CODEX_ROUTES[role as KnownRole] : "codex-astra-xhigh";
    const backups =
      role in ROLE_BACKUPS ? ROLE_BACKUPS[role as KnownRole].join(", ") : "pi-deepseek-flash";
    lines.push(
      `  ${padAnsi(style.bold(role), 17)}  ${padAnsi(colorEngineOrFamily(primaryStr, fam), 34)}  ${padAnsi(colorSandbox(route.sandbox), 15)}  ${padAnsi(style.green(codexAlias), 18)}  ${style.dim(backups)}`,
    );
  }

  lines.push("", style.boldCyan("Route Presets (`arb set role <role> <preset>`):"));
  for (const [alias, target] of Object.entries(ROUTE_PRESETS)) {
    const enginePrefix = target.split(":")[0] || "";
    lines.push(
      `  ${padAnsi(colorEngineOrFamily(alias, enginePrefix), 20)} ${style.dim("->")} ${target}`,
    );
  }

  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

function cmdSet(positionals: string[], flags: Record<string, string | boolean>): number {
  const kind = positionals[0];
  const cfg = loadConfig();

  if (kind === "host") {
    const profile = positionals[1];
    if (!profile) {
      throw new Error("usage: arb set host <profile> [--effort <tier>] [--sync-agy]");
    }
    const existing = cfg.hosts[profile];
    if (!existing) {
      throw new ConfigValidationError(
        `unknown host profile "${profile}" (available: ${Object.keys(cfg.hosts).join(", ")})`,
      );
    }
    const nextEffort = typeof flags.effort === "string" ? flags.effort : existing.effort;
    const validated = validateHostPreset(profile, { ...existing, effort: nextEffort });
    cfg.hosts[profile] = validated;
    cfg.default_host = profile;
    const savedPath = saveConfig(cfg);

    let syncedInfo = "";
    if (flags["sync-agy"] && validated.cli === "agy") {
      const slug = parseAgyModelAndEffort(validated.model, validated.effort).slug;
      if (syncAgySettingsModel(slug)) {
        syncedInfo = ` (synced ~/.gemini/antigravity-cli/settings.json -> ${slug})`;
      }
    }

    process.stdout.write(
      `${style.boldGreen("[arb]")} default_host = ${style.boldCyan(profile)} (${validated.cli} :: ${validated.model} @ ${validated.effort}) ${style.dim(`saved to ${savedPath}`)}${syncedInfo}\n`,
    );
    return 0;
  }

  if (kind === "role") {
    const roleName = positionals[1];
    const spec = positionals[2];
    if (!roleName || !spec) {
      throw new Error(
        "usage: arb set role <role> <engine:model[@effort]> [--sandbox <read-only|workspace-write>]",
      );
    }
    const prev = cfg.roles[roleName];
    const sandbox =
      (typeof flags.sandbox === "string" ? (flags.sandbox as PermissionMode) : undefined) ||
      prev?.sandbox ||
      "read-only";
    const parsed = parseRouteShorthand(spec, sandbox, roleName);
    const validated = validateRoleRoute(roleName, parsed);
    cfg.roles[roleName] = validated;
    const savedPath = saveConfig(cfg);
    process.stdout.write(
      `${style.boldGreen("[arb]")} role.${style.bold(roleName)} = ${colorEngineOrFamily(`${validated.engine}:${validated.model}@${validated.effort}`, classifyModelFamily(validated.model, validated.engine))} (${colorSandbox(validated.sandbox)}) ${style.dim(`saved to ${savedPath}`)}\n`,
    );
    return 0;
  }

  throw new Error("usage: arb set <host|role> ...");
}

async function cmdHost(
  positionals: string[],
  flags: Record<string, string | boolean>,
  passthrough: string[],
): Promise<number> {
  const cfg = loadConfig();
  const profileName = positionals[0] || cfg.default_host;
  const preset = cfg.hosts[profileName];
  if (!preset) {
    throw new ConfigValidationError(
      `unknown host profile "${profileName}" (available: ${Object.keys(cfg.hosts).join(", ")})`,
    );
  }

  let bin: string;
  let args: string[];
  if (preset.cli === "agy") {
    bin = resolveExecutable("ARB_AGY_BIN", "agy");
    const { slug } = parseAgyModelAndEffort(preset.model, preset.effort);
    args = ["--model", slug, ...passthrough];
  } else if (preset.cli === "claude") {
    bin = resolveExecutable("ARB_CLAUDE_BIN", "claude");
    args = ["--model", preset.model, "--effort", preset.effort, ...passthrough];
  } else if (preset.cli === "pi") {
    bin = resolveExecutable("ARB_PI_BIN", "pi");
    const slashIdx = preset.model.indexOf("/");
    const modelFlags =
      slashIdx > 0
        ? ["--provider", preset.model.slice(0, slashIdx), "--model", preset.model.slice(slashIdx + 1)]
        : ["--model", preset.model];
    args = [...modelFlags, "--thinking", preset.effort, ...passthrough];
  } else {
    bin = resolveExecutable("ARB_CODEX_BIN", "codex");
    args = ["-m", preset.model, "-c", `model_reasoning_effort="${preset.effort}"`, ...passthrough];
  }

  if (flags["print-cmd"]) {
    process.stdout.write(`${bin} ${args.join(" ")}\n`);
    return 0;
  }

  return await new Promise<number>((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 0));
  });
}

function stagedPromptPath(logsDir: string, attemptId: string): string {
  return path.join(logsDir, `${attemptId}.prompt.md`);
}

function logWorkerResult(attempt: AttemptRecord, append?: typeof appendGeminiLog): void {
  const compact = attempt.compacted_count ? " compacted=" + attempt.compacted_count : "";
  appendResultLine(attempt.result_path,
    `[arb] finished attempt=${attempt.attempt_id} status=${attempt.status} verdict=${attempt.verdict ?? "-"} exit=${attempt.exit_code ?? 0}${compact} reply=${attempt.reply_path}`,
    append);
  if (attempt.error_message) appendResultLine(attempt.result_path, "[arb] error: " + attempt.error_message, append);
}

async function executeWorkerInProcess(attemptId: string, skillDir: string): Promise<number> {
  const paths = ensureArbDirs();
  const db = new ArbDatabase(paths.arbHome);
  let stagedPrompt: string | undefined;

  try {
    const attempt = db.getAttempt(attemptId);
    if (!attempt) {
      throw new Error(`attempt not found: ${attemptId}`);
    }
    if (!db.bindAttemptPid(attemptId, process.pid)) return 1;
    if (attempt.engine === "gemini-app") {
      const finalized = await db.waitForGeminiSubmission(attemptId);
      guardGeminiArtifacts(canonicalPath(paths.arbHome), attempt.worktree, attempt.repo_root ?? attempt.worktree, {
        briefPath: attempt.brief_path, resultPath: attempt.result_path, replyPath: attempt.reply_path,
      });
      logWorkerResult(finalized, appendGeminiLog);
      db.retireGeminiLane(attemptId);
      return finalized.status === "completed" ? 0 : (finalized.exit_code ?? 1);
    }

    stagedPrompt = stagedPromptPath(paths.logsDir, attemptId);
    const effectiveBriefPath = fs.existsSync(stagedPrompt) ? stagedPrompt : attempt.brief_path;
    let resumeSessionId: string | undefined;
    let forkSessionId: string | undefined;

    if (attempt.resume_from) {
      resumeSessionId = db.getAttempt(attempt.resume_from)?.engine_session_id ?? undefined;
    }
    if (attempt.fork_from) {
      forkSessionId = db.getAttempt(attempt.fork_from)?.engine_session_id ?? undefined;
    }

    const engineCtx = {
      attemptId: attempt.attempt_id,
      taskId: attempt.task_id,
      role: attempt.role,
      skillDir,
      arbHome: paths.arbHome,
      briefsRootDir: paths.briefsRoot,
      logsDir: paths.logsDir,
      piSessionsDir: paths.piSessionsDir,
      worktree: attempt.worktree,
      briefPath: effectiveBriefPath,
      resultPath: attempt.result_path,
      model: attempt.requested_model,
      effort: attempt.requested_effort,
      permissionMode: attempt.permission_mode,
      resumeSessionId,
      forkSessionId,
      onSpawn: (pid: number) => db.bindEnginePid(attemptId, pid),
      onSession: (sid: string, obsModel?: string | null) => {
        db.updateAttemptSession(attempt.attempt_id, sid, obsModel);
      },
    };

    let res;
    if (attempt.engine === "codex") {
      res = await runCodexEngine(engineCtx);
    } else if (attempt.engine === "claude") {
      res = await runClaudeEngine(engineCtx);
    } else if (attempt.engine === "agy") {
      res = await runAgyEngine(engineCtx);
    } else if (attempt.engine === "pi") {
      res = await runPiEngine(engineCtx);
    } else {
      const engine: never = attempt.engine;
      throw new Error("Unsupported worker engine: " + engine);
    }

    const endHead = currentGitHead(attempt.worktree) || null;
    const endSnapshot =
      attempt.permission_mode === "workspace-write"
        ? captureCandidateSnapshot(attempt.worktree)
        : undefined;
    const finalized = db.finalizeAttempt({
      attemptId: attempt.attempt_id,
      exitCode: res.exitCode,
      replyText: res.replyText,
      observedModel: res.observedModel,
      engineSessionId: res.engineSessionId,
      endTreeHash: endHead,
      candidateHash: endSnapshot ? endSnapshot.fingerprint : undefined,
      candidateSnapshot: endSnapshot ? serializeCandidateSnapshot(endSnapshot) : undefined,
      compactedCount: res.compactedCount ?? null,
      errorMessage: res.errorMessage,
    });

    logWorkerResult(finalized);

    return finalized.status === "completed" ? 0 : (finalized.exit_code ?? 1);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const attempt = db.getAttempt(attemptId);
    if (attempt) {
      const finalized = db.finalizeAttempt({
        attemptId,
        exitCode: 1,
        replyText: "",
        errorMessage: msg,
      });
      if (attempt.engine === "gemini-app") {
        if (finalized.status !== "completed") db.retireGeminiLane(attemptId);
        return finalized.exit_code ?? 1;
      }
      appendResultLine(attempt.result_path, `[arb] worker fatal error: ${msg}`);
    }
    return 1;
  } finally {
    try {
      if (stagedPrompt) fs.rmSync(stagedPrompt, { force: true });
    } catch {
      // Ignore cleanup error.
    }
    db.close();
  }
}

async function launchAttempt(opts: {
  db: ArbDatabase;
  skillDir: string;
  taskId: string;
  worktree: string;
  roleName: string;
  route: RoleRoute;
  briefPath: string;
  inputFiles?: string[];
  recover?: boolean;
  resumeFrom?: string;
  forkFrom?: string;
  maxReviewRounds?: number;
  gemini?: { dispatch: GeminiDispatch; artifacts: ReturnType<typeof deriveArtifactPaths>; submitContents?: Buffer };
}): Promise<AttemptRecord & { recovered?: true }> {
  const realWorktree = opts.gemini ? opts.worktree : resolveWorktree(opts.worktree);
  const repoRoot = canonicalPath(resolveRepoRoot(realWorktree));
  const projectSlug = computeProjectSlug(realWorktree);
  const artifacts = opts.gemini?.artifacts ?? deriveArtifactPaths(opts.briefPath);

  if (!opts.gemini?.submitContents && (!fs.existsSync(artifacts.briefPath) || fs.statSync(artifacts.briefPath).size === 0)) {
    throw new ArbGuardError("MISSING_BRIEF", `brief file missing or empty: ${artifacts.briefPath}`);
  }

  const resolvedInputs = (opts.inputFiles ?? []).map((f) => {
    const abs = path.resolve(f);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`--input-file missing or not a file: ${f}`);
    }
    return abs;
  });

  const attemptId = opts.gemini?.dispatch.manifest.attemptId ?? generateId("att");
  const startSnapshot = opts.gemini?.dispatch.snapshot ?? captureCandidateSnapshot(realWorktree);
  const startTreeHash = opts.gemini?.dispatch.snapshot.head ?? (currentGitHead(realWorktree) || undefined);
  const attempt = opts.db.createAttempt({
    attemptId,
    host: dispatchHost(opts.db.arbHome, resolveWorktree(), process.env, Date.now(), realWorktree),
    recover: opts.recover,
    taskId: opts.taskId,
    projectSlug,
    repoRoot,
    worktree: realWorktree,
    role: opts.roleName,
    engine: opts.route.engine,
    requestedModel: opts.route.model,
    requestedEffort: opts.route.effort,
    permissionMode: opts.route.sandbox,
    resumeFrom: opts.resumeFrom,
    forkFrom: opts.forkFrom,
    briefPath: artifacts.briefPath,
    resultPath: artifacts.resultPath,
    replyPath: artifacts.replyPath,
    startTreeHash,
    candidateHash: startSnapshot?.fingerprint ?? null,
    candidateSnapshot: serializeCandidateSnapshot(startSnapshot),
    maxReviewRounds: opts.maxReviewRounds,
    gemini: opts.gemini?.dispatch,
    submitContents: opts.gemini?.submitContents,
  });

  if (attempt.attempt_id !== attemptId) {
    opts.db.ensureCommittedReplyPublished(attempt);
    return { ...attempt, recovered: true };
  }

  if (opts.gemini) return await launchGeminiWorker(opts.db, opts.skillDir, attempt);

  if (resolvedInputs.length > 0) {
    const sections = [fs.readFileSync(artifacts.briefPath, "utf8")];
    for (const file of resolvedInputs) {
      sections.push(`\n\n## Host-Supplied Input (${JSON.stringify(file)})\n\n${fs.readFileSync(file, "utf8")}`);
    }
    fs.writeFileSync(stagedPromptPath(opts.db.logsDir, attempt.attempt_id), sections.join(""), {
      mode: 0o600,
    });
  }

  try {
    fs.rmSync(artifacts.replyPath, { force: true });
  } catch {
    // Ignore missing reply file.
  }

  appendResultHeader(artifacts.resultPath, {
    attemptId: attempt.attempt_id,
    taskId: attempt.task_id,
    role: attempt.role,
    engine: attempt.engine,
    model: attempt.requested_model,
    effort: attempt.requested_effort,
    permissionMode: attempt.permission_mode,
  });

  const arbEntrypoint = path.join(opts.skillDir, "bin", "arb");
  const child = spawn(process.execPath, [arbEntrypoint, "_worker", attempt.attempt_id], {
    cwd: "/",
    env: { ...process.env, ARB_HOME: opts.db.arbHome },
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  if (child.pid) {
    opts.db.bindAttemptPid(attempt.attempt_id, child.pid);
  }

  return opts.db.getAttempt(attempt.attempt_id)!;
}

async function launchGeminiWorker(db: ArbDatabase, skillDir: string, attempt: AttemptRecord): Promise<AttemptRecord> {
  let child: ChildProcess | undefined;
  try {
    const ready = db.db.transaction(() => {
      if (db.getAttempt(attempt.attempt_id)?.status !== "running") return false;
      guardGeminiArtifacts(db.arbHome, attempt.worktree, attempt.repo_root ?? attempt.worktree, {
        briefPath: attempt.brief_path, resultPath: attempt.result_path, replyPath: attempt.reply_path,
      });
      appendResultHeader(attempt.result_path, {
        attemptId: attempt.attempt_id, taskId: attempt.task_id, role: attempt.role, engine: attempt.engine,
        model: attempt.requested_model, effort: attempt.requested_effort, permissionMode: attempt.permission_mode,
      }, appendGeminiLog);
      return true;
    }).immediate();
    if (!ready) {
      db.retireGeminiLane(attempt.attempt_id);
      return db.getAttempt(attempt.attempt_id)!;
    }
    const worker = spawn(process.execPath, [path.join(skillDir, "bin", "arb"), "_worker", attempt.attempt_id], {
      cwd: "/", env: { ...process.env, ARB_HOME: db.arbHome }, detached: true, stdio: "ignore",
    });
    child = worker;
    await new Promise<void>((resolve, reject) => {
      worker.once("spawn", resolve);
      worker.once("error", reject);
    });
    if (!worker.pid) throw new Error("Gemini worker started without a PID");
    if (!db.bindAttemptPid(attempt.attempt_id, worker.pid) && db.getAttempt(attempt.attempt_id)?.status === "cancelled") {
      worker.kill("SIGTERM");
      db.retireGeminiLane(attempt.attempt_id);
    }
  } catch (error) {
    if (child?.pid) child.kill("SIGTERM");
    const message = error instanceof Error ? error.message : String(error);
    db.finalizeAttempt({ attemptId: attempt.attempt_id, exitCode: 1, replyText: "", errorMessage: "GEMINI_SPAWN_FAILED: " + message });
    db.retireGeminiLane(attempt.attempt_id);
  } finally {
    child?.unref();
  }
  return db.getAttempt(attempt.attempt_id)!;
}

async function waitForAttempts(opts: {
  attemptIds: string[];
  timeoutSec: number;
  killOnTimeout?: boolean;
  asJson: boolean;
  extraJson?: Record<string, unknown>;
}): Promise<number> {
  const deadline = Date.now() + opts.timeoutSec * 1000;
  const db = new ArbDatabase();

  try {
    while (true) {
      db.refreshStaleRunningStates();
      for (const id of opts.attemptIds) {
        if (!db.getAttempt(id)) {
          throw new ArbGuardError("UNKNOWN_ATTEMPT", `attempt not found: ${id}`);
        }
      }

      const refreshed = opts.attemptIds.map((id) => db.getAttempt(id)!);
      const stillRunning = refreshed.some((r) => r.status === "running" || (r.engine === "gemini-app" && r.status === "unknown"));

      if (!stillRunning) {
        const verifiedReplies = refreshed.map((attempt) => ({
          attempt, reply: db.ensureCommittedReplyPublished(attempt),
        }));
        if (opts.asJson) {
          process.stdout.write(
            `${JSON.stringify({ ...opts.extraJson, attempts: refreshed }, null, 2)}\n`,
          );
        } else {
          for (const { attempt: rec, reply } of verifiedReplies) {
            const compactInfo =
              rec.compacted_count && rec.compacted_count > 0 ? ` compacted=${rec.compacted_count}` : "";
            process.stdout.write(
              `[arb] attempt=${rec.attempt_id} role=${rec.role} engine=${rec.engine} status=${rec.status}${rec.verdict ? ` verdict=${rec.verdict}` : ""}${compactInfo} reply=${rec.reply_path}\n`,
            );
            if (rec.permission_mode === "workspace-write" && rec.status === "completed") {
              if (rec.compacted_count && rec.compacted_count > 0) {
                process.stdout.write(
                  `[arb] notice (${rec.attempt_id}): worker session compacted ${rec.compacted_count} time(s); verify tail changes carefully\n`,
                );
              }
              if (fs.existsSync(rec.worktree)) {
                const taskBase = db.getTaskBaseCommit(rec.project_slug, rec.task_id) ?? rec.start_tree_hash;
                const testAudit = auditTestMutations(rec.worktree, taskBase);
                if (testAudit.mutations.length > 0) {
                  process.stdout.write(
                    `[arb] notice (${rec.attempt_id}): modified ${testAudit.mutations.length} pre-existing test/fixture file(s): ${testAudit.mutations.map((m) => m.path).join(", ")}\n`,
                  );
                }
              }
            }
            if (rec.error_message) {
              process.stderr.write(`[arb] error (${rec.attempt_id}): ${rec.error_message}\n`);
            } else if (reply !== null) {
              process.stdout.write(reply);
            } else if (rec.status === "completed" && fs.existsSync(rec.reply_path)) {
              process.stdout.write(`${fs.readFileSync(rec.reply_path, "utf8").trim()}\n`);
            }
          }
        }

        if (refreshed.every((r) => r.status === "completed")) return 0;
        return refreshed.find((r) => r.status !== "completed")?.exit_code || 1;
      }

      if (Date.now() >= deadline) {
        if (opts.killOnTimeout) {
          for (const row of refreshed.filter((r) => r.status === "running")) {
            await db.cancel(row.attempt_id);
          }
          process.stderr.write(
            `[arb] wait timed out after ${opts.timeoutSec}s; cancellation completed\n`,
          );
        } else {
          process.stderr.write(
            `[arb] wait timed out after ${opts.timeoutSec}s; resume with arb wait ${opts.attemptIds.join(" ")}\n`,
          );
        }
        return 124;
      }

      await Bun.sleep(80);
    }
  } finally {
    db.close();
  }
}

async function cmdRun(
  positionals: string[],
  flags: Record<string, string | boolean>,
  ctx: CliContext,
  inputFiles: string[],
): Promise<number> {
  const briefFile = (typeof flags.brief === "string" ? flags.brief : positionals[0]) || "";
  const submit = typeof flags.submit === "string" ? flags.submit : "";
  if (Boolean(briefFile) === Boolean(submit)) {
    throw new Error("supply one of --brief <file.md> or --submit <name.md> with the brief on stdin");
  }

  const defaultRole = flags.write ? "implement" : "explore";
  const roleName = typeof flags.role === "string" ? flags.role : defaultRole;
  if (flags.engine === "gemini-app") return await cmdRunGemini({ briefFile, submit, roleName, flags, ctx, inputFiles });

  const configPreview = loadConfig(getArbHome(), { readOnly: true });
  if (flags.engine === undefined && !flags.codex && configPreview.roles[roleName]?.engine === "gemini-app") {
    return await cmdRunGemini({ briefFile, submit, roleName, flags, ctx, inputFiles });
  }
  rejectGeminiFlags(flags);
  const cfg = loadConfig();
  const baseRoute = cfg.roles[roleName];
  if (!baseRoute && !(flags.engine && flags.model) && !flags.codex) {
    throw new ConfigValidationError(
      `unknown role "${roleName}" (configured roles: ${Object.keys(cfg.roles).join(", ")})`,
    );
  }

  let effectiveBase: RoleRoute = baseRoute!;
  let useCodexRoute = Boolean(flags.codex);

  if (!useCodexRoute && flags["fallback-codex"] && baseRoute?.engine === "agy") {
    const bucketId = resolveActive5hBucketId(baseRoute.model);
    let snap = readQuotaCache();
    const cachedBucket = snap?.buckets.find((b) => b.id === bucketId);
    const age = snap ? Date.now() - snap.fetchedAtMs : Infinity;
    if (
      !cachedBucket ||
      !(age >= 0 && age <= 60_000) ||
      cachedBucket.remainingFraction <= 0.05 ||
      cachedBucket.secondsUntilReset <= 0 ||
      process.env.ARB_MOCK_QUOTA_JSON ||
      process.env.ARB_MOCK_QUOTA_FILE
    ) {
      try {
        snap = fetchAgyQuotaLive();
      } catch {
        snap = null;
      }
    }
    const bucket = snap?.buckets.find((b) => b.id === bucketId);
    if (bucket && bucket.remainingFraction === 0 && bucket.secondsUntilReset > 0) {
      useCodexRoute = true;
      process.stderr.write(
        `[arb] agy bucket ${bucketId} exhausted (${(bucket.remainingFraction * 100).toFixed(1)}%); auto-routing role "${roleName}" to Codex.\n`,
      );
    }
  }

  if (useCodexRoute) {
    const fallbackSandbox: PermissionMode =
      baseRoute?.sandbox || (flags.write ? "workspace-write" : "read-only");
    const codexPreset =
      roleName in ROLE_CODEX_ROUTES
        ? ROLE_CODEX_ROUTES[roleName as KnownRole]
        : fallbackSandbox === "workspace-write"
          ? "codex-sol-max"
          : "codex-astra-xhigh";
    effectiveBase = parseRouteShorthand(codexPreset, fallbackSandbox, roleName);
  }

  const chosenEngine = (
    typeof flags.engine === "string" ? flags.engine : effectiveBase.engine
  ) as EngineName;
  const chosenModel = typeof flags.model === "string" ? flags.model : effectiveBase.model;

  let chosenEffort: string;
  if (typeof flags.effort === "string") {
    chosenEffort = flags.effort;
  } else if (flags.important && chosenEngine === "codex" && roleName === "cold_review") {
    chosenEffort = "max";
  } else if (chosenEngine === "agy") {
    chosenEffort =
      chosenEngine === effectiveBase?.engine && chosenModel === effectiveBase?.model
        ? effectiveBase.effort
        : parseAgyModelAndEffort(chosenModel).effort;
  } else if (chosenEngine === effectiveBase?.engine) {
    chosenEffort = effectiveBase.effort;
  } else {
    chosenEffort = chosenEngine === "claude" ? "max" : chosenEngine === "codex" ? "xhigh" : "high";
  }

  const candidateRoute: RoleRoute = {
    engine: chosenEngine,
    model: chosenModel,
    effort: chosenEffort,
    sandbox:
      typeof flags.sandbox === "string"
        ? (flags.sandbox as PermissionMode)
        : flags.write
          ? "workspace-write"
          : (effectiveBase?.sandbox ?? "read-only"),
  };
  const validatedRoute = validateRoleRoute(roleName, candidateRoute);

  const worktree = fs.realpathSync(typeof flags.C === "string" ? flags.C : process.cwd());
  let briefArg = briefFile;
  if (submit) {
    const project = projectPaths(worktree);
    const root = fs.realpathSync(getArbPaths().briefsRoot);
    const directory = path.join(root, project.projectSlug);
    if (containsPath(project.worktree, directory)) {
      throw new ArbGuardError(
        "INVALID_BRIEFS_DIR",
        "submit briefs to a directory outside the target worktree",
      );
    }
    if (process.stdin.isTTY) throw new Error("--submit requires a brief on stdin");
    briefArg = publishBrief(directory, submit, fs.readFileSync(0));
  }

  const resumeFrom = typeof flags.resume === "string" ? flags.resume : undefined;
  const forkFrom = typeof flags.fork === "string" ? flags.fork : undefined;
  const maxReviewRounds = parseMaxRounds(flags["max-rounds"]);

  const db = new ArbDatabase();
  let launched: Awaited<ReturnType<typeof launchAttempt>>;
  try {
    const inheritedTaskId =
      typeof flags.task !== "string" && (resumeFrom || forkFrom)
        ? db.getAttempt(resumeFrom ?? forkFrom!)?.task_id
        : undefined;
    const taskId =
      typeof flags.task === "string"
        ? flags.task
        : (inheritedTaskId ?? inferTaskIdFromBrief(briefArg));

    launched = await launchAttempt({
      db,
      skillDir: ctx.skillDir,
      taskId,
      worktree,
      roleName,
      route: validatedRoute,
      briefPath: briefArg,
      inputFiles,
      recover: Boolean(flags.recover || submit),
      resumeFrom,
      forkFrom,
      maxReviewRounds,
    });
  } finally {
    db.close();
  }

  return await observeLaunchedAttempt(launched, flags);
}

function rejectGeminiFlags(flags: Record<string, string | boolean>): void {
  for (const name of ["lane", "scope-file", "claim-timeout"]) {
    if (Object.hasOwn(flags, name)) throw new ConfigValidationError("--" + name + " requires arb run --engine gemini-app");
  }
}

async function cmdRunGemini(opts: {
  briefFile: string; submit: string; roleName: string; flags: Record<string, string | boolean>;
  ctx: CliContext; inputFiles: string[];
}): Promise<number> {
  const { briefFile, submit, roleName, flags, ctx, inputFiles } = opts;
  for (const name of ["write", "codex", "fallback-codex", "important", "resume", "fork"]) {
    if (Object.hasOwn(flags, name)) throw new ConfigValidationError("--" + name + " is unavailable for gemini-app");
  }
  const route = validateRoleRoute(roleName, {
    engine: "gemini-app",
    model: typeof flags.model === "string" ? flags.model : "app-selected",
    effort: typeof flags.effort === "string" ? flags.effort : "app-default",
    sandbox: (flags.sandbox ?? "read-only") as PermissionMode,
  });
  const lane = flags.lane;
  validateGeminiLane(lane);
  const scopeFile = flags["scope-file"];
  if (typeof scopeFile !== "string" || !scopeFile) throw new ConfigValidationError("gemini-app requires --scope-file");
  const claimTimeoutSec = flags["claim-timeout"] === undefined ? 900 : Number(flags["claim-timeout"]);
  if (!Number.isFinite(claimTimeoutSec) || claimTimeoutSec <= 0) {
    throw new ConfigValidationError("--claim-timeout requires a positive number of seconds");
  }
  const worktree = canonicalPath(resolveWorktree(typeof flags.C === "string" ? flags.C : undefined));
  const repoRoot = canonicalPath(resolveRepoRoot(worktree));
  const projectSlug = computeProjectSlug(worktree);
  const arbHome = canonicalPath(getArbHome());
  const paths = getArbPaths(arbHome);
  if (submit && (submit !== path.basename(submit) || !submit.endsWith(".md") || submit === ".md")) {
    throw new ConfigValidationError("--submit requires a Markdown filename in the project briefs directory");
  }

  const briefArg = submit ? path.join(paths.briefsRoot, projectSlug, submit) : briefFile;
  const attemptId = generateId("att");
  const requested = { ...deriveArtifactPaths(briefArg), replyPath: geminiReplyPath(briefArg, attemptId) };
  const artifacts = guardGeminiArtifacts(arbHome, worktree, repoRoot, requested,
    path.join(arbHome, "gemini-mac", "channels", lane));
  const taskId = typeof flags.task === "string" ? flags.task : inferTaskIdFromBrief(briefArg);
  const recover = Boolean(submit || flags.recover);
  if (fs.existsSync(paths.dbPath)) {
    const db = openReadonlyDatabase(paths.dbPath);
    try {
      assertArtifactPathsAvailable(db, artifacts.resultPath, artifacts.replyPath, {
        recover: recover ? { project_slug: projectSlug, task_id: taskId, role: roleName, brief_path: artifacts.briefPath } : undefined,
      });
    } finally {
      db.close();
    }
  }
  let submitContents: Buffer | undefined;
  if (submit) {
    if (process.stdin.isTTY) throw new Error("--submit requires a brief on stdin");
    submitContents = fs.readFileSync(0);
    if (!submitContents.toString("utf8").trim()) throw new Error("--submit requires a nonempty brief on stdin");
    if (fs.existsSync(artifacts.briefPath) && !fs.readFileSync(artifacts.briefPath).equals(submitContents)) {
      throw new ArbGuardError("DISPATCH_MISMATCH", "use a fresh brief filename for changed content");
    }
  } else if (!fs.existsSync(artifacts.briefPath) || fs.statSync(artifacts.briefPath).size === 0) {
    throw new ArbGuardError("MISSING_BRIEF", "brief file missing or empty: " + artifacts.briefPath);
  }
  const channel = readGeminiChannel(arbHome, lane, (folder) => guardGeminiArtifacts(arbHome, worktree, repoRoot, requested, folder));
  const dispatch = prepareGeminiDispatch({
    attemptId, arbHome, worktree, repoRoot, channel, scopeFile, inputFiles, claimTimeoutSec,
  });
  const db = new ArbDatabase(arbHome);
  let launched: Awaited<ReturnType<typeof launchAttempt>>;
  try {
    launched = await launchAttempt({
      db, worktree, roleName, taskId, route, briefPath: artifacts.briefPath, skillDir: ctx.skillDir, recover,
      gemini: { dispatch, artifacts, submitContents },
    });
  } finally {
    db.close();
  }
  return await observeLaunchedAttempt(launched, flags);
}

async function observeLaunchedAttempt(
  launched: Awaited<ReturnType<typeof launchAttempt>>,
  flags: Record<string, string | boolean>,
): Promise<number> {
  if (flags.detach) {
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(launched, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[arb] ${launched.recovered ? "recovered" : "detached"} attempt-id: ${launched.attempt_id} status=${launched.status} pid=${launched.pid ?? "?"} result=${launched.result_path}\n`,
      );
    }
    if (launched.engine === "gemini-app" && (launched.status === "failed" || launched.status === "cancelled")) {
      return launched.exit_code ?? 1;
    }
    return 0;
  }

  if (!flags.json) {
    process.stdout.write(
      `[arb] ${launched.recovered ? "recovered" : "launched"} attempt-id: ${launched.attempt_id} (pid=${launched.pid ?? "?"}) -> watching...\n`,
    );
  }

  return await waitForAttempts({
    attemptIds: [launched.attempt_id],
    timeoutSec: timeoutSeconds(flags.timeout),
    killOnTimeout: Boolean(flags["kill-on-timeout"]),
    asJson: Boolean(flags.json),
  });
}

async function cmdReview(
  positionals: string[],
  flags: Record<string, string | boolean>,
  ctx: CliContext,
): Promise<number> {
  rejectGeminiFlags(flags);
  if (flags.engine === "gemini-app") throw new ConfigValidationError("gemini-app requires arb run --role cross_review");
  const cfg = loadConfig();
  const implBrief = (typeof flags.brief === "string" ? flags.brief : positionals[0]) || "";
  if (!implBrief) {
    throw new Error(
      "usage: arb review --brief <impl-brief.md> [--task <id>] [-C <dir>] [--important] [--max-rounds <N>]",
    );
  }
  if (flags.write) {
    throw new ArbGuardError("READONLY_REQUIRED", "arb review is strictly read-only; --write refused");
  }

  const runDir = fs.realpathSync(typeof flags.C === "string" ? flags.C : process.cwd());
  const worktree = resolveWorktree(runDir);
  const projectSlug = computeProjectSlug(worktree);
  const implArtifacts = deriveArtifactPaths(implBrief);
  const extraFilePath = typeof flags["extra-file"] === "string" ? flags["extra-file"] : undefined;
  const maxRounds = parseMaxRounds(flags["max-rounds"]);

  let replyPath: string | undefined;
  if (typeof flags.reply === "string") {
    replyPath = path.resolve(flags.reply);
    if (!fs.existsSync(replyPath) || fs.statSync(replyPath).size === 0) {
      throw new Error(`--reply missing or empty: ${replyPath}`);
    }
  } else if (fs.existsSync(implArtifacts.replyPath) && fs.statSync(implArtifacts.replyPath).size > 0) {
    replyPath = implArtifacts.replyPath;
  }

  const rawBaseRev = typeof flags.base === "string" ? flags.base : undefined;
  let baseRev: string | undefined;
  if (rawBaseRev !== undefined) {
    const resolvedBase = resolveGitCommit(worktree, rawBaseRev);
    if (!resolvedBase) {
      throw new ArbGuardError(
        "INVALID_BASE_REV",
        `cannot resolve --base revision "${rawBaseRev}" in ${worktree}`,
      );
    }
    baseRev = resolvedBase;
  }
  const scope =
    typeof flags.scope === "string" ? flags.scope : defaultReviewScope(worktree, rawBaseRev);

  const coldBase = cfg.roles.cold_review!;
  const coldRoute = validateRoleRoute("cold_review", {
    ...coldBase,
    effort:
      typeof flags.effort === "string"
        ? flags.effort
        : flags.important && coldBase.engine === "codex"
          ? "max"
          : coldBase.effort,
  });

  const db = new ArbDatabase();
  try {
    db.refreshStaleRunningStates(worktree);
    const taskId =
      typeof flags.task === "string"
        ? flags.task
        : (db.findTaskIdForBrief(projectSlug, implArtifacts.briefPath) ??
          inferTaskIdFromBrief(implBrief));

    if (!flags["no-launch"]) {
      const inFlight = db.getRunningColdReview(projectSlug, taskId);
      if (inFlight) {
        throw new ArbGuardError(
          "REVIEW_IN_FLIGHT",
          `task "${taskId}" already has an active cold_review (${inFlight.attempt_id}); wait for or cancel it before starting another review round.`,
          2,
        );
      }
      const completedRounds = db.countCompletedColdReviews(projectSlug, taskId);
      if (completedRounds >= maxRounds) {
        throw new ArbGuardError(
          "REVIEW_ROUND_LIMIT",
          `task "${taskId}" already completed ${completedRounds} cold_review round(s) (limit: ${maxRounds}). Stop automated review-fix churn: verify targeted fixes directly with 'arb gate' + diff check, rewrite the full contract table if the state machine is broken, or ask the user before passing --max-rounds <N>.`,
          2,
        );
      }
    }

    const currentSnapshot = captureCandidateSnapshot(worktree);
    const prior = db.getLatestCompletedColdReview(projectSlug, taskId);
    const priorSnap = prior
      ? parseCandidateSnapshot(prior.attempt.candidate_snapshot, prior.attempt.candidate_hash)
      : null;
    const priorDiff =
      priorSnap && currentSnapshot ? diffCandidateSnapshots(worktree, priorSnap, currentSnapshot) : null;
    const changedFilesSincePrior = priorDiff && priorDiff.ok ? priorDiff.changedFiles : undefined;
    const priorReview =
      prior && fs.existsSync(prior.attempt.reply_path) && fs.statSync(prior.attempt.reply_path).size > 0
        ? {
            round: prior.roundCount,
            attemptId: prior.attempt.attempt_id,
            replyPath: prior.attempt.reply_path,
            replyText: fs.readFileSync(prior.attempt.reply_path, "utf8").trim(),
            reviewedHead: prior.attempt.start_tree_hash,
            currentHead: currentGitHead(worktree) || null,
            changedFilesSincePrior,
          }
        : undefined;

    const effectiveBase = baseRev ?? db.getTaskBaseCommit(projectSlug, taskId);
    const testAudit = auditTestMutations(worktree, effectiveBase);
    const testMutationSection = formatTestMutationSection(testAudit);

    const reviewBriefPath = nextReviewBriefPath(implArtifacts.briefPath, "review");
    buildReviewBrief({
      skillDir: ctx.skillDir,
      implBriefPath: implArtifacts.briefPath,
      replyPath,
      scope,
      extraFilePath,
      priorReview,
      testMutationSection,
      outPath: reviewBriefPath,
    });

    if (flags["no-launch"]) {
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ reviewBrief: reviewBriefPath, reviewBriefs: [reviewBriefPath] }, null, 2)}\n`);
      } else {
        process.stdout.write(`[arb] review brief written: ${reviewBriefPath}\n`);
      }
      return 0;
    }

    const launched = await launchAttempt({
      db,
      skillDir: ctx.skillDir,
      taskId,
      worktree: runDir,
      roleName: "cold_review",
      route: coldRoute,
      briefPath: reviewBriefPath,
      maxReviewRounds: maxRounds,
    });

    if (flags.detach) {
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({ reviewBrief: reviewBriefPath, attempt: launched, attempts: [launched] }, null, 2)}\n`,
        );
      } else {
        process.stdout.write(
          `[arb] detached review attempt-id: ${launched.attempt_id} role=${launched.role} engine=${launched.engine} effort=${launched.requested_effort} result=${launched.result_path}\n`,
        );
      }
      return 0;
    }

    if (!flags.json) {
      process.stdout.write(
        `[arb] review brief written: ${reviewBriefPath}\n[arb] launched cold_review attempt-id: ${launched.attempt_id} (${launched.engine}:${launched.requested_model}@${launched.requested_effort}) -> watching...\n`,
      );
    }

    return await waitForAttempts({
      attemptIds: [launched.attempt_id],
      timeoutSec: timeoutSeconds(flags.timeout),
      killOnTimeout: Boolean(flags["kill-on-timeout"]),
      asJson: Boolean(flags.json),
      extraJson: { reviewBrief: reviewBriefPath },
    });
  } finally {
    db.close();
  }
}

function formatCoverageLines(cov: ReviewCoverageSummary): string[] {
  const out: string[] = [];
  if (cov.status === "no_review") {
    out.push(`[arb] review_coverage (${cov.taskId}): no completed cold_review`);
  } else if (cov.status === "matched" && cov.latestReview) {
    const rejectFlag = cov.unresolvedReject ? " [UNRESOLVED_REJECT]" : "";
    out.push(
      `[arb] review_coverage (${cov.taskId}): matched ${cov.latestReview.attemptId} (r${cov.latestReview.round} ${cov.latestReview.verdict ?? "-"})${rejectFlag}`,
    );
  } else if (cov.status === "unreviewed_delta" && cov.latestReview) {
    const shown = cov.unreviewedFiles.slice(0, 8).join(", ");
    const extra = cov.unreviewedFiles.length > 8 ? ` (+${cov.unreviewedFiles.length - 8} more)` : "";
    out.push(
      `[arb] review_coverage (${cov.taskId}): unreviewed_delta since ${cov.latestReview.attemptId} (r${cov.latestReview.round} ${cov.latestReview.verdict ?? "-"}) — ${cov.unreviewedFiles.length} file(s): ${shown}${extra}`,
    );
  } else if (cov.latestReview) {
    out.push(
      `[arb] review_coverage (${cov.taskId}): unverified since ${cov.latestReview.attemptId} (r${cov.latestReview.round} ${cov.latestReview.verdict ?? "-"})`,
    );
  }
  if (cov.postRejectUntestedFix && cov.latestReview) {
    out.push(
      `[arb] warning (${cov.taskId}): POST_REJECT_UNTESTED_FIX — production files changed after REJECT review ${cov.latestReview.attemptId} without regression test updates`,
    );
  }
  if (cov.baselineTestMutations.length > 0) {
    out.push(
      `[arb] notice (${cov.taskId}): baseline test/fixture mutations (${cov.baselineTestMutations.length}): ${cov.baselineTestMutations.map((m) => m.path).join(", ")}`,
    );
  }
  return out;
}

function cmdStatus(flags: Record<string, string | boolean>): number {
  const paths = getArbPaths();
  const worktree = flags.all
    ? undefined
    : resolveWorktree(typeof flags.C === "string" ? flags.C : process.cwd());
  const projectSlug = worktree && computeProjectSlug(worktree);
  const taskId = typeof flags.task === "string" ? flags.task : undefined;

  if (!fs.existsSync(paths.dbPath)) {
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ projectSlug, attempts: [], locks: [], gates: [], reviewCoverage: [] }, null, 2)}\n`,
      );
    } else {
      process.stdout.write(
        `${style.boldCyan("arb status")} ${style.dim(`(${projectSlug || "all projects"})`)}\n  ${style.dim("(no attempts recorded)")}\n`,
      );
    }
    return 0;
  }

  let writableDb: ArbDatabase | null = null;
  try {
    writableDb = new ArbDatabase(paths.arbHome);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/unable to open database file|readonly|permission denied|EACCES|EROFS/i.test(msg)) {
      throw err;
    }
  }

  const roSqlite = writableDb ? null : openReadonlyDatabase(paths.dbPath);
  const sqlite = writableDb ? writableDb.db : roSqlite!;

  try {
    if (writableDb) {
      writableDb.refreshStaleRunningStates(worktree);
    }

    let attempts: AttemptRecord[] = queryAttemptsSummary(sqlite, { projectSlug, taskId, limit: 30 });
    let gates: GateSummaryRow[] = queryGateSummaries(sqlite, { projectSlug, taskId });
    if (
      taskId &&
      worktree &&
      attempts.length === 0 &&
      gates.length === 0 &&
      resolveRepoRoot(worktree) === worktree
    ) {
      attempts = queryAttemptsSummary(sqlite, { repoRoot: worktree, taskId, limit: 30 });
      gates = queryGateSummaries(sqlite, { repoRoot: worktree, taskId });
    }

    const tables = new Set(
      (sqlite.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
        (t) => t.name,
      ),
    );
    let locks: { worktree: string }[] = [];
    if (tables.has("worktree_locks")) {
      const allLocks = sqlite.query("SELECT * FROM worktree_locks").all() as { worktree: string }[];
      locks = worktree
        ? allLocks.filter((lock) => overlappingTrees(lock.worktree, worktree))
        : allLocks;
    }

    const coverageTargets = new Map<string, { projectSlug: string; taskId: string; worktree: string }>();
    for (const a of attempts) {
      const key = `${a.project_slug}\0${a.task_id}`;
      if (!coverageTargets.has(key) && coverageTargets.size < 5) {
        coverageTargets.set(key, { projectSlug: a.project_slug, taskId: a.task_id, worktree: a.worktree });
      }
    }
    for (const g of gates) {
      const key = `${g.project_slug}\0${g.task_id}`;
      if (!coverageTargets.has(key) && coverageTargets.size < 5) {
        coverageTargets.set(key, { projectSlug: g.project_slug, taskId: g.task_id, worktree: g.worktree });
      }
    }
    const reviewCoverage = [...coverageTargets.values()].map((t) =>
      computeTaskReviewCoverage({
        sqlite,
        worktree: t.worktree,
        projectSlug: t.projectSlug,
        taskId: t.taskId,
      }),
    );

    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ projectSlug, attempts, locks, gates, reviewCoverage }, null, 2)}\n`,
      );
      return 0;
    }

    const lines: string[] = [
      `${style.boldCyan("arb status")} ${style.dim(`(${projectSlug || "all projects"})`)}`,
      `  ${style.bold(pad("ATTEMPT_ID", 26))}  ${style.bold(pad("TASK", 18))}  ${style.bold(pad("ROLE", 15))}  ${style.bold(pad("ENGINE:MODEL@EFFORT", 30))}  ${style.bold(pad("MODE", 15))}  ${style.bold(pad("STATUS", 10))}  ${style.bold("VERDICT")}`,
      `  ${style.dim("-".repeat(126))}`,
    ];

    for (const a of attempts) {
      const routeText = `${a.engine}:${a.observed_model || a.requested_model}@${a.requested_effort}`;
      const compactBadge = a.compacted_count && a.compacted_count > 0 ? ` [compacted=${a.compacted_count}]` : "";
      lines.push(
        `  ${pad(a.attempt_id, 26)}  ${padAnsi(style.bold(a.task_id), 18)}  ${pad(a.role, 15)}  ${padAnsi(colorEngineOrFamily(routeText, a.model_family), 30)}  ${padAnsi(colorSandbox(a.permission_mode), 15)}  ${padAnsi(colorStatus(a.status), 10)}  ${colorVerdict(a.verdict)}${compactBadge}`,
      );
    }
    if (attempts.length === 0) {
      lines.push(`  ${style.dim("(no attempts recorded)")}`);
    }
    if (gates.length) lines.push("", style.bold("Gates (unfinished and 10 recent finished)"));
    for (const g of gates) {
      const state = g.missing_lock ? "unverified (missing lock)" : g.status;
      const reason = g.error_message?.split("\n", 1)[0]?.slice(0, 120);
      const junitInfo =
        g.tests_total !== null && g.tests_total !== undefined
          ? `  tests=${g.tests_total}(pass=${g.tests_passed ?? 0},fail=${g.tests_failed ?? 0},skip=${g.tests_skipped ?? 0})`
          : "";
      const candInfo = g.candidate_hash ? `  cand=${g.candidate_hash.slice(0, 12)}` : "";
      lines.push(
        `  ${g.gate_id}  ${g.task_id}  ${state}  ${g.tree_hash.slice(0, 12)}${candInfo}${junitInfo}  ${g.worktree}${reason ? "  " + reason : ""}`,
      );
    }
    const meaningfulCoverage = reviewCoverage.filter(
      (c) => c.completedReviewRounds > 0 || c.baselineTestMutations.length > 0,
    );
    if (meaningfulCoverage.length > 0) {
      lines.push("", style.bold("Review & Test Integrity Summary"));
      for (const cov of meaningfulCoverage) {
        for (const ln of formatCoverageLines(cov)) {
          lines.push(`  ${ln}`);
        }
      }
    }

    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    writableDb?.close();
    roSqlite?.close();
  }
}

function cmdReconcile(flags: Record<string, string | boolean>): number {
  const db = new ArbDatabase();
  try {
    const worktree = flags.all
      ? undefined
      : resolveWorktree(typeof flags.C === "string" ? flags.C : process.cwd());
    const res = db.reconcile({ worktree });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[arb] reconcile complete: recovered=${res.recovered.length} failed=${res.abandoned.length} still_running=${res.stillRunning.length}\n`,
      );
    }
    return 0;
  } finally {
    db.close();
  }
}

async function cmdGate(
  flags: Record<string, string | boolean>,
  passthrough: string[],
): Promise<number> {
  const worktree = fs.realpathSync(typeof flags.C === "string" ? flags.C : process.cwd());
  const taskId = typeof flags.task === "string" ? flags.task : path.basename(worktree) || "gate";
  const reportDir = typeof flags["report-dir"] === "string" ? flags["report-dir"] : undefined;
  const expectReports =
    typeof flags["expect-reports"] === "string" ? Number(flags["expect-reports"]) : undefined;

  const db = new ArbDatabase();
  try {
    const { gate, summaryLines, reviewCoverage, interrupted } = await runHostGate({
      db,
      taskId,
      worktree,
      commandArgs: passthrough,
      reportDir,
      expectReports,
      timeoutSec: flags.timeout === undefined ? undefined : timeoutSeconds(flags.timeout),
    });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ gate, summaryLines, reviewCoverage }, null, 2)}\n`);
    } else {
      const junitPart =
        gate.tests_total !== null
          ? ` tests=${gate.tests_total}(passed=${gate.tests_passed ?? 0},failed=${gate.tests_failed ?? 0},skipped=${gate.tests_skipped ?? 0})`
          : "";
      const candPart = gate.candidate_hash ? ` candidate=${gate.candidate_hash.slice(0, 12)}` : "";
      process.stdout.write(
        `[arb] gate=${gate.gate_id} status=${gate.status} exit=${gate.exit_code} fresh_xml=${gate.fresh_reports} stale_xml=${gate.stale_reports}${junitPart}${candPart} log=${gate.log_path}\n`,
      );
      for (const ln of formatCoverageLines(reviewCoverage)) {
        process.stdout.write(`${ln}\n`);
      }
      if (gate.error_message) {
        process.stderr.write(`[arb] gate error: ${gate.error_message}\n`);
      }
      for (const ln of summaryLines) {
        process.stdout.write(`  ${ln}\n`);
      }
    }

    if (interrupted) return gate.exit_code!;
    return gate.status === "passed" ? 0 : gate.exit_code === 124 ? 124 : 1;
  } finally {
    db.close();
  }
}

async function cmdUsage(args: string[], flags: Record<string, string | boolean>): Promise<number> {
  const allowed = ["C", "all", "task", "host", "json", "color", "no-color"];
  if (args.length || Object.keys(flags).some(k => !allowed.includes(k)) || (flags.all && flags.C)
      || flags.task === "" || flags.C === "") {
    throw new Error("usage: arb usage [-C <dir> | --all] [--task <id>] [--host <engine:id|none>] [--json]");
  }
  const { arbHome } = getArbPaths();
  const now = Date.now();
  const cwd = resolveWorktree();
  const report = await usageReport({
    arbHome, home: os.homedir(), env: process.env, now,
    worktree: flags.all ? null : typeof flags.C === "string" ? resolveWorktree(flags.C) : cwd,
    taskId: typeof flags.task === "string" ? flags.task : null,
    host: typeof flags.host === "string" ? flags.host : undefined,
    current: dispatchHost(arbHome, cwd, process.env, now),
  });
  if (flags.json) {
    await Bun.write(Bun.stdout, JSON.stringify(report, null, 2) + "\n");
    return 0;
  }

  const { worktree, hosts, subagents, tasks, coverage, totals, costs } = report;
  const columns = ["input", "cacheRead", "cacheWrite", "output", "total"] as const;
  const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
  const row = (label: string, t: Tokens | null, cost: Cost) => {
    const amount = cost.costUsd;
    const display = amount === null ? "-" : amount > 0 && amount < 0.01 ? "<$0.01" : usd.format(amount);
    const price = display + (cost.unpricedTokens ? "*" : "");
    return columns.map(key => (t ? t[key].toLocaleString("en-US") : "-").padStart(14)).join("")
      + price.padStart(14) + "  " + label;
  };
  const lines = [
    style.boldCyan("arb usage") + "  " + (worktree ?? "all projects"),
    style.bold([...columns, "est. USD"].map(k => k.padStart(14)).join("") + "  tokens (cache included in input)"),
    row("Workers", totals.workers, costs.workers),
    row("Host (whole sessions)", totals.host, costs.host),
    ...(subagents.length > 0 ? [row("Subagents (host-spawned)", totals.subagents, costs.subagents)] : []),
    style.bold(row("Shown total", totals.combined, costs.combined)),
    "",
  ];
  for (const h of hosts) {
    lines.push(row(`${h.session} [${h.source}]${h.issue ? " " + h.issue : ""}`, h.tokens, h));
  }
  for (const s of subagents) {
    lines.push(row(`  ${s.session} [${s.source}]${s.issue ? " " + s.issue : ""}`, s.tokens, s));
  }
  const showProject = !worktree || new Set(tasks.map(t => t.projectSlug)).size > 1;
  for (const task of tasks) {
    const n = task.attempts.filter(a => a.tokens).length;
    const label = (showProject ? task.projectSlug + "/" : "") + task.taskId;
    const inferredTag = task.inferredRepo ? " [inferred-repo]" : "";
    lines.push(row(`${label} (${n}/${task.attempts.length})${inferredTag}`, task.tokens, task));
    if (report.taskId) {
      for (const a of task.attempts) {
        const displayModel = a.observedModel || a.model;
        const attInferred = a.inferredRepo ? " [inferred-repo]" : "";
        lines.push(row(`  ${a.attemptId} ${a.role} ${a.engine}:${displayModel} ${a.status}${attInferred}${a.issue ? " [" + a.issue + "]" : ""}`, a.tokens, a));
      }
    }
  }
  const inferredNote = coverage.inferred ? `, ${coverage.inferred} inferred` : "";
  lines.push("", `Measured ${coverage.measured}/${coverage.attempts} attempts; ${coverage.partial} partial, ${coverage.running} running, ${coverage.unlinked} without host link${inferredNote}.`);
  lines.push(`USD estimate at standard API prices (${report.pricing.asOf}); excludes missing usage.`);
  if (costs.combined.unpricedTokens) lines.push(`* Excludes ${costs.combined.unpricedTokens.toLocaleString("en-US")} unpriced tokens.`);
  if (!hosts.length && flags.host !== "none") lines.push("No host selected. Use --host <engine>:<session-id> for a known session.");
  await Bun.write(Bun.stdout, lines.join("\n") + "\n");
  return 0;
}

function cmdQuota(flags: Record<string, string | boolean>): number {
  const snap = fetchAgyQuotaLive();
  if (flags["refresh-quiet"]) {
    return 0;
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(snap, null, 2)}\n`);
    return 0;
  }

  const lines: string[] = [
    `${style.boldCyan("Antigravity Quota Status")} ${style.dim(`(fetched ${new Date(snap.fetchedAtMs).toLocaleTimeString()})`)}:`,
    `  ${style.bold(pad("BUCKET_ID", 15))}  ${style.bold(pad("GROUP", 23))}  ${style.bold(pad("WINDOW", 8))}  ${style.bold(pad("REMAINING", 20))}  ${style.bold(pad("RESET_IN", 12))}  ${style.bold("RESET_AT_LOCAL")}`,
    `  ${style.dim("-".repeat(106))}`,
  ];

  for (const b of snap.buckets) {
    const resetLocal = b.resetTimeIso.startsWith("1970-01-01")
      ? style.dim("not ticking (100%)")
      : new Date(b.resetTimeIso).toLocaleString();
    const famHint = b.id.startsWith("gemini") ? "gemini" : "claude";
    const resetInStr = formatDurationCompact(b.secondsUntilReset);
    const coloredResetIn =
      resetInStr === "ready" ? style.green(resetInStr) : style.yellow(resetInStr);

    lines.push(
      `  ${padAnsi(colorEngineOrFamily(b.id, famHint), 15)}  ${pad(b.groupName, 23)}  ${pad(b.window, 8)}  ${padAnsi(renderQuotaBar(b.remainingFraction), 20)}  ${padAnsi(coloredResetIn, 12)}  ${resetLocal}`,
    );
  }

  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

async function cmdHook(positionals: string[], ctx: CliContext): Promise<number> {
  const hookType = positionals[0];
  const stdinText = await new Response(Bun.stdin.stream()).text();

  if (hookType === "pre-invocation") {
    const out = handlePreInvocationHook(stdinText, { skillDir: ctx.skillDir });
    process.stdout.write(out);
    return 0;
  }
  if (hookType === "stop") {
    const out = await handleStopHook(stdinText);
    process.stdout.write(out);
    return 0;
  }
  throw new Error("usage: arb hook <pre-invocation|stop>");
}

async function cmdHandoff(
  positionals: string[],
  flags: Record<string, string | boolean>,
  passthrough: string[],
): Promise<number> {
  const cfg = loadConfig();
  const targetProfile = positionals[0] || "codex-astra";
  const preset = cfg.hosts[targetProfile];
  if (!preset) {
    throw new ConfigValidationError(
      `unknown host profile "${targetProfile}" (available: ${Object.keys(cfg.hosts).join(", ")})`,
    );
  }

  const worktree = resolveWorktree(typeof flags.C === "string" ? flags.C : process.cwd());
  const bundle = buildHandoffBundle({ worktree, targetProfile });

  let bin: string;
  let args: string[];
  if (preset.cli === "codex") {
    bin = resolveExecutable("ARB_CODEX_BIN", "codex");
    args = [
      "-C",
      worktree,
      "-m",
      preset.model,
      "-c",
      `model_reasoning_effort="${preset.effort}"`,
      ...passthrough,
      bundle.promptText,
    ];
  } else if (preset.cli === "claude") {
    bin = resolveExecutable("ARB_CLAUDE_BIN", "claude");
    args = [
      "--model",
      preset.model,
      "--effort",
      preset.effort,
      "--add-dir",
      path.dirname(bundle.handoffPath),
      ...passthrough,
      bundle.promptText,
    ];
  } else if (preset.cli === "pi") {
    bin = resolveExecutable("ARB_PI_BIN", "pi");
    const slashIdx = preset.model.indexOf("/");
    const modelFlags =
      slashIdx > 0
        ? ["--provider", preset.model.slice(0, slashIdx), "--model", preset.model.slice(slashIdx + 1)]
        : ["--model", preset.model];
    args = [...modelFlags, "--thinking", preset.effort, ...passthrough, bundle.promptText];
  } else {
    bin = resolveExecutable("ARB_AGY_BIN", "agy");
    const { slug } = parseAgyModelAndEffort(preset.model, preset.effort);
    args = [
      "--model",
      slug,
      "--add-dir",
      path.dirname(bundle.handoffPath),
      "-i",
      bundle.promptText,
      ...passthrough,
    ];
  }

  if (flags["no-launch"] || flags["print-cmd"] || flags.json) {
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ ...bundle, targetProfile, command: [bin, ...args] }, null, 2)}\n`,
      );
    } else {
      process.stdout.write(`[arb] handoff written: ${bundle.handoffPath}\n`);
      if (flags["print-cmd"]) {
        process.stdout.write(`${bin} ${args.map((a) => JSON.stringify(a)).join(" ")}\n`);
      }
    }
    return 0;
  }

  process.stdout.write(
    `[arb] handoff written: ${bundle.handoffPath}\n[arb] launching ${targetProfile} (${preset.cli} :: ${preset.model} @ ${preset.effort})...\n`,
  );

  return await new Promise<number>((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: worktree,
      env: process.env,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 0));
  });
}

export async function main(argv: string[], ctx: CliContext): Promise<number> {
  try {
    if (process.env.ARB_ACTIVE_WORKER === "1") {
      if (argv[0] === "hook") {
        process.stdout.write("{}\n");
        return 0;
      }
      throw new ArbGuardError("NESTED_WORKER", "dispatch and adjudication belong to the host");
    }
    if (argv[0] === "_worker") {
      const attemptId = argv[1];
      if (!attemptId) throw new Error("_worker requires attempt_id");
      return await executeWorkerInProcess(attemptId, ctx.skillDir);
    }

    const { positionals, flags, passthrough, inputFiles } = parseFlags(argv);
    if (flags["no-color"]) {
      process.env.ARB_NO_COLOR = "1";
    } else if (flags.color) {
      process.env.ARB_FORCE_COLOR = "1";
    }
    if (flags.help) {
      printHelp();
      return 0;
    }

    const sub = positionals[0] || "config";
    const rest = positionals.slice(1);
    if (sub !== "run" && inputFiles.length) throw new Error("--input-file applies to arb run");
    if (sub !== "run" && (flags.submit || flags.recover)) {
      throw new Error("--submit and --recover apply to arb run");
    }
    if (sub === "run" || sub === "review" || sub === "wait") {
      timeoutSeconds(flags.timeout);
      if (flags.detach && flags["kill-on-timeout"]) {
        throw new Error("--kill-on-timeout requires a foreground wait");
      }
    }

    switch (sub) {
      case "config":
        return cmdConfig(Boolean(flags.json));
      case "project": {
        if (rest.length) throw new Error("usage: arb project [-C <dir>] [--json]");
        const project = projectPaths(typeof flags.C === "string" ? flags.C : process.cwd());
        process.stdout.write(`${flags.json ? JSON.stringify(project) : project.briefsDir}\n`);
        return 0;
      }
      case "quota":
        return cmdQuota(flags);
      case "usage":
        return await cmdUsage([...rest, ...passthrough], flags);
      case "hook":
        return await cmdHook(rest, ctx);
      case "handoff":
        return await cmdHandoff(rest, flags, passthrough);
      case "set":
        return cmdSet(rest, flags);
      case "host":
        return await cmdHost(rest, flags, passthrough);
      case "run":
        return await cmdRun(rest, flags, ctx, inputFiles);
      case "gemini": {
        if (rest.length !== 1 || rest[0] !== "setup") throw new Error("usage: arb gemini setup --lane <name> [--json]");
        const lane = flags.lane;
        validateGeminiLane(lane);
        const connection = await setupGeminiLane({ arbHome: getArbHome(), skillDir: ctx.skillDir, lane });
        process.stdout.write(flags.json
          ? JSON.stringify(connection, null, 2) + "\n"
          : [
            "Name: " + connection.name,
            "Description: " + connection.description,
            "Allow full file access: OFF",
            "Connect only: " + connection.folder,
            "Command:",
            connection.commandLine,
          ].join("\n") + "\n");
        return 0;
      }
      case "review":
        return await cmdReview(rest, flags, ctx);
      case "cancel": {
        if (rest.length !== 1) throw new Error("usage: arb cancel <attempt-id>");
        const db = new ArbDatabase();
        try {
          const attempt = await db.cancel(rest[0]!);
          process.stdout.write(
            flags.json ? `${JSON.stringify(attempt)}\n` : `[arb] ${attempt.attempt_id} ${attempt.status}\n`,
          );
          return attempt.status === "cancelled" ? 0 : 1;
        } finally {
          db.close();
        }
      }
      case "wait":
        if (rest.length === 0) throw new Error("usage: arb wait <attempt-id...>");
        return await waitForAttempts({
          attemptIds: rest,
          timeoutSec: timeoutSeconds(flags.timeout),
          killOnTimeout: Boolean(flags["kill-on-timeout"]),
          asJson: Boolean(flags.json),
        });
      case "status":
        return cmdStatus(flags);
      case "reconcile":
        return cmdReconcile(flags);
      case "gate":
        return await cmdGate(flags, passthrough);
      default:
        throw new Error(`unknown subcommand "${sub}" (run 'arb --help')`);
    }
  } catch (err: unknown) {
    if (err instanceof ArbGuardError) {
      process.stderr.write(`${style.boldRed("[arb]", process.stderr)} ${err.message}\n`);
      return err.exitCode;
    }
    if (err instanceof ConfigValidationError) {
      process.stderr.write(`${style.boldRed("[arb] CONFIG_ERROR:", process.stderr)} ${err.message}\n`);
      return 1;
    }
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${style.boldRed("[arb] ERROR:", process.stderr)} ${msg}\n`);
    return 1;
  }
}
