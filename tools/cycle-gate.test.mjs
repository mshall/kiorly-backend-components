// Unit tests for tools/cycle-gate.mjs, including negative fixtures that add a cycle (each must fail the gate).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildGraph, compare, cycles, runtimeSpecifiers, snapshot } from './cycle-gate.mjs';

const GATE = fileURLToPath(new URL('./cycle-gate.mjs', import.meta.url));
const REAL_SRC = fileURLToPath(new URL('../src', import.meta.url));
const REAL_BASE = fileURLToPath(new URL('./cycle-baseline.json', import.meta.url));

function fixture(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cycle-gate-'));
  for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, 'src', f)), { recursive: true }); fs.writeFileSync(path.join(d, 'src', f), body); }
  return path.join(d, 'src');
}
const snap = (files) => snapshot(buildGraph(fixture(files)));
const EMPTY = { sccs: [], edges: [] };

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

const BASE = snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import { a } from '../a/a';`, 'c/c.ts': `import { a } from '../a/a';` });

test('NEGATIVE: a module joining an existing cycle fails (growth)', () => {
  const s = snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import { a } from '../a/a';\nimport { c } from '../c/c';`, 'c/c.ts': `import { a } from '../a/a';` });
  assert.ok(compare(s, BASE).violations.some((v) => /joined a baseline cycle/.test(v)));
});

test('NEGATIVE: a new import edge inside an existing cycle fails', () => {
  const base = snap({ 'a/a.ts': `import { b } from '../b/b';`, 'b/b.ts': `import { a } from '../a/a';`, 'c/c.ts': `import { a } from '../a/a';\nimport { b } from '../b/b';` });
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
  // growth: an extra module joins the 21-module cycle (outbox <-> messaging style edge pair)
  fs.mkdirSync(path.join(copy, 'zz-join'));
  fs.writeFileSync(path.join(copy, 'zz-join/j.ts'), `import { cfg } from '../common/config';\nexport const j = cfg;\n`);
  fs.appendFileSync(path.join(copy, 'common/config.ts'), `\nimport { j } from '../zz-join/j';\nexport const jj = j;\n`);
  const grown = run(); assert.equal(grown.status, 1); assert.match(grown.stderr, /cycle grew: zz-join joined a baseline cycle/);
});

test('BASELINE: committed baseline is at most the original 21-module cycle (ceiling only moves down) and stays in step with the tree', () => {
  const base = JSON.parse(fs.readFileSync(REAL_BASE, 'utf8'));
  assert.equal(base.sccs.length, 1);
  assert.ok(base.sccs[0].length <= 21, `baseline cycle grew beyond 21 modules: ${base.sccs[0].length}`);
  const cur = snapshot(buildGraph(REAL_SRC));
  assert.deepEqual(compare(cur, base).violations, []);
});
