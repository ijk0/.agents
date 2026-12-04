import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { EngineRunContext } from "./types.ts";
import { resolveWorktree } from "../tree.ts";
import { gitPaths } from "../inputs.ts";

const routeKeys = [
  "model_provider",
  "model_providers",
  "service_tier",
  "model_catalog_json",
  "cli_auth_credentials_store",
  "openai_base_url",
  "chatgpt_base_url",
  "model_context_window",
  "model_auto_compact_token_limit",
  "disable_response_storage",
];

type RuntimeContext = Pick<
  EngineRunContext,
  "arbHome" | "attemptId" | "parentAttemptId" | "worktree" | "permissionMode" | "briefPath"
>;

export function codexRuntime(
  ctx: RuntimeContext,
  source = process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
) {
  const area = path.join(ctx.arbHome, "sessions", "codex");
  fs.mkdirSync(area, { recursive: true, mode: 0o700 });
  const parent = ctx.parentAttemptId && path.join(area, ctx.parentAttemptId + ".lineage");
  const lineage = parent && fs.existsSync(parent) ? fs.readFileSync(parent, "utf8") : ctx.attemptId;
  if (!/^att-[a-zA-Z0-9-]+$/.test(lineage)) throw new Error("invalid Codex session lineage");
  const home = path.join(area, lineage);
  const cwd = path.join(home, "workspace");
  const scratch = path.join(home, "attempts", ctx.attemptId);
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(area, ctx.attemptId + ".lineage"), lineage, { mode: 0o600 });
  const cfgPath = path.join(home, "config.toml");
  if (!fs.existsSync(cfgPath)) {
    const trusted = path.join(source, "config.toml");
    const config = (fs.existsSync(trusted) ? Bun.TOML.parse(fs.readFileSync(trusted, "utf8")) : {}) as Record<
      string,
      unknown
    >;
    const safe = Object.fromEntries(
      routeKeys.filter((key) => key in config).map((key) => [key, config[key]]),
    );
    const cfg = {
      ...safe,
      approval_policy: "never",
      features: { hooks: false, apps: false, skill_mcp_dependency_install: false },
      projects: { [cwd]: { trust_level: "untrusted" } },
    };
    // Bun 1.4 provides stringify; earlier @types/bun releases only declare parse.
    const toml = Bun.TOML as typeof Bun.TOML & { stringify(value: object): string };
    fs.writeFileSync(cfgPath, toml.stringify(cfg), { mode: 0o600 });
    for (const name of ["auth.json", "models_cache.json", "installation_id"]) {
      const file = path.join(source, name);
      if (fs.existsSync(file)) {
        if (name === "auth.json") fs.symlinkSync(fs.realpathSync(file), path.join(home, name));
        else fs.copyFileSync(file, path.join(home, name));
      }
    }
  }
  const repo = resolveWorktree(ctx.worktree);
  const permissions: Record<string, string> = {
    ":root": "read",
    [repo]: ctx.permissionMode === "workspace-write" ? "write" : "read",
    [fs.realpathSync(ctx.arbHome)]: "deny",
    [fs.realpathSync(cwd)]: "read",
    [fs.realpathSync(scratch)]: "write",
    [fs.realpathSync(ctx.briefPath)]: "read",
  };
  for (
    const deny of [
      source,
      ...[
        ".ssh",
        ".aws",
        ".gnupg",
        ".pi",
        ".claude",
        ".gemini",
        ".netrc",
        ".git-credentials",
        ".kube",
        ".docker/config.json",
        ".config/gh",
        ".config/gcloud",
      ].map((name) => path.join(os.homedir(), name)),
    ]
  ) {
    permissions[fs.existsSync(deny) ? fs.realpathSync(deny) : deny] = "deny";
  }
  const git = spawnSync("git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  });
  if (git.status === 0) permissions[fs.realpathSync(git.stdout.trimEnd())] = "read";
  permissions[path.join(repo, ".git")] = "read";
  function protectSubmodules(root: string) {
    for (const entry of gitPaths(root, ["ls-files", "--stage", "-z"])) {
      if (!entry.startsWith("160000 ")) continue;
      const child = path.join(root, entry.slice(entry.indexOf("\t") + 1));
      permissions[path.join(child, ".git")] = "read";
      if (fs.existsSync(path.join(child, ".git")) && fs.realpathSync(child) === child) {
        protectSubmodules(child);
      }
    }
  }
  if (git.status === 0) protectSubmodules(repo);
  for (const name of [".codex", ".claude", ".gemini", ".pi", ".agents", ".mcp.json"]) {
    permissions[path.join(repo, name)] = "deny";
    permissions[path.join(repo, "**", name)] = "deny";
  }
  const rules = Object.entries(permissions).map(([key, value]) =>
    JSON.stringify(key) + "=" + JSON.stringify(value)
  ).join(",");
  const args = [
    "--skip-git-repo-check",
    "-c",
    'default_permissions="arb-worker"',
    "-c",
    "permissions.arb-worker.filesystem={" + rules + "}",
    "-c",
    "permissions.arb-worker.network.enabled=false",
  ];
  const frozen = Bun.TOML.parse(fs.readFileSync(cfgPath, "utf8")) as {
    model_provider?: string;
    openai_base_url?: string;
    model_providers?: Record<string, { base_url?: string }>;
  };
  const provider = frozen.model_provider ?? "openai";
  const endpoint = frozen.model_providers?.[provider]?.base_url ?? frozen.openai_base_url ??
    process.env.OPENAI_BASE_URL;
  return {
    home,
    cwd,
    scratch,
    args,
    source,
    provider,
    endpoint,
    legacyParent: !!ctx.parentAttemptId && (!parent || !fs.existsSync(parent)),
  };
}
