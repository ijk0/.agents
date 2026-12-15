import { afterEach, beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncMcp } from './sync.mjs';

let home;
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agents-mcp-')));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const server = {
  enabled: true, clients: ['codex', 'claude', 'agy'], command: 'codex', args: ['mcp-server'],
};

function registered() {
  const read = name => fs.readFileSync(path.join(home, name), 'utf8');
  return [
    Bun.TOML.parse(read('.codex/config.toml')).mcp_servers?.example,
    JSON.parse(read('.claude.json')).mcpServers?.example,
    JSON.parse(read('.gemini/config/mcp_config.json')).mcpServers?.example,
  ];
}

test('preview and disabled entries never create client files or require a built server', () => {
  const manifest = { example: server };
  const preview = syncMcp({ manifest, home, apply: false });
  expect(preview.map(c => c.action)).toEqual(['add', 'add', 'add']);
  const missing = { ...server, command: '~/missing-server' };
  expect(syncMcp({ manifest: { example: { ...missing, enabled: false } }, home, apply: true })).toEqual([]);
  expect(() => syncMcp({ manifest: { example: missing }, home, apply: true })).toThrow('executable not found');
  expect(fs.readdirSync(home)).toEqual([]);
});

test('invalid or unsupported definitions fail before any registration', () => {
  for (const invalid of [{ command: 'codex\0arg' }, { clients: ['claud'] }, { env: {} }, { enabled: 'false' }]) {
    const manifest = { example: server, invalid: { ...server, ...invalid } };
    expect(() => syncMcp({ manifest, home, apply: true })).toThrow('invalid:');
  }
  expect(fs.readdirSync(home)).toEqual([]);
});

test('home-relative commands with no arguments round-trip through all clients', () => {
  const command = path.join(home, 'tools', 'codex');
  fs.mkdirSync(path.dirname(command));
  fs.symlinkSync(Bun.which('codex'), command);
  const manifest = { example: { ...server, command: '~/tools/codex', args: [] } };
  syncMcp({ manifest, home, apply: true });
  for (const entry of registered()) expect(entry.command).toBe(command);
  expect(syncMcp({ manifest, home, apply: false })).toEqual([]);
  expect(syncMcp({ manifest: {}, home, apply: true })).toHaveLength(3);
  expect(registered().every(entry => !entry)).toBe(true);
}, 15000);

test('native CLIs add, update and remove only owned user registrations', () => {
  const unrelated = { command: 'codex', args: ['mcp-server'] };
  const projects = { [home]: { mcpServers: { example: unrelated } } };
  const claude = path.join(home, '.claude.json');
  fs.writeFileSync(claude, JSON.stringify({ projects, mcpServers: { other: unrelated } }));
  fs.mkdirSync(path.join(home, '.gemini/config'), { recursive: true });
  fs.writeFileSync(path.join(home, '.gemini/config/mcp_config.json'), '');
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex/config.toml'), 'model = "gpt-5"\n[mcp_servers.other]\ncommand = "codex"\n');

  const apply = spec => syncMcp({ manifest: { example: spec }, home, apply: true });
  expect(apply(server)).toHaveLength(3);
  for (const entry of registered()) {
    expect(entry.command).toBe('codex');
    expect(entry.args).toEqual(['mcp-server']);
    expect(entry.env.DOT_AGENTS_MCP).toHaveLength(64);
  }
  expect(apply(server)).toEqual([]);
  const updated = { ...server, args: ['mcp-server', '-c', 'note="two words"'] };
  expect(apply(updated).map(c => c.action)).toEqual(['update', 'update', 'update']);
  for (const entry of registered()) expect(entry.args).toEqual(updated.args);

  expect(apply({ ...updated, clients: ['claude'] })).toHaveLength(2);
  expect(registered().map(Boolean)).toEqual([false, true, false]);
  expect(apply({ ...server, enabled: false })).toHaveLength(1);
  expect(registered().every(entry => !entry)).toBe(true);
  const config = JSON.parse(fs.readFileSync(claude, 'utf8'));
  expect(config.projects[home].mcpServers.example).toEqual(unrelated);
  expect(config.mcpServers.other).toEqual(unrelated);
  const codex = Bun.TOML.parse(fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8'));
  expect(codex.model).toBe('gpt-5');
  expect(codex.mcp_servers.other.command).toBe('codex');
}, 30000);

test('a name conflict stops all writes, including to earlier clients', () => {
  const file = path.join(home, '.claude.json');
  const raw = JSON.stringify({ mcpServers: { example: { command: 'codex' } } });
  fs.writeFileSync(file, raw);
  expect(() => syncMcp({ manifest: { example: server }, home, apply: true })).toThrow('unmanaged');
  expect(fs.readdirSync(home)).toEqual(['.claude.json']);
  expect(fs.readFileSync(file, 'utf8')).toBe(raw);
});

test('a manual change blocks pruning even when the server is removed from the manifest', () => {
  const manifest = { example: { ...server, clients: ['claude'], args: [] } };
  syncMcp({ manifest, home, apply: true });
  const file = path.join(home, '.claude.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.mcpServers.example.args.push('mcp-server');
  fs.writeFileSync(file, JSON.stringify(config));
  expect(() => syncMcp({ manifest: {}, home, apply: true })).toThrow('locally modified');
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(config);
});
