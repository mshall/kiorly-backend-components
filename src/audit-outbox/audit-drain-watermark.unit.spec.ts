import { AUDIT_RECORDED_EVENT } from './audit-event.contract';
import { auditPendingBefore, drainVerdict } from './audit-drain-watermark';

const client = (rows: unknown, spy = jest.fn()) => ({ spy, $queryRawUnsafe: async (...a: unknown[]) => { spy(...a); if (rows instanceof Error) throw rows; return rows as any; } });
const END = new Date('2026-03-01T23:59:59.999Z');

describe('auditPendingBefore (T8, mapping and fail-closed; the SQL semantics run on a real Postgres in audit-extends.outbox-db.spec.ts)', () => {
  it('passes the event type and the ISO cut-off as parameters (no string interpolation of values)', async () => {
    const c = client([{ pending: 0, dead: 0, oldest: null }]);
    await auditPendingBefore(c, END);
    const [sql, type, cutoff] = c.spy.mock.calls[0];
    expect(type).toBe(AUDIT_RECORDED_EVENT); expect(cutoff).toBe('2026-03-01T23:59:59.999Z');
    expect(sql).not.toContain(AUDIT_RECORDED_EVENT); expect(sql).not.toContain('2026-03-01');
    expect(sql).toContain(`"status" <> 'SENT'`); // every unfinished status counts, not a list of three
  });
  it('maps counts (number, bigint, string) and the oldest createdAt', async () => {
    expect(await auditPendingBefore(client([{ pending: 10, dead: 2, oldest: '2026-03-01T01:00:00.000Z' }]), END)).toEqual({ pending: 10, dead: 2, oldest: '2026-03-01T01:00:00.000Z' });
    expect(await auditPendingBefore(client([{ pending: 3n, dead: '1', oldest: null }]), END)).toEqual({ pending: 3, dead: 1, oldest: null });
  });
  it('rejects instead of reporting 0: query failure, no row, unusable numbers, bad cut-off', async () => {
    await expect(auditPendingBefore(client(new Error('connection lost')), END)).rejects.toThrow('connection lost');
    await expect(auditPendingBefore(client([]), END)).rejects.toThrow(/no row/);
    await expect(auditPendingBefore(client([{ pending: 'x', dead: 0, oldest: null }]), END)).rejects.toThrow(/unusable/);
    await expect(auditPendingBefore(client([{ pending: 1, dead: 2, oldest: null }]), END)).rejects.toThrow(/unusable/);
    await expect(auditPendingBefore(client([{ pending: -1, dead: 0, oldest: null }]), END)).rejects.toThrow(/unusable/);
    await expect(auditPendingBefore(client([{ pending: 0, dead: 0, oldest: null }]), new Date('nope'))).rejects.toThrow(/valid Date/);
    await expect(auditPendingBefore(client([{ pending: 0, dead: 0, oldest: null }]), '2026-03-01' as never)).rejects.toThrow(/valid Date/);
  });
  it('verdict: seal only at 0 pending; a DEAD event is pending, so it blocks the seal', () => {
    expect(drainVerdict({ pending: 0, dead: 0, oldest: null })).toBe('SEAL');
    expect(drainVerdict({ pending: 10, dead: 0, oldest: 'x' })).toBe('PENDING_DRAIN');
    expect(drainVerdict({ pending: 1, dead: 1, oldest: 'x' })).toBe('PENDING_DRAIN');
  });
});
