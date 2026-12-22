import { SERVICE_HANDLE_EXPOSURE, MARKETPLACE_LOCAL_ONLY_HANDLES } from './owner-port-catalogue';
import { OwnerPortRemote, remoteServiceHandle } from './owner-port-clients';
import { OwnerPortHandlers } from './owner-port-handlers';
import { SVC } from '../common/ports/service-handles';
import { VERSIONED_CONFIG } from '../common/ports/versioned-config.port';
import { PortError } from './port-contract';
import { AVAILABILITY_DECISIONS } from '../common/ports/availability.port';
import { RECORDS_RELAY } from '../common/ports/records-relay.port';
import { BOOKING_GROWTH, SPONSORED_DISCOUNT_PORT, SPONSORED_PAY_PORT } from '../common/ports/growth.port';

/** Every marketplace-owned handle the provider bridge stands in for (apps/api/src/marketplace-bridge/marketplace-handles.ts in kiorly-provider-services). */
const PROVIDER_BRIDGE_STUBS = ['availability', 'passportLaunch', 'trust', 'feedback', 'surgicalCare', 'records', 'configReaders', 'policyNow', 'fraudScorer', 'versionedConfig', 'availabilityDecisions', 'recordsRelay', 'bookingGrowth', 'growthRevenue', 'sponsoredDiscount', 'sponsoredPay', 'opsTrust'];

describe('marketplace-owned handles over the signed port', () => {
  it('catalogue completeness: every bridge stub is exposed or explicitly local-only', () => {
    for (const k of PROVIDER_BRIDGE_STUBS) {
      const exposed = SERVICE_HANDLE_EXPOSURE[k]?.zone === 'MARKETPLACE';
      expect([k, exposed || MARKETPLACE_LOCAL_ONLY_HANDLES.includes(k)]).toEqual([k, true]);
    }
    for (const k of MARKETPLACE_LOCAL_ONLY_HANDLES) expect(SERVICE_HANDLE_EXPOSURE[k]).toBeUndefined();
  });

  it('every exposed marketplace handle resolves to a real SVC token, and VERSIONED_CONFIG is the same symbol as SVC.versionedConfig', () => {
    for (const [k, ex] of Object.entries(SERVICE_HANDLE_EXPOSURE)) if (ex.zone === 'MARKETPLACE') expect(['symbol', 'string']).toContain(typeof (ex.token ?? (SVC as Record<string, unknown>)[k]));
    expect(VERSIONED_CONFIG).toBe(SVC.versionedConfig);
  });

  it('commands carry a business key; the same call replays, a different call does not', () => {
    const w = SERVICE_HANDLE_EXPOSURE.trust.wire!.complain;
    const a = w(['s1', { category: 'RUDE', body: 'x' }]).businessKey, b = w(['s1', { category: 'RUDE', body: 'x' }]).businessKey, c = w(['s1', { category: 'RUDE', body: 'y' }]).businessKey;
    expect(a).toBe(b); expect(a).not.toBe(c);
    for (const [k, ex] of Object.entries(SERVICE_HANDLE_EXPOSURE)) if (ex.zone === 'MARKETPLACE') for (const m of ex.command) expect([k, m, typeof ex.wire?.[m]]).toEqual([k, m, 'function']);
  });

  it('the review invitation is keyed per booking (DEFECT-13): a retry or a second path converges on one invitation, another booking is a new one', () => {
    const w = SERVICE_HANDLE_EXPOSURE.trust.wire!.onInvitationEligible;
    expect(w([{ externalReference: 'b1', occurredAt: '2026-12-22T10:00:00Z' }]).businessKey).toBe('review-invite:b1');
    expect(w([{ externalReference: 'b1', occurredAt: '2026-12-22T11:00:00Z' }]).businessKey).toBe('review-invite:b1');
    expect(w([{ externalReference: 'b2' }]).businessKey).not.toBe('review-invite:b1');
    expect(SERVICE_HANDLE_EXPOSURE.trust.command).toContain('onInvitationEligible');
  });

  it('the surgical schedule handle is provider-owned: a reserve converges per hold and state, an extend per target time, a release runs each time', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.surgicalSchedule; const w = ex.wire!;
    expect(ex.zone).toBe('PROVIDER'); expect(ex.command).toEqual(['reserve', 'extend', 'release']);
    const h = { caseId: 'c1', holdId: 'h1', confirmed: false };
    expect(w.reserve([h]).businessKey).toBe('surgical-reserve:c1:h1:H');
    expect(w.reserve([{ ...h, confirmed: true }]).businessKey).toBe('surgical-reserve:c1:h1:C');
    expect(w.reserve([h]).businessKey).toBe(w.reserve([{ ...h, startsAt: new Date() }]).businessKey);
    const t = new Date('2026-12-22T10:00:00Z');
    expect(w.extend(['c1', 'h1', t]).businessKey).toBe(`surgical-extend:c1:h1:${t.getTime()}`);
    expect(w.release(['c1']).businessKey).not.toBe(w.release(['c1']).businessKey);
    expect(typeof (SVC as Record<string, unknown>).surgicalSchedule).toBe('symbol');
  });

  it('surgicalSchedule over the provider port: keyed commands replay with the same key, an unreachable provider is a typed 503 (fail closed, no soft default), a release of an unknown hold is just a keyed call', async () => {
    const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
    const up = { call: async (port: string, op: string, input: any, key?: string) => { calls.push({ port, op, input, key }); return undefined; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'surgicalSchedule') as { reserve(h: unknown): Promise<void>; release(c: string): Promise<void> };
    const hold = { caseId: 'c1', holdId: 'h1', confirmed: false };
    await h.reserve(hold); await h.reserve({ ...hold });
    expect(calls[0]).toMatchObject({ port: 'service-handle-provider', op: 'command', input: { key: 'surgicalSchedule', method: 'reserve' } });
    expect(calls[0].key).toBe(calls[1].key);
    await h.release('never-held'); expect(calls[2].input.method).toBe('release');
    expect(SERVICE_HANDLE_EXPOSURE.surgicalSchedule.soft).toBeUndefined();
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    const d = remoteServiceHandle(down, 'surgicalSchedule') as { reserve(h: unknown): Promise<void>; extend(c: string, h: string, u: Date): Promise<void>; release(c: string): Promise<void> };
    for (const f of [() => d.reserve(hold), () => d.extend('c1', 'h1', new Date()), () => d.release('c1')]) await expect(f()).rejects.toMatchObject({ status: 503, code: 'PORT_NETWORK' });
  });

  it('providerCredentials (DEFECT-17): the credential decision is a db-free marketplace-served read; an unreachable marketplace fails closed (typed 503, no soft default)', async () => {
    const calls: Array<{ port: string; op: string; input: any }> = [];
    const up = { call: async (port: string, op: string, input: any) => { calls.push({ port, op, input }); return []; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'providerCredentials') as { blockingReasonsFor(s: unknown[], at: Date): Promise<unknown>; assertCredentialsAllow(q: unknown, at: Date): Promise<unknown> };
    await h.blockingReasonsFor([{ kind: 'FACILITY', id: 'f1' }], new Date()); await h.assertCredentialsAllow({ accountSub: 'sub1' }, new Date());
    expect(calls.map((c) => [c.port, c.op, c.input.method])).toEqual([['service-handle-marketplace', 'read', 'blockingReasonsFor'], ['service-handle-marketplace', 'read', 'assertCredentialsAllow']]);
    expect(SERVICE_HANDLE_EXPOSURE.providerCredentials.soft).toBeUndefined(); expect(SERVICE_HANDLE_EXPOSURE.providerCredentials.command).toEqual([]);
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    await expect((remoteServiceHandle(down, 'providerCredentials') as { assertCredentialsAllow(q: unknown, at: Date): Promise<unknown> }).assertCredentialsAllow({}, new Date())).rejects.toMatchObject({ status: 503, code: 'PORT_NETWORK' });
  });

  it('providerCredentials eligibility: a licence suspended in the marketplace denies on the provider side (the owner 409 travels as an ApiError), reinstated allows, marketplace down denies', async () => {
    let suspended = true;
    const owner = { call: async (_p: string, _o: string, i: any) => { if (i.method === 'assertCredentialsAllow' && suspended) throw new PortError(409, 'IDENTITY_CREDENTIAL_NOT_VALID', 'licence suspended', { reasons: ['LICENCE_SUSPENDED'] }); return i.method === 'blockingReasonsFor' ? [] : undefined; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(owner, 'providerCredentials') as { assertCredentialsAllow(q: unknown, at: Date): Promise<unknown> };
    await expect(h.assertCredentialsAllow({ accountSub: 's' }, new Date())).rejects.toMatchObject({ status: 409, code: 'IDENTITY_CREDENTIAL_NOT_VALID' });
    suspended = false; await expect(h.assertCredentialsAllow({ accountSub: 's' }, new Date())).resolves.toBeUndefined();
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    await expect((remoteServiceHandle(down, 'providerCredentials') as { assertCredentialsAllow(q: unknown, at: Date): Promise<unknown> }).assertCredentialsAllow({}, new Date())).rejects.toMatchObject({ status: 503 });
  });

  it('reviewGuard: the provider serves the self-review check; the owner 403 SELF_REVIEW travels as an ApiError and an unreachable provider fails closed (typed 503)', async () => {
    const owner = { call: async (port: string, op: string, i: any) => { if (i.key !== 'reviewGuard' || i.method !== 'check' || op !== 'read' || port !== 'service-handle-provider') throw new Error('wrong route'); if (i.args[0].sub === 'sub_doc') throw new PortError(403, 'SELF_REVIEW', 'You cannot review yourself or a place you work for'); } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(owner, 'reviewGuard') as { check(r: unknown): Promise<unknown> };
    await expect(h.check({ sub: 'sub_doc', providerType: 'CLINIC_DOCTOR', providerRef: 'p1' })).rejects.toMatchObject({ status: 403, code: 'SELF_REVIEW' });
    await expect(h.check({ sub: 'sub_other', providerType: 'CLINIC_DOCTOR', providerRef: 'p1' })).resolves.toBeUndefined();
    expect(SERVICE_HANDLE_EXPOSURE.reviewGuard.soft).toBeUndefined(); expect(SERVICE_HANDLE_EXPOSURE.reviewGuard.command).toEqual([]); expect(typeof (SVC as Record<string, unknown>).reviewGuard).toBe('symbol');
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    await expect((remoteServiceHandle(down, 'reviewGuard') as { check(r: unknown): Promise<unknown> }).check({})).rejects.toMatchObject({ status: 503 });
  });

  it('organizationRegistry (DEFECT-18): resolveMapping is a db-free provider-served read (registry records are provider-owned) and fails closed when the provider is down', async () => {
    const calls: Array<{ port: string; op: string; input: any }> = [];
    const up = { call: async (port: string, op: string, input: any) => { calls.push({ port, op, input }); return 'canon_1'; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'organizationRegistry') as { resolveMapping(t: string, p: string, l: string): Promise<unknown> };
    await expect(h.resolveMapping('FACILITY', 'SURGICAL_CARE', 'fac_9')).resolves.toBe('canon_1');
    expect(calls[0]).toMatchObject({ port: 'service-handle-provider', op: 'read', input: { key: 'organizationRegistry', method: 'resolveMapping' } });
    expect(typeof (SVC as Record<string, unknown>).organizationRegistry).toBe('symbol');
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    await expect((remoteServiceHandle(down, 'organizationRegistry') as { resolveMapping(t: string, p: string, l: string): Promise<unknown> }).resolveMapping('FACILITY', 'P', 'x')).rejects.toMatchObject({ status: 503 });
  });

  it('DEFECT-19: the rewards reserve key is per logical call, so a second checkout of the same booking with identical input after a release reserves again, while releases stay per call', () => {
    const w = SERVICE_HANDLE_EXPOSURE.rewards.wire!; const input = { sub: 's', bookingId: 'b1', amountMinor: 500 };
    const k1 = w.reserveForDeposit([input]).businessKey; const k2 = w.reserveForDeposit([{ ...input }]).businessKey;
    expect(k1).toMatch(/^rewards-reserve:b1:/); expect(k1).not.toBe(k2);
    expect(w.releaseForBooking(['b1', 'r']).businessKey).not.toBe(w.releaseForBooking(['b1', 'r']).businessKey);
  });

  it('remote client: a read and a keyed command go to service-handle-marketplace; an unreachable marketplace rejects (fail closed, no default value)', async () => {
    const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
    const up = { call: async (port: string, op: string, input: any, key?: string) => { calls.push({ port, op, input, key }); return { ok: true }; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'availability') as { assertBookingOpen(m: string): Promise<unknown> };
    await h.assertBookingOpen('EG');
    expect(calls[0]).toMatchObject({ port: 'service-handle-marketplace', op: 'read', input: { key: 'availability', method: 'assertBookingOpen' } });
    await (remoteServiceHandle(up, 'trust') as { complain(s: string, i: unknown): Promise<unknown> }).complain('s1', { category: 'RUDE', body: 'x' });
    expect(calls[1]).toMatchObject({ port: 'service-handle-marketplace', op: 'command' });
    expect(calls[1].key).toMatch(/^handle:trust.complain:trust-complain:/);
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    await expect((remoteServiceHandle(down, 'availability') as { publicDecision(m: string): Promise<unknown> }).publicDecision('EG')).rejects.toBeDefined();
    await expect((remoteServiceHandle(down, 'versionedConfig') as { resolve(k: string): Promise<unknown> }).resolve('pay')).rejects.toBeDefined();
  });

  it('feedback.registerGuard (a callback) is a local no-op on the remote client, never a wire call or a 501', async () => {
    const calls: unknown[] = [];
    const up = { call: async (...a: unknown[]) => { calls.push(a); return {}; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'feedback') as { registerGuard(fn: () => void): unknown };
    expect(h.registerGuard(() => undefined)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('callee side: the marketplace serves an exposed read over the registry, refuses an unexposed method and a command on the read op', async () => {
    const registered = new Map<string, (i: any) => Promise<unknown>>();
    const registry = { register: (port: string, op: string, fn: (i: any) => Promise<unknown>) => registered.set(`${port}.${op}`, fn) };
    const availability = { assertBookingOpen: jest.fn(async () => undefined), hidden: jest.fn() };
    const prev = process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_SERVE; process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_SERVE = 'true';
    try {
      new OwnerPortHandlers(registry as never, { get: (t: unknown) => (t === SVC.availability ? availability : undefined) } as never).onModuleInit();
      const read = registered.get('service-handle-marketplace.read')!;
      await expect(read({ key: 'availability', method: 'assertBookingOpen', args: ['EG'] })).resolves.toBeNull(); // void answers null, never undefined (the client rejects an absent result)
      expect(availability.assertBookingOpen).toHaveBeenCalledWith('EG');
      await expect(read({ key: 'availability', method: 'hidden', args: [] })).rejects.toBeDefined();
      await expect(read({ key: 'trust', method: 'complain', args: ['s', {}] })).rejects.toBeDefined(); // a command is not a read
    } finally { if (prev === undefined) delete process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_SERVE; else process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_SERVE = prev; }
  });

  it('DEFECT-08: port tokens (RECORDS_RELAY, AVAILABILITY_DECISIONS, BOOKING_GROWTH) are served and bound under their own token', () => {
    expect(SERVICE_HANDLE_EXPOSURE.recordsRelay.token).toBe(RECORDS_RELAY);
    expect(SERVICE_HANDLE_EXPOSURE.availabilityDecisions.token).toBe(AVAILABILITY_DECISIONS);
    expect(SERVICE_HANDLE_EXPOSURE.bookingGrowth.token).toBe(BOOKING_GROWTH);
    const key = SERVICE_HANDLE_EXPOSURE.recordsRelay.wire!.storeLabResult([{ orderId: 'o1', reportId: 'r1', reportVersion: 2 }]).businessKey;
    expect(key).toBe('lab-result:o1:r1:2');
    expect(() => SERVICE_HANDLE_EXPOSURE.recordsRelay.wire!.storeLabResult([{}])).toThrow();
  });

  it('opsStaff: a console user is reported to the marketplace under the OPS_STAFF token, keyed per user and window, and an unreachable marketplace never fails the caller', async () => {
    expect(SERVICE_HANDLE_EXPOSURE.opsStaff.zone).toBe('MARKETPLACE');
    const w = SERVICE_HANDLE_EXPOSURE.opsStaff.wire!.register;
    expect(w([{ sub: 's1' }]).businessKey).toBe(w([{ sub: 's1', name: 'other field' }]).businessKey);
    expect(w([{ sub: 's1' }]).businessKey).not.toBe(w([{ sub: 's2' }]).businessKey);
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    await expect((remoteServiceHandle(down, 'opsStaff') as { register(u: unknown): Promise<unknown> }).register({ sub: 's1' })).resolves.toBeUndefined();
    const up = { call: async () => true } as unknown as OwnerPortRemote;
    await expect((remoteServiceHandle(up, 'opsStaff') as { register(u: unknown): Promise<unknown> }).register({ sub: 's1' })).resolves.toBe(true);
  });

  it('GRW-P2-S: the sponsored discount and sponsored pay ports are served under their own token, keyed by booking, and fail closed', async () => {
    expect(SERVICE_HANDLE_EXPOSURE.sponsoredDiscount.token).toBe(SPONSORED_DISCOUNT_PORT);
    expect(SERVICE_HANDLE_EXPOSURE.sponsoredPay.token).toBe(SPONSORED_PAY_PORT);
    const w = SERVICE_HANDLE_EXPOSURE.sponsoredDiscount.wire!;
    expect(w.reserveForConfirm([{ id: 'b1', startsAt: new Date(0) }]).businessKey).toBe('sponsored-reserve:b1');
    expect(w.releaseForBooking(['b1', 'BOOKING_CALL_FAILED']).businessKey).toBe('sponsored-release:b1');
    expect(w.onClinicAnswer(['b1', { applied: true }]).businessKey).toBe(w.onClinicAnswer(['b1', { applied: true }]).businessKey);
    expect(w.onClinicAnswer(['b1', { applied: true }]).businessKey).not.toBe(w.onClinicAnswer(['b1', { applied: false }]).businessKey);
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    const d = remoteServiceHandle(down, 'sponsoredDiscount') as Record<string, (...a: unknown[]) => Promise<unknown>>;
    await expect(d.reserveForConfirm({ id: 'b1' })).rejects.toBeDefined();
    await expect(d.releaseForBooking('b1')).rejects.toBeDefined();
    const p = remoteServiceHandle(down, 'sponsoredPay') as Record<string, (...a: unknown[]) => Promise<unknown>>;
    await expect(p.lineForDeposit('b1')).rejects.toBeDefined();
    await expect(p.payoutHoldMinor('b1', 100)).rejects.toBeDefined();
  });

  it('DEFECT-08: recordsRelay fails closed (503), bookingGrowth is explicitly soft and answers its documented default', async () => {
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    await expect((remoteServiceHandle(down, 'recordsRelay') as { storeLabResult(i: unknown): Promise<unknown> }).storeLabResult({ orderId: 'o', reportId: 'r', reportVersion: 1 })).rejects.toBeDefined();
    await expect((remoteServiceHandle(down, 'recordsRelay') as { prescriptionForOrder(a: string, b: string): Promise<unknown> }).prescriptionForOrder('s', 'r')).rejects.toBeDefined();
    const g = remoteServiceHandle(down, 'bookingGrowth') as Record<string, (...a: unknown[]) => Promise<unknown>>;
    await expect(g.forConfirm('b1')).resolves.toEqual({});
    await expect(g.decide('b1')).resolves.toEqual({});
    await expect(g.onIntent({ id: 'b1' }, 'EG')).resolves.toBeUndefined();
    await expect(g.fact('BookingConfirmed', { id: 'b1' }, 'EG')).resolves.toBeUndefined();
    await expect(g.onCompleted('b1')).resolves.toBeUndefined();
    const soft = Object.entries(SERVICE_HANDLE_EXPOSURE).filter(([, e]) => e.soft).map(([k]) => k);
    expect(soft).toEqual(['bookingGrowth', 'productGrowth', 'opsStaff']); // the only optional-enrichment handles (attribution, never a gate); every other marketplace handle fails closed
  });

  it('DEFECT-08: a booking growth command is keyed by the booking', async () => {
    const calls: Array<{ key?: string }> = [];
    const up = { call: async (_p: string, _o: string, _i: unknown, key?: string) => { calls.push({ key }); return {}; } } as unknown as OwnerPortRemote;
    await (remoteServiceHandle(up, 'bookingGrowth') as { onIntent(b: unknown, m: string): Promise<unknown> }).onIntent({ id: 'b9' }, 'EG');
    expect(calls[0].key).toBe('handle:bookingGrowth.onIntent:growth-intent:b9');
  });

  it('DEFECT-08: the config maker-checker commands are keyed, activateDue is not exposed', () => {
    const e = SERVICE_HANDLE_EXPOSURE.versionedConfig;
    expect([...e.command]).toEqual(['createDraft', 'submit', 'approve', 'reject']);
    const actor = { sub: 'u1', roles: ['super_admin'] };
    expect(e.wire!.approve([actor, 'v1']).businessKey).toBe('cfg-approve:v1:u1');
    expect(e.wire!.submit([actor, 'v1']).businessKey).toBe('cfg-submit:v1');
    const a = e.wire!.createDraft([actor, { kind: 'K', payload: { x: 1 } }]).businessKey;
    expect(a).toBe(e.wire!.createDraft([actor, { kind: 'K', payload: { x: 1 } }]).businessKey);
    expect(a).not.toBe(e.wire!.createDraft([actor, { kind: 'K', payload: { x: 2 } }]).businessKey);
    expect(e.command).not.toContain('activateDue');
  });
});
