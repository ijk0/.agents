import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type EngineName = "codex" | "claude" | "agy" | "pi";
export type HostCliName = "agy" | "codex" | "claude" | "pi";
export type PermissionMode = "read-only" | "workspace-write";
export type ModelFamily = "claude" | "gpt" | "gemini" | "deepseek" | "other";

export interface HostPreset {
  cli: HostCliName;
  model: string;
  effort: string;
}

export interface RoleRoute {
  engine: EngineName;
  model: string;
  effort: string;
  sandbox: PermissionMode;
}

export interface ArbConfig {
  default_host: string;
  hosts: Record<string, HostPreset>;
  roles: Record<string, RoleRoute>;
}

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

// Empirically verified on antigravity-cli 1.4.1 (`agy models` + live -p probes):
// Opus 5.5, Sonnet 5.5, Carbon, Argon, Flash 3.8 support ONLY low|medium|high.
// Neon and Hydrogen support low|medium|high|xhigh.
export const AGY_MODEL_EFFORTS: Record<string, readonly string[]> = {
  "claude-opus-5-5": ["low", "medium", "high"],
  "claude-sonnet-5-5": ["low", "medium", "high"],
  "gemini-4-carbon": ["low", "medium", "high"],
  "gemini-4-argon": ["low", "medium", "high"],
  "gemini-3.8-flash": ["low", "medium", "high"],
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gpt-oss-120b": ["medium"],
};

export const CODEX_ALLOWED_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const CLAUDE_ALLOWED_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const PI_ALLOWED_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const ROUTE_PRESETS: Record<string, string> = {
  // OpenAI Codex CLI (`sol` + `astra` full tier coverage across all roles)
  "codex-sol-max": "codex:gpt-6.2-sol@max",
  "codex-sol-xhigh": "codex:gpt-6.2-sol@xhigh",
  "codex-sol-high": "codex:gpt-6.2-sol@high",
  "codex-astra-max": "codex:gpt-6.2-astra@max",
  "codex-astra-xhigh": "codex:gpt-6.2-astra@xhigh",
  "codex-astra-high": "codex:gpt-6.2-astra@high",
  // Official Claude Code CLI (true `max` effort)
  "claude-sonnet-max": "claude:claude-sonnet-5-5@max",
  "claude-opus-max": "claude:claude-opus-5-5@max",
  // Antigravity CLI (`agy`: Gemini 4 primary; ONLY `agy-sonnet-high` kept as Claude backup)
  "agy-carbon-high": "agy:gemini-4-carbon-high",
  "agy-neon-xhigh": "agy:gemini-4-neon-xhigh",
  "agy-hydrogen-xhigh": "agy:gemini-4-hydrogen-xhigh",
  "agy-sonnet-high": "agy:claude-sonnet-5-5-high",
  // Pi CLI (backup & third-party relays; DeepSeek kept strictly as backup)
  "pi-sol-max": "pi:openai/gpt-6.2-sol@max",
  "pi-astra-max": "pi:openai/gpt-6.2-astra@max",
  "pi-astra-xhigh": "pi:openai/gpt-6.2-astra@xhigh",
  "pi-sonnet-max": "pi:anthropic/claude-sonnet-5-5@max",
  "pi-opus-max": "pi:anthropic/claude-opus-5-5@max",
  "pi-deepseek-flash": "pi:deepseek/deepseek-flash@high",
};

export const KNOWN_ROLES = [
  "implement",
  "implement_fast",
  "debug",
  "debug_fix",
  "explore",
  "audit",
  "design_review",
  "cold_review",
  "cross_review",
  "cross_review_alt",
] as const;

export type KnownRole = (typeof KNOWN_ROLES)[number];

// Every sub-function has a canonical Codex (`gpt-6.2-sol` / `gpt-6.2-astra`) route
// reachable via `--codex` or `arb set role <role> codex`.
export const ROLE_CODEX_ROUTES: Record<KnownRole, string> = {
  implement: "codex-sol-max",
  implement_fast: "codex-sol-high",
  debug: "codex-astra-max",
  debug_fix: "codex-sol-max",
  explore: "codex-astra-xhigh",
  audit: "codex-astra-max",
  design_review: "codex-astra-max",
  cold_review: "codex-astra-xhigh",
  cross_review: "codex-astra-max",
  cross_review_alt: "codex-astra-max",
};

export const ROLE_BACKUPS: Record<KnownRole, readonly string[]> = {
  implement: ["agy-neon-xhigh", "claude-sonnet-max", "pi-sol-max", "pi-deepseek-flash"],
  implement_fast: ["codex-sol-high", "agy-hydrogen-xhigh", "pi-deepseek-flash"],
  debug: ["codex-astra-max", "codex-sol-max", "agy-sonnet-high", "pi-sonnet-max", "pi-deepseek-flash"],
  debug_fix: ["codex-sol-max", "agy-sonnet-high", "pi-sonnet-max", "pi-deepseek-flash"],
  explore: ["agy-neon-xhigh", "pi-astra-xhigh", "pi-deepseek-flash"],
  audit: ["codex-astra-max", "claude-opus-max", "pi-deepseek-flash"],
  design_review: ["agy-carbon-high", "claude-sonnet-max", "agy-sonnet-high"],
  cold_review: ["codex-sol-max", "agy-carbon-high", "pi-deepseek-flash"],
  cross_review: ["agy-carbon-high", "agy-sonnet-high", "pi-sonnet-max", "codex-astra-max", "pi-deepseek-flash"],
  cross_review_alt: ["codex-astra-max", "agy-sonnet-high", "pi-deepseek-flash"],
};

export function getArbHome(): string {
  return path.resolve(process.env.ARB_HOME || path.join(os.homedir(), ".arb"));
}

export function getArbPaths(arbHome = getArbHome()) {
  return {
    arbHome,
    configPath: path.join(arbHome, "config.toml"),
    dbPath: path.join(arbHome, "state.db"),
    briefsRoot: path.join(arbHome, "briefs"),
    logsDir: path.join(arbHome, "logs"),
    piSessionsDir: path.join(arbHome, "sessions", "pi"),
  };
}

export function ensureArbDirs(arbHome = getArbHome()) {
  const p = getArbPaths(arbHome);
  fs.mkdirSync(p.arbHome, { recursive: true });
  fs.mkdirSync(p.briefsRoot, { recursive: true });
  fs.mkdirSync(p.logsDir, { recursive: true });
  fs.mkdirSync(p.piSessionsDir, { recursive: true });
  return p;
}

export function classifyModelFamily(model: string): ModelFamily {
  const lower = model.toLowerCase().trim();
  const bare = lower.includes("/") ? lower.split("/").slice(1).join("/") : lower;
  if (
    bare.startsWith("claude-") ||
    bare.includes("claude") ||
    ["sonnet", "opus", "fable", "haiku"].includes(bare) ||
    lower.startsWith("anthropic/")
  ) {
    return "claude";
  }
  if (
    bare.startsWith("gpt-") ||
    bare.includes("gpt-") ||
    /^o[134](-|$)/.test(bare) ||
    lower.startsWith("openai/") ||
    bare.includes("codex")
  ) {
    return "gpt";
  }
  if (bare.startsWith("gemini-") || bare.includes("gemini") || lower.startsWith("google/")) {
    return "gemini";
  }
  if (bare.startsWith("deepseek") || bare.includes("deepseek") || lower.startsWith("deepseek/")) {
    return "deepseek";
  }
  return "other";
}

export function parseAgyModelAndEffort(
  modelInput: string,
  explicitEffort?: string,
): { baseModel: string; effort: string; slug: string } {
  const trimmed = modelInput.trim();
  if (!trimmed) {
    throw new ConfigValidationError("agy model cannot be empty");
  }

  if (Object.prototype.hasOwnProperty.call(AGY_MODEL_EFFORTS, trimmed)) {
    const allowed = AGY_MODEL_EFFORTS[trimmed]!;
    const eff = (explicitEffort || allowed[allowed.length - 1]!).trim();
    if (!allowed.includes(eff)) {
      throw new ConfigValidationError(
        `agy model "${trimmed}" does not support effort "${eff}" (allowed: ${allowed.join("|")})`,
      );
    }
    return { baseModel: trimmed, effort: eff, slug: `${trimmed}-${eff}` };
  }

  for (const [base, allowed] of Object.entries(AGY_MODEL_EFFORTS)) {
    if (trimmed.startsWith(`${base}-`)) {
      const suffix = trimmed.slice(base.length + 1);
      if (!allowed.includes(suffix)) {
        throw new ConfigValidationError(
          `agy model slug "${trimmed}" has unsupported effort suffix "${suffix}" for ${base} (allowed: ${allowed.join("|")})`,
        );
      }
      if (explicitEffort && explicitEffort !== suffix) {
        throw new ConfigValidationError(
          `agy model slug "${trimmed}" conflicts with explicit effort "${explicitEffort}"`,
        );
      }
      return { baseModel: base, effort: suffix, slug: trimmed };
    }
  }

  throw new ConfigValidationError(
    `unknown agy model "${trimmed}" (known bases: ${Object.keys(AGY_MODEL_EFFORTS).join(", ")})`,
  );
}

export function validateRoleRoute(roleName: string, route: RoleRoute): RoleRoute {
  if (!["codex", "claude", "agy", "pi"].includes(route.engine)) {
    throw new ConfigValidationError(`role "${roleName}": unsupported engine "${route.engine}"`);
  }
  if (!["read-only", "workspace-write"].includes(route.sandbox)) {
    throw new ConfigValidationError(`role "${roleName}": invalid sandbox "${route.sandbox}"`);
  }
  if (
    [
      "design_review",
      "cold_review",
      "cross_review",
      "cross_review_alt",
      "explore",
      "audit",
      "debug",
    ].includes(roleName) &&
    route.sandbox !== "read-only"
  ) {
    throw new ConfigValidationError(`role "${roleName}" must keep sandbox = "read-only"`);
  }

  if (route.engine === "agy") {
    const resolved = parseAgyModelAndEffort(route.model, route.effort);
    return {
      engine: "agy",
      model: resolved.baseModel,
      effort: resolved.effort,
      sandbox: route.sandbox,
    };
  }

  if (route.engine === "claude") {
    if (!route.model.trim()) {
      throw new ConfigValidationError(`role "${roleName}": claude model cannot be empty`);
    }
    if (!(CLAUDE_ALLOWED_EFFORTS as readonly string[]).includes(route.effort)) {
      throw new ConfigValidationError(
        `role "${roleName}": invalid claude effort "${route.effort}" (allowed: ${CLAUDE_ALLOWED_EFFORTS.join("|")})`,
      );
    }
    return { ...route, model: route.model.trim() };
  }

  if (route.engine === "codex") {
    if (route.effort === "ultra") {
      throw new ConfigValidationError(
        `role "${roleName}": effort "ultra" is forbidden in arb (spawns nested internal subagents)`,
      );
    }
    if (!(CODEX_ALLOWED_EFFORTS as readonly string[]).includes(route.effort)) {
      throw new ConfigValidationError(
        `role "${roleName}": invalid codex effort "${route.effort}" (allowed: ${CODEX_ALLOWED_EFFORTS.join("|")})`,
      );
    }
    if (!route.model.trim()) {
      throw new ConfigValidationError(`role "${roleName}": codex model cannot be empty`);
    }
    return { ...route, model: route.model.trim() };
  }

  // pi engine (supports deepseek/*, openai/*, anthropic/*, or any custom relay provider/*)
  if (!route.model.includes("/")) {
    throw new ConfigValidationError(
      `role "${roleName}": pi model "${route.model}" must include provider prefix (e.g. "deepseek/deepseek-flash", "openai/gpt-6.2-sol", "anthropic/claude-sonnet-5-5")`,
    );
  }
  if (!(PI_ALLOWED_EFFORTS as readonly string[]).includes(route.effort)) {
    throw new ConfigValidationError(
      `role "${roleName}": invalid pi thinking effort "${route.effort}" (allowed: ${PI_ALLOWED_EFFORTS.join("|")})`,
    );
  }
  return { ...route, model: route.model.trim() };
}

export function validateHostPreset(name: string, preset: HostPreset): HostPreset {
  if (preset.cli === "agy") {
    const resolved = parseAgyModelAndEffort(preset.model, preset.effort);
    return { cli: "agy", model: resolved.baseModel, effort: resolved.effort };
  }
  if (preset.cli === "codex") {
    if (!(CODEX_ALLOWED_EFFORTS as readonly string[]).includes(preset.effort)) {
      throw new ConfigValidationError(
        `host "${name}": invalid codex effort "${preset.effort}" (allowed: ${CODEX_ALLOWED_EFFORTS.join("|")})`,
      );
    }
    return { cli: "codex", model: preset.model.trim(), effort: preset.effort };
  }
  if (preset.cli === "claude") {
    if (!(CLAUDE_ALLOWED_EFFORTS as readonly string[]).includes(preset.effort)) {
      throw new ConfigValidationError(
        `host "${name}": invalid claude effort "${preset.effort}" (allowed: ${CLAUDE_ALLOWED_EFFORTS.join("|")})`,
      );
    }
    return { cli: "claude", model: preset.model.trim(), effort: preset.effort };
  }
  if (preset.cli === "pi") {
    if (!preset.model.includes("/")) {
      throw new ConfigValidationError(
        `host "${name}": pi model "${preset.model}" must include provider prefix (e.g. "openai/gpt-6.2-astra")`,
      );
    }
    if (!(PI_ALLOWED_EFFORTS as readonly string[]).includes(preset.effort)) {
      throw new ConfigValidationError(
        `host "${name}": invalid pi effort "${preset.effort}" (allowed: ${PI_ALLOWED_EFFORTS.join("|")})`,
      );
    }
    return { cli: "pi", model: preset.model.trim(), effort: preset.effort };
  }
  throw new ConfigValidationError(`host "${name}": unsupported cli "${String((preset as HostPreset).cli)}"`);
}

export function defaultConfig(): ArbConfig {
  return {
    default_host: "agy-carbon",
    hosts: {
      "agy-carbon": { cli: "agy", model: "gemini-4-carbon", effort: "high" },
      "agy-neon": { cli: "agy", model: "gemini-4-neon", effort: "xhigh" },
      "codex-astra": { cli: "codex", model: "gpt-6.2-astra", effort: "high" },
      "codex-sol": { cli: "codex", model: "gpt-6.2-sol", effort: "high" },
      "claude-opus": { cli: "claude", model: "claude-opus-5-5", effort: "high" },
      "pi-astra": { cli: "pi", model: "openai/gpt-6.2-astra", effort: "high" },
      "pi-opus": { cli: "pi", model: "anthropic/claude-opus-5-5", effort: "high" },
    },
    roles: {
      implement: { engine: "codex", model: "gpt-6.2-sol", effort: "max", sandbox: "workspace-write" },
      implement_fast: {
        engine: "agy",
        model: "gemini-4-neon",
        effort: "xhigh",
        sandbox: "workspace-write",
      },
      debug: { engine: "claude", model: "claude-sonnet-5-5", effort: "max", sandbox: "read-only" },
      debug_fix: {
        engine: "claude",
        model: "claude-sonnet-5-5",
        effort: "max",
        sandbox: "workspace-write",
      },
      explore: { engine: "codex", model: "gpt-6.2-astra", effort: "xhigh", sandbox: "read-only" },
      audit: { engine: "agy", model: "gemini-4-carbon", effort: "high", sandbox: "read-only" },
      design_review: { engine: "codex", model: "gpt-6.2-astra", effort: "max", sandbox: "read-only" },
      cold_review: { engine: "codex", model: "gpt-6.2-astra", effort: "xhigh", sandbox: "read-only" },
      cross_review: {
        engine: "claude",
        model: "claude-sonnet-5-5",
        effort: "max",
        sandbox: "read-only",
      },
      cross_review_alt: {
        engine: "agy",
        model: "gemini-4-carbon",
        effort: "high",
        sandbox: "read-only",
      },
    },
  };
}

export function serializeConfigToml(cfg: ArbConfig): string {
  const lines: string[] = [
    "# arb control-plane configuration (~/.arb/config.toml)",
    `default_host = ${JSON.stringify(cfg.default_host)}`,
    "",
  ];
  for (const [name, host] of Object.entries(cfg.hosts)) {
    lines.push(`[hosts.${JSON.stringify(name)}]`);
    lines.push(`cli = ${JSON.stringify(host.cli)}`);
    lines.push(`model = ${JSON.stringify(host.model)}`);
    lines.push(`effort = ${JSON.stringify(host.effort)}`);
    lines.push("");
  }
  for (const [role, route] of Object.entries(cfg.roles)) {
    lines.push(`[roles.${JSON.stringify(role)}]`);
    lines.push(`engine = ${JSON.stringify(route.engine)}`);
    lines.push(`model = ${JSON.stringify(route.model)}`);
    lines.push(`effort = ${JSON.stringify(route.effort)}`);
    lines.push(`sandbox = ${JSON.stringify(route.sandbox)}`);
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function loadConfig(arbHome = getArbHome()): ArbConfig {
  const { configPath } = ensureArbDirs(arbHome);
  const base = defaultConfig();
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, serializeConfigToml(base), "utf8");
    return base;
  }

  const rawText = fs.readFileSync(configPath, "utf8");
  const parsed = Bun.TOML.parse(rawText) as Partial<ArbConfig>;

  const mergedHosts: Record<string, HostPreset> = { ...base.hosts };
  if (parsed.hosts && typeof parsed.hosts === "object") {
    for (const [k, v] of Object.entries(parsed.hosts)) {
      if (v && typeof v === "object") {
        mergedHosts[k] = validateHostPreset(k, v as HostPreset);
      }
    }
  }

  const mergedRoles: Record<string, RoleRoute> = { ...base.roles };
  if (parsed.roles && typeof parsed.roles === "object") {
    for (const [k, v] of Object.entries(parsed.roles)) {
      if (v && typeof v === "object") {
        mergedRoles[k] = validateRoleRoute(k, v as RoleRoute);
      }
    }
  }

  const defaultHost = parsed.default_host || base.default_host;
  if (!mergedHosts[defaultHost]) {
    throw new ConfigValidationError(`default_host "${defaultHost}" does not exist in [hosts]`);
  }

  return {
    default_host: defaultHost,
    hosts: mergedHosts,
    roles: mergedRoles,
  };
}

export function saveConfig(cfg: ArbConfig, arbHome = getArbHome()): string {
  const { configPath } = ensureArbDirs(arbHome);
  for (const [k, v] of Object.entries(cfg.hosts)) {
    cfg.hosts[k] = validateHostPreset(k, v);
  }
  for (const [k, v] of Object.entries(cfg.roles)) {
    cfg.roles[k] = validateRoleRoute(k, v);
  }
  if (!cfg.hosts[cfg.default_host]) {
    throw new ConfigValidationError(`default_host "${cfg.default_host}" does not exist in [hosts]`);
  }
  fs.writeFileSync(configPath, serializeConfigToml(cfg), "utf8");
  return configPath;
}

export function parseRouteShorthand(
  spec: string,
  existingSandbox: PermissionMode,
  roleName?: string,
): RoleRoute {
  const trimmedSpec = spec.trim();
  const codexPresetKey =
    trimmedSpec === "codex" && roleName && roleName in ROLE_CODEX_ROUTES
      ? ROLE_CODEX_ROUTES[roleName as KnownRole]
      : undefined;
  const presetTarget = codexPresetKey ? ROUTE_PRESETS[codexPresetKey] : ROUTE_PRESETS[trimmedSpec];
  const expanded = presetTarget ?? trimmedSpec;

  const colonIdx = expanded.indexOf(":");
  if (colonIdx <= 0) {
    throw new ConfigValidationError(
      `invalid route spec "${spec}" -- expected <engine>:<model>[@<effort>] or preset (${Object.keys(ROUTE_PRESETS).join(", ")})`,
    );
  }
  const engine = expanded.slice(0, colonIdx).trim() as EngineName;
  const rest = expanded.slice(colonIdx + 1).trim();
  const atIdx = rest.lastIndexOf("@");
  const modelPart = atIdx > 0 ? rest.slice(0, atIdx).trim() : rest;
  const effortPart = atIdx > 0 ? rest.slice(atIdx + 1).trim() : undefined;

  if (engine === "agy") {
    const resolved = parseAgyModelAndEffort(modelPart, effortPart);
    return {
      engine: "agy",
      model: resolved.baseModel,
      effort: resolved.effort,
      sandbox: existingSandbox,
    };
  }

  const defaultEffort = engine === "codex" ? "xhigh" : engine === "claude" ? "max" : "high";
  return {
    engine,
    model: modelPart,
    effort: effortPart || defaultEffort,
    sandbox: existingSandbox,
  };
}

export function syncAgySettingsModel(
  agySlug: string,
  settingsPath = path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json"),
): boolean {
  const dir = path.dirname(settingsPath);
  if (!fs.existsSync(dir)) return false;
  let current: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    const raw = fs.readFileSync(settingsPath, "utf8").trim();
    if (raw) current = JSON.parse(raw) as Record<string, unknown>;
  }
  current.model = agySlug;
  fs.writeFileSync(settingsPath, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  return true;
}
