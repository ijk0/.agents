import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { EngineRunContext } from "./types.ts";
import { containsPath, resolveWorktree } from "../tree.ts";
import { gitPaths, projectConfigNames } from "../inputs.ts";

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
    for (const name of ["auth.json", "installation_id"]) {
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
  const privateRoots = Object.keys(permissions).filter(dir => permissions[dir] === "deny");
  const indexedRepos = new Set([repo]);
  function protectRepository(directory: string) {
    const dirs = spawnSync("git", ["-C", directory, "rev-parse", "--path-format=absolute",
      "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], {encoding:"utf8"});
    if (dirs.status !== 0) return;
    const [root, ...metadata] = dirs.stdout.trimEnd().split("\n");
    if (root !== directory) return;
    for (const dir of metadata) {
      const real = fs.realpathSync(dir);
      if (real !== repo && containsPath(repo, real) && !privateRoots.some(root => containsPath(root, real))) {
        permissions[real] = "read";
      }
    }
    // Also reserve markers of indexed submodules awaiting initialization.
    let entries: string[];
    try {
      entries = gitPaths(directory, ["ls-files", "--stage", "-z"]);
    } catch (err) {
      if (indexedRepos.has(directory)) throw err;
      // Its existing Git metadata is already read-only. An optional fixture's
      // incomplete index cannot supply any additional submodule reservations.
      return;
    }
    for (const tracked of entries) {
      if (tracked.startsWith("160000 ")) {
        const child = path.join(directory, tracked.slice(tracked.indexOf("\t") + 1));
        permissions[path.join(child, ".git")] = "read";
        if (indexedRepos.has(directory)) indexedRepos.add(child);
      }
    }
  }
  // Native read rules require literal roots. Include ignored and untracked
  // repositories, which do not appear as gitlinks in the parent index.
  function protectGitMetadata(directory: string) {
    const children: string[] = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.name.toLowerCase() === ".git") {
        if (entry.isSymbolicLink()) {
          permissions[file] = "deny";
          continue;
        }
        permissions[file] = "read";
        protectRepository(directory);
      } else if (entry.isDirectory() && permissions[file] !== "deny" && !projectConfigNames.includes(entry.name.toLowerCase())) {
        children.push(file);
      }
    }
    // Classify the parent's gitlinks before visiting any child, in either readdir order.
    for (const child of children) protectGitMetadata(child);
  }
  if (ctx.permissionMode === "workspace-write") protectGitMetadata(repo);
  for (const name of projectConfigNames) {
    permissions[path.join(repo, name)] = "deny";
    permissions[path.join(repo, "**", name)] = "deny";
    permissions[path.join(repo, "**", name, "**")] = "deny";
  }
  const rules = Object.entries(permissions).map(([key, value]) =>
    JSON.stringify(key) + "=" + JSON.stringify(value)
  ).join(",");
  const args = [
    "--skip-git-repo-check",
    "-c",
    "features.plugins=false",
    "-c",
    'default_permissions="arb-worker"',
    "-c",
    "permissions.arb-worker.filesystem={" + rules + "}",
    "-c",
    "permissions.arb-worker.network.enabled=false",
  ];
  const frozen = Bun.TOML.parse(fs.readFileSync(cfgPath, "utf8")) as {
    model_catalog_json?: string;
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
    configuredCatalog: frozen.model_catalog_json,
    source,
    provider,
    endpoint,
    legacyParent: !!ctx.parentAttemptId && (!parent || !fs.existsSync(parent)),
  };
}
