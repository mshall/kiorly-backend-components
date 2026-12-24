import { SERVICE_HANDLE_EXPOSURE, MARKETPLACE_LOCAL_ONLY_HANDLES } from './owner-port-catalogue';
import { OwnerPortRemote, remoteServiceHandle } from './owner-port-clients';
import { SVC } from '../common/ports/service-handles';
import { PortError } from './port-contract';
import type { AnalyticsAggregatePort } from '../common/ports/analytics-aggregate.port';

/** Provider handle-reads wave 3: contract analytics.event.v1 (@kiorly/contracts 2.3.0). One marketplace-served read, fail closed. */
describe('analyticsAggregate: marketplace-served analytics counts for the provider', () => {
  it('is exposed as one read on the marketplace, no command, no soft default, with its own SVC token', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.analyticsAggregate;
    expect(ex.zone).toBe('MARKETPLACE'); expect(ex.read).toEqual(['aggregate']); expect(ex.command).toEqual([]);
    expect(ex.soft).toBeUndefined(); expect(ex.bestEffort).toBeUndefined(); expect(ex.localNoop).toBeUndefined();
    expect(typeof (SVC as Record<string, unknown>).analyticsAggregate).toBe('symbol');
    expect(Object.values(SVC).filter((t) => t === SVC.analyticsAggregate)).toHaveLength(1);
    expect(MARKETPLACE_LOCAL_ONLY_HANDLES).not.toContain('analyticsAggregate');
  });

  it('remote client: aggregate is a read routed to service-handle-marketplace with the handle key and the arguments', async () => {
    const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
    const up = { call: async (port: string, op: string, input: any, key?: string) => { calls.push({ port, op, input, key }); return { totals: [], groups: [], asOf: '2027-03-04T09:12:44.000Z' }; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'analyticsAggregate') as unknown as AnalyticsAggregatePort;
    const input = { since: '2027-02-01T00:00:00.000Z', markets: ['EG'], names: ['results_viewed'] };
    await expect(h.aggregate(input)).resolves.toMatchObject({ totals: [], groups: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ port: 'service-handle-marketplace', op: 'read', input: { key: 'analyticsAggregate', method: 'aggregate', args: [input] } });
    expect(calls[0].key).toBeUndefined(); // reads carry no idempotency key
  });

  it('an unreachable marketplace fails closed (typed 503): no zero counts passed off as real', async () => {
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(down, 'analyticsAggregate') as unknown as AnalyticsAggregatePort;
    await expect(h.aggregate({ since: '2027-02-01T00:00:00.000Z' })).rejects.toMatchObject({ status: 503 });
  });

  it('a method that is not exposed (an analytics write) answers the typed 501 and never reaches the owner', async () => {
    let reached = 0;
    const up = { call: async () => { reached++; return {}; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'analyticsAggregate') as unknown as Record<string, unknown>;
    expect(typeof h.aggregate).toBe('function');
    expect(() => (h.track as () => unknown)()).toThrow(); // typed 501 SERVICE_HANDLE_METHOD_NOT_EXPOSED
    expect(reached).toBe(0);
  });
});
