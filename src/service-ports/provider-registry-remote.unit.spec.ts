import { SERVICE_HANDLE_EXPOSURE } from './owner-port-catalogue';
import { remoteProviderRegistry } from './provider-registry-remote';
import { decodeWire } from './port-wire-codec';

const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
const remote: any = { call: async (port: string, op: string, input: any, key?: string) => { calls.push({ port, op, input, key }); return true; } };
const reg = remoteProviderRegistry(remote);
const u: any = { sub: 'u1', roles: ['OPS'], email: 'x@example.test', extra: 'must not cross' };
beforeEach(() => { calls.length = 0; });

describe('remoteProviderRegistry (intent 2, caller side)', () => {
  it('every method it calls is exposed by the owner, reads as reads and commands as commands', async () => {
    const ex = SERVICE_HANDLE_EXPOSURE.providerRegistry;
    await reg.check({ practitionerId: 'p', facilityId: 'f', procedureId: null, market: 'EG' }, new Date(0));
    await reg.affiliationsFor('f');
    await reg.assertEligible({ secret: 'db' }, { accountSub: 's', facilityId: 'f', procedureId: null, market: 'EG' }, new Date(0));
    await reg.registerPractitioner(u, {}); await reg.registerFacility(u, {}); await reg.setStatus(u, 'facility', 'f', 'VERIFIED', 'r');
    await reg.requestAffiliation(u, 'p', 'f'); await reg.decideAffiliation(u, 'f', 'a', 'ACTIVE'); await reg.grantPrivilege(u, 'f', 'a', { procedureId: 'x', evidenceRef: 'e' });
    await reg.endAffiliation(u, 'a', 'REVOKED', 'r'); await reg.linkAccount({ secret: 'db' }, 'p', 's');
    expect(calls).toHaveLength(11);
    for (const c of calls) {
      expect(c.port).toBe('service-handle-provider');
      expect((ex[c.op === 'read' ? 'read' : 'command'] as readonly string[]).includes(c.input.method)).toBe(true);
    }
    expect(ex.bestEffort).toBeUndefined();
  });

  it('never sends the caller transaction client and sends only { sub, roles } as the actor', async () => {
    await reg.linkAccount({ secret: 'db' }, 'p', 's'); await reg.assertEligible({ secret: 'db' }, { accountSub: 's', facilityId: 'f', procedureId: null, market: 'EG' }, new Date(0));
    await reg.registerFacility(u, { market: 'EG' });
    expect(JSON.stringify(calls)).not.toContain('"secret"');
    expect(decodeWire(calls[0].input.args)).toEqual(['p', 's']);
    expect((decodeWire(calls[2].input.args) as any[])[0]).toEqual({ sub: 'u1', roles: ['OPS'] });
    expect(JSON.stringify(calls[2])).not.toContain('must not cross');
  });

  it('create-like commands replay by a business hash; state changes that can repeat use a key per logical call', async () => {
    await reg.registerFacility(u, { market: 'EG' }); await reg.registerFacility(u, { market: 'EG' }); await reg.registerFacility(u, { market: 'AE' });
    expect(calls[0].key).toBe(calls[1].key);
    expect(calls[0].key).not.toBe(calls[2].key);
    expect(calls[0].key).toMatch(/^registry:registerFacility:[0-9a-f]{40}$/);
    calls.length = 0;
    await reg.setStatus(u, 'facility', 'f1', 'VERIFIED', 'r'); await reg.setStatus(u, 'facility', 'f1', 'VERIFIED', 'r');
    expect(calls[0].key).not.toBe(calls[1].key); // VERIFIED, SUSPENDED, VERIFIED again must execute each time
  });
});
