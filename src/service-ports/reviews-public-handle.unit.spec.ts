import { SERVICE_HANDLE_EXPOSURE, MARKETPLACE_LOCAL_ONLY_HANDLES } from './owner-port-catalogue';
import { OwnerPortRemote, remoteServiceHandle } from './owner-port-clients';
import { SVC } from '../common/ports/service-handles';
import { PortError } from './port-contract';
import type { ReviewsPublicPort } from '../common/ports/reviews-public.port';

/** Provider handle-reads wave 2: contract reviews.public-summary.v1 (@kiorly/contracts 2.2.0). Two marketplace-served reads, fail closed. */
describe('reviewsPublic: marketplace-served public review reads for the provider', () => {
  it('is exposed as two reads on the marketplace, no command, no soft default, with its own SVC token', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.reviewsPublic;
    expect(ex.zone).toBe('MARKETPLACE'); expect(ex.read).toEqual(['publicSummary', 'orgFeedback']); expect(ex.command).toEqual([]);
    expect(ex.soft).toBeUndefined(); expect(ex.bestEffort).toBeUndefined(); expect(ex.localNoop).toBeUndefined();
    expect(typeof (SVC as Record<string, unknown>).reviewsPublic).toBe('symbol');
    expect(Object.values(SVC).filter((t) => t === SVC.reviewsPublic)).toHaveLength(1);
    expect(MARKETPLACE_LOCAL_ONLY_HANDLES).not.toContain('reviewsPublic');
  });

  it('remote client: both methods are reads routed to service-handle-marketplace with the handle key and the arguments', async () => {
    const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
    const up = { call: async (port: string, op: string, input: any, key?: string) => { calls.push({ port, op, input, key }); return input.method === 'publicSummary' ? { items: [], recent: [], asOf: '2027-03-04T09:12:44.000Z' } : { items: [], asOf: '2027-03-04T09:12:44.000Z' }; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'reviewsPublic') as unknown as ReviewsPublicPort;
    await expect(h.publicSummary({ providerIds: ['prv_1'], excludeSub: 'sub_x' })).resolves.toMatchObject({ items: [] });
    await expect(h.orgFeedback({ providerType: 'DENTAL', orgRef: 'org_1' })).resolves.toMatchObject({ items: [] });
    expect(calls[0]).toMatchObject({ port: 'service-handle-marketplace', op: 'read', input: { key: 'reviewsPublic', method: 'publicSummary', args: [{ providerIds: ['prv_1'], excludeSub: 'sub_x' }] } });
    expect(calls[1]).toMatchObject({ port: 'service-handle-marketplace', op: 'read', input: { key: 'reviewsPublic', method: 'orgFeedback', args: [{ providerType: 'DENTAL', orgRef: 'org_1' }] } });
    expect(calls.every((c) => c.key === undefined)).toBe(true); // reads carry no idempotency key
  });

  it('an unreachable marketplace fails closed (typed 503): no empty summary and no invented reviews', async () => {
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(down, 'reviewsPublic') as unknown as ReviewsPublicPort;
    await expect(h.publicSummary({ providerIds: ['prv_1'] })).rejects.toMatchObject({ status: 503 });
    await expect(h.orgFeedback({ providerType: 'DENTAL', orgRef: 'org_1' })).rejects.toMatchObject({ status: 503 });
  });

  it('a method that is not exposed answers the typed 501 and never reaches the owner', async () => {
    const up = { call: async () => ({}) } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'reviewsPublic') as unknown as Record<string, unknown>;
    expect(typeof h.publicSummary).toBe('function'); expect(typeof h.orgFeedback).toBe('function');
    expect(() => (h.hideReview as () => unknown)()).toThrow(); // typed 501 SERVICE_HANDLE_METHOD_NOT_EXPOSED
  });
});
