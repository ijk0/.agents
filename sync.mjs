#!/usr/bin/env node
// sync.mjs - symlink skills/* and agents/* into ~/.agents/skills/ (and ~/.claude/skills/),
// symlink package bin/* executables into ~/.local/bin/, symlink rules/AGENTS.md into each
// installed LLM CLI's global rules path (backing up any pre-existing unmanaged file), and
// register Antigravity skills + arb-quota-guard lifecycle hooks in ~/.gemini/config/.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function pathOccupied(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

function isManagedTarget(resolvedTarget, repoRoot) {
  return resolvedTarget === repoRoot || resolvedTarget.startsWith(`${repoRoot}${path.sep}`);
}

function collectPackages(repoRoot, section) {
  const dir = path.join(repoRoot, section);
  if (!fs.existsSync(dir)) return [];
  const items = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const pkgDir = path.join(dir, name);
    if (fs.statSync(pkgDir).isDirectory() && fs.existsSync(path.join(pkgDir, 'SKILL.md'))) {
      items.push({ section, name, pkgDir });
    }
  }
  return items;
}

function collectBinaries(packages) {
  const bins = [];
  const seen = new Map();
  for (const pkg of packages) {
    const binDir = path.join(pkg.pkgDir, 'bin');
    if (!fs.existsSync(binDir) || !fs.statSync(binDir).isDirectory()) continue;
    for (const name of fs.readdirSync(binDir).sort()) {
      if (name.startsWith('.')) continue;
      const binPath = path.join(binDir, name);
      if (!fs.statSync(binPath).isFile()) continue;
      if (seen.has(name)) {
        throw new Error(`duplicate binary "${name}" across ${seen.get(name)} and ${pkg.section}/${pkg.name}`);
      }
      seen.set(name, `${pkg.section}/${pkg.name}`);
      bins.push({ name, binPath, pkg });
    }
  }
  return bins;
}

function ensureSymlink(src, dest, repoRoot, linkType) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!pathOccupied(dest)) {
    fs.symlinkSync(src, dest, linkType);
    return 'linked';
  }

  const st = fs.lstatSync(dest);
  if (!st.isSymbolicLink()) {
    throw new Error(`refusing to overwrite existing non-symlink ${dest}`);
  }

  const current = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
  if (current === src) return 'unchanged';
  if (!isManagedTarget(current, repoRoot)) {
    throw new Error(`refusing to overwrite unmanaged symlink ${dest} -> ${current}`);
  }

  fs.unlinkSync(dest);
  fs.symlinkSync(src, dest, linkType);
  return 'linked';
}

function resolveBackupPath(dest, backupSuffix) {
  const primary = `${dest}.bak`;
  if (!pathOccupied(primary)) return primary;
  return `${dest}.bak.${backupSuffix}`;
}

function ensureFileSymlinkWithBackup(src, dest, repoRoot, backupSuffix) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!pathOccupied(dest)) {
    fs.symlinkSync(src, dest, 'file');
    return { status: 'linked', backupPath: null };
  }

  const st = fs.lstatSync(dest);
  if (st.isSymbolicLink()) {
    const current = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
    if (current === src) return { status: 'unchanged', backupPath: null };
    if (isManagedTarget(current, repoRoot)) {
      fs.unlinkSync(dest);
      fs.symlinkSync(src, dest, 'file');
      return { status: 'linked', backupPath: null };
    }
  }

  const backupPath = resolveBackupPath(dest, backupSuffix);
  fs.renameSync(dest, backupPath);
  fs.symlinkSync(src, dest, 'file');
  return { status: 'linked', backupPath };
}

function pruneStaleLinks(dir, repoRoot, activeNames) {
  if (!fs.existsSync(dir)) return [];
  const removed = [];
  for (const name of fs.readdirSync(dir)) {
    const dest = path.join(dir, name);
    const st = fs.lstatSync(dest);
    if (!st.isSymbolicLink()) continue;
    const resolved = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
    if (isManagedTarget(resolved, repoRoot) && !activeNames.has(name)) {
      fs.unlinkSync(dest);
      removed.push(name);
    }
  }
  return removed;
}

function syncGlobalRules(repoRoot, home, backupSuffix, log) {
  const globalRulesSrc = path.join(repoRoot, 'rules', 'AGENTS.md');
  if (!fs.existsSync(globalRulesSrc) || !fs.statSync(globalRulesSrc).isFile()) {
    return [];
  }

  const targets = [
    { rootDir: path.join(home, '.gemini'), dest: path.join(home, '.gemini', 'config', 'AGENTS.md') },
    { rootDir: path.join(home, '.codex'), dest: path.join(home, '.codex', 'AGENTS.md') },
    { rootDir: path.join(home, '.claude'), dest: path.join(home, '.claude', 'CLAUDE.md') },
    { rootDir: path.join(home, '.pi'), dest: path.join(home, '.pi', 'agent', 'AGENTS.md') },
  ];

  const results = [];
  for (const target of targets) {
    if (!fs.existsSync(target.rootDir)) continue;
    const { status, backupPath } = ensureFileSymlinkWithBackup(
      globalRulesSrc,
      target.dest,
      repoRoot,
      backupSuffix,
    );
    if (backupPath) {
      log(`backed_up ${target.dest} -> ${backupPath}`);
    }
    log(`${status.padEnd(9)} ${target.dest} -> ${globalRulesSrc}`);
    results.push({ dest: target.dest, status, backupPath });
  }
  return results;
}

function ensureAntigravitySkillsJson(geminiHome, geminiConfigDir, geminiSkillsJson, targetSkillsDir) {
  if (!fs.existsSync(geminiHome)) return null;
  fs.mkdirSync(geminiConfigDir, { recursive: true });
  let cfg = { entries: [] };
  if (fs.existsSync(geminiSkillsJson)) {
    const raw = fs.readFileSync(geminiSkillsJson, 'utf8').trim();
    if (raw) cfg = JSON.parse(raw);
  }
  if (!Array.isArray(cfg.entries)) cfg.entries = [];

  // Antigravity CLI (customization.go) requires an absolute path in skills.json
  // and rejects literal "~/.agents/skills". Migrate any tilde entry in place.
  const legacyTilde = '~/.agents/skills';
  let changed = false;
  const normalized = [];
  let hasAbsolute = false;

  for (const entry of cfg.entries) {
    if (entry && entry.path === legacyTilde) {
      changed = true;
      if (!hasAbsolute) {
        normalized.push({ ...entry, path: targetSkillsDir });
        hasAbsolute = true;
      }
      continue;
    }
    if (entry && entry.path === targetSkillsDir) {
      if (hasAbsolute) {
        changed = true;
        continue;
      }
      hasAbsolute = true;
    }
    normalized.push(entry);
  }

  if (!hasAbsolute) {
    normalized.push({ path: targetSkillsDir });
    changed = true;
  }

  if (changed) {
    cfg.entries = normalized;
    fs.writeFileSync(geminiSkillsJson, `${JSON.stringify(cfg, null, 2)}\n`);
    return 'updated';
  }
  return 'unchanged';
}

function ensureAntigravityHooksJson(geminiHome, geminiConfigDir, geminiHooksJson, targetBinDir) {
  if (!fs.existsSync(geminiHome)) return null;
  const arbDestBin = path.join(targetBinDir, 'arb');
  if (!fs.existsSync(arbDestBin)) return null;

  fs.mkdirSync(geminiConfigDir, { recursive: true });
  let cfg = {};
  if (fs.existsSync(geminiHooksJson)) {
    const raw = fs.readFileSync(geminiHooksJson, 'utf8').trim();
    if (raw) cfg = JSON.parse(raw);
  }

  const desired = {
    enabled: true,
    PreInvocation: [
      {
        type: 'command',
        command: `${arbDestBin} hook pre-invocation`,
        timeout: 15,
      },
    ],
    Stop: [
      {
        type: 'command',
        command: `${arbDestBin} hook stop`,
        timeout: 19200,
      },
    ],
  };

  const prevSerialized = JSON.stringify(cfg['arb-quota-guard'] ?? null);
  const nextSerialized = JSON.stringify(desired);
  if (prevSerialized === nextSerialized) return 'unchanged';

  cfg['arb-quota-guard'] = desired;
  fs.writeFileSync(geminiHooksJson, `${JSON.stringify(cfg, null, 2)}\n`);
  return 'updated';
}

export function syncRepository(options = {}) {
  const resolvedRepoRoot = options.repoRoot
    ? fs.realpathSync(options.repoRoot)
    : path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
  const resolvedHome = options.home ? path.resolve(options.home) : os.homedir();
  const backupSuffix = options.backupSuffix ?? String(Date.now());
  const log = options.log ?? console.log;

  const targetSkillsDir = path.join(resolvedHome, '.agents', 'skills');
  const claudeSkillsDir = path.join(resolvedHome, '.claude', 'skills');
  const targetBinDir = path.join(resolvedHome, '.local', 'bin');
  const geminiHome = path.join(resolvedHome, '.gemini');
  const geminiConfigDir = path.join(geminiHome, 'config');
  const geminiSkillsJson = path.join(geminiConfigDir, 'skills.json');
  const geminiHooksJson = path.join(geminiConfigDir, 'hooks.json');

  const packages = [
    ...collectPackages(resolvedRepoRoot, 'skills'),
    ...collectPackages(resolvedRepoRoot, 'agents'),
  ];
  const seen = new Map();
  for (const pkg of packages) {
    if (seen.has(pkg.name)) {
      throw new Error(`duplicate package name "${pkg.name}" across ${seen.get(pkg.name)} and ${pkg.section}`);
    }
    seen.set(pkg.name, pkg.section);
  }

  const activePackageNames = new Set(packages.map((p) => p.name));
  fs.mkdirSync(targetSkillsDir, { recursive: true });
  for (const pkg of packages) {
    const dest = path.join(targetSkillsDir, pkg.name);
    const status = ensureSymlink(pkg.pkgDir, dest, resolvedRepoRoot, 'dir');
    log(`${status.padEnd(9)} ${dest} -> ${pkg.pkgDir}`);
  }
  for (const stale of pruneStaleLinks(targetSkillsDir, resolvedRepoRoot, activePackageNames)) {
    log(`pruned    ${path.join(targetSkillsDir, stale)}`);
  }

  if (fs.existsSync(claudeSkillsDir)) {
    for (const pkg of packages) {
      const dest = path.join(claudeSkillsDir, pkg.name);
      try {
        const status = ensureSymlink(pkg.pkgDir, dest, resolvedRepoRoot, 'dir');
        log(`${status.padEnd(9)} ${dest} -> ${pkg.pkgDir}`);
      } catch {
        log(`skipped   ${dest} (unmanaged entry exists)`);
      }
    }
    for (const stale of pruneStaleLinks(claudeSkillsDir, resolvedRepoRoot, activePackageNames)) {
      log(`pruned    ${path.join(claudeSkillsDir, stale)}`);
    }
  }

  const binaries = collectBinaries(packages);
  const activeBinNames = new Set(binaries.map((b) => b.name));
  fs.mkdirSync(targetBinDir, { recursive: true });
  for (const bin of binaries) {
    fs.chmodSync(bin.binPath, 0o755);
    const dest = path.join(targetBinDir, bin.name);
    const status = ensureSymlink(bin.binPath, dest, resolvedRepoRoot, 'file');
    log(`${status.padEnd(9)} ${dest} -> ${bin.binPath}`);
  }
  for (const staleBin of pruneStaleLinks(targetBinDir, resolvedRepoRoot, activeBinNames)) {
    log(`pruned    ${path.join(targetBinDir, staleBin)}`);
  }

  const globalRuleResults = syncGlobalRules(resolvedRepoRoot, resolvedHome, backupSuffix, log);

  const agyStatus = ensureAntigravitySkillsJson(
    geminiHome,
    geminiConfigDir,
    geminiSkillsJson,
    targetSkillsDir,
  );
  if (agyStatus) log(`${agyStatus.padEnd(9)} ${geminiSkillsJson} (${targetSkillsDir})`);

  const hooksStatus = ensureAntigravityHooksJson(
    geminiHome,
    geminiConfigDir,
    geminiHooksJson,
    targetBinDir,
  );
  if (hooksStatus) log(`${hooksStatus.padEnd(9)} ${geminiHooksJson} (arb-quota-guard)`);

  return { globalRuleResults };
}

const entryArg = process.argv[1];
const currentFile = fs.realpathSync(fileURLToPath(import.meta.url));
if (entryArg && fs.existsSync(entryArg) && fs.realpathSync(entryArg) === currentFile) {
  syncRepository({
    repoRoot: path.dirname(currentFile),
    home: os.homedir(),
    backupSuffix: String(Date.now()),
    log: console.log,
  });
}
