import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * B1 (W948, P12-02-4b): after this change no code reads `maxAttempts` (or `relayCfg.maxAttempts`) outside the single function `retryPolicyFor(type)`.
 * The only other places the identifier may appear are its definition: the config interface field and the env parse that fills it.
 */
const ROOT = join(__dirname, '..');
const SCAN = ['outbox', 'service-ports'];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return files(p);
    return /\.ts$/.test(n) && !/\.spec\.ts$/.test(n) ? [p] : [];
  });
}
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/.*$/gm, '$1');

function bodyOf(src: string, signature: string): { start: number; end: number } {
  const at = src.indexOf(signature);
  if (at < 0) throw new Error(`${signature} not found`);
  let i = src.indexOf('{', src.indexOf(')', at));
  let depth = 0;
  const start = i;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return { start, end: i + 1 };
  }
  throw new Error('unbalanced');
}

describe('B1 grep gate: maxAttempts is read only inside retryPolicyFor', () => {
  const all = SCAN.flatMap((d) => files(join(ROOT, d)));

  it('finds the scanned files', () => { expect(all.length).toBeGreaterThan(10); });

  it('no `maxAttempts` outside the config definition and the body of retryPolicyFor', () => {
    const offenders: string[] = [];
    for (const f of all) {
      let src = stripComments(readFileSync(f, 'utf8'));
      const rel = relative(ROOT, f);
      if (rel === join('outbox', 'outbox-retry-policy.ts')) {
        const { start, end } = bodyOf(src, 'export function retryPolicyFor');
        src = src.slice(0, start) + ' '.repeat(end - start) + src.slice(end);
      }
      src.split('\n').forEach((line, i) => {
        if (!/maxAttempts/.test(line)) return;
        const definition = rel === join('outbox', 'outbox-claim.ts') && (/^\s*maxAttempts: number;\s*$/.test(line) || /^export type OutboxCapSource = Pick<OutboxRelayConfig, 'maxAttempts'>;\s*$/.test(line) || /^\s*maxAttempts: intEnv\(env\.OUTBOX_MAX_ATTEMPTS, 8, 1\),\s*$/.test(line));
        if (!definition) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('retryPolicyFor itself does read it (the gate would be vacuous otherwise)', () => {
    const src = stripComments(readFileSync(join(ROOT, 'outbox', 'outbox-retry-policy.ts'), 'utf8'));
    const { start, end } = bodyOf(src, 'export function retryPolicyFor');
    expect(src.slice(start, end)).toMatch(/\.maxAttempts/);
  });

  it('the exported OUTBOX_MAX_ATTEMPTS constant is not read anywhere in the library either', () => {
    const offenders: string[] = [];
    for (const f of all) {
      stripComments(readFileSync(f, 'utf8')).split('\n').forEach((line, i) => {
        if (!/OUTBOX_MAX_ATTEMPTS/.test(line)) return;
        const rel = relative(ROOT, f);
        const ok = (rel === join('outbox', 'outbox.service.ts') && /export const OUTBOX_MAX_ATTEMPTS = 8;|^export \{ backoffMs/.test(line.trim()))
          || (rel === join('outbox', 'outbox-public.ts') && /^export \{ OutboxService, OUTBOX_MAX_ATTEMPTS/.test(line.trim()))
          || (rel === join('outbox', 'outbox-claim.ts') && /env\.OUTBOX_MAX_ATTEMPTS/.test(line));
        if (!ok) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
