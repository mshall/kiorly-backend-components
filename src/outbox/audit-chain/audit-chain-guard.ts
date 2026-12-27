import fs from 'node:fs';
import path from 'node:path';

/**
 * P12-30 static guard for AuditChainCheckpoint writers (design section 4.7 item 4), modeled on scanAuditGuard (audit-outbox/audit-guard).
 * Exported from the shared package so the owner and the Marketplace run ONE rule over their own sources; the caller fails its build when the
 * list is not empty. Marketplace-mounted source (a producer root) must not:
 *  C1 CHECKPOINT_DELEGATE_WRITE  call `auditChainCheckpoint.create|createMany|upsert|update|updateMany|delete|deleteMany`
 *  C2 RAW_CHECKPOINT_WRITE       run raw INSERT INTO / UPDATE / DELETE FROM on "AuditChainCheckpoint" (allowed in migrations, seeds and test files)
 *  C3 SEAL_CALL_IN_PRODUCER      call AuditIntegrityService.seal / CommsAuditChain.seal (receiver named audit/integrity/chain, or `this.<...>.seal(` in a
 *                                file that mentions one of the two classes) or the engine's sealAudit directly.
 * `opts.owner` names owner-side path fragments (the audit-chain module itself, the owner admin slice) that legitimately seal and insert checkpoints;
 * without it every C1/C3 hit is reported. C2 is never exempted by `owner` (the owner inserts through Prisma, not raw SQL).
 *
 * Stated limits: computed member access (`auditChainCheckpoint['create']`), aliases renamed to an unrelated identifier (`const x = svc; x.seal()`),
 * a raw statement assembled from string pieces, and a file that calls `.seal(` on a receiver with no audit/integrity/chain word without mentioning
 * either class are not detected. Comments are ignored (line numbers preserved); string/template literal contents are scanned for C1/C2.
 */
export type AuditChainGuardRule = 'C1_CHECKPOINT_DELEGATE_WRITE' | 'C2_RAW_CHECKPOINT_WRITE' | 'C3_SEAL_CALL_IN_PRODUCER';
export interface AuditChainGuardViolation { rule: AuditChainGuardRule; file: string; line: number; text: string }
export interface AuditChainGuardFile { path: string; content: string }
export interface AuditChainGuardOptions {
  /** Path fragments of owner-side files that legitimately write checkpoints and call seal (default: none). */
  owner?: RegExp;
  /** Path fragments that may contain raw checkpoint DML (default: migrations, seeds and test files). */
  rawWriteAllowed?: RegExp;
  /** Path fragments never scanned (default: node_modules, dist, generated, .git). */
  ignore?: RegExp;
}

const DEFAULT_RAW_ALLOWED = /(^|\/)(migrations?|seeds?)(\/|\.|$)|(^|\/)prisma\/seed|\.(spec|test)\.[cm]?[jt]sx?$/i;
const DEFAULT_IGNORE = /(^|\/)(node_modules|dist|generated|\.git)(\/|$)/;
const CHECKPOINT_DELEGATE_WRITE = /\bauditChainCheckpoint\s*\.\s*(create|createMany|upsert|update|updateMany|delete|deleteMany)\b/g;
const RAW_CHECKPOINT_WRITE = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:"?public"?\s*\.\s*)?"?AuditChainCheckpoint"?/gi;
const MEMBER_SEAL = /\b([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\.\s*seal\s*\(/g;
const SEAL_AUDIT_CALL = /\bsealAudit\s*\(/g;
const SEAL_CLASS_NAME = /\b(?:AuditIntegrityService|CommsAuditChain)\b/;

/** Replace comments with spaces (newlines kept, so line numbers stay right); respects ', " and ` literals. Local copy: outbox must not import audit-outbox at runtime. */
function stripComments(src: string): string {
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

export function scanAuditChainGuard(files: AuditChainGuardFile[], opts: AuditChainGuardOptions = {}): AuditChainGuardViolation[] {
  const owner = opts.owner ?? null;
  const rawAllowed = opts.rawWriteAllowed ?? DEFAULT_RAW_ALLOWED;
  const ignore = opts.ignore ?? DEFAULT_IGNORE;
  const found: AuditChainGuardViolation[] = [];
  for (const f of files) {
    const norm = f.path.replace(/\\/g, '/');
    if (ignore.test(norm) || !/\.(ts|tsx|js|mjs|cjs|sql)$/.test(norm)) continue;
    const code = stripComments(f.content);
    const lines = f.content.split('\n');
    const isOwner = owner !== null && owner.test(norm);
    const push = (rule: AuditChainGuardRule, idx: number) => { const line = lineOf(code, idx); found.push({ rule, file: norm, line, text: (lines[line - 1] ?? '').trim() }); };
    if (!isOwner) {
      for (let m = CHECKPOINT_DELEGATE_WRITE.exec(code); m; m = CHECKPOINT_DELEGATE_WRITE.exec(code)) push('C1_CHECKPOINT_DELEGATE_WRITE', m.index);
      CHECKPOINT_DELEGATE_WRITE.lastIndex = 0;
      const mentionsClass = SEAL_CLASS_NAME.test(code);
      for (let m = MEMBER_SEAL.exec(code); m; m = MEMBER_SEAL.exec(code)) {
        const receiver = m[1] ?? '';
        if (/(audit|integrity|chain)/i.test(receiver) || (mentionsClass && /^this\b/.test(receiver))) push('C3_SEAL_CALL_IN_PRODUCER', m.index);
      }
      MEMBER_SEAL.lastIndex = 0;
      for (let m = SEAL_AUDIT_CALL.exec(code); m; m = SEAL_AUDIT_CALL.exec(code)) push('C3_SEAL_CALL_IN_PRODUCER', m.index);
      SEAL_AUDIT_CALL.lastIndex = 0;
    }
    if (!rawAllowed.test(norm)) {
      for (let m = RAW_CHECKPOINT_WRITE.exec(code); m; m = RAW_CHECKPOINT_WRITE.exec(code)) push('C2_RAW_CHECKPOINT_WRITE', m.index);
      RAW_CHECKPOINT_WRITE.lastIndex = 0;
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

/** Scan a directory tree (a consumer's src). Returns the violations; the caller fails its build when the list is not empty. */
export function scanAuditChainGuardDir(root: string, opts: AuditChainGuardOptions = {}): AuditChainGuardViolation[] {
  const ignore = opts.ignore ?? DEFAULT_IGNORE;
  const paths: string[] = []; walk(root, paths, ignore);
  const files = paths.filter((p) => /\.(ts|tsx|js|mjs|cjs|sql)$/.test(p)).map((p) => ({ path: path.relative(root, p), content: fs.readFileSync(p, 'utf8') }));
  return scanAuditChainGuard(files, opts);
}
