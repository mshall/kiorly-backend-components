import { AUDIT_RECORDED_EVENT } from '../../common/audit-events';
import {
  AuditDrainGate, auditDrainProducer, auditDrainState, auditSealCutoff, DEFAULT_DRAIN_TIMEOUT_MS, isValidAuditDrainState, type AuditDrainProducer,
} from './audit-chain-drain';
import { AuditChainOwner } from './audit-chain-owner';

const client = (rows: unknown, spy = jest.fn()) => ({ spy, $queryRawUnsafe: async (...a: unknown[]) => { spy(...a); if (rows instanceof Error) throw rows; return rows as any; } });

describe('auditDrainState (P12-30, unbounded sibling of auditPendingBefore; SQL semantics on real PostgreSQL in audit-chain-owner.outbox-db.spec.ts)', () => {
  it('passes only the event type (no cutoff bound) and counts every non-SENT status including DEAD', async () => {
    const c = client([{ pending: 0, dead: 0, oldest: null }]);
    await auditDrainState(c);
    expect(c.spy).toHaveBeenCalledTimes(1);
    const [sql, type, ...rest] = c.spy.mock.calls[0];
    expect(type).toBe(AUDIT_RECORDED_EVENT);
    expect(rest).toEqual([]); // UNBOUNDED: no end-of-day parameter
    expect(sql).toContain(`"status" <> 'SENT'`);
    expect(sql).not.toContain('<= $2');
    expect(sql).toContain(`'{data,row,createdAt}'`);
  });

  it('maps counts (number/bigint/string) and oldest (ISO string or Date), null stays null', async () => {
    expect(await auditDrainState(client([{ pending: 10, dead: 2, oldest: '2026-03-01T01:00:00.000Z' }]))).toEqual({ pending: 10, dead: 2, oldest: '2026-03-01T01:00:00.000Z' });
    expect(await auditDrainState(client([{ pending: 3n, dead: '1', oldest: new Date('2026-03-01T01:00:00.000Z') }]))).toEqual({ pending: 3, dead: 1, oldest: '2026-03-01T01:00:00.000Z' });
    expect(await auditDrainState(client([{ pending: 0, dead: 0, oldest: null }]))).toEqual({ pending: 0, dead: 0, oldest: null });
    expect(await auditDrainState(client([{ pending: 1, dead: 0, oldest: null }]))).toEqual({ pending: 1, dead: 0, oldest: null });
  });

  it('rejects instead of reporting 0: query failure, no row, unusable counts, unusable oldest, missing client', async () => {
    await expect(auditDrainState(client(new Error('connection lost')))).rejects.toThrow('connection lost');
    await expect(auditDrainState(client([]))).rejects.toThrow(/no row/);
    for (const bad of [{ pending: 'x', dead: 0, oldest: null }, { pending: 1, dead: 2, oldest: null }, { pending: -1, dead: 0, oldest: null }, { pending: 1.5, dead: 0, oldest: null }]) {
      await expect(auditDrainState(client([bad]))).rejects.toThrow(/unusable/);
    }
    await expect(auditDrainState(client([{ pending: 1, dead: 0, oldest: 'garbage' }]))).rejects.toThrow(/unusable oldest/);
    await expect(auditDrainState({} as never)).rejects.toThrow(/queryRawUnsafe/);
  });

  it('auditDrainProducer registers a named producer whose state() is auditDrainState of that client', async () => {
    const c = client([{ pending: 2, dead: 0, oldest: '2026-03-01T01:00:00.000Z' }]);
    const p = auditDrainProducer('marketplace', c);
    expect(p.name).toBe('marketplace');
    expect(await p.state()).toEqual({ pending: 2, dead: 0, oldest: '2026-03-01T01:00:00.000Z' });
    expect(() => auditDrainProducer('', c)).toThrow(/name is required/);
    expect(() => auditDrainProducer('x', {} as never)).toThrow(/queryRawUnsafe/);
  });
});

describe('isValidAuditDrainState / AuditDrainGate (fail closed on every axis)', () => {
  it('accepts well-formed states and refuses negative, non-integer, dead > pending and unreadable oldest', () => {
    for (const ok of [{ pending: 0, dead: 0, oldest: null }, { pending: 2, dead: 2, oldest: '2026-03-01T01:00:00.000Z' }]) expect(isValidAuditDrainState(ok)).toBe(true);
    for (const bad of [null, undefined, [], 'x', { pending: -1, dead: 0, oldest: null }, { pending: 1.5, dead: 0, oldest: null }, { pending: 1, dead: 2, oldest: null }, { pending: 1, dead: 0, oldest: '' }, { pending: 1, dead: 0, oldest: 'nope' }, { pending: 1, dead: 0, oldest: 5 }]) expect(isValidAuditDrainState(bad as never)).toBe(false);
    expect(isValidAuditDrainState({ pending: 1, dead: 0, oldest: null })).toBe(true); // pending with no usable oldest is well formed (-> PENDING_DRAIN)
  });

  it('aggregates producers: sums pending/dead and takes the earliest oldest; pending with no usable oldest makes the aggregate oldest null', async () => {
    const gate = new AuditDrainGate([
      { name: 'a', state: async () => ({ pending: 2, dead: 1, oldest: '2026-03-01T10:00:00.000Z' }) },
      { name: 'b', state: async () => ({ pending: 3, dead: 0, oldest: '2026-03-01T09:00:00.000Z' }) },
    ]);
    expect(await gate.snapshot()).toEqual({ ok: true, state: { pending: 5, dead: 1, oldest: '2026-03-01T09:00:00.000Z' } });
    const held = new AuditDrainGate([
      { name: 'a', state: async () => ({ pending: 2, dead: 0, oldest: '2026-03-01T10:00:00.000Z' }) },
      { name: 'b', state: async () => ({ pending: 1, dead: 0, oldest: null }) },
    ]);
    expect(await held.snapshot()).toEqual({ ok: true, state: { pending: 3, dead: 0, oldest: null } });
    const clean = new AuditDrainGate([{ name: 'a', state: async () => ({ pending: 0, dead: 0, oldest: null }) }]);
    expect(await clean.snapshot()).toEqual({ ok: true, state: { pending: 0, dead: 0, oldest: null } });
    // a clean producer's oldest is ignored when another producer is pending
    const mixed = new AuditDrainGate([
      { name: 'clean', state: async () => ({ pending: 0, dead: 0, oldest: '2020-01-01T00:00:00.000Z' }) },
      { name: 'busy', state: async () => ({ pending: 1, dead: 0, oldest: '2026-03-01T10:00:00.000Z' }) },
    ]);
    expect(await mixed.snapshot()).toEqual({ ok: true, state: { pending: 1, dead: 0, oldest: '2026-03-01T10:00:00.000Z' } });
  });

  it('empty registry, throw, timeout and unusable answers are unavailable (never 0 pending)', async () => {
    expect(await new AuditDrainGate([]).snapshot()).toEqual({ ok: false, unavailable: ['<no audit producer registered>'] });
    expect(await new AuditDrainGate([{ name: 'x', state: async () => { throw new Error('boom'); } }]).snapshot()).toEqual({ ok: false, unavailable: ['x'] });
    expect(await new AuditDrainGate([{ name: 'slow', state: () => new Promise(() => undefined) }], { timeoutMs: 20 }).snapshot()).toEqual({ ok: false, unavailable: ['slow'] });
    for (const bad of [{ pending: -1, dead: 0, oldest: null }, { pending: 1, dead: 2, oldest: null }, { pending: 1, dead: 0, oldest: 'nope' }, { pending: 1.5, dead: 0, oldest: null }, null]) {
      expect(await new AuditDrainGate([{ name: 'bad', state: async () => bad as never }]).snapshot()).toEqual({ ok: false, unavailable: ['bad'] });
    }
    // one unavailable producer fails the whole snapshot even when the others are clean
    expect(await new AuditDrainGate([
      { name: 'good', state: async () => ({ pending: 0, dead: 0, oldest: null }) },
      { name: 'bad', state: async () => { throw new Error('down'); } },
    ]).snapshot()).toEqual({ ok: false, unavailable: ['bad'] });
    expect(DEFAULT_DRAIN_TIMEOUT_MS).toBe(3000);
    expect(() => new AuditDrainGate([], { timeoutMs: 0 })).toThrow(/timeoutMs/);
  });
});

describe('auditSealCutoff (strictly before the oldest pending/dead audit event)', () => {
  const NOW = new Date('2026-03-01T12:00:00.000Z');
  const M = 60_000;
  it('clean drain: cutoff = now - marginMs', () => {
    expect(auditSealCutoff(NOW, M, { pending: 0, dead: 0, oldest: null })).toEqual({ ok: true, cutoff: new Date('2026-03-01T11:59:00.000Z') });
    expect(auditSealCutoff(NOW, 0, { pending: 0, dead: 0, oldest: null })).toEqual({ ok: true, cutoff: NOW });
  });
  it('pending/dead event earlier than now - margin: cutoff = oldest - 1 ms (never passes the oldest pending row)', () => {
    const oldest = '2026-03-01T11:58:00.000Z';
    expect(auditSealCutoff(NOW, M, { pending: 10, dead: 0, oldest })).toEqual({ ok: true, cutoff: new Date('2026-03-01T11:57:59.999Z') });
    expect(auditSealCutoff(NOW, M, { pending: 1, dead: 1, oldest })).toEqual({ ok: true, cutoff: new Date('2026-03-01T11:57:59.999Z') });
  });
  it('pending newer than now - margin: the margin still wins (min of the two bounds)', () => {
    const oldest = '2026-03-01T11:59:30.000Z';
    expect(auditSealCutoff(NOW, M, { pending: 1, dead: 0, oldest })).toEqual({ ok: true, cutoff: new Date('2026-03-01T11:59:00.000Z') });
  });
  it('same millisecond as the margin cutoff: held strictly before it (oldest - 1 ms), not at it', () => {
    expect(auditSealCutoff(NOW, M, { pending: 1, dead: 0, oldest: '2026-03-01T11:59:00.000Z' })).toEqual({ ok: true, cutoff: new Date('2026-03-01T11:58:59.999Z') });
  });
  it('pending with no usable oldest -> PENDING_DRAIN with the state attached (no cutoff invented)', () => {
    expect(auditSealCutoff(NOW, M, { pending: 2, dead: 1, oldest: null })).toEqual({ ok: false, reason: 'PENDING_DRAIN', pendingDrain: { pending: 2, dead: 1, oldest: null } });
  });
  it('rejects an invalid now, margin or state', () => {
    expect(() => auditSealCutoff(new Date('nope'), M, { pending: 0, dead: 0, oldest: null })).toThrow(/valid Date/);
    expect(() => auditSealCutoff('x' as never, M, { pending: 0, dead: 0, oldest: null })).toThrow(/valid Date/);
    expect(() => auditSealCutoff(NOW, -1, { pending: 0, dead: 0, oldest: null })).toThrow(/marginMs/);
    expect(() => auditSealCutoff(NOW, Number.NaN, { pending: 0, dead: 0, oldest: null })).toThrow(/marginMs/);
    expect(() => auditSealCutoff(NOW, M, { pending: -1, dead: 0, oldest: null })).toThrow(/not usable/);
  });
});

describe('Q-715 slice 3: AuditChainOwner.drainSnapshot (whole-chain drain read for the age-alert op)', () => {
  const producer = (name: string, state: () => Promise<{ pending: number; dead: number; oldest: string | null }>): AuditDrainProducer => ({ name, state });
  it('returns the aggregate whole-chain state (owner outbox + every registered producer) without touching the database', async () => {
    const db = { $queryRawUnsafe: jest.fn(async () => { throw new Error('must not read here'); }) } as never;
    const owner = new AuditChainOwner(db, [
      producer('owner', async () => ({ pending: 2, dead: 1, oldest: '2026-12-30T02:00:00.000Z' })),
      producer('marketplace', async () => ({ pending: 3, dead: 0, oldest: '2026-12-30T01:00:00.000Z' })),
    ]);
    await expect(owner.drainSnapshot()).resolves.toEqual({ ok: true, state: { pending: 5, dead: 1, oldest: '2026-12-30T01:00:00.000Z' } });
    expect((db as { $queryRawUnsafe: jest.Mock }).$queryRawUnsafe).not.toHaveBeenCalled();
  });
  it('a failing producer is reported unavailable (names only); no producers is unavailable too — never a fake OK state', async () => {
    const owner = new AuditChainOwner({} as never, [
      producer('owner', async () => ({ pending: 1, dead: 0, oldest: null })),
      producer('marketplace', async () => { throw new Error('down'); }),
    ]);
    await expect(owner.drainSnapshot()).resolves.toEqual({ ok: false, unavailable: ['marketplace'] });
    await expect(new AuditChainOwner({} as never, []).drainSnapshot()).resolves.toEqual({ ok: false, unavailable: ['<no audit producer registered>'] });
  });
});
