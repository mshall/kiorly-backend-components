import { AuditChainSealTimer, AUDIT_CHAIN_TIMER_ACTOR, AUDIT_CHAIN_TIMER_INTERVAL_MS, type AuditChainSealAlert } from './audit-chain-timer';
import type { AuditChainSealResult } from './audit-chain-contract';

const sealed: AuditChainSealResult = { sealed: true, seq: 1, rows: 2, upTo: new Date('2026-03-01T10:00:00.000Z'), chainHash: 'h', chain: 'comms' };

function harness(result: () => Promise<AuditChainSealResult>) {
  const alerts: AuditChainSealAlert[] = [];
  const logs: string[] = [];
  const seal = jest.fn(async (_input?: any) => result());
  const timer = new AuditChainSealTimer({ seal }, { onAlert: (a) => { alerts.push(a); }, log: (m) => { logs.push(m); } });
  return { timer, alerts, logs, seal };
}

describe('P12-30 owner-side AuditChainSealTimer (A10: a failed or held seal surfaces; never warn-only, never drops a row)', () => {
  const T = new Date('2026-03-01T12:00:00.000Z');

  it('defaults: chain comms, actor system:comms, hourly interval, 60 s margin; a sealed tick is quiet', async () => {
    expect(AUDIT_CHAIN_TIMER_ACTOR).toBe('system:comms');
    expect(AUDIT_CHAIN_TIMER_INTERVAL_MS).toBe(3_600_000);
    const h = harness(async () => sealed);
    const r = await h.timer.tick(T);
    expect(r).toEqual(sealed);
    expect(h.seal).toHaveBeenCalledWith({ chain: 'comms', actor: 'system:comms', marginMs: 60_000, now: expect.any(Function) });
    const arg = h.seal.mock.calls[0][0];
    expect(arg.now().toISOString()).toBe(T.toISOString());
    expect(h.alerts).toEqual([]);
    expect(h.logs).toEqual([]);
    expect(h.timer.failureCount).toBe(0);
    expect(h.timer.heldCount).toBe(0);
  });

  it('NOTHING_TO_SEAL is the normal quiet outcome (no alert, no counter)', async () => {
    const h = harness(async () => ({ sealed: false, reason: 'NOTHING_TO_SEAL', seq: 0, chain: 'comms' }));
    await h.timer.tick(T);
    expect(h.alerts).toEqual([]);
    expect(h.timer.failureCount + h.timer.heldCount).toBe(0);
  });

  it('a held seal (PENDING_DRAIN, DRAIN_UNAVAILABLE, CONFLICT) increments heldCount, logs at error level and calls onAlert', async () => {
    for (const reason of ['PENDING_DRAIN', 'DRAIN_UNAVAILABLE', 'CONFLICT'] as const) {
      const res: AuditChainSealResult = reason === 'PENDING_DRAIN'
        ? { sealed: false, reason, seq: 0, chain: 'comms', pendingDrain: { pending: 1, dead: 0, oldest: null } }
        : reason === 'DRAIN_UNAVAILABLE'
          ? { sealed: false, reason, seq: 0, chain: 'comms', unavailableProducers: ['marketplace'] }
          : { sealed: false, reason, seq: 2, chain: 'comms' };
      const h = harness(async () => res);
      await h.timer.tick(T);
      expect(h.timer.heldCount).toBe(1);
      expect(h.timer.failureCount).toBe(0);
      expect(h.alerts).toEqual([expect.objectContaining({ kind: 'SEAL_HELD', chain: 'comms', reason, at: T.toISOString() })]);
      expect(h.logs.some((l) => l.includes('SEAL_HELD') && l.includes(reason))).toBe(true);
    }
  });

  it('a rejected seal is never swallowed warn-only: failureCount + SEAL_FAILED alert + error log; tick resolves null; the next tick retries and seals', async () => {
    let fail = true;
    const h = harness(async () => { if (fail) throw new Error('database down'); return sealed; });
    const first = await h.timer.tick(T);
    expect(first).toBeNull();
    expect(h.timer.failureCount).toBe(1);
    expect(h.timer.heldCount).toBe(0);
    expect(h.alerts).toEqual([expect.objectContaining({ kind: 'SEAL_FAILED', chain: 'comms', reason: 'database down', at: T.toISOString() })]);
    expect(h.logs.some((l) => l.includes('SEAL_FAILED') && l.includes('database down'))).toBe(true);
    fail = false;
    const second = await h.timer.tick(new Date(T.getTime() + 3_600_000));
    expect(second).toEqual(sealed);
    expect(h.timer.failureCount).toBe(1);
    expect(h.alerts).toHaveLength(1);
    expect(h.seal).toHaveBeenCalledTimes(2); // retried, nothing deleted or rewritten by the timer
  });

  it('a throwing onAlert hook never stops the timer (logged, tick still resolves)', async () => {
    const seal = jest.fn(async (): Promise<AuditChainSealResult> => { throw new Error('boom'); });
    const logs: string[] = [];
    const timer = new AuditChainSealTimer({ seal }, { onAlert: () => { throw new Error('alert sink down'); }, log: (m) => { logs.push(m); } });
    await expect(timer.tick(T)).resolves.toBeNull();
    expect(timer.failureCount).toBe(1);
    expect(logs.some((l) => l.includes('alert hook failed'))).toBe(true);
  });

  it('options are validated and configurable (chain, actor, interval, margin)', async () => {
    expect(() => new AuditChainSealTimer(null as never)).toThrow(/owner with seal/);
    expect(() => new AuditChainSealTimer({ seal: jest.fn() }, { chain: 'bogus' as never })).toThrow(/audit chain must be one of/);
    expect(() => new AuditChainSealTimer({ seal: jest.fn() }, { actor: ' ' })).toThrow(/actor/);
    expect(() => new AuditChainSealTimer({ seal: jest.fn() }, { intervalMs: 0 })).toThrow(/intervalMs/);
    expect(() => new AuditChainSealTimer({ seal: jest.fn() }, { marginMs: -1 })).toThrow(/marginMs/);
    const seen: any[] = [];
    const timer = new AuditChainSealTimer({ seal: async (i) => { seen.push(i); return sealed; } }, { chain: 'kiorly', actor: 'sa1', intervalMs: 1000, marginMs: 5 });
    await timer.tick(T);
    expect(seen[0]).toMatchObject({ chain: 'kiorly', actor: 'sa1', marginMs: 5 });
  });

  it('onModuleInit registers one interval (default hourly, unref) and onModuleDestroy clears it', () => {
    const handle: any = { unref: jest.fn() };
    const setSpy = jest.spyOn(global, 'setInterval' as never).mockReturnValue(handle as never);
    const clearSpy = jest.spyOn(global, 'clearInterval' as never).mockReturnValue(undefined as never);
    try {
      const t = new AuditChainSealTimer({ seal: jest.fn() }, { intervalMs: 1234 });
      t.onModuleInit(); t.onModuleInit();
      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(setSpy.mock.calls[0][1]).toBe(1234);
      expect(typeof setSpy.mock.calls[0][0]).toBe('function');
      expect(handle.unref).toHaveBeenCalled();
      t.onModuleDestroy(); t.onModuleDestroy();
      expect(clearSpy).toHaveBeenCalledTimes(1);
    } finally { setSpy.mockRestore(); clearSpy.mockRestore(); }
  });
});
