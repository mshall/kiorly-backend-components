// Shared by extract.mjs (workspace side) and rewrite-consumer.mjs (marketplace / provider side): finds module specifiers in TypeScript sources and rewrites
// the ones that point into the moved platform directories. Pure functions, no I/O.
import path from 'node:path';

export const IMPORT_RE = /((?:^|[\s;])(?:import|export)\s[^'";]*?from\s*)(['"])([^'"]+)\2|((?:^|[\s;(])import\(\s*)(['"])([^'"]+)\5|(\brequire\(\s*)(['"])([^'"]+)\8|((?:^|[\s;])import\s+)(['"])([^'"]+)\11|(\bjest\.(?:mock|requireActual|doMock|unmock)\(\s*)(['"])([^'"]+)\14|(\bdeclare\s+module\s+)(['"])([^'"]+)\17/g;
export const EXTS = ['.ts', '/index.ts', '.json', '.js', '.mjs'];
export const posix = (p) => p.split(path.sep).join('/');

/** Resolve a relative specifier written in `fromFile` (repo-relative posix) to a repo-relative file that `exists`, or null. */
export function resolveRelative(fromFile, spec, exists) {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  const stripped = base.replace(/\.(js|mjs)$/, '');
  for (const c of [base, ...EXTS.map((e) => base + e), ...EXTS.map((e) => stripped + e)]) if (exists(c)) return c;
  return null;
}

// 6 alternatives: from-clauses, import(), require(), side-effect import, jest.mock family, `declare module '...'` augmentations.
/** Rewrite every module specifier of `text` with `fn(spec) => string | null` (null keeps it). Returns { text, changed }. */
export function rewriteSpecs(text, fn) {
  let changed = 0;
  const out = text.replace(IMPORT_RE, (all, ...g) => {
    for (let i = 0; i < 6; i++) {
      const prefix = g[i * 3], quote = g[i * 3 + 1], spec = g[i * 3 + 2];
      if (spec === undefined) continue;
      const next = fn(spec);
      if (next === null || next === spec) return all;
      changed += 1;
      return `${prefix}${quote}${next}${quote}`;
    }
    return all;
  });
  return { text: out, changed };
}
export function listSpecs(text) {
  const specs = [];
  rewriteSpecs(text, (s) => { specs.push(s); return null; });
  return specs;
}
