#!/usr/bin/env node
// Schema-source release asset (gate G02, AH-C2 schema derivation). A consumer service that derives its OWN database schema from the Marketplace-owned schema
// (the provider's scripts/derive-schema.mjs) used to fetch the Marketplace repository at build time. This tool lets the PRODUCER publish exactly the two inputs of that
// derivation (`apps/api/prisma/schema.prisma` and `apps/api/boundaries/table-database-map.json` at the `moved.json` schemaSource commit) ONCE, as a content-addressed release
// asset; a consumer pins it by SHA-256 and never contacts the Marketplace. The files are copied verbatim (never edited) and recorded with their own SHA-256 in SOURCE.json.
//   node tools/schema-source-artifact.mjs pack    --schema <file> --map <file> --moved <moved.json> --source <sha> --out <dir> [--run-url <url>]
//   node tools/schema-source-artifact.mjs inspect --tgz <file>
// Exit codes: 0 ok, 1 refusal, 2 usage. No network, no writes outside --out. The workflow does the (single, per release) Marketplace blob read and the upload.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HEX40 = /^[0-9a-f]{40}$/;
export const DIR = 'schema-source';
export const FILES = ['schema.prisma', 'table-database-map.json', 'SOURCE.json'];
export const MAX_BYTES = 4 * 1024 * 1024;
/** Text that looks like a credential. A hit refuses the asset. */
export const SECRET_SHAPES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key block'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key id'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/, 'GitHub token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/\bsk_live_[A-Za-z0-9]{16,}/, 'live payment key'],
];
export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
/** Tag and asset name are content-addressed by the first 12 hex of the schema commit. */
export const nameFor = (sha) => { if (!HEX40.test(sha ?? '')) throw new Error('schema commit must be 40 hex'); const k = sha.slice(0, 12); return { key: k, tag: `schema-source-${k}`, tgz: `kiorly-schema-source-${k}.tgz` }; };

/** Pure check of the three payloads; returns problems (empty = ok). `rec` is the parsed SOURCE.json. */
export function checkPayload({ schema, map, rec }) {
  const p = [];
  if (!/^model \w+ \{/m.test(schema)) p.push('schema.prisma has no model block');
  let parsed; try { parsed = JSON.parse(map); } catch { p.push('table-database-map.json is not JSON'); }
  if (parsed && (!parsed.models || typeof parsed.models !== 'object' || Array.isArray(parsed.models))) p.push('table-database-map.json has no `models` object');
  for (const [n, t] of [['schema.prisma', schema], ['table-database-map.json', map]]) for (const [re, why] of SECRET_SHAPES) if (re.test(t)) p.push(`${n}: ${why}`);
  if (Buffer.byteLength(schema) > MAX_BYTES || Buffer.byteLength(map) > MAX_BYTES) p.push('payload over the size cap');
  if (!rec || rec.schema !== 1) p.push('SOURCE.json: schema version 1 expected');
  else {
    if (!HEX40.test(rec.marketplace?.sha ?? '')) p.push('SOURCE.json: marketplace.sha must be 40 hex');
    if (rec.files?.['schema.prisma'] !== sha256(schema)) p.push('SOURCE.json: schema.prisma digest differs from the file');
    if (rec.files?.['table-database-map.json'] !== sha256(map)) p.push('SOURCE.json: table-database-map.json digest differs from the file');
  }
  return p;
}

export function listTar(tgz) { return execFileSync('tar', ['-tzf', tgz], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').filter(Boolean).filter((f) => !f.endsWith('/')).sort(); }

/** Opens a packed tarball into a temp dir and returns its payloads plus problems. */
export function inspect(tgz) {
  const files = listTar(tgz); const problems = [];
  const want = FILES.map((f) => `${DIR}/${f}`).sort();
  if (files.join('\n') !== want.join('\n')) problems.push(`entries must be exactly ${want.join(', ')}; found ${files.join(', ')}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-source-'));
  try {
    if (problems.length) return { files, problems };
    execFileSync('tar', ['-xzf', tgz, '-C', tmp]);
    const rd = (f) => fs.readFileSync(path.join(tmp, DIR, f), 'utf8');
    let rec; try { rec = JSON.parse(rd('SOURCE.json')); } catch { problems.push('SOURCE.json is not JSON'); }
    problems.push(...checkPayload({ schema: rd('schema.prisma'), map: rd('table-database-map.json'), rec }));
    return { files, problems, rec };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

export function pack({ schemaFile, mapFile, movedFile, source, outDir, runUrl }) {
  if (!HEX40.test(source ?? '')) throw new Error('--source must be a 40-char commit');
  const moved = JSON.parse(fs.readFileSync(movedFile, 'utf8')); const ss = moved.schemaSource ?? moved.source;
  const { key, tag, tgz } = nameFor(ss.sha);
  const schema = fs.readFileSync(schemaFile, 'utf8'); const map = fs.readFileSync(mapFile, 'utf8');
  const rec = { schema: 1, marketplace: { repo: ss.repo, sha: ss.sha }, files: { 'schema.prisma': sha256(schema), 'table-database-map.json': sha256(map) }, producer: { repo: 'https://github.com/mshall/kiorly-backend-components.git', sha: source }, run: runUrl ?? 'local' };
  const problems = checkPayload({ schema, map, rec });
  if (problems.length) throw new Error(`schema-source refused (${problems.length}):\n  ${problems.join('\n  ')}`);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-source-pack-'));
  try {
    const d = path.join(stage, DIR); fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'schema.prisma'), schema); fs.writeFileSync(path.join(d, 'table-database-map.json'), map); fs.writeFileSync(path.join(d, 'SOURCE.json'), JSON.stringify(rec, null, 2) + '\n');
    fs.mkdirSync(outDir, { recursive: true });
    const out = path.join(outDir, tgz);
    execFileSync('tar', ['-czf', out, '-C', stage, DIR]);
    const r = inspect(out); if (r.problems.length) throw new Error(`packed asset failed inspection:\n  ${r.problems.join('\n  ')}`);
    const digest = sha256(fs.readFileSync(out));
    fs.writeFileSync(`${out}.sha256`, `${digest}  ${tgz}\n`);
    return { tag, tgz, key, sha256: digest, rec, out };
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

const arg = (name, argv) => { const i = argv.indexOf(name); return i > 0 ? argv[i + 1] : undefined; };

export function main(argv) {
  const [cmd] = argv;
  try {
    if (cmd === 'inspect') {
      const tgz = arg('--tgz', argv); if (!tgz || !fs.existsSync(tgz)) { console.error('usage: schema-source-artifact.mjs inspect --tgz <file>'); return 2; }
      const r = inspect(tgz); if (r.problems.length) { console.error(`schema-source-artifact: refused (${r.problems.length}):\n` + r.problems.map((x) => `  ${x}`).join('\n')); return 1; }
      console.log(`schema-source-artifact: ok, marketplace ${r.rec.marketplace.sha.slice(0, 12)}`); return 0;
    }
    if (cmd === 'pack') {
      const [schemaFile, mapFile, movedFile, source, outDir] = ['--schema', '--map', '--moved', '--source', '--out'].map((n) => arg(n, argv));
      if (!schemaFile || !mapFile || !movedFile || !source || !outDir) { console.error('usage: schema-source-artifact.mjs pack --schema <f> --map <f> --moved <moved.json> --source <sha> --out <dir>'); return 2; }
      const r = pack({ schemaFile, mapFile, movedFile, source, outDir, runUrl: arg('--run-url', argv) });
      console.log(`schema-source-artifact: ${r.tgz} sha256 ${r.sha256} tag ${r.tag}`); return 0;
    }
  } catch (e) { console.error(String(e.message ?? e)); return 1; }
  console.error('usage: schema-source-artifact.mjs pack|inspect ...'); return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
