#!/usr/bin/env node
// Artifact fetch tool (AH-D3, ADR-214 phase P3). Downloads public library release assets pinned in the "artifacts" section of a lock file and
// verifies every SHA-256 pin. Additive: the existing `git fetch` flow (tools/libs.mjs, libs.lock.json "libs") is not touched or replaced.
//   - Dry-run is the default: plan only, no network, no writes. Downloads happen only with --execute.
//   - Fails closed: any structural pin error, host outside the allowlist, non-gzip body, oversize body or digest mismatch stops the run and
//     writes NOTHING (every asset is verified in memory first, then written via temp file + rename).
//   - Pin structure is checked by `verifyPins` from the workspace tool tools/artifacts (single implementation, never copied). It is loaded from
//     --verify-module <path> or KIORLY_ARTIFACTS_VERIFY_MODULE; when it cannot be loaded the tool refuses to run (fail closed).
//   - The digest of the downloaded bytes is also computed here, independently of the verifier, and re-checked on disk with verifyPins(--dir).
// Zero dependencies (Node 20+). Network and file system are injectable so the tests run offline.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_BYTES = 256 * 1024 * 1024;
export const ALLOWED_HOSTS = ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];
const HEX64 = /^[0-9a-f]{64}$/;
const URL_RE = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/download\/([^/]+)\/([^/]+\.tgz)$/;
const err = (rule, message) => ({ rule, message });
export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Load verifyPins from a module path. Throws when missing or not a function (caller turns that into a refusal). */
export async function loadVerifier(modulePath) {
  if (!modulePath) throw new Error('no verifier module: pass --verify-module <workspace>/tools/artifacts/src/publish.mjs or set KIORLY_ARTIFACTS_VERIFY_MODULE');
  const abs = path.resolve(modulePath);
  if (!fs.existsSync(abs)) throw new Error(`verifier module not found: ${abs}`);
  const mod = await import(pathToFileURL(abs).href);
  if (typeof mod.verifyPins !== 'function') throw new Error(`module ${abs} does not export verifyPins`);
  return mod.verifyPins;
}

/** Turn the lock file "artifacts" section into download items. Structure errors come from verifyPins plus the checks only a fetcher needs. */
export function planFetch(artifacts, { verifyPins, only } = {}) {
  if (typeof verifyPins !== 'function') return { items: [], errors: [err('verifier', 'verifyPins is required (fail closed)')] };
  const errors = [...verifyPins(artifacts)];
  const items = [];
  const names = only?.length ? only : Object.keys(artifacts ?? {});
  for (const n of only ?? []) if (!artifacts?.[n]) errors.push(err('unknown', `no pin named "${n}"`));
  for (const name of names) {
    const p = artifacts?.[name];
    const m = URL_RE.exec(p?.url ?? '');
    if (!m || !HEX64.test(p?.sha256 ?? '')) continue; // already reported by verifyPins
    const file = m[3];
    if (file.includes('..') || file.startsWith('.')) { errors.push(err('file', `${name}: unsafe file name "${file}"`)); continue; }
    items.push({ name, version: p.version, url: p.url, file, sha256: p.sha256, source: p.source });
  }
  return { items, errors };
}

const allowedUrl = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && ALLOWED_HOSTS.includes(x.hostname); } catch { return false; } };

/** Download one item with the injected fetch. Returns { buf } or { error }. Never retries. */
export async function downloadItem(item, fetchImpl, { maxBytes = MAX_BYTES, timeoutMs = 120000 } = {}) {
  let res;
  try {
    res = await fetchImpl(item.url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) { return { error: err('network', `${item.name}: ${e?.message ?? e}`) }; }
  if (!res.ok) return { error: err('http', `${item.name}: HTTP ${res.status}`) };
  if (res.url && !allowedUrl(res.url)) return { error: err('host', `${item.name}: final host is not on the allowlist`) };
  const len = Number(res.headers?.get?.('content-length') ?? 0);
  if (len > maxBytes) return { error: err('size', `${item.name}: content-length ${len} exceeds ${maxBytes}`) };
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) return { error: err('size', `${item.name}: body ${buf.length} exceeds ${maxBytes}`) };
  if (buf.length < 20 || buf[0] !== 0x1f || buf[1] !== 0x8b) return { error: err('not-gzip', `${item.name}: body is not a gzip file`) };
  return { buf };
}

/**
 * Plan (default) or fetch. Returns { mode, items, errors, written }.
 * execute=false: no network, no writes. execute=true: verify all in memory, write nothing unless every pin matches.
 */
export async function fetchArtifacts({ artifacts, outDir, execute = false, only, verifyPins, fetchImpl, fsImpl = fs, maxBytes, timeoutMs }) {
  const { items, errors } = planFetch(artifacts, { verifyPins, only });
  const base = { mode: execute ? 'execute' : 'dry-run', items: items.map(({ name, version, file, sha256: d, url }) => ({ name, version, file, sha256: d, url })), errors, written: [] };
  if (errors.length || !execute) return base;
  if (typeof fetchImpl !== 'function') return { ...base, errors: [err('network', 'no fetch implementation')] };
  if (!outDir) return { ...base, errors: [err('out', '--out <dir> is required with --execute')] };
  const verified = [];
  for (const it of items) {
    const r = await downloadItem(it, fetchImpl, { maxBytes, timeoutMs });
    if (r.error) return { ...base, errors: [r.error] };
    const got = sha256(r.buf);
    if (got !== it.sha256) return { ...base, errors: [err('digest-mismatch', `${it.name}: downloaded sha256 ${got} != pinned ${it.sha256} (nothing written)`)] };
    verified.push({ it, buf: r.buf });
  }
  fsImpl.mkdirSync(outDir, { recursive: true });
  const tmps = [];
  try {
    for (const { it, buf } of verified) {
      const dest = path.join(outDir, it.file);
      if (fsImpl.existsSync(dest) && sha256(fsImpl.readFileSync(dest)) !== it.sha256) throw new Error(`${it.file} exists with a different digest: refusing to overwrite`);
      const tmp = `${dest}.${process.pid}.part`; tmps.push(tmp);
      fsImpl.writeFileSync(tmp, buf);
    }
    verified.forEach(({ it }, i) => fsImpl.renameSync(tmps[i], path.join(outDir, it.file)));
  } catch (e) {
    for (const t of tmps) { try { fsImpl.rmSync(t, { force: true }); } catch { /* best effort */ } }
    return { ...base, errors: [err('write', e.message)] };
  }
  // Second, independent pass: re-read what is on disk through the shared verifier.
  const after = verifyPins(Object.fromEntries(items.map((i) => [i.name, artifacts[i.name]])), { dir: outDir });
  return { ...base, errors: after, written: after.length ? [] : items.map((i) => path.join(outDir, i.file)) };
}

function parseArgs(argv) {
  const o = { cmd: argv[0], lock: 'libs.lock.json', only: [] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--execute') o.execute = true;
    else if (['--lock', '--out', '--verify-module', '--only'].includes(a)) { const v = argv[++i]; if (a === '--only') o.only.push(v); else o[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v; }
    else return { error: `unknown argument ${a}` };
  }
  return o;
}

export async function main(argv, { fetchImpl = globalThis.fetch, out = console.log, errOut = console.error } = {}) {
  const o = parseArgs(argv);
  if (o.error || !['plan', 'fetch'].includes(o.cmd)) {
    errOut(o.error ?? 'usage: artifact-fetch.mjs <plan|fetch> [--lock libs.lock.json] [--out dir] [--only name] [--verify-module path] [--execute]');
    return 2;
  }
  let verifyPins, artifacts;
  try { verifyPins = await loadVerifier(o.verifyModule ?? process.env.KIORLY_ARTIFACTS_VERIFY_MODULE); } catch (e) { errOut(`artifact-fetch: REFUSED: ${e.message}`); return 1; }
  try { artifacts = JSON.parse(fs.readFileSync(o.lock, 'utf8')).artifacts; } catch (e) { errOut(`artifact-fetch: cannot read ${o.lock}: ${e.message}`); return 1; }
  const execute = o.cmd === 'fetch' && o.execute === true;
  const res = await fetchArtifacts({ artifacts, outDir: o.out, execute, only: o.only.length ? o.only : undefined, verifyPins, fetchImpl });
  out(JSON.stringify(res, null, 2));
  if (res.errors.length) { errOut(`artifact-fetch: FAIL (${res.errors.length}): ${res.errors.map((e) => e.rule).join(', ')}`); return 1; }
  errOut(execute ? `artifact-fetch: OK, ${res.written.length} verified asset(s) written` : 'artifact-fetch: dry-run OK (nothing downloaded; add `fetch --execute --out <dir>` to download)');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
