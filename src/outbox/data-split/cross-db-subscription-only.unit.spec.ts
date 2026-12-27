/** P12-19 B4 gate 1: the subscription-only claim filter (pure parts; the end-to-end delivery topology is audit-outbox/audit-delivery-topology.outbox-db.spec.ts). */
import { AUDIT_RECORDED_EVENT } from '../../audit-outbox/audit-event.contract';
import { claimBatch, expireExhaustedOutboxLeases } from '../outbox-claim';
import { CrossDbEvents, XDB_SUBSCRIPTION_ONLY_TYPES } from './cross-db-events';

const crossDb = () => new CrossDbEvents({ register: jest.fn() } as never, {} as never);
const spy = () => { const calls: Array<{ sql: string; params: unknown[] }> = []; return { calls, client: { $queryRawUnsafe: (async (sql: string, ...params: unknown[]) => { calls.push({ sql, params }); return []; }) as never } }; };

describe('XDB_SUBSCRIPTION_ONLY_TYPES', () => {
  it('names exactly the audit event (the literal in the outbox layer must equal the contract constant)', () => {
    expect([...XDB_SUBSCRIPTION_ONLY_TYPES]).toEqual([AUDIT_RECORDED_EVENT]);
  });
  it('unsubscribedOnlyTypes lists the type until THIS process subscribes to it; another type or another consumer name does not change that', () => {
    const c = crossDb();
    expect(c.unsubscribedOnlyTypes()).toEqual([AUDIT_RECORDED_EVENT]);
    c.subscribe({ type: 'xdb.other.v1', consumer: 'x', db: 'PLATFORM', handler: async () => undefined });
    expect(c.unsubscribedOnlyTypes()).toEqual([AUDIT_RECORDED_EVENT]);
    c.subscribe({ type: AUDIT_RECORDED_EVENT, consumer: 'audit-owner', db: 'PLATFORM', handler: async () => undefined });
    expect(c.unsubscribedOnlyTypes()).toEqual([]);
  });
});

describe('excludeTypes in the claim SQL (additive: absent or empty is byte for byte the old statement)', () => {
  const base = { limit: 10, leaseMs: 1000, owner: 'o', token: 't', target: 'only-xdb' as const };
  it.each([true, false])('claimBatch fair=%s: absent and empty produce identical SQL and parameters; a list adds one NOT (type = ANY) clause and one parameter', async (fair) => {
    const a = spy(); const b = spy(); const c = spy();
    await claimBatch(a.client, { ...base, fair });
    await claimBatch(b.client, { ...base, fair, excludeTypes: [] });
    await claimBatch(c.client, { ...base, fair, excludeTypes: [AUDIT_RECORDED_EVENT] });
    expect(b.calls[0]).toEqual(a.calls[0]);
    expect(c.calls[0].sql).toContain('AND NOT (type = ANY($');
    expect(c.calls[0].params.length).toBe(a.calls[0].params.length + 1);
    expect(c.calls[0].params).toContainEqual([AUDIT_RECORDED_EVENT]);
    expect(a.calls[0].sql).not.toContain('NOT (type = ANY');
  });
  it('expireExhaustedOutboxLeases: same rule, and it composes with the include list', async () => {
    const a = spy(); const b = spy(); const c = spy();
    await expireExhaustedOutboxLeases(a.client, 8, 'only-xdb');
    await expireExhaustedOutboxLeases(b.client, 8, 'only-xdb', undefined, []);
    await expireExhaustedOutboxLeases(c.client, 8, 'only-xdb', ['a'], ['b']);
    expect(b.calls[0]).toEqual(a.calls[0]);
    expect(c.calls[0].sql).toContain('type = ANY(') ; expect(c.calls[0].sql).toContain('NOT (type = ANY(');
    expect(c.calls[0].params).toEqual(expect.arrayContaining([['a'], ['b']]));
  });
});
