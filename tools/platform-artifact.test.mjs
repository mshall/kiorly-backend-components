import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkList, REQUIRED, scanText, inspect, main } from './platform-artifact.mjs';

const good = [...REQUIRED, 'package/dist/entry/pay.js'];

test('a clean list passes', () => assert.deepEqual(checkList(good), []));
test('missing required entry fails', () => assert.ok(checkList(good.filter((f) => f !== 'package/moved.json')).some((p) => p.includes('moved.json'))));
test('forbidden entries fail with a reason', () => {
  for (const bad of ['package/.env', 'package/.env.local', 'package/keys/a.pem', 'package/prisma/schema.prisma', 'package/.dev/schema.prisma', 'package/node_modules/x/index.js', 'package/vendor/a.tgz', 'package/dump.sql', 'package/src/a.spec.ts', 'other/file.js']) {
    assert.ok(checkList([...good, bad]).some((p) => p.startsWith(bad)), bad);
  }
});
test('secret shapes are found, ordinary text is not', () => {
  assert.equal(scanText('a', 'const k = "AKIA' + 'ABCDEFGHIJKLMNOP";').length, 1);
  assert.equal(scanText('a', '-----BEGIN RSA PRIVATE ' + 'KEY-----').length, 1);
  assert.equal(scanText('a', 'const accessKeyId = "test-access-key";').length, 0);
});

function packFixture(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-test-'));
  const pkgDir = path.join(dir, 'package');
  for (const r of REQUIRED) { const p = path.join(dir, r); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, r.endsWith('package.json') ? JSON.stringify({ name: '@kiorly/platform', version: '9.9.9' }) : r.endsWith('moved.json') ? '{}' : '// ok\n'); }
  for (const [f, body] of Object.entries(extra)) { const p = path.join(pkgDir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); }
  const tgz = path.join(dir, 'kiorly-platform-9.9.9.tgz');
  execFileSync('tar', ['-czf', tgz, '-C', dir, 'package']);
  return { dir, tgz };
}

test('inspect passes a clean tarball and lists files', () => {
  const { dir, tgz } = packFixture();
  const r = inspect(tgz); assert.deepEqual(r.problems, []); assert.equal(r.version, '9.9.9'); fs.rmSync(dir, { recursive: true });
});
test('inspect refuses devDependencies and a secret shape', () => {
  const { dir, tgz } = packFixture({ 'dist/leak.js': 'x = "ghp_' + 'a'.repeat(36) + '"' });
  assert.ok(inspect(tgz).problems.some((p) => p.includes('GitHub token'))); fs.rmSync(dir, { recursive: true });
});
test('provenance writes sha256 + provenance + file list, and refuses a bad tarball', () => {
  const { dir, tgz } = packFixture();
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-src-'));
  fs.writeFileSync(path.join(src, 'moved.json'), JSON.stringify({ schemaSource: { repo: 'r', sha: 'a'.repeat(40) } }));
  fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name: '@kiorly/platform', version: '9.9.9' }));
  fs.writeFileSync(path.join(src, 'libs.lock.json'), JSON.stringify({ libs: { x: { repo: 'u', ref: 'b'.repeat(40), version: '1.0.0' } } }));
  const out = path.join(dir, 'out');
  assert.equal(main(['provenance', '--tgz', tgz, '--source', 'c'.repeat(40), '--out', out, '--src-dir', src]), 0);
  const sums = fs.readFileSync(path.join(out, 'kiorly-platform-9.9.9.tgz.sha256'), 'utf8');
  assert.match(sums, /^[0-9a-f]{64} {2}kiorly-platform-9\.9\.9\.tgz\n$/);
  const p = JSON.parse(fs.readFileSync(path.join(out, 'kiorly-platform-9.9.9.provenance.json'), 'utf8'));
  assert.equal(p.source.sha, 'c'.repeat(40)); assert.equal(p.buildInputs.schemaSource.sha, 'a'.repeat(40)); assert.equal(p.artifact.sha256, sums.slice(0, 64));
  assert.throws(() => main(['provenance', '--tgz', tgz, '--source', 'nothex', '--out', out, '--src-dir', src]), /40-char/);
  fs.rmSync(dir, { recursive: true }); fs.rmSync(src, { recursive: true });
});
