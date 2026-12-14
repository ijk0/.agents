import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncRepository } from '../sync.mjs';

function makeTempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agents-sync-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedRepo(root) {
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoRoot, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'rules', 'AGENTS.md'), '<用户规则>\nglobal rule body\n</用户规则>\n');

  const arbDir = path.join(repoRoot, 'skills', 'arb');
  fs.mkdirSync(path.join(arbDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(arbDir, 'SKILL.md'), '---\nname: arb\ndescription: test\n---\n');
  fs.writeFileSync(path.join(arbDir, 'bin', 'arb'), '#!/bin/sh\nexit 0\n');

  const reviewerDir = path.join(repoRoot, 'agents', 'reviewer');
  fs.mkdirSync(reviewerDir, { recursive: true });
  fs.writeFileSync(path.join(reviewerDir, 'SKILL.md'), '---\nname: reviewer\ndescription: test\n---\n');
  return repoRoot;
}

test('backs up pre-existing CLI instruction files and symlinks global rules idempotently', (t) => {
  const root = makeTempDir(t);
  const repoRoot = seedRepo(root);
  const home = path.join(root, 'home');
  const expectedSrc = path.join(repoRoot, 'rules', 'AGENTS.md');

  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
  fs.mkdirSync(path.join(home, '.pi'), { recursive: true });

  const codexDest = path.join(home, '.codex', 'AGENTS.md');
  const claudeDest = path.join(home, '.claude', 'CLAUDE.md');
  const geminiDest = path.join(home, '.gemini', 'config', 'AGENTS.md');
  const piDest = path.join(home, '.pi', 'agent', 'AGENTS.md');

  fs.writeFileSync(codexDest, 'legacy codex block\n');
  fs.writeFileSync(claudeDest, 'legacy claude rule\n');

  const firstLogs = [];
  syncRepository({
    repoRoot,
    home,
    backupSuffix: '20261214',
    log: (line) => firstLogs.push(line),
  });

  assert.equal(fs.readFileSync(`${codexDest}.bak`, 'utf8'), 'legacy codex block\n');
  assert.equal(fs.readFileSync(`${claudeDest}.bak`, 'utf8'), 'legacy claude rule\n');

  for (const dest of [geminiDest, codexDest, claudeDest, piDest]) {
    assert.equal(fs.lstatSync(dest).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(dest), expectedSrc);
    assert.equal(fs.readFileSync(dest, 'utf8'), '<用户规则>\nglobal rule body\n</用户规则>\n');
  }

  // Second run is idempotent and does not touch existing .bak backups.
  const secondLogs = [];
  const second = syncRepository({
    repoRoot,
    home,
    backupSuffix: '20261214-rerun',
    log: (line) => secondLogs.push(line),
  });

  for (const item of second.globalRuleResults) {
    assert.equal(item.status, 'unchanged');
    assert.equal(item.backupPath, null);
  }
  assert.equal(secondLogs.some((line) => line.startsWith('backed_up')), false);

  // If a user later replaces a symlink with a new regular file, preserve the original .bak.
  fs.unlinkSync(claudeDest);
  fs.writeFileSync(claudeDest, 'second manual claude file\n');
  syncRepository({
    repoRoot,
    home,
    backupSuffix: 'second',
    log: () => {},
  });
  assert.equal(fs.readFileSync(`${claudeDest}.bak`, 'utf8'), 'legacy claude rule\n');
  assert.equal(fs.readFileSync(`${claudeDest}.bak.second`, 'utf8'), 'second manual claude file\n');
  assert.equal(fs.realpathSync(claudeDest), expectedSrc);
});

test('skips uninstalled CLI home directories and updates moved repo-managed symlinks without backup', (t) => {
  const root = makeTempDir(t);
  const repoRoot = seedRepo(root);
  const home = path.join(root, 'home');
  const expectedSrc = path.join(repoRoot, 'rules', 'AGENTS.md');

  // Only ~/.codex exists; ~/.gemini, ~/.claude, and ~/.pi are absent.
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const oldManagedSrc = path.join(repoRoot, 'AGENTS.md');
  fs.writeFileSync(oldManagedSrc, 'old root location\n');
  const codexDest = path.join(home, '.codex', 'AGENTS.md');
  fs.symlinkSync(oldManagedSrc, codexDest, 'file');

  const res = syncRepository({
    repoRoot,
    home,
    backupSuffix: 'move',
    log: () => {},
  });

  assert.equal(res.globalRuleResults.length, 1);
  assert.equal(res.globalRuleResults[0].dest, codexDest);
  assert.equal(res.globalRuleResults[0].status, 'linked');
  assert.equal(res.globalRuleResults[0].backupPath, null);
  assert.equal(fs.realpathSync(codexDest), expectedSrc);
  assert.equal(fs.existsSync(path.join(home, '.gemini')), false);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
  assert.equal(fs.existsSync(path.join(home, '.pi')), false);
});
