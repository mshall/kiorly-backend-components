#!/usr/bin/env node
// Consumer side of the move (re-runnable): in a marketplace or provider checkout, deletes every file that moved into this package and rewrites every import
// that reached one. Moved, not copied: after this runs the consumer holds no copy.
//   node tools/rewrite-consumer.mjs --root <consumer checkout> [--dry-run]
// Rewrites: a relative specifier that resolves to a moved file -> @kiorly/platform/<path below apps/api/src, no extension>;
//           .../prisma/generated/client -> @kiorly/prisma-client (every service generates its own client, see docs/EXTENDING.md).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRelative, rewriteSpecs } from './spec-rewrite.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const ROOT = path.resolve(arg('--root', '.'));
const DRY = process.argv.includes('--dry-run');
const manifest = JSON.parse(fs.readFileSync(path.join(HERE, 'moved.json'), 'utf8'));
const SRC = 'apps/api/src/';
const movedSet = new Set(manifest.moved.map((f) => SRC + f));
const tracked = execFileSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 29 }).split('\0').filter(Boolean);
const trackedSet = new Set(tracked);
const exists = (p) => trackedSet.has(p) || movedSet.has(p) || p.includes('/prisma/generated/');
const stripExt = (p) => p.replace(/\.(ts|tsx|js|mjs|cjs)$/, '').replace(/\/index$/, '/index');
let files = 0, changedSpecs = 0; const touched = [];
for (const f of tracked) {
  if (movedSet.has(f) || !/\.(ts|tsx)$/.test(f)) continue;
  const abs = path.join(ROOT, f); const text = fs.readFileSync(abs, 'utf8');
  const r = rewriteSpecs(text, (s) => {
    if (!s.startsWith('.')) return null;
    if (/(^|\/)prisma\/generated\/client$/.test(s)) return '@kiorly/prisma-client';
    const target = resolveRelative(f, s, exists);
    if (!target || !movedSet.has(target)) return null;
    return `@kiorly/platform/${stripExt(target.slice(SRC.length))}`;
  });
  if (r.changed) { files += 1; changedSpecs += r.changed; touched.push(f); if (!DRY) fs.writeFileSync(abs, r.text); }
}
let removed = 0;
for (const m of movedSet) if (trackedSet.has(m)) { removed += 1; if (!DRY) execFileSync('git', ['-C', ROOT, 'rm', '-q', '--', m]); }
console.log(`rewrite-consumer: ${changedSpecs} specifiers rewritten in ${files} files, ${removed} moved files removed${DRY ? ' (dry run)' : ''}`);
