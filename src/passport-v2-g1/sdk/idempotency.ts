import { createHash } from 'node:crypto';
import { PassportSdkError } from './errors';

/** Idempotency: same key + same request returns the stored response and performs no second effect; same key + different request is IDEMPOTENCY_CONFLICT. Keys are scoped per organisation and operation. */
export interface IdempotencyRecord { requestHash: string; state: 'IN_PROGRESS' | 'DONE'; response?: unknown; createdAt: number }
export interface IdempotencyStore { get(scope: string): IdempotencyRecord | undefined; put(scope: string, r: IdempotencyRecord): void; delete(scope: string): void }
export class MemoryIdempotencyStore implements IdempotencyStore {
  private m = new Map<string, IdempotencyRecord>();
  get(s: string) { return this.m.get(s); } put(s: string, r: IdempotencyRecord) { this.m.set(s, r); } delete(s: string) { this.m.delete(s); }
  get size() { return this.m.size; }
}
export const KEY_PATTERN = /^[A-Za-z0-9_\-:.]{16,128}$/;
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
export const hashRequest = (op: string, body: unknown): string => createHash('sha256').update(`${op}\n${stableStringify(body)}`).digest('hex');

export async function withIdempotency<T>(store: IdempotencyStore, o: { orgRef: string; op: string; key: string | undefined; body: unknown; required: boolean }, run: () => Promise<T>): Promise<T> {
  if (!o.key) { if (o.required) throw new PassportSdkError('IDEMPOTENCY_KEY_REQUIRED'); return run(); }
  if (!KEY_PATTERN.test(o.key)) throw new PassportSdkError('VALIDATION_FAILED', { message: 'Idempotency-Key must be 16-128 URL-safe characters' });
  const scope = `${o.orgRef}|${o.op}|${o.key}`; const h = hashRequest(o.op, o.body);
  const seen = store.get(scope);
  if (seen) {
    if (seen.requestHash !== h) throw new PassportSdkError('IDEMPOTENCY_CONFLICT');
    if (seen.state === 'IN_PROGRESS') throw new PassportSdkError('IDEMPOTENCY_IN_PROGRESS');
    return seen.response as T;
  }
  store.put(scope, { requestHash: h, state: 'IN_PROGRESS', createdAt: Date.now() });
  try {
    const r = await run();
    store.put(scope, { requestHash: h, state: 'DONE', response: r, createdAt: Date.now() });
    return r;
  } catch (e) { store.delete(scope); throw e; }
}
export const newIdempotencyKey = (rand: () => string): string => `idem_${rand()}`.slice(0, 64).padEnd(16, '0');
