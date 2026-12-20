#!/usr/bin/env node
// Package-side mirror of the marketplace drift guards that need only the package's own text. Rules, over src/ (non-spec TypeScript):
//  1. no host literal (the product host names, current and retired) outside src/common/hosts.ts;
//  2. no @aws-sdk import outside src/platform/adapters; no key-shaped secret (sk-...).
// The retired brand word is NOT handled here: tools/tree-gate.mjs rejects it everywhere with no baseline and no exceptions.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const ALLOW_HOSTS = new Set(['common/hosts.ts']);
const SKIP_DIRS = new Set(['node_modules', 'generated', 'fixtures', 'test-kit']);
// host names assembled from parts so this file itself carries no literal (and no retired word)
const HOSTS = [['kio', 'rex', '.com'], ['kio', 'rly', '.com'], ['kio', 'rly', '.link']].map((p) => p.join('').replace(/\./g, '\\.'));
const DOMAIN_RE = new RegExp(`(?:https?:\\/\\/|["'\`])((?:[a-z0-9-]+\\.)*(?:${HOSTS.join('|')}))\\b`, 'gi');
const walk = (d, acc = []) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p, acc); } else acc.push(p); } return acc; };
const code = walk(SRC).map((abs) => ({ abs, rel: path.relative(SRC, abs).split(path.sep).join('/') })).filter((f) => f.rel.endsWith('.ts') && !f.rel.endsWith('.d.ts') && !/\.(spec|test)\.ts$/.test(f.rel));
const problems = [];
for (const f of code) {
  const text = fs.readFileSync(f.abs, 'utf8');
  if (!ALLOW_HOSTS.has(f.rel)) text.split('\n').forEach((line, i) => {
    const t = line.trim(); if (/^(\/\/|\*|\/\*|#)/.test(t)) return;
    for (const m of line.matchAll(DOMAIN_RE)) if (!m[1].toLowerCase().startsWith('schemas.')) problems.push(`[HOST] ${f.rel}:${i + 1} ${m[1].toLowerCase()}`);
  });
  if (/@aws-sdk\//.test(text) && !f.rel.startsWith('platform/adapters')) problems.push(`[AWS_SDK] ${f.rel}`);
  if (/sk-[A-Za-z0-9]{20,}/.test(text)) problems.push(`[SECRET_SHAPE] ${f.rel}`);
}
if (problems.length) { console.error(`package-guards FAILED (${problems.length}):\n${problems.slice(0, 50).join('\n')}`); process.exit(1); }
console.log(`package-guards OK (${code.length} code files)`);
