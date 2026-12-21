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

  it('a duplicate registration reaches the owner: identical register calls get distinct keys (the unique key answers 409), only linkAccount replays by hash', async () => {
    calls.length = 0;
    await reg.registerPractitioner(u, { licenceNumber: 'L1' } as never); await reg.registerPractitioner(u, { licenceNumber: 'L1' } as never);
    await reg.registerFacility(u, { market: 'EG' } as never); await reg.registerFacility(u, { market: 'EG' } as never);
    expect(calls[0].key).not.toBe(calls[1].key);
    expect(calls[2].key).not.toBe(calls[3].key);
    expect(calls[0].key).toMatch(/^registry:registerPractitioner:[0-9a-f-]{36}$/);
    calls.length = 0;
    await reg.linkAccount(undefined as never, 'p1', 's1'); await reg.linkAccount(undefined as never, 'p1', 's1');
    expect(calls[0].key).toBe(calls[1].key);
    expect(calls[0].key).toMatch(/^registry:linkAccount:[0-9a-f]{40}$/);
    calls.length = 0;
    await reg.setStatus(u, 'facility', 'f1', 'VERIFIED', 'r'); await reg.setStatus(u, 'facility', 'f1', 'VERIFIED', 'r');
    expect(calls[0].key).not.toBe(calls[1].key); // VERIFIED, SUSPENDED, VERIFIED again must execute each time
  });

  it('with an owner that replays by idempotency key, two identical registrations from two clients: the second is refused with 409', async () => {
    const stored = new Map<string, unknown>(); const rows = new Set<string>();
    const owner: any = { call: async (_p: string, _o: string, input: any, key?: string) => {
      if (key && stored.has(key)) return stored.get(key);
      const lic = JSON.stringify(input.args); if (rows.has(lic)) throw Object.assign(new Error('PRACTITIONER_ALREADY_REGISTERED'), { status: 409 });
      rows.add(lic); const out = { id: `pr_${rows.size}` }; if (key) stored.set(key, out); return out;
    } };
    const a = remoteProviderRegistry(owner); const b = remoteProviderRegistry(owner);
    await expect(a.registerPractitioner(u, { licenceNumber: 'L1' } as never)).resolves.toMatchObject({ id: 'pr_1' });
    await expect(b.registerPractitioner(u, { licenceNumber: 'L1' } as never)).rejects.toMatchObject({ status: 409 });
  });
});
