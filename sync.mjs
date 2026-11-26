#!/usr/bin/env node
// sync.mjs - symlink skills/* and agents/* from this repository into ~/.agents/skills/
// (preserving unmanaged entries such as third-party installed skills) and register
// ~/.agents/skills in ~/.gemini/config/skills.json so both Codex and Antigravity discover
// the same canonical skill/agent packages globally.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const home = os.homedir();
const targetSkillsDir = path.join(home, '.agents', 'skills');
const geminiConfigDir = path.join(home, '.gemini', 'config');
const geminiSkillsJson = path.join(geminiConfigDir, 'skills.json');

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

function ensureSymlink(src, dest) {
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
  fs.symlinkSync(src, dest, 'dir');
  return 'linked';
}

function pruneStaleLinks(activeNames) {
  if (!fs.existsSync(targetSkillsDir)) return [];
  const removed = [];
  for (const name of fs.readdirSync(targetSkillsDir)) {
    const dest = path.join(targetSkillsDir, name);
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
  const wanted = '~/.agents/skills';
  const hasEntry = cfg.entries.some((e) => e && (e.path === wanted || e.path === targetSkillsDir));
  if (!hasEntry) {
    cfg.entries.push({ path: wanted });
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
  const status = ensureSymlink(pkg.pkgDir, dest);
  console.log(`${status.padEnd(9)} ${dest} -> ${pkg.pkgDir}`);
}
for (const stale of pruneStaleLinks(new Set(packages.map((p) => p.name)))) {
  console.log(`pruned    ${path.join(targetSkillsDir, stale)}`);
}
const agyStatus = ensureAntigravitySkillsJson();
if (agyStatus) console.log(`${agyStatus.padEnd(9)} ${geminiSkillsJson} (~/.agents/skills)`);
