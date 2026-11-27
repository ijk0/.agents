#!/usr/bin/env node
// sync.mjs - symlink skills/* and agents/* from this repository into ~/.agents/skills/,
// symlink any package bin/* executables into ~/.local/bin/ (preserving unmanaged entries),
// and register the absolute ~/.agents/skills path in ~/.gemini/config/skills.json so both
// Codex and Antigravity discover the same canonical skill/agent packages globally.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const home = os.homedir();
const targetSkillsDir = path.join(home, '.agents', 'skills');
const claudeSkillsDir = path.join(home, '.claude', 'skills');
const targetBinDir = path.join(home, '.local', 'bin');
const geminiConfigDir = path.join(home, '.gemini', 'config');
const geminiSkillsJson = path.join(geminiConfigDir, 'skills.json');
const geminiHooksJson = path.join(geminiConfigDir, 'hooks.json');

function collectPackages(section) {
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

function ensureSymlink(src, dest, type = 'dir') {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    const st = fs.lstatSync(dest);
    if (st.isSymbolicLink()) {
      const current = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
      if (current === src) return 'unchanged';
      const managed = current.startsWith(`${repoRoot}${path.sep}`);
      if (!managed) throw new Error(`refusing to overwrite unmanaged symlink ${dest} -> ${current}`);
      fs.unlinkSync(dest);
    } else {
      throw new Error(`refusing to overwrite existing non-symlink ${dest}`);
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  fs.symlinkSync(src, dest, type);
  return 'linked';
}

function pruneStaleLinks(dir, activeNames) {
  if (!fs.existsSync(dir)) return [];
  const removed = [];
  for (const name of fs.readdirSync(dir)) {
    const dest = path.join(dir, name);
    const st = fs.lstatSync(dest);
    if (!st.isSymbolicLink()) continue;
    const resolved = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
    if (resolved.startsWith(`${repoRoot}${path.sep}`) && !activeNames.has(name)) {
      fs.unlinkSync(dest);
      removed.push(name);
    }
  }
  return removed;
}

function ensureAntigravitySkillsJson() {
  if (!fs.existsSync(path.join(home, '.gemini'))) return null;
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

const packages = [...collectPackages('skills'), ...collectPackages('agents')];
const seen = new Map();
for (const pkg of packages) {
  if (seen.has(pkg.name)) {
    throw new Error(`duplicate package name "${pkg.name}" across ${seen.get(pkg.name)} and ${pkg.section}`);
  }
  seen.set(pkg.name, pkg.section);
}

fs.mkdirSync(targetSkillsDir, { recursive: true });
for (const pkg of packages) {
  const dest = path.join(targetSkillsDir, pkg.name);
  const status = ensureSymlink(pkg.pkgDir, dest, 'dir');
  console.log(`${status.padEnd(9)} ${dest} -> ${pkg.pkgDir}`);
}
for (const stale of pruneStaleLinks(targetSkillsDir, new Set(packages.map((p) => p.name)))) {
  console.log(`pruned    ${path.join(targetSkillsDir, stale)}`);
}

if (fs.existsSync(claudeSkillsDir)) {
  for (const pkg of packages) {
    const dest = path.join(claudeSkillsDir, pkg.name);
    try {
      const status = ensureSymlink(pkg.pkgDir, dest, 'dir');
      console.log(`${status.padEnd(9)} ${dest} -> ${pkg.pkgDir}`);
    } catch {
      console.log(`skipped   ${dest} (unmanaged entry exists)`);
    }
  }
  for (const stale of pruneStaleLinks(claudeSkillsDir, new Set(packages.map((p) => p.name)))) {
    console.log(`pruned    ${path.join(claudeSkillsDir, stale)}`);
  }
}

const binaries = collectBinaries(packages);
fs.mkdirSync(targetBinDir, { recursive: true });
for (const bin of binaries) {
  fs.chmodSync(bin.binPath, 0o755);
  const dest = path.join(targetBinDir, bin.name);
  const status = ensureSymlink(bin.binPath, dest, 'file');
  console.log(`${status.padEnd(9)} ${dest} -> ${bin.binPath}`);
}
for (const staleBin of pruneStaleLinks(targetBinDir, new Set(binaries.map((b) => b.name)))) {
  console.log(`pruned    ${path.join(targetBinDir, staleBin)}`);
}

const agyStatus = ensureAntigravitySkillsJson();
if (agyStatus) console.log(`${agyStatus.padEnd(9)} ${geminiSkillsJson} (${targetSkillsDir})`);

function ensureAntigravityHooksJson() {
  if (!fs.existsSync(path.join(home, '.gemini'))) return null;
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

const hooksStatus = ensureAntigravityHooksJson();
if (hooksStatus) console.log(`${hooksStatus.padEnd(9)} ${geminiHooksJson} (arb-quota-guard)`);
