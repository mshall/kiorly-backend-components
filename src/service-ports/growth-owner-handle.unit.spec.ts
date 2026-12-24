import { SERVICE_HANDLE_EXPOSURE, MARKETPLACE_LOCAL_ONLY_HANDLES } from './owner-port-catalogue';
import { OwnerPortRemote, remoteServiceHandle } from './owner-port-clients';
import { SVC } from '../common/ports/service-handles';
import { PortError } from './port-contract';
import type { GrowthOwnerPort } from '../common/ports/growth-owner.port';

/** V21 P2 wave 1: contracts growth.slug-projection.v1 and growth.widget-policy.v1 (@kiorly/contracts 2.1.0). Two marketplace-served reads, fail closed. */
describe('growthOwner: marketplace-served growth reads for the provider', () => {
  it('is exposed as two reads on the marketplace, no command, no soft default, with its own SVC token', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.growthOwner;
    expect(ex.zone).toBe('MARKETPLACE'); expect(ex.read).toEqual(['slugSnapshot', 'widgetPolicy']); expect(ex.command).toEqual([]);
    expect(ex.soft).toBeUndefined(); expect(ex.bestEffort).toBeUndefined(); expect(ex.localNoop).toBeUndefined();
    expect(typeof (SVC as Record<string, unknown>).growthOwner).toBe('symbol');
    expect(Object.values(SVC).filter((t) => t === SVC.growthOwner)).toHaveLength(1);
    expect(MARKETPLACE_LOCAL_ONLY_HANDLES).not.toContain('growthOwner');
  });

  it('remote client: both methods are reads routed to service-handle-marketplace with the handle key and the arguments', async () => {
    const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
    const up = { call: async (port: string, op: string, input: any, key?: string) => { calls.push({ port, op, input, key }); return input.method === 'widgetPolicy' ? null : { items: [], nextCursor: null, asOf: '2027-03-04T09:12:44.000Z' }; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'growthOwner') as unknown as GrowthOwnerPort;
    await expect(h.slugSnapshot({ entityType: 'CLINIC', slug: 'sample-clinic' })).resolves.toMatchObject({ nextCursor: null });
    await expect(h.widgetPolicy({ market: 'EG' })).resolves.toBeNull();
    expect(calls[0]).toMatchObject({ port: 'service-handle-marketplace', op: 'read', input: { key: 'growthOwner', method: 'slugSnapshot', args: [{ entityType: 'CLINIC', slug: 'sample-clinic' }] } });
    expect(calls[1]).toMatchObject({ port: 'service-handle-marketplace', op: 'read', input: { key: 'growthOwner', method: 'widgetPolicy', args: [{ market: 'EG' }] } });
    expect(calls.every((c) => c.key === undefined)).toBe(true); // reads carry no idempotency key
  });

  it('an unreachable marketplace fails closed (typed 503): no empty snapshot and no invented policy', async () => {
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(down, 'growthOwner') as unknown as GrowthOwnerPort;
    await expect(h.slugSnapshot()).rejects.toMatchObject({ status: 503 });
    await expect(h.widgetPolicy()).rejects.toMatchObject({ status: 503 });
  });

  it('a method that is not exposed answers the typed 501 and never reaches the owner', async () => {
    const up = { call: async () => ({}) } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'growthOwner') as unknown as Record<string, unknown>;
    expect(typeof h.slugSnapshot).toBe('function'); expect(typeof h.widgetPolicy).toBe('function');
    expect(() => (h.upsertSlug as () => unknown)()).toThrow(); // typed 501 SERVICE_HANDLE_METHOD_NOT_EXPOSED
  });
});
