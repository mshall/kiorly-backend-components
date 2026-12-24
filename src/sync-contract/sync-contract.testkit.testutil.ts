import { createSyncWriter, MemorySyncUnitOfWork } from './sync-contract-public';
import type { HeaderBag, MemorySyncTransaction, ResourceRef, SyncOutcome, SyncWriteRequest, WriteContext, WriteResult } from './sync-contract-public';

/** Fakes and a concurrency harness for the sync-contract suite. SYNTHETIC data only. Not exported. */
export class FakeClock { constructor(public t = 1_800_000_000_000) {} now = () => this.t; advance(ms: number) { this.t += ms; } }
export const DAY = 24 * 60 * 60 * 1000;
export const SCOPE = { tenantId: 'tenant-a', principalId: 'user-1' } as const;
export const REC: ResourceRef = { type: 'encounter', id: 'enc-1' };
export const OP_ID = 'op-0123456789abcdef-0001';

export const hdr = (key: string | undefined = OP_ID, base?: string, sync = true): HeaderBag => ({
  ...(key ? { 'Idempotency-Key': key } : {}), ...(sync ? { 'X-Kiorly-Sync-Contract': '1' } : {}), ...(base ? { 'X-Kiorly-Base-Revision': base } : {}),
});

/** A tiny product: one `encounter` record, a conditional write, and a counter of how many times a write really ran. */
export function makeProduct(opts: { yieldInside?: boolean; clinical?: boolean } = {}) {
  const clock = new FakeClock();
  const uow = new MemorySyncUnitOfWork();
  const observed: unknown[] = [];
  const writer = createSyncWriter<MemorySyncTransaction>({ unitOfWork: uow, now: clock.now, onOutcome: (o) => observed.push(o) });
  const stats = { writes: 0, lockCalls: 0 };
  const tick = () => new Promise<void>((r) => setImmediate(r));
  const edit = (note: string) => async (ctx: WriteContext<MemorySyncTransaction>): Promise<WriteResult> => {
    stats.writes += 1;
    if (opts.yieldInside) await tick();
    const rev = ctx.snapshot === null ? ctx.tx.resources.insert(REC, { note }) : ctx.tx.resources.updateIfRevision(REC, ctx.expectedRevision as string, { note });
    // A conditional write that matches no row is a conflict, never an overwrite.
    if (!rev) return { outcome: 'conflict', code: 'REVISION_MISMATCH' };
    return { outcome: 'applied', revision: rev, body: { id: REC.id, note } };
  };
  const req = (over: Partial<SyncWriteRequest> & { key?: string; base?: string } = {}): SyncWriteRequest => ({
    scope: SCOPE, headers: hdr(over.key ?? OP_ID, over.base), method: 'PATCH', path: '/encounters/enc-1', body: { note: 'n1' }, resource: REC, clinical: opts.clinical ?? true, ...over,
    ...(over.headers ? {} : { headers: hdr(over.key ?? OP_ID, over.base) }),
  });
  const apply = (over: Parameters<typeof req>[0] = {}, note = 'n1'): Promise<SyncOutcome> => writer.apply(req(over), edit(note));
  return { clock, uow, writer, stats, observed, req, apply, edit, tick };
}

/** Runs `n` copies of `fn` truly at the same time (all started before any is awaited). */
export const runConcurrently = <T>(n: number, fn: (i: number) => Promise<T>): Promise<T[]> => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
