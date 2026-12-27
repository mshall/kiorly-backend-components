import fs from 'node:fs';
import path from 'node:path';

/**
 * Static guard for the two write shapes the audit outbox cannot cover (P12-19 PR B, plan B7). Shared so consumers run the same check over their own `src`
 * (shared components rule) instead of copying it.
 *  - G1 `$transaction([ ... auditLog ... ])`: the array form takes already-built promises, a model override cannot join it, and Prisma would reject it at runtime. Rewrite to the interactive form.
 *  - G2 a raw `INSERT INTO "AuditLog"` outside migrations and seed: it bypasses the extension, so the audit write would skip the outbox silently.
 * Limits (stated, not hidden): a batch array built in a variable and passed by name (`$transaction(ops)`) is not detected; a raw insert assembled from string pieces is not detected.
 * Comments are ignored; string and template literal contents are scanned for G2.
 */
export type AuditGuardRule = 'G1_BATCH_TRANSACTION_WITH_AUDITLOG' | 'G2_RAW_AUDITLOG_INSERT';
export interface AuditGuardViolation { rule: AuditGuardRule; file: string; line: number; text: string }
export interface AuditGuardFile { path: string; content: string }
export interface AuditGuardOptions {
  /** Path fragments that may contain a raw INSERT (default: migrations, seed, prisma/seed). */
  rawInsertAllowed?: RegExp;
  /** Path fragments never scanned (default: node_modules, dist, generated). */
  ignore?: RegExp;
}

const DEFAULT_RAW_ALLOWED = /(^|\/)(migrations?|seeds?)(\/|\.|$)|(^|\/)prisma\/seed/i;
const DEFAULT_IGNORE = /(^|\/)(node_modules|dist|generated|\.git)(\/|$)/;

/** Replace comments with spaces (newlines kept, so line numbers stay right); respects ', " and ` literals. */
export function stripComments(src: string): string {
  let out = ''; let i = 0; let quote: string | null = null;
  while (i < src.length) {
    const c = src[i]; const n = src[i + 1];
    if (quote) {
      out += c;
      if (c === '\\') { out += src[i + 1] ?? ''; i += 2; continue; }
      if (c === quote) quote = null;
      i++; continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; out += c; i++; continue; }
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') { out += ' '; i++; } continue; }
    if (c === '/' && n === '*') {
      i += 2; out += '  ';
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
      out += '  '; i += 2; continue;
    }
    out += c; i++;
  }
  return out;
}

const lineOf = (s: string, idx: number): number => s.slice(0, idx).split('\n').length;

/** Text of the bracket pair that starts at `open` (an index of "["), or null when unbalanced. Strings are skipped so a bracket inside one does not count. */
function balanced(s: string, open: number): string | null {
  let depth = 0; let quote: string | null = null;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === '\\') { i++; continue; } if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '[') depth++;
    else if (c === ']') { depth--; if (depth === 0) return s.slice(open, i + 1); }
  }
  return null;
}

export function scanAuditGuard(files: AuditGuardFile[], opts: AuditGuardOptions = {}): AuditGuardViolation[] {
  const rawAllowed = opts.rawInsertAllowed ?? DEFAULT_RAW_ALLOWED;
  const ignore = opts.ignore ?? DEFAULT_IGNORE;
  const found: AuditGuardViolation[] = [];
  for (const f of files) {
    const norm = f.path.replace(/\\/g, '/');
    if (ignore.test(norm) || !/\.(ts|tsx|js|mjs|cjs|sql)$/.test(norm)) continue;
    const code = stripComments(f.content);
    const lines = f.content.split('\n');
    const re = /\$transaction\s*\(\s*\[/g;
    for (let m = re.exec(code); m; m = re.exec(code)) {
      const open = m.index + m[0].length - 1;
      const body = balanced(code, open);
      if (body !== null && /\bauditLog\b/i.test(body)) {
        const line = lineOf(code, m.index);
        found.push({ rule: 'G1_BATCH_TRANSACTION_WITH_AUDITLOG', file: norm, line, text: (lines[line - 1] ?? '').trim() });
      }
    }
    if (!rawAllowed.test(norm)) {
      const raw = /INSERT\s+INTO\s+(?:"?public"?\s*\.\s*)?"?AuditLog"?/gi;
      for (let m = raw.exec(code); m; m = raw.exec(code)) {
        const line = lineOf(code, m.index);
        found.push({ rule: 'G2_RAW_AUDITLOG_INSERT', file: norm, line, text: (lines[line - 1] ?? '').trim() });
      }
    }
  }
  return found;
}

function walk(dir: string, out: string[], ignore: RegExp): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (ignore.test(p.replace(/\\/g, '/') + (e.isDirectory() ? '/' : ''))) continue;
    if (e.isDirectory()) walk(p, out, ignore); else out.push(p);
  }
}

/** Scan a directory tree (a consumer's `src`). Returns the violations; the caller fails its build when the list is not empty. */
export function scanAuditGuardDir(root: string, opts: AuditGuardOptions = {}): AuditGuardViolation[] {
  const ignore = opts.ignore ?? DEFAULT_IGNORE;
  const paths: string[] = []; walk(root, paths, ignore);
  const files = paths.filter((p) => /\.(ts|tsx|js|mjs|cjs|sql)$/.test(p)).map((p) => ({ path: path.relative(root, p), content: fs.readFileSync(p, 'utf8') }));
  return scanAuditGuard(files, opts);
}
