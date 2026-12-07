import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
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
  type ModelFamily,
  type PermissionMode,
  type RoleRoute,
} from "./config.ts";
import {
  appendResultHeader,
  appendResultLine,
  buildReviewBrief,
  deriveArtifactPaths,
  hashFileSha256,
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
import { ArbDatabase, ArbGuardError, generateId, type AttemptRecord } from "./db.ts";
import { runHostGate } from "./gate.ts";
import { buildHandoffBundle } from "./handoff.ts";
import {
  fetchAgyQuotaLive,
  formatDurationCompact,
  handlePreInvocationHook,
  handleStopHook,
  readQuotaCache,
  resolveActive5hBucketId,
} from "./quota.ts";
import { captureTree, computeProjectSlug, computeTreeHash, containsPath, overlappingTrees, reviewBase, resolveWorktree } from "./tree.ts";
import { ignoredInputs } from "./inputs.ts";
import { protectedReviewEvidence } from "./review-evidence.ts";
import { superviseGate, witnessSession } from "./process-tree.ts";
import { runAgyEngine } from "./engines/agy.ts";
import { runClaudeEngine } from "./engines/claude.ts";
import { runCodexEngine } from "./engines/codex.ts";
import { runPiEngine } from "./engines/pi.ts";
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
  const text = `${style.bold("arb")} - vendor-agnostic multi-engine orchestration control plane

${h("Usage:")}
  ${c("arb")} [config] [--json] [--color | --no-color]
  ${c("arb project")} [-C <dir>] [--json]
  ${c("arb set host")} <profile> [--effort <tier>] [--sync-agy]
  ${c("arb set role")} <role> <preset-or-codex-or-engine:model[@effort]> [--sandbox <read-only|workspace-write>]
  ${c("arb host")} [profile] [--print-cmd] [-- <extra-args...>]

  ${c("arb quota")} [--json]
  ${c("arb handoff")} [codex-astra|codex-sol|claude-opus|...] [-C <dir>] [--no-launch] [--print-cmd] [--json]

  ${c("arb run")} --role <role> (--brief <file.md> | --submit <name.md> < brief.txt) [--input-file <text-file>]... [--evidence <file-or-dir>]... [--task <id>] [-C <dir>] [--codex | --fallback-codex]
          [--engine <codex|claude|agy|pi>] [--model <id>] [--effort <tier>]
          [--recover] [--resume <attempt-id> | --fork <attempt-id>] [--live] [--important] [--detach] [--json]

  ${c("arb review")} --brief <impl-brief.md> [--task <id>] [-C <dir>]
             [--reply <reply.md>] [--scope <text>] [--base <git-rev>]
             [--extra-file <file.md>] [--important | --three-way] [--impl-family <family>]
             [--cross-model <engine:model[@effort]>] [--no-launch] [--detach] [--json]

  ${c("arb cancel")} <attempt-id> [--json]
  ${c("arb wait")} <attempt-id...> [--timeout <sec>] [--kill-on-timeout] [--json]
  ${c("arb status")} [--task <id>] [-C <dir>] [--all] [--json]
  ${c("arb reconcile")} [-C <dir>] [--all] [--abandon-dead] [--json]

  ${c("arb gate")} --task <id> [-C <dir>] [--required] [--timeout <sec>] [--read-dir <dependency>]... [--output-dir <ignored-dir>]... [--downstream-output <ignored-dir>]... [--report-dir <dir>] [--expect-reports <N>] -- <command...>
  ${c("arb accept")} --task <id> [-C <dir>] [--important] [--json]
  ${c("arb reject")} --task <id> [-C <dir>] --subsystem <name> --kind <kind> --note <text> [--decision-id <id>]
  ${c("arb resolve-review")} <dissenting-attempt-id> --note <host-ruling> [--task <id>] [-C <dir>]
  ${c("arb reset-stop")} --task <id> [-C <dir>] [--brief <approved-replacement.md>]
`;
  process.stdout.write(text);
}

function parseFlags(argv: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
  passthrough: string[];
  outputDirs: string[];
  readDirs: string[];
  downstreamOutputs: string[];
  inputFiles: string[];
  evidencePaths: string[];
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let passthrough: string[] = [];
  const outputDirs: string[] = [];
  const readDirs: string[] = [];
  const downstreamOutputs: string[] = [];
  const inputFiles: string[] = [];
  const evidencePaths: string[] = [];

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
    if (/^--(?:read-dir|output-dir|input-file|downstream-output|evidence)(?:=|$)/.test(arg)) {
      const dir = arg.includes("=") ? arg.slice(arg.indexOf("=")+1) : argv[++i];
      if (!dir || dir.startsWith("--")) throw new Error(arg + " requires a path");
      if (arg.startsWith("--downstream-output")) downstreamOutputs.push(dir);
      else if (arg.startsWith("--read-dir")) readDirs.push(dir);
      else if (arg.startsWith("--input-file")) inputFiles.push(dir);
      else if (arg.startsWith("--evidence")) evidencePaths.push(dir);
      else outputDirs.push(dir);
      continue;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
        continue;
      }
      const key = arg.slice(2);
      const booleanFlags = new Set([
        "json",
        "detach",
        "recover",
        "kill-on-timeout",
        "live",
        "foreground",
        "important",
        "required",
        "three-way",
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

  return { positionals, flags, passthrough, outputDirs, readDirs, inputFiles, downstreamOutputs, evidencePaths };
}

function inferTaskIdFromBrief(briefPath: string): string {
  return path.basename(briefPath, ".md").replace(/^\d{8,14}[-_]?/, "") || "task";
}

function allowedEffortText(engine: EngineName, model: string): string {
  if (engine === "agy") {
    const allowed = AGY_MODEL_EFFORTS[model];
    return allowed ? allowed.join("|") : "low|medium|high";
  }
  if (engine === "claude") return CLAUDE_ALLOWED_EFFORTS.join("|");
  if (engine === "codex") return CODEX_ALLOWED_EFFORTS.join("|");
  return PI_ALLOWED_EFFORTS.join("|");
}

function cmdConfig(asJson: boolean): number {
  const paths = getArbPaths();
  const cfg = loadConfig(paths.arbHome);

  if (asJson) {
    process.stdout.write(`${JSON.stringify({ paths, config: cfg, presets: ROUTE_PRESETS }, null, 2)}\n`);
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
    const profileCell = isActive
      ? padAnsi(style.boldGreen(name), 14)
      : pad(name, 14);
    const effective =
      host.cli === "agy" ? parseAgyModelAndEffort(host.model, host.effort).slug : host.model;
    const fam = classifyModelFamily(host.model);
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
    const fam = classifyModelFamily(route.model);
    const codexAlias =
      role in ROLE_CODEX_ROUTES ? ROLE_CODEX_ROUTES[role as KnownRole] : "codex-astra-xhigh";
    const backups =
      role in ROLE_BACKUPS ? ROLE_BACKUPS[role as KnownRole].join(", ") : "pi-deepseek-flash";
    lines.push(
      `  ${padAnsi(style.bold(role), 17)}  ${padAnsi(colorEngineOrFamily(primaryStr, fam), 34)}  ${padAnsi(colorSandbox(route.sandbox), 15)}  ${padAnsi(style.green(codexAlias), 18)}  ${style.dim(backups)}`,
    );
  }

  lines.push(
    "",
    style.boldCyan("Route Presets (`arb set role <role> <preset>`):"),
  );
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
      `${style.boldGreen("[arb]")} role.${style.bold(roleName)} = ${colorEngineOrFamily(`${validated.engine}:${validated.model}@${validated.effort}`, classifyModelFamily(validated.model))} (${colorSandbox(validated.sandbox)}) ${style.dim(`saved to ${savedPath}`)}\n`,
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

async function executeWorkerInProcess(attemptId: string, skillDir: string): Promise<number> {
  const paths = ensureArbDirs();
  const db = new ArbDatabase(paths.arbHome);
  let witness: number | undefined;
  try {
    const attempt = db.getAttempt(attemptId);
    if (!attempt) {
      throw new Error(`attempt not found: ${attemptId}`);
    }
    if (!db.bindAttemptPid(attemptId, process.pid)) return 1;
    const writer = attempt.permission_mode === "workspace-write";
    if (!attempt.live_read) {
      const guard = spawn(process.execPath, [path.join(skillDir,"bin/arb"), "_witness", String(process.pid)], {stdio:"ignore"});
      witness = guard.pid;
      if (!witness) throw new Error("unable to start the worker session witness");
      db.registerWitness(attemptId,witness);
      guard.unref();
    }
    const input = attempt.brief_sha256 ? db.frozenBrief(attempt) : attempt.brief_path;
    if (!attempt.live_read) {
      // Hash after the ledger reservation and before giving the engine any work.
      const tree = captureTree(attempt.worktree, !!attempt.review_round);
      if (writer || attempt.review_round) {
        const ignored = tree.git ? ignoredInputs(attempt.worktree, tree.submodules) : {};
        if (writer) db.startWriter(attempt, tree, ignored);
        else db.checkReviewCandidate(attempt, tree, ignored);
      }
      const ready = db.db.query("UPDATE attempts SET start_tree_hash=?, base_rev=? WHERE attempt_id=? AND status='running' AND cancel_requested=0")
        .run(tree.hash, writer ? reviewBase(attempt.worktree) : null, attemptId);
      if (!ready.changes) return 1;
    }
    db.checkEvidence(attemptId, "start");

    let resumeSessionId: string | undefined;
    let forkSessionId: string | undefined;

    if (attempt.resume_from) {
      const prev = db.getAttempt(attempt.resume_from);
      resumeSessionId = prev?.engine_session_id ?? undefined;
    }
    if (attempt.fork_from) {
      const prev = db.getAttempt(attempt.fork_from);
      forkSessionId = prev?.engine_session_id ?? undefined;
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
      worktree: attempt.run_dir ?? attempt.worktree,
      briefPath: input,
      originalBriefPath: attempt.brief_path,
      resultPath: attempt.result_path,
      model: attempt.requested_model,
      effort: attempt.requested_effort,
      permissionMode: attempt.permission_mode,
      resumeSessionId,
      forkSessionId,
      parentAttemptId: attempt.resume_from ?? attempt.fork_from ?? undefined,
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
    } else {
      res = await runPiEngine(engineCtx);
    }

    if (!attempt.live_read) await db.waitForChildren(attempt, witness);
    const end = attempt.live_read ? null : captureTree(attempt.worktree, !!attempt.review_round);
    const inputs = end?.git && (writer || attempt.review_round) ? ignoredInputs(attempt.worktree, end.submodules) : {};
    if (attempt.review_round && end) db.checkReviewCandidate(attempt, end, inputs);
    db.checkEvidence(attemptId, "end");
    const finalized = db.finalizeAttempt({
      attemptId: attempt.attempt_id,
      exitCode: res.exitCode,
      replyText: res.replyText,
      observedModel: res.observedModel,
      modelEvidence: res.modelEvidence,
      engineSessionId: res.engineSessionId,
      errorMessage: res.errorMessage,
      endTreeHash: end?.hash ?? "",
      ...(writer && end ? db.writerEvidence(attempt, end, inputs) : {}),
    });

    appendResultLine(
      attempt.result_path,
      `[arb] finished attempt=${finalized.attempt_id} status=${finalized.status} verdict=${finalized.verdict ?? "-"} exit=${finalized.exit_code ?? 0} reply=${finalized.reply_path}`,
    );
    if (finalized.error_message) {
      appendResultLine(attempt.result_path, `[arb] error: ${finalized.error_message}`);
    }

    return finalized.status === "completed" ? 0 : (finalized.exit_code ?? 1);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const attempt = db.getAttempt(attemptId);
    if (attempt) {
      if (!attempt.live_read) await db.waitForChildren(attempt, witness);
      let endTree = "";
      let evidence = {};
      try {
        const tree = captureTree(attempt.worktree);
        endTree = tree.hash;
        if (attempt.permission_mode === "workspace-write") evidence = db.writerEvidence(attempt, tree, tree.git ? ignoredInputs(attempt.worktree, tree.submodules) : {});
      } catch { /* preserve unknown contributions */ }
      db.finalizeAttempt({
        attemptId,
        exitCode: 1,
        replyText: "",
        errorMessage: msg,
        endTreeHash: endTree,
        ...evidence,
      });
      appendResultLine(attempt.result_path, `[arb] worker fatal error: ${msg}`);
    }
    return 1;
  } finally {
    db.close();
  }
}

function launchAttempt(opts: {
  db: ArbDatabase;
  skillDir: string;
  taskId: string;
  worktree: string;
  roleName: string;
  route: RoleRoute;
  briefPath: string;
  briefSha256?: string;
  inputFiles?: string[];
  evidencePaths?: string[];
  recover?: boolean;
  resumeFrom?: string;
  forkFrom?: string;
  important?: boolean;
  reviewRound?: string;
  liveRead?: boolean;
}): AttemptRecord & { recovered?: true } {
  const realWorktree = resolveWorktree(opts.worktree);
  const projectSlug = computeProjectSlug(realWorktree);
  const artifacts = deriveArtifactPaths(opts.briefPath);
  if (opts.route.sandbox === "workspace-write") {
    const controls = [opts.skillDir, opts.db.arbHome, artifacts.briefPath, path.resolve(opts.skillDir, "../../agents/reviewer")];
    if (controls.some(p => fs.existsSync(p) && containsPath(realWorktree, fs.realpathSync(p)))) {
      throw new ArbGuardError("CONTROL_PATH_IN_WORKTREE", "use a controller, ledger and briefs outside the candidate checkout");
    }
  }

  if (!fs.existsSync(artifacts.briefPath) || fs.statSync(artifacts.briefPath).size === 0) {
    throw new ArbGuardError("MISSING_BRIEF", `brief file missing or empty: ${artifacts.briefPath}`);
  }

  const attemptId = generateId("att");
  const attempt = opts.db.createAttempt({
    attemptId,
    recover: opts.recover,
    taskId: opts.taskId,
    projectSlug,
    worktree: realWorktree,
    role: opts.roleName,
    engine: opts.route.engine,
    requestedModel: opts.route.model,
    requestedEffort: opts.route.effort,
    permissionMode: opts.route.sandbox,
    resumeFrom: opts.resumeFrom,
    forkFrom: opts.forkFrom,
    briefPath: artifacts.briefPath,
    briefSha256: opts.briefSha256,
    inputFiles: opts.inputFiles,
    evidencePaths: opts.evidencePaths,
    resultPath: artifacts.resultPath,
    replyPath: artifacts.replyPath,
    liveRead: opts.liveRead,
    important: opts.important,
    runDir: fs.realpathSync(opts.worktree),
    reviewRound: opts.reviewRound,
  });
  if (attempt.attempt_id !== attemptId) return { ...attempt, recovered: true };

  // Remove any previous run's .reply.md so its existence means THIS run produced a reply
  try {
    fs.rmSync(artifacts.replyPath, { force: true });
  } catch {
    // Ignore missing reply file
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

function timeoutSeconds(value: string | boolean | undefined): number {
  if (value === undefined) return 3600;
  const seconds = typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new ArbGuardError("INVALID_TIMEOUT", "--timeout requires a positive number of seconds");
  }
  return seconds;
}

async function waitForAttempts(opts: {
  attemptIds: string[];
  timeoutSec: number;
  killOnTimeout?: boolean;
  asJson: boolean;
}): Promise<number> {
  const deadline = Date.now() + opts.timeoutSec * 1000;
  const db = new ArbDatabase();

  try {
    while (true) {
      db.refreshStaleRunningStates();
      const records = opts.attemptIds.map((id) => {
        const row = db.getAttempt(id);
        if (!row) throw new ArbGuardError("UNKNOWN_ATTEMPT", `attempt not found: ${id}`);
        return row;
      });

      // If any attempt slipped into 'unknown' because its worker exited right as we checked,
      // run a non-destructive reconcile pass to recover landed .reply.md / raw-reply.md.
      if (records.some((r) => r.status === "unknown")) {
        db.reconcile();
      }

      const refreshed = opts.attemptIds.map((id) => db.getAttempt(id)!);
      const stillRunning = refreshed.some((r) => r.status === "running");

      if (!stillRunning) {
        if (opts.asJson) {
          const attempts = refreshed.map(row => {
            const evidence = db.evidenceFor(row.attempt_id);
            return evidence.length ? { ...row, evidence } : row;
          });
          process.stdout.write(`${JSON.stringify({ attempts }, null, 2)}\n`);
        } else {
          for (const rec of refreshed) {
            process.stdout.write(
              `[arb] attempt=${rec.attempt_id} role=${rec.role} engine=${rec.engine} status=${rec.status}${rec.verdict ? ` verdict=${rec.verdict}` : ""} reply=${rec.reply_path}\n`,
            );
            if (rec.error_message) {
              process.stderr.write(`[arb] error (${rec.attempt_id}): ${rec.error_message}\n`);
            } else if (rec.status === "completed") {
              const backup = db.rawReplyBackupPath(rec.attempt_id);
              const file = fs.existsSync(backup) ? backup : rec.reply_path;
              if (fs.existsSync(file)) process.stdout.write(fs.readFileSync(file, "utf8").trim() + "\n");
            }
          }
        }

        if (refreshed.every((r) => r.status === "completed")) return 0;
        return refreshed.find(r => r.status !== "completed")?.exit_code || 1;
      }

      if (Date.now() >= deadline) {
        if (opts.killOnTimeout) {
          for (const row of refreshed.filter(r => r.status === "running" || r.status === "unknown")) {
            await db.cancel(row.attempt_id);
          }
          process.stderr.write(`[arb] wait timed out after ${opts.timeoutSec}s; cancellation completed\n`);
        } else {
          process.stderr.write(`[arb] wait timed out after ${opts.timeoutSec}s; resume with arb wait ${opts.attemptIds.join(" ")}\n`);
        }
        return 124;
      }

      await Bun.sleep(200);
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
  evidencePaths: string[],
): Promise<number> {
  const cfg = loadConfig();
  const briefFile = (typeof flags.brief === "string" ? flags.brief : positionals[0]) || "";
  const submit = typeof flags.submit === "string" ? flags.submit : "";
  if (Boolean(briefFile) === Boolean(submit)) {
    throw new Error("supply one of --brief <file.md> or --submit <name.md> with the brief on stdin");
  }

  const defaultRole = flags.write ? "implement" : "explore";
  const roleName = typeof flags.role === "string" ? flags.role : defaultRole;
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
    const cachedBucket = snap?.buckets.find(b => b.id === bucketId);
    const age = snap ? Date.now() - snap.fetchedAtMs : Infinity;
    if (!cachedBucket || !(age >= 0 && age <= 60_000) || cachedBucket.secondsUntilReset <= 0 ||
        process.env.ARB_MOCK_QUOTA_JSON || process.env.ARB_MOCK_QUOTA_FILE) {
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
          : effectiveBase?.sandbox ?? "read-only",
  };
  const validatedRoute = validateRoleRoute(roleName, candidateRoute);

  const worktree = fs.realpathSync(typeof flags.C === "string" ? flags.C : process.cwd());
  let briefArg = briefFile;
  if (submit) {
    const project = projectPaths(worktree);
    const root = fs.realpathSync(getArbPaths().briefsRoot);
    const directory = path.join(root, project.projectSlug);
    if (containsPath(project.worktree, directory) || (fs.existsSync(directory) && fs.lstatSync(directory).isSymbolicLink())) {
      throw new ArbGuardError("INVALID_BRIEFS_DIR", "submit briefs to a controller directory outside the target worktree");
    }
    if (process.stdin.isTTY) throw new Error("--submit requires a brief on stdin");
    briefArg = publishBrief(directory, submit, fs.readFileSync(0));
  }
  const taskId = typeof flags.task === "string" ? flags.task : inferTaskIdFromBrief(briefArg);
  const resumeFrom = typeof flags.resume === "string" ? flags.resume : undefined;
  const forkFrom = typeof flags.fork === "string" ? flags.fork : undefined;

  const db = new ArbDatabase();
  let launched: ReturnType<typeof launchAttempt>;
  try {
    launched = launchAttempt({
      db,
      skillDir: ctx.skillDir,
      taskId,
      worktree,
      roleName,
      route: validatedRoute,
      liveRead: Boolean(flags.live),
      briefPath: briefArg,
      inputFiles,
      evidencePaths: evidencePaths.map(file => path.resolve(worktree, file)),
      recover: Boolean(flags.recover || submit),
      resumeFrom,
      forkFrom,
      important: Boolean(flags.important),
    });
  } finally {
    db.close();
  }

  if (flags.detach) {
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(launched, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[arb] ${launched.recovered ? "recovered" : "detached"} attempt-id: ${launched.attempt_id} status=${launched.status} pid=${launched.pid ?? "?"} result=${launched.result_path}\n`,
      );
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
  const cfg = loadConfig();
  const implBrief = (typeof flags.brief === "string" ? flags.brief : positionals[0]) || "";
  if (!implBrief) {
    throw new Error(
      "usage: arb review --brief <impl-brief.md> [--task <id>] [-C <dir>] [--important]",
    );
  }
  if (flags.live) throw new ArbGuardError("INVALID_LIVE_READ", "acceptance reviews require a stable worktree");
  if (flags.write) {
    throw new ArbGuardError("READONLY_REQUIRED", "arb review is strictly read-only; --write refused");
  }

  const runDir = fs.realpathSync(typeof flags.C === "string" ? flags.C : process.cwd());
  const worktree = resolveWorktree(runDir);
  const projectSlug = computeProjectSlug(worktree);
  const taskId = typeof flags.task === "string" ? flags.task : inferTaskIdFromBrief(implBrief);
  const implArtifacts = deriveArtifactPaths(implBrief);
  const extraFilePath = typeof flags["extra-file"] === "string" ? flags["extra-file"] : undefined;
  const db = new ArbDatabase();
  try {
    const task = db.getTask(projectSlug, taskId);
    if (task?.status === "stopped" || task?.status === "rejected") {
      throw new ArbGuardError("TASK_REJECTED", "complete the required fix before launching review");
    }
    const writer = task?.latest_write_attempt_id ? db.getAttempt(task.latest_write_attempt_id) : null;
    if (writer && writer.brief_path !== implArtifacts.briefPath) {
      throw new ArbGuardError("BRIEF_MISMATCH", `latest implementation used ${writer.brief_path}`);
    }
    const isThreeWay = Boolean(flags["three-way"] || task?.required_reviews === 3);
    const reviewInput = writer ? db.frozenBrief(writer) : implArtifacts.briefPath;
    const root = db.rootWriter(projectSlug, taskId);
    const approvedRoot = db.currentContract(projectSlug, taskId) ?? undefined;
    const rootBriefPath = root && !approvedRoot ? db.frozenBrief(root) : undefined;
    const replyPath = writer ? db.rawReplyBackupPath(writer.attempt_id) :
      typeof flags.reply === "string" ? path.resolve(flags.reply) : implArtifacts.replyPath;
    if (writer && typeof flags.reply === "string" && hashFileSha256(flags.reply) !== hashFileSha256(replyPath)) {
      throw new ArbGuardError("REPLY_MISMATCH", "the supplied reply differs from the writer's recorded conclusion");
    }
    const base = approvedRoot?.base || root?.base_rev || writer?.base_rev || (typeof flags.base === "string" ? flags.base : reviewBase(worktree));
    const tree = captureTree(worktree,true);
    const fullScope = tree.gitTree && base
      ? `From the repository root run \`git diff ${base} ${tree.gitTree} --\`. These immutable Git objects include staged, unstaged and non-ignored untracked files. Use \`git ls-files --others --exclude-standard\` for navigation. Inspect checked-out submodule changes recursively.`
      : "Inspect the files in the full candidate directory against the original requirements.";
    const scope = [fullScope, typeof flags.base === "string" && flags.base !== base ? "Additional comparison: " + flags.base : "",
      typeof flags.scope === "string" ? flags.scope : ""].filter(Boolean).join("\n");
    const isImportant = Boolean(flags.important || task?.important || isThreeWay);

    const explicitImplFam =
      typeof flags["impl-family"] === "string"
        ? (flags["impl-family"] as ModelFamily)
        : undefined;
    const inputs = tree.git ? ignoredInputs(worktree,tree.submodules) : {};
    if (writer) db.assertCandidate(writer,tree,inputs,true);
    const protectedEvidence = protectedReviewEvidence(worktree, base, tree);
    const writers = db.writerFamilies(projectSlug, taskId, tree, inputs);
    if (explicitImplFam) {
      if (!["gpt", "claude", "gemini", "deepseek"].includes(explicitImplFam)) {
        throw new ConfigValidationError(`unknown implementer family "${explicitImplFam}"`);
      }
      writers.add(explicitImplFam);
    }
    const eligible = (model: string) => {
      const family = classifyModelFamily(model);
      return family !== "other" && !writers.has(family);
    };

    let coldBase = cfg.roles.cold_review!;
    if (!isImportant && writers.size > 0 && !eligible(coldBase.model)) {
      const alt = [cfg.roles.cross_review, cfg.roles.cross_review_alt].find(
        (candidate) => candidate && eligible(candidate.model),
      );
      if (!alt) {
        throw new ArbGuardError(
          "SELF_FAMILY_REVIEW_FORBIDDEN",
          `cold-review family must be independent of ${[...writers].join(", ")}`,
        );
      }
      coldBase = alt;
    }

    // Keep the configured cold route when a legal independent cross leg exists.
    // Otherwise try a different cold family and put the independent route on cross.
    let crossChoice: RoleRoute | undefined;
    let crossName: "cross_review" | "cross_review_alt" = "cross_review";
    let thirdChoice: RoleRoute | undefined;
    if (isImportant) {
      if (!writers.size) throw new ArbGuardError("UNKNOWN_WRITER_FAMILY", "important review requires identified writers");
      const routes = [coldBase, cfg.roles.cross_review!, cfg.roles.cross_review_alt!];
      const crossOptions = typeof flags["cross-model"] === "string"
        ? [parseRouteShorthand(flags["cross-model"], "read-only")]
        : [routes[1]!, routes[2]!, routes[0]!];
      outer: for (const cold of routes) for (const cross of crossOptions) {
        const coldFamily = classifyModelFamily(cold.model);
        const crossFamily = classifyModelFamily(cross.model);
        if (coldFamily === "other" || !eligible(cross.model) || coldFamily === crossFamily) continue;
        const third = routes.find(route => ![coldFamily, crossFamily, "other"].includes(classifyModelFamily(route.model)));
        if (isThreeWay && !third) continue;
        coldBase = cold; crossChoice = cross; thirdChoice = isThreeWay ? third : undefined;
        crossName = cross === cfg.roles.cross_review_alt ? "cross_review_alt" : "cross_review";
        break outer;
      }
      if (!crossChoice) throw new ArbGuardError("SELF_FAMILY_REVIEW_FORBIDDEN", "no configured pair satisfies reviewer independence");
    }
    const coldRoute = validateRoleRoute("cold_review", {
      ...coldBase,
      effort:
        typeof flags.effort === "string"
          ? flags.effort
          : isImportant && coldBase.engine === "codex"
            ? "max"
            : coldBase.effort,
      sandbox: "read-only",
    });

    const crossRoleName = crossChoice ? crossName : null;
    const crossRoute = crossChoice && crossRoleName ? validateRoleRoute(crossRoleName, {...crossChoice, sandbox:"read-only"}) : null;
    let crossBriefPath: string | null = null;
    const thirdRoleName = thirdChoice ? (crossName === "cross_review" ? "cross_review_alt" : "cross_review") : null;
    const thirdRoute = thirdChoice && thirdRoleName ? validateRoleRoute(thirdRoleName, {...thirdChoice,sandbox:"read-only"}) : null;
    let thirdBriefPath: string | null = null;
    // Build review briefs after all route & family guards pass
    const coldBriefPath = nextReviewBriefPath(implArtifacts.briefPath, "review");
    buildReviewBrief({
      skillDir: ctx.skillDir,
      implBriefPath: reviewInput,
      rootBriefPath,
      approvedRoot, protectedEvidence,
      replyPath,
      scope,
      extraFilePath,
      outPath: coldBriefPath,
      legLabel: "cold_review",
    });

    if (crossRoleName && crossRoute) {
      crossBriefPath = nextReviewBriefPath(implArtifacts.briefPath, "cross-review");
      buildReviewBrief({
        skillDir: ctx.skillDir,
        implBriefPath: reviewInput,
        rootBriefPath,
        approvedRoot, protectedEvidence,
        replyPath,
        scope,
        extraFilePath,
        outPath: crossBriefPath,
        legLabel: `${crossRoleName}:${crossRoute.engine}:${crossRoute.model}`,
      });
    }

    if (thirdRoleName && thirdRoute) {
      thirdBriefPath = nextReviewBriefPath(implArtifacts.briefPath, "third-review");
      buildReviewBrief({
        skillDir: ctx.skillDir,
        implBriefPath: reviewInput,
        rootBriefPath,
        approvedRoot, protectedEvidence,
        replyPath,
        scope,
        extraFilePath,
        outPath: thirdBriefPath,
        legLabel: `three_way:${thirdRoute.engine}:${thirdRoute.model}`,
      });
    }

    if (flags["no-launch"]) {
      const written = [
        coldBriefPath,
        ...(crossBriefPath ? [crossBriefPath] : []),
        ...(thirdBriefPath ? [thirdBriefPath] : []),
      ];
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ reviewBriefs: written }, null, 2)}\n`);
      } else {
        for (const p of written) process.stdout.write(`[arb] review brief written: ${p}\n`);
      }
      return 0;
    }

    const plannedLegs: {
      role: string;
      route: RoleRoute;
      briefPath: string;
      briefSha256: string;
      important: boolean;
    }[] = [
      {
        role: "cold_review",
        route: coldRoute,
        briefPath: coldBriefPath,
        briefSha256: hashFileSha256(coldBriefPath),
        important: isImportant,
      },
    ];
    if (crossRoleName && crossRoute && crossBriefPath) {
      plannedLegs.push({
        role: crossRoleName,
        route: crossRoute,
        briefPath: crossBriefPath,
        briefSha256: hashFileSha256(crossBriefPath),
        important: true,
      });
    }
    if (thirdRoleName && thirdRoute && thirdBriefPath) {
      plannedLegs.push({
        role: thirdRoleName,
        route: thirdRoute,
        briefPath: thirdBriefPath,
        briefSha256: hashFileSha256(thirdBriefPath),
        important: true,
      });
    }

    const reviewRound = db.beginReview({
      treeHash: tree.hash,
      projectSlug,
      taskId,
      worktree,
      required: isThreeWay ? 3 : isImportant ? 2 : 1,
      writerId: task?.latest_write_attempt_id ?? null,
      legs: plannedLegs,
    });
    const launched: AttemptRecord[] = [];
    for (const leg of plannedLegs) {
      launched.push(
        launchAttempt({
          db,
          skillDir: ctx.skillDir,
          taskId,
          worktree: runDir,
          reviewRound,
          roleName: leg.role,
          route: leg.route,
          briefPath: leg.briefPath,
          briefSha256: leg.briefSha256,
          important: leg.important,
        }),
      );
    }

    if (flags.detach) {
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ attempts: launched }, null, 2)}\n`);
      } else {
        for (const att of launched) {
          process.stdout.write(
            `[arb] detached review attempt-id: ${att.attempt_id} role=${att.role} engine=${att.engine} result=${att.result_path}\n`,
          );
        }
      }
      return 0;
    }

    return await waitForAttempts({
      attemptIds: launched.map((a) => a.attempt_id),
      timeoutSec: timeoutSeconds(flags.timeout),
      killOnTimeout: Boolean(flags["kill-on-timeout"]),
      asJson: Boolean(flags.json),
    });
  } finally {
    db.close();
  }
}

function projectPaths(directory: string) {
  const worktree = resolveWorktree(directory);
  const projectSlug = computeProjectSlug(worktree);
  const briefsDir = path.join(getArbPaths().briefsRoot, projectSlug);
  return { worktree, projectSlug, briefsDir };
}

function cmdStatus(flags: Record<string, string | boolean>): number {
  const db = new ArbDatabase();
  try {
    const worktree = flags.all ? undefined : resolveWorktree(typeof flags.C === "string" ? flags.C : process.cwd());
    db.refreshStaleRunningStates(worktree);
    const projectSlug = worktree && computeProjectSlug(worktree);
    const taskId = typeof flags.task === "string" ? flags.task : undefined;

    const attempts = db.listAttempts({ projectSlug, taskId, limit: 30 });
    const allLocks = db.db.query("SELECT * FROM worktree_locks").all() as {worktree: string}[];
    const locks = worktree ? allLocks.filter(lock => overlappingTrees(lock.worktree, worktree)) : allLocks;

    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ projectSlug, attempts, locks }, null, 2)}\n`);
      return 0;
    }

    const lines: string[] = [
      `${style.boldCyan("arb status")} ${style.dim(`(${projectSlug || "all projects"})`)}`,
      `  ${style.bold(pad("ATTEMPT_ID", 26))}  ${style.bold(pad("TASK", 14))}  ${style.bold(pad("ROLE", 16))}  ${style.bold(pad("ENGINE:MODEL", 28))}  ${style.bold(pad("MODE", 15))}  ${style.bold(pad("STATUS", 10))}  ${style.bold("VERDICT")}`,
      `  ${style.dim("-".repeat(120))}`,
    ];

    for (const a of attempts) {
      lines.push(
        `  ${pad(a.attempt_id, 26)}  ${padAnsi(style.bold(a.task_id), 14)}  ${pad(a.role, 16)}  ${padAnsi(colorEngineOrFamily(`${a.engine}:${a.requested_model}`, a.model_family), 28)}  ${padAnsi(colorSandbox(a.permission_mode), 15)}  ${padAnsi(colorStatus(a.status), 10)}  ${colorVerdict(a.verdict)}`,
      );
    }
    if (attempts.length === 0) {
      lines.push(`  ${style.dim("(no attempts recorded)")}`);
    }

    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  } finally {
    db.close();
  }
}

function cmdReconcile(flags: Record<string, string | boolean>): number {
  const db = new ArbDatabase();
  try {
    const worktree = flags.all
      ? undefined
      : resolveWorktree(typeof flags.C === "string" ? flags.C : process.cwd());
    const res = db.reconcile({
      worktree,
      abandonDead: Boolean(flags["abandon-dead"]),
    });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[arb] reconcile complete: recovered=${res.recovered.length} abandoned=${res.abandoned.length} still_unknown=${res.stillUnknown.length} still_running=${res.stillRunning.length}\n`,
      );
      if (res.stillUnknown.length > 0) {
        process.stdout.write(
          `[arb] unknown write attempt(s) remain locked: ${res.stillUnknown.join(", ")} (inspect git status, then pass --abandon-dead to unlock)\n`,
        );
      }
    }
    return res.stillUnknown.length > 0 ? 1 : 0;
  } finally {
    db.close();
  }
}

async function cmdGate(flags: Record<string, string | boolean>, passthrough: string[], outputDirs: string[], readDirs: string[], downstreamOutputs: string[]): Promise<number> {
  const taskId = typeof flags.task === "string" ? flags.task : "";
  if (!taskId) {
    throw new Error(
      "usage: arb gate --task <id> [-C <dir>] [--report-dir <dir>] [--expect-reports <N>] -- <cmd...>",
    );
  }
  const worktree = fs.realpathSync(typeof flags.C === "string" ? flags.C : process.cwd());
  const reportDir = typeof flags["report-dir"] === "string" ? flags["report-dir"] : undefined;
  const expectReports =
    typeof flags["expect-reports"] === "string" ? Number(flags["expect-reports"]) : undefined;

  const db = new ArbDatabase();
  try {
    const { gate, summaryLines } = await runHostGate({
      db,
      taskId,
      worktree,
      commandArgs: passthrough,
      reportDir,
      expectReports,
      outputDirs,
      readDirs,
      downstreamOutputs,
      timeoutSec: flags.timeout === undefined ? undefined : timeoutSeconds(flags.timeout),
      required: Boolean(flags.required),
    });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ gate, summaryLines }, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[arb] gate=${gate.gate_id} status=${gate.status} exit=${gate.exit_code} tree=${gate.tree_hash.slice(0, 12)} fresh_xml=${gate.fresh_reports} stale_xml=${gate.stale_reports} log=${gate.log_path}\n`,
      );
      if (gate.error_message) {
        process.stderr.write(`[arb] gate error: ${gate.error_message}\n`);
      }
      for (const ln of summaryLines) {
        process.stdout.write(`  ${ln}\n`);
      }
    }

    return gate.status === "passed" ? 0 : gate.exit_code === 124 ? 124 : 1;
  } finally {
    db.close();
  }
}

function cmdAccept(flags: Record<string, string | boolean>): number {
  const taskId = typeof flags.task === "string" ? flags.task : "";
  if (!taskId) {
    throw new Error("usage: arb accept --task <id> [-C <dir>] [--important]");
  }
  const worktree = resolveWorktree(typeof flags.C === "string" ? flags.C : process.cwd());
  const projectSlug = computeProjectSlug(worktree);

  const db = new ArbDatabase();
  try {
    const res = db.verifyAndAcceptTask({
      projectSlug,
      taskId,
      worktree,
      important: Boolean(flags.important),
    });

    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ status: "accepted", ...res }, null, 2)}\n`);
    } else {
      process.stdout.write(
        `${style.boldGreen("[arb] ACCEPTED")} task=${style.bold(taskId)} tree=${style.cyan(res.treeHash.slice(0, 12))} cold_review=${res.coldReviewId}${res.crossReviewId ? ` cross_review=${res.crossReviewId}` : ""} gate=${res.gateId} host_rulings=${res.hostRulings.length}\n`,
      );
    }
    return 0;
  } finally {
    db.close();
  }
}

function cmdReject(flags: Record<string, string | boolean>): number {
  const taskId = typeof flags.task === "string" ? flags.task : "";
  const subsystem = typeof flags.subsystem === "string" ? flags.subsystem : "";
  const kind = typeof flags.kind === "string" ? flags.kind : "";
  const note = typeof flags.note === "string" ? flags.note : "";
  if (!taskId || !subsystem || !kind || !note) {
    throw new Error(
      "usage: arb reject --task <id> [-C <dir>] --subsystem <name> --kind <kind> --note <summary>",
    );
  }
  const worktree = resolveWorktree(typeof flags.C === "string" ? flags.C : process.cwd());
  const projectSlug = computeProjectSlug(worktree);

  const db = new ArbDatabase();
  try {
    const res = db.recordRejection({
      projectSlug,
      taskId,
      worktree,
      subsystem,
      kind,
      note,
      decisionId: typeof flags["decision-id"] === "string" ? flags["decision-id"] : undefined,
    });

    if (res.stopRuleTriggered) {
      process.stderr.write(
        `STOP_RULE_TRIGGERED: hit #${res.hitCount} for (${subsystem}, ${kind}) on project ${projectSlug}. Stop point fixes; enumerate the full Contract Table, run Step 0 design_review at max effort, then clear with 'arb reset-stop --task ${taskId}'.\n`,
      );
      return 2;
    }

    process.stdout.write(
      `[arb] REJECTED task=${taskId} hit=#${res.hitCount} (${subsystem} / ${kind}): ${note}\n`,
    );
    return 0;
  } finally {
    db.close();
  }
}

function cmdResetStop(flags: Record<string, string | boolean>): number {
  const taskId = typeof flags.task === "string" ? flags.task : "";
  if (!taskId) {
    throw new Error("usage: arb reset-stop --task <id> [-C <dir>]");
  }
  const worktree = resolveWorktree(typeof flags.C === "string" ? flags.C : process.cwd());
  const projectSlug = computeProjectSlug(worktree);
  const db = new ArbDatabase();
  try {
    db.resetStopRule(projectSlug, taskId, typeof flags.brief === "string" ? flags.brief : undefined);
    process.stdout.write(`[arb] stop rule cleared for task=${taskId} (marked important=1)\n`);
    return 0;
  } finally {
    db.close();
  }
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
      if (argv[0] === "hook") { process.stdout.write("{}\n"); return 0; }
      throw new ArbGuardError("NESTED_WORKER", "dispatch and adjudication belong to the host");
    }
    if (argv[0] === "_worker") {
      const attemptId = argv[1];
      if (!attemptId) throw new Error("_worker requires attempt_id");
      return await executeWorkerInProcess(attemptId, ctx.skillDir);
    }
    if (argv[0] === "_witness") {
      const leader = Number(argv[1]);
      if (!Number.isSafeInteger(leader) || leader <= 1) throw new Error("invalid session leader");
      await witnessSession(leader);
      return 0;
    }
    if (argv[0] === "_gate-command") return await superviseGate(argv[1]!, argv.slice(2));

    const { positionals, flags, passthrough, outputDirs, readDirs, inputFiles, downstreamOutputs, evidencePaths } = parseFlags(argv);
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
    if (sub !== "run" && (flags.submit || flags.recover || evidencePaths.length)) throw new Error("--submit, --recover and --evidence apply to arb run");
    if (sub !== "gate" && downstreamOutputs.length) throw new Error("--downstream-output applies to arb gate");
    if (sub === "run" || sub === "review" || sub === "wait") {
      timeoutSeconds(flags.timeout);
      if (flags.detach && flags["kill-on-timeout"]) throw new Error("--kill-on-timeout requires a foreground wait");
    }

    switch (sub) {
      case "config":
        return cmdConfig(Boolean(flags.json));
      case "project": {
        if (rest.length) throw new Error("usage: arb project [-C <dir>] [--json]");
        const project = projectPaths(typeof flags.C === "string" ? flags.C : process.cwd());
        process.stdout.write((flags.json ? JSON.stringify(project) : project.briefsDir) + "\n");
        return 0;
      }
      case "quota":
        return cmdQuota(flags);
      case "hook":
        return await cmdHook(rest, ctx);
      case "handoff":
        return await cmdHandoff(rest, flags, passthrough);
      case "set":
        return cmdSet(rest, flags);
      case "host":
        return await cmdHost(rest, flags, passthrough);
      case "run":
        return await cmdRun(rest, flags, ctx, inputFiles, evidencePaths);
      case "review":
        return await cmdReview(rest, flags, ctx);
      case "cancel": {
        if (rest.length !== 1) throw new Error("usage: arb cancel <attempt-id>");
        const db = new ArbDatabase();
        try {
          const attempt = await db.cancel(rest[0]!);
          process.stdout.write(flags.json ? JSON.stringify(attempt) + "\n" : `[arb] ${attempt.attempt_id} ${attempt.status}\n`);
          return attempt.status === "cancelled" ? 0 : 1;
        } finally { db.close(); }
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
        return await cmdGate(flags, passthrough, outputDirs, readDirs, downstreamOutputs);
      case "accept":
        return cmdAccept(flags);
      case "reject":
        return cmdReject(flags);
      case "resolve-review": {
        if (rest.length !== 1 || typeof flags.note !== "string") throw new Error("usage: arb resolve-review <attempt-id> --note <ruling>");
        const db = new ArbDatabase();
        try {
          db.resolveReview(rest[0]!, flags.note, typeof flags.task === "string" ? flags.task : undefined,
            typeof flags.C === "string" ? computeProjectSlug(resolveWorktree(flags.C)) : undefined);
          return 0;
        } finally { db.close(); }
      }
      case "reset-stop":
        return cmdResetStop(flags);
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
