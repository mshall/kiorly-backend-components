#!/usr/bin/env node
// Release asset of @kiorly/platform (AH-D3 / ADR-214 phase P3, gate G02 provider independence). The package is built ONCE here (tools/dev-setup.mjs + tools/pack-vendor.mjs, the
// same path every consumer ran until now) and consumers pin the tarball by SHA-256 in the `artifacts` section of their libs.lock.json instead of rebuilding it (which fetches the
// schema of another product repository). This tool only INSPECTS the packed tarball and WRITES its sidecar files; the workflow does the building and the upload.
//   node tools/platform-artifact.mjs inspect    --tgz <file> [--files-out <file>]       list the contents, fail on forbidden or missing entries, scan text for secret shapes
//   node tools/platform-artifact.mjs provenance --tgz <file> --source <sha> --out <dir> [--run-url <url>]   write <tgz>.sha256, <name>.provenance.json, <name>.files.txt
// Exit codes: 0 ok, 1 refusal, 2 usage. No network, no writes outside --out / --files-out.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEX40 = /^[0-9a-f]{40}$/;

/** Entries that must never ship: env files, keys, the product schema, the dev client, installed trees, git data, nested tarballs, SQL dumps. */
export const FORBIDDEN = [
  [/(^|\/)\.env(\.|$)/, 'environment file'],
  [/\.(pem|key|p12|pfx|jks|keystore)$/i, 'key material'],
  [/(^|\/)schema\.prisma$/, 'product Prisma schema (it has exactly one home)'],
  [/(^|\/)\.dev(\/|$)/, 'dev-only generated client folder'],
  [/(^|\/)node_modules(\/|$)/, 'installed dependency tree'],
  [/(^|\/)\.git(\/|$)/, 'git data'],
  [/(^|\/)vendor(\/|$)/, 'vendored tarballs'],
  [/\.(tgz|tar|zip|gz)$/i, 'nested archive'],
  [/\.(sql|dump|bak|sqlite|db)$/i, 'database file'],
];
/** Text that looks like a credential. A hit fails the build: fixtures must use obviously fake values that do not match these shapes. */
export const SECRET_SHAPES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key block'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key id'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/, 'GitHub token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/\bsk_live_[A-Za-z0-9]{16,}/, 'live payment key'],
];
export const REQUIRED = ['package/package.json', 'package/moved.json', 'package/dist/entry/core.js', 'package/dist/entry/core.d.ts', 'package/dist/test-kit/index.js', 'package/src/entry/core.ts'];
const MAX_TEXT = 2 * 1024 * 1024;

export function listTar(tgz) {
  return execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter(Boolean).filter((f) => !f.endsWith('/')).sort();
}

/** Pure check over a file list: returns problems (empty = ok). */
export function checkList(files) {
  const problems = [];
  for (const f of files) {
    if (!f.startsWith('package/') || f.includes('..')) problems.push(`${f}: outside package/`);
    for (const [re, why] of FORBIDDEN) if (re.test(f)) problems.push(`${f}: ${why}`);
    if (/\.spec\.ts$/.test(f)) problems.push(`${f}: spec file`);
  }
  for (const r of REQUIRED) if (!files.includes(r)) problems.push(`${r}: required entry missing`);
  const pkg = files.includes('package/package.json');
  if (!pkg) problems.push('package/package.json missing');
  return problems;
}

/** Pure check over one text body. */
export function scanText(name, text) {
  const out = [];
  for (const [re, why] of SECRET_SHAPES) if (re.test(text)) out.push(`${name}: ${why}`);
  return out;
}

export function inspect(tgz) {
  const files = listTar(tgz);
  const problems = checkList(files);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-artifact-'));
  try {
    execFileSync('tar', ['-xzf', tgz, '-C', tmp]);
    const pkg = JSON.parse(fs.readFileSync(path.join(tmp, 'package/package.json'), 'utf8'));
    if (pkg.devDependencies || pkg.scripts) problems.push('package.json still has devDependencies or scripts');
    if (pkg.name !== '@kiorly/platform') problems.push(`package name is ${pkg.name}`);
    for (const f of files) {
      const p = path.join(tmp, f); const st = fs.statSync(p);
      if (st.size > MAX_TEXT || !/\.(js|ts|json|mjs|cjs|md|csv|txt|map|yml|yaml)$/.test(f)) continue;
      problems.push(...scanText(f, fs.readFileSync(p, 'utf8')));
    }
    return { files, problems, version: pkg.version };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const tool = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8' }).trim(); } catch { return 'unavailable'; } };

export function provenance({ tgz, source, runUrl, root = ROOT, srcDir = root }) {
  if (!HEX40.test(source ?? '')) throw new Error('--source must be a 40-char commit');
  const moved = JSON.parse(fs.readFileSync(path.join(srcDir, 'moved.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(srcDir, 'libs.lock.json'), 'utf8'));
  const schema = moved.schemaSource ?? moved.source;
  const tsc = path.join(srcDir, 'node_modules/typescript/package.json');
  return {
    artifact: { name: path.basename(tgz), package: pkg.name, version: pkg.version, sha256: sha256(tgz), bytes: fs.statSync(tgz).size },
    source: { repo: 'https://github.com/mshall/kiorly-backend-components.git', sha: source },
    buildInputs: {
      // The schema is a BUILD INPUT of this one producer build (it types the package against a generated client). It is not in the tarball (inspect refuses any schema.prisma).
      schemaSource: { repo: schema.repo, sha: schema.sha },
      libs: Object.fromEntries(Object.entries(lock.libs ?? {}).map(([k, v]) => [k, { repo: v.repo, ref: v.ref, version: v.version }])),
    },
    tools: { node: process.version, npm: tool('npm', ['--version']), typescript: fs.existsSync(tsc) ? JSON.parse(fs.readFileSync(tsc, 'utf8')).version : 'unavailable' },
    run: runUrl ?? 'local',
  };
}

function arg(name, argv) { const i = argv.indexOf(name); return i > 0 ? argv[i + 1] : undefined; }

export function main(argv) {
  const [cmd] = argv;
  const tgz = arg('--tgz', argv);
  if (!['inspect', 'provenance'].includes(cmd) || !tgz) { console.error('usage: platform-artifact.mjs inspect|provenance --tgz <file> [...]'); return 2; }
  if (!fs.existsSync(tgz)) { console.error(`platform-artifact: ${tgz} not found`); return 2; }
  const r = inspect(tgz);
  if (r.problems.length) { console.error(`platform-artifact: refused (${r.problems.length}):\n` + r.problems.map((p) => `  ${p}`).join('\n')); return 1; }
  const filesOut = arg('--files-out', argv);
  if (cmd === 'inspect') {
    if (filesOut) fs.writeFileSync(filesOut, r.files.join('\n') + '\n');
    console.log(`platform-artifact: ${r.files.length} files, version ${r.version}, no forbidden entry, no secret shape`);
    return 0;
  }
  const out = arg('--out', argv); const source = arg('--source', argv);
  if (!out) { console.error('provenance needs --out <dir>'); return 2; }
  const p = provenance({ tgz, source, runUrl: arg('--run-url', argv), srcDir: arg('--src-dir', argv) ?? ROOT });
  fs.mkdirSync(out, { recursive: true });
  const base = path.basename(tgz, '.tgz');
  fs.writeFileSync(path.join(out, `${path.basename(tgz)}.sha256`), `${p.artifact.sha256}  ${path.basename(tgz)}\n`);
  fs.writeFileSync(path.join(out, `${base}.provenance.json`), JSON.stringify({ ...p, files: r.files.length }, null, 2) + '\n');
  fs.writeFileSync(path.join(out, `${base}.files.txt`), r.files.join('\n') + '\n');
  console.log(`platform-artifact: wrote sidecars for ${p.artifact.name} sha256 ${p.artifact.sha256}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
