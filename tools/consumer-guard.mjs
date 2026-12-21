#!/usr/bin/env node
// "Moved, not copied": no consumer may keep a path that lives in this package, nor a byte-identical file. Compares git paths and blob ids only.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'consumers.json'), 'utf8'));
const moved = JSON.parse(fs.readFileSync(path.join(ROOT, 'moved.json'), 'utf8')).moved;
const only = process.env.CONSUMER_GUARD_ONLY;
const blobOf = (f) => execFileSync('git', ['-C', ROOT, 'hash-object', '--', path.join('src', f)], { encoding: 'utf8' }).trim();
const mine = new Map(moved.map((f) => [blobOf(f), f]));
let failed = 0;
for (const c of cfg.consumers.filter((x) => !only || x.name === only)) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'consumer-guard-'));
  try {
    const g = (...a) => execFileSync('git', ['-C', tmp, ...a], { encoding: 'utf8', maxBuffer: 1 << 29, stdio: ['ignore', 'pipe', 'pipe'] });
    g('init', '-q');
    try { g('fetch', '-q', '--depth', '1', '--filter=blob:none', c.repo, c.ref); } catch { console.log(`consumer-guard: ${c.name}: cannot fetch ${c.ref} (repository empty or private); skipped`); continue; }
    const tree = new Map();
    for (const line of g('ls-tree', '-r', 'FETCH_HEAD').split('\n')) { const m = line.match(/^\d+ blob ([0-9a-f]{40})\t(.+)$/); if (m) tree.set(m[2], m[1]); }
    const bad = [];
    for (const f of moved) if (tree.has(c.srcRoot + f)) bad.push(`${c.srcRoot}${f} still exists (moved to this package)`);
    for (const [p, id] of tree) if (mine.has(id) && !p.startsWith('vendor/') && !bad.some((b) => b.startsWith(p + ' '))) bad.push(`${p} is byte-identical to package file ${mine.get(id)}`);
    const verdict = `${c.name}: ${bad.length} duplicate(s), phase ${c.phase}`;
    if (bad.length) { console.log(bad.slice(0, 15).join('\n') + (bad.length > 15 ? `\n... and ${bad.length - 15} more` : '')); }
    if (bad.length && c.phase === 'enforced') { console.error(`consumer-guard: FAIL ${verdict}`); failed += 1; } else console.log(`consumer-guard: ${bad.length ? 'REPORT' : 'OK'} ${verdict}`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
process.exit(failed ? 1 : 0);
