#!/usr/bin/env node
// AH-D1 slice 1: runtime import closure of one entry file, at file level, reported per module (first directory under src).
//   node tools/entry-closure.mjs src/entry/messaging.ts      prints the modules and file counts the entry loads at runtime
// Same specifier rules as tools/cycle-gate.mjs (spec files, `import type` and type-only specifiers are erased at emit and not followed).
// Limit (CODE-READ): a plain `import { X }` used only as a type counts as runtime (regex, no type checker), so the result is an upper bound.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeSpecifiers } from './cycle-gate.mjs';

const DEFAULT_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

function resolveFile(from, spec) {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [`${base}.ts`, path.join(base, 'index.ts'), base]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  return null;
}

/** Closure of `entry` (path relative to srcDir or absolute). Returns { modules: Map<module, fileCount>, files: Map<module, string[]>, edges: Map<'a>b', first 'file->file'> }. */
export function entryClosure(entry, srcDir = DEFAULT_SRC) {
  const src = path.resolve(srcDir);
  const root = path.resolve(src, entry);
  const mod = (f) => { const r = path.relative(src, f).split(path.sep); return r.length > 1 ? r[0] : '.'; };
  const seen = new Set([root]); const queue = [root]; const modules = new Map(); const edges = new Map(); const files = new Map(); // files: module -> sorted relative paths (additive field)
  while (queue.length) {
    const f = queue.pop();
    if (f !== root) { modules.set(mod(f), (modules.get(mod(f)) ?? 0) + 1); files.set(mod(f), [...(files.get(mod(f)) ?? []), path.relative(src, f).split(path.sep).join('/')].sort()); } // the entry file itself is the facade, not a loaded module
    for (const spec of runtimeSpecifiers(fs.readFileSync(f, 'utf8'))) {
      if (!spec.startsWith('.')) continue;
      const t = resolveFile(f, spec);
      if (!t || !t.startsWith(src + path.sep) || /\.(spec|test)\.ts$/.test(t)) continue;
      const a = mod(f), b = mod(t);
      if (a !== b && !edges.has(`${a}>${b}`)) edges.set(`${a}>${b}`, `${path.relative(src, f)} -> ${path.relative(src, t)}`);
      if (!seen.has(t)) { seen.add(t); queue.push(t); }
    }
  }
  return { modules, edges, files };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const entry = process.argv[2]; if (!entry) { console.error('usage: node tools/entry-closure.mjs <entry file under src>'); process.exit(2); }
  const { modules } = entryClosure(path.relative(DEFAULT_SRC, path.resolve(entry)));
  for (const [m, n] of [...modules].sort()) console.log(`${m}\t${n} file(s)`);
}
