// Offline tests for tools/artifact-fetch.mjs: the network is a stub, nothing leaves the machine, no release is read.
// The verifier is a test double with the same contract as workspace tools/artifacts verifyPins (errors array, optional { dir } digest check).
// When KIORLY_ARTIFACTS_VERIFY_MODULE points at the real module, the same scenarios also run against it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ALLOWED_HOSTS, downloadItem, fetchArtifacts, loadVerifier, main, planFetch, sha256 } from './artifact-fetch.mjs';

const SRC = 'a'.repeat(40);
const gz = (s) => Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]), Buffer.from(s)]);
const BODY = gz('payload-one');
const pin = (over = {}) => ({ version: '1.2.3', url: 'https://github.com/org/lib/releases/download/v1.2.3/lib-1.2.3.tgz', sha256: sha256(BODY), source: SRC, ...over });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-fetch-'));

// Test double of verifyPins (same rules that matter to the fetcher).
function stubVerify(artifacts, { dir } = {}) {
  const errors = [];
  if (!artifacts || !Object.keys(artifacts).length) return [{ rule: 'empty', message: 'no artifact pins' }];
  for (const [name, p] of Object.entries(artifacts)) {
    if (!/^[0-9a-f]{64}$/.test(p?.sha256 ?? '')) errors.push({ rule: 'digest-missing', message: name });
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/]+\.tgz)$/.exec(p?.url ?? '');
    if (!m) errors.push({ rule: 'url', message: name });
    else if (dir) {
      const f = path.join(dir, m[3]);
      if (!fs.existsSync(f)) errors.push({ rule: 'file-missing', message: name });
      else if (sha256(fs.readFileSync(f)) !== p.sha256) errors.push({ rule: 'digest-mismatch', message: name });
    }
  }
  return errors;
}

const okFetch = (body, { url, status = 200, headers = {} } = {}) => async (u) => ({ ok: status < 400, status, url: url ?? u, headers: new Map(Object.entries(headers)), arrayBuffer: async () => body });
const countingFetch = (inner) => { const f = async (...a) => { f.calls++; return inner(...a); }; f.calls = 0; return f; };

const verifiers = [['stub', async () => stubVerify]];
if (process.env.KIORLY_ARTIFACTS_VERIFY_MODULE) verifiers.push(['real verifyPins', () => loadVerifier(process.env.KIORLY_ARTIFACTS_VERIFY_MODULE)]);

for (const [label, getV] of verifiers) {
  test(`[${label}] dry-run is the default: no network, no writes`, async () => {
    const verifyPins = await getV(); const out = tmp(); const f = countingFetch(okFetch(BODY));
    const r = await fetchArtifacts({ artifacts: { lib: pin() }, outDir: path.join(out, 'x'), verifyPins, fetchImpl: f });
    assert.equal(r.mode, 'dry-run'); assert.deepEqual(r.errors, []); assert.equal(r.items.length, 1);
    assert.equal(f.calls, 0); assert.equal(fs.existsSync(path.join(out, 'x')), false);
  });

  test(`[${label}] execute downloads, verifies and writes`, async () => {
    const verifyPins = await getV(); const out = tmp(); const f = countingFetch(okFetch(BODY));
    const r = await fetchArtifacts({ artifacts: { lib: pin() }, outDir: out, execute: true, verifyPins, fetchImpl: f });
    assert.deepEqual(r.errors, []); assert.equal(f.calls, 1);
    assert.deepEqual(fs.readdirSync(out), ['lib-1.2.3.tgz']);
    assert.equal(sha256(fs.readFileSync(path.join(out, 'lib-1.2.3.tgz'))), sha256(BODY));
  });

  test(`[${label}] digest mismatch fails closed and writes nothing, even for the other asset`, async () => {
    const verifyPins = await getV(); const out = tmp();
    const good = pin(); const other = gz('payload-two');
    const bad = pin({ url: 'https://github.com/org/lib2/releases/download/v1.2.3/lib2-1.2.3.tgz', sha256: sha256(other) });
    const fetchImpl = async (u) => okFetch(u.includes('lib2') ? gz('TAMPERED-PAYLOAD-BYTES') : BODY)(u);
    const r = await fetchArtifacts({ artifacts: { lib: good, lib2: bad }, outDir: out, execute: true, verifyPins, fetchImpl });
    assert.equal(r.errors[0].rule, 'digest-mismatch'); assert.deepEqual(r.written, []);
    assert.deepEqual(fs.existsSync(out) ? fs.readdirSync(out) : [], []);
  });

  test(`[${label}] structural pin errors stop before any download`, async () => {
    const verifyPins = await getV(); const f = countingFetch(okFetch(BODY));
    for (const bad of [pin({ sha256: undefined }), pin({ url: 'https://github.com/org/lib/releases/latest/download/lib.tgz' }), pin({ url: 'http://github.com/org/lib/releases/download/v1.2.3/lib-1.2.3.tgz' })]) {
      const r = await fetchArtifacts({ artifacts: { lib: bad }, outDir: tmp(), execute: true, verifyPins, fetchImpl: f });
      assert.ok(r.errors.length > 0);
    }
    assert.equal(f.calls, 0);
  });
}

test('no verifier means refusal (fail closed)', async () => {
  const r = await fetchArtifacts({ artifacts: { lib: pin() }, outDir: tmp(), execute: true, fetchImpl: okFetch(BODY) });
  assert.equal(r.errors[0].rule, 'verifier'); assert.deepEqual(r.written, []);
  await assert.rejects(() => loadVerifier(undefined), /no verifier module/);
  await assert.rejects(() => loadVerifier('/nonexistent/publish.mjs'), /not found/);
});

test('verifier module without verifyPins is rejected', async () => {
  const d = tmp(); const m = path.join(d, 'm.mjs'); fs.writeFileSync(m, 'export const x = 1;\n');
  await assert.rejects(() => loadVerifier(m), /does not export verifyPins/);
});

test('--only selects pins and rejects unknown names', () => {
  const a = { lib: pin(), lib2: pin({ url: 'https://github.com/org/lib2/releases/download/v1.2.3/lib2-1.2.3.tgz' }) };
  assert.deepEqual(planFetch(a, { verifyPins: stubVerify, only: ['lib2'] }).items.map((i) => i.name), ['lib2']);
  assert.equal(planFetch(a, { verifyPins: stubVerify, only: ['nope'] }).errors[0].rule, 'unknown');
});

test('download guards: http error, host allowlist, size, gzip, network error', async () => {
  const it = planFetch({ lib: pin() }, { verifyPins: stubVerify }).items[0];
  assert.equal((await downloadItem(it, okFetch(BODY, { status: 404 }))).error.rule, 'http');
  assert.equal((await downloadItem(it, okFetch(BODY, { url: 'https://evil.example/lib.tgz' }))).error.rule, 'host');
  assert.equal((await downloadItem(it, okFetch(BODY, { headers: { 'content-length': '999' } }), { maxBytes: 10 })).error.rule, 'size');
  assert.equal((await downloadItem(it, okFetch(BODY), { maxBytes: 10 })).error.rule, 'size');
  assert.equal((await downloadItem(it, okFetch(Buffer.from('<html>login</html>')))).error.rule, 'not-gzip');
  assert.equal((await downloadItem(it, async () => { throw new Error('offline'); })).error.rule, 'network');
  assert.ok((await downloadItem(it, okFetch(BODY, { url: `https://${ALLOWED_HOSTS[1]}/x.tgz` }))).buf);
});

test('an existing file with a different digest is never overwritten', async () => {
  const out = tmp(); fs.writeFileSync(path.join(out, 'lib-1.2.3.tgz'), 'local edit');
  const r = await fetchArtifacts({ artifacts: { lib: pin() }, outDir: out, execute: true, verifyPins: stubVerify, fetchImpl: okFetch(BODY) });
  assert.equal(r.errors[0].rule, 'write'); assert.equal(fs.readFileSync(path.join(out, 'lib-1.2.3.tgz'), 'utf8'), 'local edit');
  assert.deepEqual(fs.readdirSync(out), ['lib-1.2.3.tgz']);
});

test('re-running over an identical file is idempotent', async () => {
  const out = tmp(); const run = () => fetchArtifacts({ artifacts: { lib: pin() }, outDir: out, execute: true, verifyPins: stubVerify, fetchImpl: okFetch(BODY) });
  assert.deepEqual((await run()).errors, []); assert.deepEqual((await run()).errors, []);
});

test('the tool never touches libs.lock.json "libs" or the git fetch flow (no import of tools/libs.mjs)', () => {
  const src = fs.readFileSync(new URL('./artifact-fetch.mjs', import.meta.url), 'utf8');
  assert.equal(/libs\.mjs|child_process|git (fetch|clone)/.test(src.replace(/\/\/.*$/gm, '')), false);
});

test('CLI: plan exits 0 without network; fetch without --execute is a plan; missing verifier exits 1; bad usage exits 2', async () => {
  const d = tmp(); const lock = path.join(d, 'lock.json');
  fs.writeFileSync(lock, JSON.stringify({ libs: {}, artifacts: { lib: pin() } }));
  const ver = path.join(d, 'v.mjs'); fs.writeFileSync(ver, `export const verifyPins = (a) => Object.keys(a ?? {}).length ? [] : [{ rule: 'empty', message: 'x' }];\n`);
  const f = countingFetch(okFetch(BODY)); const sink = { out: [], err: [] };
  const io = { fetchImpl: f, out: (s) => sink.out.push(s), errOut: (s) => sink.err.push(s) };
  assert.equal(await main(['plan', '--lock', lock, '--verify-module', ver], io), 0);
  assert.equal(await main(['fetch', '--lock', lock, '--out', path.join(d, 'o'), '--verify-module', ver], io), 0);
  assert.equal(f.calls, 0); assert.equal(fs.existsSync(path.join(d, 'o')), false);
  const saved = process.env.KIORLY_ARTIFACTS_VERIFY_MODULE; delete process.env.KIORLY_ARTIFACTS_VERIFY_MODULE;
  try { assert.equal(await main(['plan', '--lock', lock], io), 1); } finally { if (saved !== undefined) process.env.KIORLY_ARTIFACTS_VERIFY_MODULE = saved; }
  assert.equal(await main(['bogus'], io), 2);
  assert.equal(await main(['plan', '--wat'], io), 2);
  fs.writeFileSync(lock, JSON.stringify({ libs: {} }));
  assert.equal(await main(['plan', '--lock', lock, '--verify-module', ver], io), 1);
});

test('CLI: fetch --execute with a digest mismatch exits 1 and writes nothing', async () => {
  const d = tmp(); const lock = path.join(d, 'lock.json');
  fs.writeFileSync(lock, JSON.stringify({ artifacts: { lib: pin({ sha256: createHash('sha256').update('other').digest('hex') }) } }));
  const ver = path.join(d, 'v.mjs'); fs.writeFileSync(ver, `export const verifyPins = () => [];\n`);
  const code = await main(['fetch', '--execute', '--lock', lock, '--out', path.join(d, 'o'), '--verify-module', ver], { fetchImpl: okFetch(BODY), out: () => {}, errOut: () => {} });
  assert.equal(code, 1); assert.equal(fs.existsSync(path.join(d, 'o')), false);
});
