import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const clients = {
  codex: '.codex/config.toml',
  claude: '.claude.json',
  agy: '.gemini/config/mcp_config.json',
};
const marker = 'DOT_AGENTS_MCP';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readServers(home, client) {
  const file = path.join(home, clients[client]);
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim() && client === 'agy') return {};
  const config = client === 'codex' ? Bun.TOML.parse(raw) : JSON.parse(raw);
  const key = client === 'codex' ? 'mcp_servers' : 'mcpServers';
  if (!isRecord(config) || (Object.hasOwn(config, key) && !isRecord(config[key]))) {
    throw new Error(`Invalid MCP configuration: ${file}`);
  }
  return config[key] ?? {};
}

function expand(value, home) {
  return value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
}

function validateServer(name, spec) {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(name) || !isRecord(spec)) {
    throw new Error(`Invalid server definition: ${name}`);
  }
  const extra = Object.keys(spec).filter(k => !['enabled', 'clients', 'command', 'args'].includes(k));
  if (extra.length) throw new Error(`${name}: unknown fields: ${extra.join(', ')}`);
  if (typeof spec.enabled !== 'boolean') throw new Error(`${name}: enabled must be a boolean`);
  if (!Array.isArray(spec.clients) || !spec.clients.length
    || spec.clients.some(c => typeof c !== 'string' || !Object.hasOwn(clients, c))) {
    throw new Error(`${name}: clients must list one or more of codex, claude, agy`);
  }
  if (typeof spec.command !== 'string' || !spec.command.trim() || spec.command.includes('\0')) {
    throw new Error(`${name}: invalid command`);
  }
  if (!Array.isArray(spec.args) || spec.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error(`${name}: invalid args`);
  }
}

function desiredServers(manifest, home) {
  if (!isRecord(manifest)) throw new Error('Expected a server map');
  const desired = new Map();
  for (const [name, spec] of Object.entries(manifest)) {
    validateServer(name, spec);
    if (!spec.enabled) continue;
    const command = expand(spec.command, home);
    if ((command.includes('/') && !path.isAbsolute(command)) || !Bun.which(command)) {
      throw new Error(`${name}: executable not found: ${command}`);
    }
    const args = spec.args.map(arg => expand(arg, home));
    for (const client of spec.clients) desired.set(`${client}/${name}`, { command, args });
  }
  return desired;
}

// An edited registration must not be silently replaced or pruned on the next sync.
function fingerprint(name, { command, args }) {
  return createHash('sha256').update(JSON.stringify([name, command, args])).digest('hex');
}

function managedSpec(client, name, entry) {
  if (!entry?.env || !Object.hasOwn(entry.env, marker)) return null;
  const { command, args = [], env, ...extra } = entry;
  const defaults = { codex: {}, claude: { type: 'stdio' }, agy: { disabled: false } };
  if (Object.keys(env).length !== 1 || !isDeepStrictEqual(extra, defaults[client])
    || env[marker] !== fingerprint(name, { command, args })) {
    throw new Error(`${client}/${name}: locally modified; refusing to change it`);
  }
  return { command, args };
}

function plan(manifest, home) {
  const desired = desiredServers(manifest, home);
  const changes = [];
  for (const client of Object.keys(clients)) {
    const current = readServers(home, client);
    const names = new Set([...Object.keys(manifest), ...Object.keys(current)]);
    for (const name of names) {
      const key = `${client}/${name}`;
      const next = desired.get(key) ?? null;
      const previous = managedSpec(client, name, current[name]);
      if (next && !previous && Object.hasOwn(current, name)) {
        throw new Error(`${key}: name already in use by an unmanaged server`);
      }
      if (isDeepStrictEqual(previous, next)) continue;
      if (!Bun.which(client)) throw new Error(`${key}: missing CLI: ${client}`);
      const action = !next ? 'remove' : previous ? 'update' : 'add';
      changes.push({ client, name, action, previous, next });
    }
  }
  return changes;
}

function register(home, client, name, spec) {
  const scope = client === 'claude' ? ['--scope', 'user'] : [];
  const args = spec
    ? ['add', '--env', `${marker}=${fingerprint(name, spec)}`, ...scope, name, '--', spec.command, ...spec.args]
    : ['remove', ...scope, name];
  execFileSync(client, ['mcp', ...args], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH }, stdio: 'pipe', timeout: 20000,
  });
}

export function syncMcp({ manifest, home, apply }) {
  const changes = plan(manifest, home);
  if (!apply) return changes;
  for (const { client, name, previous, next } of changes) {
    const current = readServers(home, client);
    if (Object.hasOwn(current, name) !== Boolean(previous)
      || !isDeepStrictEqual(managedSpec(client, name, current[name]), previous)) {
      throw new Error(`${client}/${name}: registration changed during sync`);
    }
    if (previous) register(home, client, name, null);
    if (!next) continue;
    try {
      register(home, client, name, next);
    } catch (error) {
      if (previous && !Object.hasOwn(readServers(home, client), name)) {
        register(home, client, name, previous);
      }
      throw error;
    }
  }
  if (plan(manifest, home).length) throw new Error('MCP registrations did not converge');
  return changes;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--apply')) {
      throw new Error('Usage: bun mcp/sync.mjs [--apply]');
    }
    const manifest = JSON.parse(fs.readFileSync(new URL('./servers.json', import.meta.url), 'utf8'));
    const apply = args.includes('--apply');
    const changes = syncMcp({ manifest, home: os.homedir(), apply });
    for (const [name, spec] of Object.entries(manifest)) {
      console.log(`${name}: ${spec.enabled ? spec.clients.join(', ') : 'disabled'}`);
    }
    for (const { client, name, action } of changes) console.log(`${action} ${client}/${name}`);
    console.log(`${apply ? 'Applied' : 'Preview'}: ${changes.length} change(s)`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
