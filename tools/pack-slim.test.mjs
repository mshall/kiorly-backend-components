// Offline tests of the slim pack rules (no build, no network): manifest shape, runtime-import allow list and the negative fixtures that must fail the pack.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SLIM_ENTRY, SLIM_NAME, SLIM_TESTKIT, ALLOWED_BARE, bareRequires, isShippedSource, slimManifest, slimProblems } from './pack-slim.mjs';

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
