import { PortError, toPortError, wire } from './port-contract';
import type { PortStateStore } from './port-state-store';

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * A secret in an answer (a one-time code) must not sit in the stored copy. `redactStored` maps the answer to what is stored; `replayBody` maps the stored copy
 * to what a replay answers (the first call still answers the full body); `ttlMs` caps how long the stored copy lives (never above IDEMPOTENCY_TTL_MS).
 */
export interface IdempotencyOptions { redactStored?: (body: any) => unknown; replayBody?: (stored: any) => unknown; ttlMs?: number }
export interface ExecResult { status: number; body: unknown; replayed: boolean }

/**
 * One implementation of "same key, same body, same answer" used by BOTH adapters, so the contract tests prove identical behaviour in process and over HTTP.
 * Same key and body -> the stored answer (replayed). Same key, different body -> 409 IDEMPOTENCY_KEY_REUSED. Same key while the first call still runs -> 409
 * REQUEST_IN_FLIGHT (retryable). A definitive 4xx is stored too; a 5xx, an exception or a `cacheable: false` PortError (429) is not (the key is released so a retry runs again).
 */
export async function execIdempotent(store: PortStateStore, scope: string, key: string | undefined, hash: string, runRaw: () => Promise<unknown>, opts: IdempotencyOptions = {}): Promise<ExecResult> {
  const ttl = Math.min(IDEMPOTENCY_TTL_MS, Math.max(1_000, opts.ttlMs ?? IDEMPOTENCY_TTL_MS));
  const run = async () => { try { return await runRaw(); } catch (e) { throw toPortError(e); } };
  if (!key) return { status: 200, body: wire(await run()), replayed: false };
  const k = `idem:${scope}:${key}`;
  if (await store.claim(k, 5 * 60_000, { state: 'IN_FLIGHT', bodyHash: hash })) {
    try {
      const body = wire(await run());
      await store.write(k, { state: 'DONE', bodyHash: hash, status: 200, body: opts.redactStored ? wire(opts.redactStored(body)) : body }, ttl);
      return { status: 200, body, replayed: false };
    } catch (e) {
      if (e instanceof PortError && e.cacheable === false) { await store.release(k); throw e; } // a 429 is not an answer to keep: the next attempt runs again
      if (e instanceof PortError && e.status < 500) { await store.write(k, { state: 'DONE', bodyHash: hash, status: e.status, body: { code: e.code, extra: e.extra } }, ttl); throw e; }
      await store.release(k);
      throw e;
    }
  }
  const slot = await store.read(k);
  if (!slot || slot.state === 'IN_FLIGHT') throw new PortError(409, 'REQUEST_IN_FLIGHT');
  if (slot.bodyHash !== hash) throw new PortError(409, 'IDEMPOTENCY_KEY_REUSED');
  if (slot.status >= 400) { const b = slot.body as { code?: string; extra?: Record<string, unknown> }; throw new PortError(slot.status, b.code ?? 'PORT_REJECTED', undefined, b.extra); }
  return { status: slot.status, body: opts.replayBody ? wire(opts.replayBody(slot.body)) : slot.body, replayed: true };
}
