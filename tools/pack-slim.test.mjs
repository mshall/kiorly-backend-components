// Offline tests of the slim pack rules (no build, no network): manifest shape, runtime-import allow list and the negative fixtures that must fail the pack.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { SLIM_ENTRY, SLIM_NAME, SLIM_TESTKIT, ALLOWED_BARE, bareRequires, contractsProblem, isShippedSource, outProblem, resolveTscBin, slimManifest, slimProblems } from './pack-slim.mjs';

const SCRIPT = path.join(path.dirname(new URL(import.meta.url).pathname), 'pack-slim.mjs');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `slim-${p}-`));
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });

function fixture(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slim-fixture-'));
  const put = (rel, body = '') => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); };
  put(`${SLIM_ENTRY}.js`, 'const c = require("@kiorly/contracts"); const f = require("node:fs"); const x = require("./other");');
  put(`${SLIM_ENTRY}.d.ts`, 'export {};');
  put(`${SLIM_TESTKIT}.js`, 'require("node:crypto");');
  put('README.md', '# x');
  put('src/flag-snapshot/flag-snapshot.consumer.ts', '// source');
  put('package.json', JSON.stringify(over.pkg ?? slimManifest({ version: '1.2.3' })));
  for (const [rel, body] of Object.entries(over.files ?? {})) put(rel, body);
  return dir;
}

test('manifest: peers only, no scripts or devDependencies, same version as the platform, entry and testkit exports', () => {
  const m = slimManifest({ version: '1.2.3', devDependencies: { x: '1' }, scripts: { a: 'b' } });
  assert.equal(m.name, SLIM_NAME); assert.equal(m.version, '1.2.3');
  assert.deepEqual(Object.keys(m.peerDependencies), ['@kiorly/contracts']);
  assert.equal(m.devDependencies, undefined); assert.equal(m.scripts, undefined); assert.equal(m.dependencies, undefined);
  assert.equal(m.exports['.'].default, `./${SLIM_ENTRY}.js`); assert.equal(m.exports['./testkit'].default, `./${SLIM_TESTKIT}.js`);
});

test('sources: the contract spec never ships, the test kit does', () => {
  assert.equal(isShippedSource('flag-snapshot.contract.unit.spec.ts'), false);
  assert.equal(isShippedSource('flag-snapshot.testkit.testutil.ts'), true);
  assert.equal(isShippedSource('flag-snapshot.consumer.ts'), true);
  assert.equal(isShippedSource('notes.md'), false);
});

test('allow list: node built-ins and the contracts peer only', () => {
  assert.equal(ALLOWED_BARE('node:crypto'), true); assert.equal(ALLOWED_BARE('@kiorly/contracts'), true);
  for (const bad of ['@nestjs/common', '@prisma/client', '@kiorly/platform', 'pg', 'jose', 'crypto', '@kiorly/contracts-extra']) assert.equal(ALLOWED_BARE(bad), false, bad);
  assert.deepEqual(bareRequires('require("./a"); require("node:fs"); const b = require( \'pg\' ); import("jose")').sort(), ['jose', 'node:fs', 'pg']);
});

test('a clean package has no problems', () => {
  const dir = fixture(); try { assert.deepEqual(slimProblems(dir), []); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('negative fixtures: each defect fails the pack', () => {
  const cases = [
    ['a Nest import', { files: { [`${SLIM_ENTRY}.js`]: 'require("@nestjs/common")' } }, /@nestjs\/common/],
    ['a Prisma import', { files: { 'dist/flag-snapshot/x.js': 'require("@prisma/client")' } }, /@prisma\/client/],
    ['the platform itself', { files: { 'dist/flag-snapshot/x.js': 'require("@kiorly/platform/common")' } }, /@kiorly\/platform/],
    ['a shipped spec file', { files: { 'dist/flag-snapshot/a.spec.js': '' } }, /spec file shipped/],
    ['devDependencies left in', { pkg: { ...slimManifest({ version: '1' }), devDependencies: { x: '1' } } }, /devDependencies or scripts/],
    ['a runtime dependency', { pkg: { ...slimManifest({ version: '1' }), dependencies: { pg: '1' } } }, /runtime dependencies/],
    ['an extra peer', { pkg: { ...slimManifest({ version: '1' }), peerDependencies: { '@kiorly/contracts': '*', pg: '*' } } }, /peerDependencies/],
  ];
  for (const [name, over, re] of cases) {
    const dir = fixture(over);
    try { const p = slimProblems(dir).join('\n'); assert.match(p, re, name); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a package without its entry is refused', () => {
  const dir = fixture(); fs.rmSync(path.join(dir, `${SLIM_ENTRY}.js`));
  try { assert.match(slimProblems(dir).join('\n'), /missing dist\/flag-snapshot\/flag-snapshot-public\.js/); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- W230: --out never deletes, TypeScript 7 resolution, --contracts must be an installed copy ----

test('--out: missing or empty is fine, a non-empty explicit directory is refused unless --clean, a file is refused, the tool default dir is its own', () => {
  const d = tmp('out');
  try {
    assert.equal(outProblem(path.join(d, 'new'), { clean: false, explicit: true }), null);
    assert.equal(outProblem(d, { clean: false, explicit: true }), null, 'empty directory');
    fs.writeFileSync(path.join(d, 'kiorly-flag-snapshot-0.0.1.tgz'), 'x');
    assert.match(outProblem(d, { clean: false, explicit: true }), /not empty; pack-slim never deletes files/);
    assert.equal(outProblem(d, { clean: true, explicit: true }), null);
    assert.equal(outProblem(d, { clean: false, explicit: false }), null, 'default directory');
    assert.match(outProblem(path.join(d, 'kiorly-flag-snapshot-0.0.1.tgz'), { clean: false, explicit: true }), /not a directory/);
  } finally { rm(d); }
});

test('--out (CLI): a non-empty directory with five tarballs is refused, exit code non-zero, every file byte for byte untouched', () => {
  const d = tmp('wipe');
  try {
    const names = ['a-1.0.0.tgz', 'b-1.0.0.tgz', 'c-1.0.0.tgz', 'd-1.0.0.tgz', 'kiorly-contracts-2.0.0.tgz'];
    for (const n of names) fs.writeFileSync(path.join(d, n), `bytes of ${n}`);
    const r = spawnSync('node', [SCRIPT, '--out', d, '--no-smoke'], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not empty; pack-slim never deletes files/);
    assert.deepEqual(fs.readdirSync(d).sort(), [...names].sort());
    for (const n of names) assert.equal(fs.readFileSync(path.join(d, n), 'utf8'), `bytes of ${n}`);
  } finally { rm(d); }
});

test('typescript resolution: reads bin from package.json even when `exports` hides ./bin/tsc (TypeScript 7 layout), and when bin is a string', () => {
  const d = tmp('ts');
  try {
    const mk = (name, pkg) => {
      const root = path.join(d, name); fs.mkdirSync(path.join(root, 'node_modules/typescript/bin'), { recursive: true });
      fs.writeFileSync(path.join(root, 'node_modules/typescript/bin/tsc'), '#!/usr/bin/env node\n');
      fs.writeFileSync(path.join(root, 'node_modules/typescript/package.json'), JSON.stringify({ name: 'typescript', version: '7.0.0', ...pkg }));
      return root;
    };
    const ts7 = mk('ts7', { bin: { tsc: './bin/tsc' }, exports: { '.': './lib/typescript.js', './package.json': './package.json' } });
    assert.equal(resolveTscBin([ts7]), path.join(fs.realpathSync(ts7), 'node_modules/typescript/bin/tsc'));
    const ts5 = mk('ts5', { version: '5.9.3', bin: { tsc: './bin/tsc', tsserver: './bin/tsserver' } });
    assert.equal(resolveTscBin([ts5]), path.join(fs.realpathSync(ts5), 'node_modules/typescript/bin/tsc'));
    const str = mk('str', { bin: './bin/tsc' });
    assert.equal(resolveTscBin([str]), path.join(fs.realpathSync(str), 'node_modules/typescript/bin/tsc'));
    assert.equal(resolveTscBin([path.join(d, 'nothing')]), null);
  } finally { rm(d); }
});

test('--contracts: an unpacked tarball (dependencies do not resolve beside it) fails early with a clear message; an installed copy passes', () => {
  const d = tmp('contracts');
  try {
    const unpacked = path.join(d, 'unpacked/package'); fs.mkdirSync(unpacked, { recursive: true });
    fs.writeFileSync(path.join(unpacked, 'package.json'), JSON.stringify({ name: '@kiorly/contracts', version: '2.0.0', dependencies: { 'w230-missing-dep': '^1.0.0' } }));
    assert.match(contractsProblem(unpacked), /not an installed copy: its dependencies \(w230-missing-dep\)/);
    assert.match(contractsProblem(path.join(d, 'empty')) ?? '', /no package.json/);
    const installed = path.join(d, 'proj/node_modules/@kiorly/contracts'); fs.mkdirSync(installed, { recursive: true });
    fs.mkdirSync(path.join(d, 'proj/node_modules/w230-missing-dep'), { recursive: true });
    fs.writeFileSync(path.join(d, 'proj/node_modules/w230-missing-dep/package.json'), JSON.stringify({ name: 'w230-missing-dep', version: '1.0.0' }));
    fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name: '@kiorly/contracts', version: '2.0.0', dependencies: { 'w230-missing-dep': '^1.0.0' } }));
    assert.equal(contractsProblem(installed), null);
    // CLI: fails before TypeScript is even looked up
    const out = path.join(d, 'out');
    const r = spawnSync('node', [SCRIPT, '--contracts', unpacked, '--out', out, '--no-smoke'], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /--contracts: .*not an installed copy/);
    assert.equal(fs.existsSync(out), false, 'nothing created');
  } finally { rm(d); }
});
