import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  verifyGeminiWorkerHandshake(t);
});

function verifyGeminiWorkerHandshake(t) {
  const root = makeTempDir(t);
  const home = path.join(root, 'home');
  const repoRoot = path.join(root, 'repo');
  const fixtureSkill = path.join(repoRoot, 'skills', 'arb');
  const arbSkill = fileURLToPath(new URL('../skills/arb/', import.meta.url));
  fs.mkdirSync(path.join(fixtureSkill, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(fixtureSkill, 'src'));
  fs.copyFileSync(path.join(arbSkill, 'SKILL.md'), path.join(fixtureSkill, 'SKILL.md'));
  fs.copyFileSync(path.join(arbSkill, 'bin', 'arb-gemini-worker'), path.join(fixtureSkill, 'bin', 'arb-gemini-worker'));
  for (const filename of ['gemini-worker.mjs', 'gemini-rpc.mjs', 'gemini-packet.mjs']) {
    fs.copyFileSync(path.join(arbSkill, 'src', filename), path.join(fixtureSkill, 'src', filename));
  }

  const folder = path.join(root, 'Arb-0123456789ab');
  fs.mkdirSync(folder, { mode: 0o700 });
  syncRepository({ repoRoot, home, log: () => {} });
  const installed = path.join(home, '.local', 'bin', 'arb-gemini-worker');
  assert.equal(fs.lstatSync(installed).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(installed), path.join(fixtureSkill, 'bin', 'arb-gemini-worker'));
  assert.equal(fs.statSync(installed).mode & 0o777, 0o755);
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'arb_capabilities', arguments: {} } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n';
  const result = spawnSync(installed, [folder], {
    cwd: root, encoding: 'utf8', input, timeout: 4000,
    env: { HOME: home, PATH: path.dirname(process.execPath) },
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(replies.map(({ id }) => id), [1, 2]);
  assert.equal(replies[0].result.protocolVersion, '2025-11-25');
  assert.equal(replies[1].result.isError, false);
  const capability = JSON.parse(replies[1].result.content[0].text);
  assert.equal(capability.folder, 'connected');
  assert.equal(capability.role, 'cross_review');
  assert.equal(capability.jobPresent, false);
}
