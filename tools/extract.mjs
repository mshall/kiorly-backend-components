#!/usr/bin/env node
// Moves the SHARED zone of the marketplace API into the @kiorly/platform package sources (repeatable codemod; re-run it on a newer marketplace main).
//   node tools/extract.mjs --source <marketplace checkout> [--out src]
// - Which directories move: every module classified SHARED in <source>/apps/api/boundaries/classification.json.
// - Specifiers between moved directories stay relative (same tree below src/). The generated Prisma client, which is per service, is reached through the peer
//   package `@kiorly/prisma-client` instead of `../prisma/generated/client`.
// - Spec files that read repository paths outside src/ or import a module of another zone (drift guards and cross-zone specs) are NOT moved: they stay with their repository.
// - Writes <out>/ and moved.json (the manifest the consumer rewrite uses). Refuses to continue when a moved file would import something that does not move.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listSpecs, resolveRelative, rewriteSpecs } from './spec-rewrite.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const SOURCE = path.resolve(arg('--source', ''));
const OUT = path.resolve(HERE, arg('--out', 'src'));
if (!fs.existsSync(path.join(SOURCE, 'apps/api/boundaries/classification.json'))) { console.error('extract: --source must be a marketplace checkout'); process.exit(2); }
const git = (...a) => execFileSync('git', ['-C', SOURCE, ...a], { encoding: 'utf8', maxBuffer: 1 << 29 });
if (git('status', '--porcelain', '--', 'apps/api/src').trim()) { console.error('extract: the source checkout has uncommitted changes under apps/api/src'); process.exit(2); }
const sha = git('rev-parse', 'HEAD').trim();
const cls = JSON.parse(fs.readFileSync(path.join(SOURCE, 'apps/api/boundaries/classification.json'), 'utf8')).modules;
const dirs = Object.entries(cls).filter(([, v]) => v.zone === 'SHARED').map(([k]) => k).sort();
const SRC = 'apps/api/src/';
const tracked = git('ls-files', '-z', '--', 'apps/api/src').split('\0').filter(Boolean).map((f) => f.slice(SRC.length));
const trackedSet = new Set(tracked);
// Subtrees of a SHARED directory that stay in the consumer because they reach a marketplace module (found by this tool; each is a boundary defect to fix at the owner).
const STAYS = JSON.parse(fs.readFileSync(path.join(HERE, 'stays.json'), 'utf8')).subtrees;
const STAY_SPECS = new Set(JSON.parse(fs.readFileSync(path.join(HERE, 'stays.json'), 'utf8')).specs ?? []);
const isMoved = (rel) => dirs.some((d) => rel.startsWith(`${d}/`)) && !STAYS.some((p) => rel.startsWith(p));
const OWNJ = JSON.parse(fs.readFileSync(path.join(HERE, 'own.json'), 'utf8'));
const OWN_FILES = new Set(OWNJ.files);
const SKIP_FILES = new Set(OWNJ.skip);
const candidates = tracked.filter((f) => isMoved(f) && !SKIP_FILES.has(f));
const PRISMA_CLIENT = /(^|\/)prisma\/generated\/client$|^\.\/generated\/client$/;

const moved = [], stays = [], problems = [];
const exists = (rel) => trackedSet.has(rel);
const out = new Map();
for (const rel of candidates) {
  if (OWN_FILES.has(rel)) { out.set(rel, fs.readFileSync(path.join(HERE, 'src', rel))); moved.push(rel); continue; }
  const abs = path.join(SOURCE, SRC, rel);
  if (!/\.(ts|tsx)$/.test(rel)) { out.set(rel, fs.readFileSync(abs)); moved.push(rel); continue; }
  const text = fs.readFileSync(abs, 'utf8');
  const spec = /\.spec\.ts$/.test(rel);
  let escapes = STAY_SPECS.has(rel);
  const { text: next } = rewriteSpecs(text, (s) => {
    if (!s.startsWith('.')) return null;
    if (PRISMA_CLIENT.test(path.posix.normalize(path.posix.join(path.posix.dirname(rel), s)).replace(/^/, '')) || /prisma\/generated\/client$/.test(s) || s === './generated/client') return '@kiorly/prisma-client';
    const target = resolveRelative(rel, s, exists);
    const raw = path.posix.normalize(path.posix.join(path.posix.dirname(rel), s));
    if (raw.startsWith('..')) { escapes = true; return null; }
    if (target && !isMoved(target)) { if (spec) { escapes = true; return null; } problems.push(`${rel} imports ${s} (${target}), which is not in a SHARED directory`); return null; }
    if (!target && /generated/.test(s)) problems.push(`${rel}: unresolved generated import ${s}`);
    return null;
  });
  if (escapes) {
    if (spec) { stays.push(rel); continue; }
    problems.push(`${rel} is not a spec but imports outside apps/api/src`);
  }
  out.set(rel, Buffer.from(next)); moved.push(rel);
}
// a moved spec that imports a spec/test helper that stays behind would break; stays are specs only, so only check specs importing stays
for (const rel of moved) for (const s of /\.(ts|tsx)$/.test(rel) ? listSpecs(out.get(rel).toString()) : []) {
  const t = s.startsWith('.') ? resolveRelative(rel, s, exists) : null;
  if (t && stays.includes(t)) problems.push(`${rel} imports ${t}, which stays in the consumer`);
}
if (problems.length) { console.error(problems.join('\n')); console.error(`extract: ${problems.length} problem(s); nothing written`); process.exit(1); }

// package-authored own files that do not exist in the source (not in moved.json) survive the wipe
for (const rel of OWN_FILES) if (!out.has(rel)) out.set(rel, fs.readFileSync(path.join(HERE, 'src', rel)));
const patches = JSON.parse(fs.readFileSync(path.join(HERE, 'patches.json'), 'utf8')).patches;
for (const pt of patches) {
  const cur = out.get(pt.file);
  if (!cur) { problems.push(`patch target ${pt.file} was not moved`); continue; }
  const text = cur.toString();
  if (pt.prepend) { out.set(pt.file, Buffer.from(pt.prepend + text)); continue; }
  if (!text.includes(pt.from)) { problems.push(`patch for ${pt.file} no longer applies (source changed): ${pt.why}`); continue; }
  out.set(pt.file, Buffer.from(text.replace(pt.from, pt.to)));
}
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
// package-own directories (not moved from a service) survive a re-extract
const OWN = ['test-kit'];
for (const e of fs.existsSync(OUT) ? fs.readdirSync(OUT) : []) if (!OWN.includes(e)) fs.rmSync(path.join(OUT, e), { recursive: true, force: true });
for (const [rel, buf] of out) { const dst = path.join(OUT, rel); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.writeFileSync(dst, buf); }
// Entry points: one barrel per group re-exporting the public barrel (<dir>/<dir>-public.ts) of each directory as a namespace.
const groups = JSON.parse(fs.readFileSync(path.join(HERE, 'groups.json'), 'utf8'));
const camel = (n) => n.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
const grouped = new Set(Object.entries(groups).filter(([k]) => !k.startsWith('_')).flatMap(([, v]) => v));
const loose = dirs.filter((d) => !grouped.has(d) && candidates.some((f) => f.startsWith(`${d}/`) && isMoved(f)));
if (loose.length) { console.error(`extract: directories without a group in groups.json: ${loose.join(', ')}`); process.exit(1); }
fs.mkdirSync(path.join(OUT, 'entry'), { recursive: true });
for (const [group, members] of Object.entries(groups)) {
  if (group.startsWith('_')) continue;
  const lines = members.filter((d) => moved.includes(`${d}/${d}-public.ts`) || OWN_FILES.has(`${d}/${d}-public.ts`)).map((d) => `export * as ${camel(d)} from '../${d}/${d}-public';`);
  fs.writeFileSync(path.join(OUT, 'entry', `${group}.ts`), `// generated by tools/extract.mjs\n${lines.join('\n')}\n`);
}
// `schemaSource` (the marketplace commit whose schema.prisma and ownership map consumers derive their own schema from) is NOT the extraction commit and survives a re-extract.
const prevSchemaSource = (() => { try { return JSON.parse(fs.readFileSync(path.join(HERE, 'moved.json'), 'utf8')).schemaSource; } catch { return undefined; } })();
const manifest = { source: { repo: 'https://github.com/mshall/kiorly-marketplace.git', sha }, ...(prevSchemaSource ? { schemaSource: prevSchemaSource } : {}), dirs, moved: moved.sort(), staysInConsumer: stays.sort() };
fs.writeFileSync(path.join(HERE, 'moved.json'), JSON.stringify(manifest, null, 1) + '\n');
console.log(`extract: ${moved.length} files from ${dirs.length} directories at ${sha.slice(0, 12)} (${stays.length} drift-guard specs stay in the consumer) -> ${path.relative(process.cwd(), OUT)}`);
