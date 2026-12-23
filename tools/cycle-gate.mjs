#!/usr/bin/env node
// AH-D1 runtime cycle gate. Builds the module-level (first directory under src/) RUNTIME import graph, finds cycles
// (strongly connected components with more than one module) and compares them with tools/cycle-baseline.json.
// Ratchet: a new cycle, a module joining a cycle, or a new import edge inside a cycle FAILS. Removing cycles or edges PASSES
// (then run `node tools/cycle-gate.mjs --update` to shrink the baseline). The baseline carries `maxEver` {modules, edges}: --update can only lower it and the
// gate fails when the baseline's own cycle exceeds it, so raising the baseline JSON by hand fails unless maxEver is raised in the same diff (visible in review).
// Ignored: spec files, `import type`, `export type`, and imports whose specifiers are all `type`-prefixed (erased at emit, isolatedModules).
// Limit (CODE-READ): a plain `import { X }` used only as a type is elided by tsc but counted here as a runtime edge (regex, no type checker, zero dependencies).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOLS = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SRC = path.join(TOOLS, '..', 'src');
const DEFAULT_BASELINE = path.join(TOOLS, 'cycle-baseline.json');

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');

/** Runtime specifiers of one source text (relative ones only are used by the caller). */
export function runtimeSpecifiers(text) {
  const t = stripComments(text);
  const out = [];
  const re = /(^|[\n;{}])\s*(import|export)\b([^;'"`]*?)\bfrom\s*['"]([^'"]+)['"]|(^|[\n;{}])\s*import\s*['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(t))) {
    if (m[4] !== undefined) {
      const clause = m[3].trim();
      if (/^type\b/.test(clause)) continue; // import type / export type
      const named = clause.match(/\{([\s\S]*)\}/);
      if (named && !/^\s*$/.test(clause.replace(/\{[\s\S]*\}/, '').replace(/[,\s]/g, ''))) { out.push(m[4]); continue; } // default + named: runtime
      if (named) {
        const items = named[1].split(',').map((x) => x.trim()).filter(Boolean);
        if (items.length && items.every((x) => /^type\s/.test(x))) continue; // all specifiers type-only: erased
      }
      out.push(m[4]);
    } else out.push(m[6] ?? m[7] ?? m[8]);
  }
  return out;
}

const walk = (d, acc = []) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, acc); }
    else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name)) acc.push(p);
  }
  return acc;
};

/** Module graph: Map<module, Set<module>>. Module = first directory below src; files directly in src count as `.`. */
export function buildGraph(srcDir) {
  const src = path.resolve(srcDir);
  const mod = (file) => { const rel = path.relative(src, file).split(path.sep); return rel.length > 1 ? rel[0] : '.'; };
  const g = new Map();
  const edges = (a) => g.get(a) ?? g.set(a, new Set()).get(a);
  for (const f of walk(src)) {
    const a = mod(f); edges(a);
    for (const spec of runtimeSpecifiers(fs.readFileSync(f, 'utf8'))) {
      if (!spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(f), spec);
      if (target !== src && !target.startsWith(src + path.sep)) continue;
      const b = mod(target.startsWith(src + path.sep) ? target : path.join(target, 'x'));
      if (b !== a) { edges(a).add(b); edges(b); }
    }
  }
  return g;
}

/** Tarjan SCC (iterative). Returns SCCs with more than one module, each sorted, list sorted. */
export function cycles(g) {
  let idx = 0; const index = new Map(), low = new Map(), on = new Set(), stack = [], res = [];
  for (const root of [...g.keys()].sort()) {
    if (index.has(root)) continue;
    const work = [[root, [...g.get(root)].sort(), 0]];
    index.set(root, idx); low.set(root, idx++); stack.push(root); on.add(root);
    while (work.length) {
      const fr = work[work.length - 1]; const [v, ws] = fr;
      if (fr[2] < ws.length) {
        const w = ws[fr[2]++];
        if (!index.has(w)) { index.set(w, idx); low.set(w, idx++); stack.push(w); on.add(w); work.push([w, [...g.get(w)].sort(), 0]); }
        else if (on.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
      } else {
        work.pop();
        if (work.length) { const p = work[work.length - 1][0]; low.set(p, Math.min(low.get(p), low.get(v))); }
        if (low.get(v) === index.get(v)) { const c = []; let w; do { w = stack.pop(); on.delete(w); c.push(w); } while (w !== v); if (c.length > 1) res.push(c.sort()); }
      }
    }
  }
  return res.sort((a, b) => a[0].localeCompare(b[0]));
}

/** Snapshot = SCCs plus every import edge that lies inside one of them. */
export function snapshot(g) {
  const sccs = cycles(g); const edges = [];
  for (const c of sccs) { const s = new Set(c); for (const a of c) for (const b of g.get(a)) if (s.has(b)) edges.push(`${a}->${b}`); }
  return { sccs, edges: edges.sort() };
}

/** maxEver only moves down: min of the previous maxEver (when present) and the measured snapshot. */
export function withMaxEver(cur, prev) {
  const modules = Math.max(0, ...cur.sccs.map((c) => c.length)), edges = cur.edges.length;
  const old = prev?.maxEver;
  return { ...cur, maxEver: { modules: Math.min(modules, old?.modules ?? Infinity), edges: Math.min(edges, old?.edges ?? Infinity) } };
}

/** Violations of the ratchet; empty list = pass. `improvements` lists what shrank. */
export function compare(cur, base) {
  const violations = [], improvements = [];
  const me = base.maxEver;
  if (!me || !Number.isInteger(me.modules) || !Number.isInteger(me.edges)) violations.push('baseline has no maxEver {modules, edges}: generate it with --update (it can only be lowered)');
  else {
    const size = Math.max(0, ...base.sccs.map((c) => c.length));
    if (size > me.modules) violations.push(`baseline raised: largest cycle ${size} > maxEver.modules ${me.modules}`);
    if (base.edges.length > me.edges) violations.push(`baseline raised: ${base.edges.length} cyclic edges > maxEver.edges ${me.edges}`);
  }
  const baseSccs = base.sccs.map((c) => new Set(c));
  for (const c of cur.sccs) {
    if (!baseSccs.some((b) => c.every((m) => b.has(m)))) {
      const grew = baseSccs.find((b) => c.some((m) => b.has(m)));
      violations.push(grew ? `cycle grew: ${c.filter((m) => !grew.has(m)).join(', ')} joined a baseline cycle` : `new cycle: ${c.join(' <-> ')}`);
    }
  }
  const be = new Set(base.edges);
  for (const e of cur.edges) if (!be.has(e)) violations.push(`new import edge inside a cycle: ${e}`);
  const ce = new Set(cur.edges);
  for (const e of base.edges) if (!ce.has(e)) improvements.push(`edge removed: ${e}`);
  const curMods = new Set(cur.sccs.flat());
  for (const m of base.sccs.flat()) if (!curMods.has(m)) improvements.push(`module left cycles: ${m}`);
  return { violations: [...new Set(violations)], improvements };
}

function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const src = arg('--src') ?? DEFAULT_SRC, basePath = arg('--baseline') ?? DEFAULT_BASELINE;
  const cur = snapshot(buildGraph(src));
  const sizes = cur.sccs.map((c) => c.length).join(', ') || 'none';
  console.log(`cycle-gate: ${cur.sccs.length} cycle(s), sizes: ${sizes}, ${cur.edges.length} edge(s) inside cycles`);
  if (argv.includes('--init')) { fs.writeFileSync(basePath, JSON.stringify(withMaxEver(cur, fs.existsSync(basePath) ? JSON.parse(fs.readFileSync(basePath, 'utf8')) : undefined), null, 2) + '\n'); console.log(`cycle-gate: wrote ${basePath}`); return 0; }
  if (!fs.existsSync(basePath)) { console.error(`cycle-gate: FAIL baseline missing: ${basePath}`); return 1; }
  const base = JSON.parse(fs.readFileSync(basePath, 'utf8'));
  const { violations, improvements } = compare(cur, base);
  if (violations.length) { for (const v of violations) console.error(`  ${v}`); console.error(`cycle-gate: FAIL (${violations.length}). Break the new import; the baseline never grows.`); return 1; }
  if (improvements.length) {
    console.log(`cycle-gate: ${improvements.length} improvement(s) vs baseline:`); for (const i of improvements.slice(0, 20)) console.log(`  ${i}`);
    if (argv.includes('--update')) { fs.writeFileSync(basePath, JSON.stringify(withMaxEver(cur, base), null, 2) + '\n'); console.log('cycle-gate: baseline shrunk'); }
    else console.log('cycle-gate: run `node tools/cycle-gate.mjs --update` and commit the smaller baseline');
  }
  console.log('cycle-gate: OK');
  return 0;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
