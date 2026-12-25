import { SERVICE_HANDLE_EXPOSURE, MARKETPLACE_LOCAL_ONLY_HANDLES } from './owner-port-catalogue';
import { OwnerPortRemote, remoteServiceHandle } from './owner-port-clients';
import { SVC } from '../common/ports/service-handles';
import { PortError } from './port-contract';
import type { ConsentScopePort } from '../common/ports/consent-scope.port';

/** Provider handle-reads wave 5: contract consent.revoked-scope.v1 (@kiorly/contracts 2.20.0). One marketplace-served read that guards a sharing action: strict, fail closed, never `soft`. */
describe('consentScope: marketplace-served revoked-scope read for the provider', () => {
  it('is exposed as one read on the marketplace, no command, no soft default, with its own SVC token', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.consentScope;
    expect(ex.zone).toBe('MARKETPLACE'); expect(ex.read).toEqual(['isRevoked']); expect(ex.command).toEqual([]);
    expect(ex.soft).toBeUndefined(); expect(ex.bestEffort).toBeUndefined(); expect(ex.localNoop).toBeUndefined();
    expect(typeof (SVC as Record<string, unknown>).consentScope).toBe('symbol');
    expect(Object.values(SVC).filter((t) => t === SVC.consentScope)).toHaveLength(1);
    expect(MARKETPLACE_LOCAL_ONLY_HANDLES).not.toContain('consentScope');
  });

  it('remote client: isRevoked is a read routed to service-handle-marketplace with the handle key and the arguments, no idempotency key', async () => {
    const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
    const up = { call: async (port: string, op: string, input: any, key?: string) => { calls.push({ port, op, input, key }); return { revoked: false, asOf: '2027-03-04T09:12:44.000Z' }; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'consentScope') as unknown as ConsentScopePort;
    const input = { subs: ['acct-1', 'acct-2'], scope: 'LAB_RESULTS' as const };
    await expect(h.isRevoked(input)).resolves.toEqual({ revoked: false, asOf: '2027-03-04T09:12:44.000Z' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ port: 'service-handle-marketplace', op: 'read', input: { key: 'consentScope', method: 'isRevoked', args: [input] } });
    expect(calls[0].key).toBeUndefined();
  });

  it('an unreachable marketplace is a typed 503 (the consumer blocks the sharing): never a default "not revoked"', async () => {
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(down, 'consentScope') as unknown as ConsentScopePort;
    await expect(h.isRevoked({ subs: ['acct-1'], scope: 'LAB_RESULTS' })).rejects.toMatchObject({ status: 503 });
  });

  it('a refusal by the owner (400 too many accounts) is passed through, never turned into an answer', async () => {
    const bad = { call: async () => { throw new PortError(400, 'BAD_REQUEST'); } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(bad, 'consentScope') as unknown as ConsentScopePort;
    await expect(h.isRevoked({ subs: Array.from({ length: 11 }, (_, i) => `a${i}`), scope: 'LAB_RESULTS' })).rejects.toMatchObject({ status: 400 });
  });

  it('a method that is not exposed (a consent write) answers the typed 501 and never reaches the owner', () => {
    let reached = 0;
    const up = { call: async () => { reached++; return {}; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'consentScope') as unknown as Record<string, unknown>;
    expect(typeof h.isRevoked).toBe('function');
    for (const m of ['grant', 'revoke', 'setConsent', 'list']) expect(() => (h[m] as () => unknown)()).toThrow();
    expect(reached).toBe(0);
  });
});
