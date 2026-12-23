// Unit tests for tools/cycle-gate.mjs, including negative fixtures that add a cycle (each must fail the gate).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildGraph, compare, cycles, runtimeSpecifiers, snapshot, withMaxEver } from './cycle-gate.mjs';

const GATE = fileURLToPath(new URL('./cycle-gate.mjs', import.meta.url));
const REAL_SRC = fileURLToPath(new URL('../src', import.meta.url));
const REAL_BASE = fileURLToPath(new URL('./cycle-baseline.json', import.meta.url));

function fixture(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cycle-gate-'));
  for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, 'src', f)), { recursive: true }); fs.writeFileSync(path.join(d, 'src', f), body); }
  return path.join(d, 'src');
}
const snap = (files) => snapshot(buildGraph(fixture(files)));
const EMPTY = { sccs: [], edges: [], maxEver: { modules: 0, edges: 0 } };

test('runtime specifiers ignore type-only forms, comments and spec files', () => {
  const t = `import type { A } from '../a/a';\nimport { type B, type C } from '../b/b';\nexport type { D } from '../d/d';\nimport { E, type F } from '../e/e';\nimport G from '../g/g';\nexport * from '../h/h';\n// import { X } from '../x/x';\n/* import { Y } from '../y/y'; */\nconst z = require('../z/z');`;
  assert.deepEqual(runtimeSpecifiers(t).sort(), ['../e/e', '../g/g', '../h/h', '../z/z']);
});

test('no cycle in an acyclic graph; type-only back edge is not a cycle (common/auth.ts:3 case)', () => {
  const s = snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import type { A } from '../a/a';\nexport const b = 1;`, 'a/a.spec.ts': `import { b } from '../b/b';` });
  assert.deepEqual(s.sccs, []);
  assert.deepEqual(compare(s, EMPTY).violations, []);
});

test('NEGATIVE: a new runtime cycle fails against an empty baseline', () => {
  const s = snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import { a } from '../a/a';` });
  assert.deepEqual(s.sccs, [['a', 'b']]);
  const r = compare(s, EMPTY);
  assert.ok(r.violations.some((v) => v.startsWith('new cycle: a <-> b')), r.violations.join('\n'));
});

const BASE = withMaxEver(snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import { a } from '../a/a';`, 'c/c.ts': `import { a } from '../a/a';` }));

test('NEGATIVE: a module joining an existing cycle fails (growth)', () => {
  const s = snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import { a } from '../a/a';\nimport { c } from '../c/c';`, 'c/c.ts': `import { a } from '../a/a';` });
  assert.ok(compare(s, BASE).violations.some((v) => /joined a baseline cycle/.test(v)));
});

test('NEGATIVE: a new import edge inside an existing cycle fails', () => {
  const base = withMaxEver(snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import { a } from '../a/a';`, 'c/c.ts': `import { a } from '../a/a';\nimport { b } from '../b/b';` }));
  const s = snap({ 'a/a.ts': `import { b } from '../b/b';\nimport { c } from '../c/c';`, 'b/b.ts': `import { a } from '../a/a';`, 'c/c.ts': `import { a } from '../a/a';\nimport { b } from '../b/b';` });
  assert.ok(compare(s, base).violations.length > 0);
  const same = compare(base, base); assert.deepEqual(same.violations, []); assert.deepEqual(same.improvements, []);
});

test('PASS: removing a cycle or an edge is an improvement, not a violation', () => {
  const s = snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `export const b = 1;`, 'c/c.ts': `import { a } from '../a/a';` });
  const r = compare(s, BASE);
  assert.deepEqual(r.violations, []);
  assert.ok(r.improvements.length > 0);
});

test('cycles() finds every SCC of size > 1 and ignores self imports within a module', () => {
  const g = new Map([['a', new Set(['b'])], ['b', new Set(['a'])], ['c', new Set(['d'])], ['d', new Set(['c', 'e'])], ['e', new Set()]]);
  assert.deepEqual(cycles(g), [['a', 'b'], ['c', 'd']]);
});

test('CLI: exits 1 when a cycle is added to a copy of the real tree, 0 on the unchanged tree', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cycle-gate-real-'));
  const copy = path.join(d, 'src'); fs.cpSync(REAL_SRC, copy, { recursive: true, filter: (f) => !/\.spec\.ts$/.test(f) });
  const run = () => spawnSync('node', [GATE, '--src', copy, '--baseline', REAL_BASE], { encoding: 'utf8' });
  assert.equal(run().status, 0, run().stderr);
  // new cycle between two modules that are not in the baseline cycle
  fs.mkdirSync(path.join(copy, 'zz-new-a')); fs.mkdirSync(path.join(copy, 'zz-new-b'));
  fs.writeFileSync(path.join(copy, 'zz-new-a/a.ts'), `import { b } from '../zz-new-b/b';\nexport const a = b;\n`);
  fs.writeFileSync(path.join(copy, 'zz-new-b/b.ts'), `import { a } from '../zz-new-a/a';\nexport const b = a;\n`);
  const bad = run(); assert.equal(bad.status, 1); assert.match(bad.stderr, /new cycle: zz-new-a <-> zz-new-b/);
  fs.rmSync(path.join(copy, 'zz-new-a'), { recursive: true }); fs.rmSync(path.join(copy, 'zz-new-b'), { recursive: true });
  // growth: an extra module joins an existing baseline cycle (taken from the committed baseline, so the test follows the ratchet; skipped once the graph is acyclic)
  const baseSccs = JSON.parse(fs.readFileSync(REAL_BASE, 'utf8')).sccs;
  if (baseSccs.length) {
    const m = [...baseSccs].sort((a, b) => b.length - a.length)[0][0];
    const file = fs.readdirSync(path.join(copy, m)).find((n) => /\.ts$/.test(n) && !/\.(spec|test|d)\.ts$/.test(n));
    fs.mkdirSync(path.join(copy, 'zz-join'));
    fs.writeFileSync(path.join(copy, 'zz-join/j.ts'), `import * as x from '../${m}/${file.replace(/\.ts$/, '')}';\nexport const j = x;\n`);
    fs.appendFileSync(path.join(copy, m, file), `\nimport { j as zzj } from '../zz-join/j';\nexport const zzjj = zzj;\n`);
    const grown = run(); assert.equal(grown.status, 1); assert.match(grown.stderr, /cycle grew: zz-join joined a baseline cycle/);
  }
});

test('NEGATIVE: raising the baseline JSON above maxEver fails; a missing maxEver fails', () => {
  const cur = snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import { a } from '../a/a';` });
  const raised = { sccs: [['a', 'b', 'c']], edges: ['a->b', 'b->a', 'b->c', 'c->a'], maxEver: { modules: 2, edges: 2 } };
  const r = compare(cur, raised);
  assert.ok(r.violations.some((v) => /baseline raised: largest cycle 3 > maxEver\.modules 2/.test(v)), r.violations.join('\n'));
  assert.ok(r.violations.some((v) => /baseline raised: 4 cyclic edges > maxEver\.edges 2/.test(v)));
  assert.ok(compare(cur, { sccs: cur.sccs, edges: cur.edges }).violations.some((v) => /no maxEver/.test(v)));
});

test('withMaxEver only lowers: a bigger measurement never raises the previous maxEver', () => {
  const small = withMaxEver(snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import { a } from '../a/a';` }));
  assert.deepEqual(small.maxEver, { modules: 2, edges: 2 });
  const big = snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import { a } from '../a/a';\nimport { c } from '../c/c';`, 'c/c.ts': `import { a } from '../a/a';` });
  assert.deepEqual(withMaxEver(big, small).maxEver, { modules: 2, edges: 2 });
  assert.deepEqual(withMaxEver(EMPTY, small).maxEver, { modules: 0, edges: 0 });
});

test('BASELINE: the committed baseline obeys its own maxEver and equals or exceeds the measured cycle (no literal ceiling)', () => {
  const base = JSON.parse(fs.readFileSync(REAL_BASE, 'utf8'));
  assert.ok(base.maxEver && Number.isInteger(base.maxEver.modules) && Number.isInteger(base.maxEver.edges), 'baseline needs maxEver');
  const size = Math.max(0, ...base.sccs.map((c) => c.length));
  assert.ok(size <= base.maxEver.modules, `baseline cycle ${size} > maxEver.modules ${base.maxEver.modules}`);
  assert.ok(base.edges.length <= base.maxEver.edges, `baseline edges ${base.edges.length} > maxEver.edges ${base.maxEver.edges}`);
  const cur = snapshot(buildGraph(REAL_SRC));
  assert.deepEqual(compare(cur, base).violations, [], 'measured cycle is larger than the baseline');
  const curSize = Math.max(0, ...cur.sccs.map((c) => c.length));
  assert.ok(curSize <= size && cur.edges.length <= base.edges.length);
});
