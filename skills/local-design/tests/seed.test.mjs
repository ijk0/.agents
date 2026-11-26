import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { check, extract, seed, lintArtboard, TEMPLATE, fileInDirectory, renderCanvas } from '../seed-canvas.mjs';

const skillDir = fileURLToPath(new URL('..', import.meta.url));
const seedCli = path.join(skillDir, 'seed-canvas.mjs');
const driver = path.join(skillDir, 'driver.mjs');
const source = '<!doctype html><html><head><script src="./support.js"></script></head><body><x-dc><p>Preserved design</p></x-dc></body></html>';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-design-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function imported(dir, files) {
  // Model an externally supplied document, bypassing the trusted seed helper.
  const html = '<title>Imported Design</title><script type="application/json" id="appifact-doc">' +
    JSON.stringify({ v: 1, files }).replace(/</g, '\\u003c') + '</script>';
  const file = path.join(dir, 'imported-design.html');
  fs.writeFileSync(file, html);
  return file;
}

test('imported path names are rejected before any driver output is written', (t) => {
  const dir = fixture(t), outside = path.join(dir, 'keep.dc.html');
  fs.writeFileSync(outside, 'original source');
  for (const name of ['../keep.dc.html', '/tmp/keep.dc.html', 'C:\\keep.dc.html', 'safe/../../keep.dc.html']) {
    const file = imported(dir, { [name]: source });
    assert.throws(() => check(file), /unsafe files entry/);
    const r = spawnSync(process.execPath, [driver, 'check', file, '--shots', path.join(dir, 'shots')], {
      env: { ...process.env, LOCAL_DESIGN_BROWSER: '/usr/bin/false' }, encoding: 'utf8', timeout: 5000,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /unsafe files entry/);
    assert.equal(fs.existsSync(path.join(dir, 'shots')), false);
  }
  assert.equal(fs.readFileSync(outside, 'utf8'), 'original source');
  assert.throws(() => fileInDirectory(dir, '../keep.dc.html'), /unsafe output/);
});

test('malformed state and case-colliding artboards fail validation', (t) => {
  const dir = fixture(t);
  for (const files of [null, [], { 'Main.dc.html': {} }, { 'Main.dc.html': source, 'main.dc.html': source }]) {
    assert.throws(() => check(imported(dir, files)));
  }
});

test('invalid manifests fail check instead of producing an ok result', (t) => {
  const file = imported(fixture(t), { 'Main.dc.html': source, 'canvas.json': JSON.stringify({
    artboards: [{ file: 'Missing.dc.html', x: 0, y: 0, w: 400, h: 300 }],
  }) });
  assert.throws(() => check(file), /canvas.json refused/);
});

test('checking into an existing directory preserves unrelated files even on startup failure', (t) => {
  const dir = fixture(t), file = imported(dir, { 'Main.dc.html': source });
  const shots = path.join(dir, 'existing'); fs.mkdirSync(shots);
  const sentinel = path.join(shots, 'keep.txt'); fs.writeFileSync(sentinel, 'user data');
  const r = spawnSync(process.execPath, [driver, 'check', file, '--shots', shots], {
    env: { ...process.env, LOCAL_DESIGN_BROWSER: '/usr/bin/false' }, encoding: 'utf8', timeout: 5000,
  });
  assert.notEqual(r.status, 0);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'user data');
  assert.equal(fs.readdirSync(shots).filter((name) => name.startsWith('check-')).length, 1);
});

test('source and binary assets survive seed and extraction without overwrites', (t) => {
  const dir = fixture(t), board = path.join(dir, 'Main.dc.html'), image = path.join(dir, 'logo.png');
  fs.writeFileSync(board, source);
  const bytes = Buffer.from([137, 80, 78, 71, 0, 255, 1]); fs.writeFileSync(image, bytes);
  const out = path.join(dir, 'portable-review.html');
  seed({ template: TEMPLATE, out, title: 'Portable Review', artboards: [board], images: [image], fonts: [] });
  assert.deepEqual(check(out).names, ['Main.dc.html', 'logo.png']);
  const dest = path.join(dir, 'extracted'); extract(out, dest);
  assert.equal(fs.readFileSync(path.join(dest, 'Main.dc.html'), 'utf8'), source);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'logo.png')), bytes);
  assert.throws(() => extract(out, dest), /not empty/);
});

test('state content cannot escape its JSON script block', () => {
  const marker = '</script><script>window.untrusted=true</script>';
  const html = renderCanvas({ files: { 'Main.dc.html': source + marker } }, 'Safe Title');
  const state = html.match(/id="appifact-doc">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(state).files['Main.dc.html'], source + marker);
  assert.equal(state.includes('</script>'), false);
});

test('open refuses an untrusted wrapper before invoking a browser', (t) => {
  const dir = fixture(t), file = imported(dir, { 'Main.dc.html': source });
  const r = spawnSync(process.execPath, [driver, 'open', file], { encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /older or modified viewer/);
});

test('symlinked skill entry points execute seed-canvas.mjs and driver.mjs instead of exiting 0 silently', (t) => {
  const dir = fixture(t);
  const linkedSkill = path.join(dir, 'linked-local-design');
  fs.symlinkSync(skillDir, linkedSkill, 'dir');
  const board = path.join(dir, 'Main.dc.html');
  const out = path.join(dir, 'symlink-seeded.html');
  fs.writeFileSync(board, source);

  const s = spawnSync(process.execPath, [
    path.join(linkedSkill, 'seed-canvas.mjs'),
    '--template', path.join(linkedSkill, 'payload.template.html'),
    '--out', out,
    '--title', 'Symlink Seeded',
    '--artboard', board,
  ], { encoding: 'utf8', timeout: 5000 });
  assert.equal(s.status, 0, s.stderr);
  assert.equal(fs.existsSync(out), true, 'seed-canvas.mjs invoked through symlink must create output HTML');
  assert.match(s.stdout, /seeded .*Symlink Seeded/);

  const c = spawnSync(process.execPath, [path.join(linkedSkill, 'seed-canvas.mjs'), '--check', path.join(dir, 'missing.html')], {
    encoding: 'utf8', timeout: 5000,
  });
  assert.notEqual(c.status, 0);

  const d = spawnSync(process.execPath, [path.join(linkedSkill, 'driver.mjs'), 'check', path.join(dir, 'missing.html')], {
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(d.status, 1, 'driver.mjs invoked through symlink on missing file must fail');
  assert.match(d.stderr, /no such file/);
});

test('static linter ignores script/style blocks, catches sc-if in table, and warns on subpath assets', (t) => {
  const cleanWithScriptComment = `<!doctype html><html><head><script src="./support.js"></script></head><body><x-dc><helmet><style>.x::after{content:"{{a+b}}"}</style></helmet><div>ok</div></x-dc><script data-dc-script>class Component extends DCLogic { /* mounts <Card> */ renderVals(){ return {}; } }</script></body></html>`;
  assert.deepEqual(lintArtboard('Main.dc.html', cleanWithScriptComment, new Set(['Main.dc.html'])), []);

  const tableScIf = `<!doctype html><html><head><script src="./support.js"></script></head><body><x-dc><table><sc-if value="{{ true }}"><tr><td>1</td></tr></sc-if></table></x-dc></body></html>`;
  assert.ok(lintArtboard('Main.dc.html', tableScIf, new Set(['Main.dc.html'])).some((w) => /<table>/.test(w)));

  const dir = fixture(t), board = path.join(dir, 'Main.dc.html'), img = path.join(dir, 'hero.png');
  fs.writeFileSync(img, Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(board, '<!doctype html><html><head><script src="./support.js"></script></head><body><x-dc><img src="images/hero.png"></x-dc></body></html>');
  const r = spawnSync(process.execPath, [seedCli, '--template', TEMPLATE, '--out', path.join(dir, 'subpath-warn.html'), '--title', 'Subpath Check', '--artboard', board, '--image', img], {
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /directory path.*hero\.png/);
});
