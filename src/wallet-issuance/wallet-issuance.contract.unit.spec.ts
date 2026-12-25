import { adapterConformanceProblems, createFakeIssuerAdapter, createMemoryWalletStore, createTemplateRegistry, createWalletIssuanceService, DEFAULT_TEMPLATES, WALLET_PASS_STATES, WALLET_PASS_TRANSITIONS,
  canWalletTransition, isWalletTerminalState, WalletIssuanceError, type PassRecord, type WalletActor, type WalletPassState } from './wallet-issuance-public';
import { PEPPER, counterRandom, drive, harness, patient, staff, type Harness } from './wallet-issuance.testkit.testutil';
import { createMemoryRateLimiter } from '../share-token/rate-limiter';

const code = async (p: Promise<unknown>): Promise<string> => { try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof WalletIssuanceError ? e.code : `OTHER:${String(e)}`; } };
const SYS = (tenant = 'ten_a'): WalletActor => ({ tenantId: tenant, actorId: 'sys', role: 'SYSTEM' });
const stateOf = async (h: Harness, id: string): Promise<WalletPassState> => (await h.store.getPass(id))!.state;

describe('lifecycle on the contracts transition table', () => {
  it('walks create -> authorize -> sign -> distribute -> install -> active and emits one event per step, each a legal transition', async () => {
    const h = harness();
    const { pass } = await drive(h, 'active');
    expect(pass.state).toBe('ACTIVE');
    const evs = h.store.outbox.filter((e) => e.type === 'WalletPassStateChanged');
    expect(evs.map((e) => e.data.toState)).toEqual(['DRAFTED', 'AUTHORIZED', 'SIGNED', 'DISTRIBUTED', 'INSTALL_REPORTED', 'ACTIVE']);
    for (const e of evs) if (e.data.fromState) expect(canWalletTransition(e.data.fromState as WalletPassState, e.data.toState as WalletPassState)).toBe(true);
    expect(evs.every((e) => e.aggregateId === pass.ref)).toBe(true);
  });

  it('DISTRIBUTED never goes straight to ACTIVE: a client report is a claim', async () => {
    const h = harness(); const { pass, actor } = await drive(h, 'distribute');
    expect(await code(h.svc.confirmActive(pass.passId, staff('ten_a', 's', { role: 'SYSTEM' })))).toBe('WALLET_ILLEGAL_TRANSITION');
    expect(await stateOf(h, pass.passId)).toBe('DISTRIBUTED');
    expect(await code(h.svc.update(pass.passId, staff(), { fields: {} }))).toBe('WALLET_ILLEGAL_TRANSITION');
    await h.svc.reportInstall(pass.passId, actor);
    expect((await h.svc.confirmActive(pass.passId, SYS())).state).toBe('ACTIVE');
  });

  it('first barcode use promotes INSTALL_REPORTED to ACTIVE; a plain check does not', async () => {
    const h = harness(); const { pass } = await drive(h, 'install');
    expect(await h.svc.check('ten_a', pass.ref)).toMatchObject({ valid: true, state: 'INSTALL_REPORTED' });
    expect(await h.svc.check('ten_a', pass.ref, undefined, { recordUse: true })).toMatchObject({ valid: true, state: 'ACTIVE' });
    expect(await stateOf(h, pass.passId)).toBe('ACTIVE');
  });

  // Generic invariant over EVERY state and EVERY operation: the resulting state is the same, or reachable by the table (update is the two-step ACTIVE -> UPDATED -> ACTIVE).
  const seed = async (h: Harness, state: WalletPassState): Promise<PassRecord> => {
    const t = h.clock.now();
    const rec: PassRecord = { passId: `wpa_${'0'.repeat(25)}${WALLET_PASS_STATES.indexOf(state).toString(32)}`, ref: `kq2_${'0'.repeat(25)}${WALLET_PASS_STATES.indexOf(state).toString(32)}`, tenantId: 'ten_a', subjectRef: 'sub_1', templateId: 'membership', templateVersion: 1, provider: 'fake', region: 'EG', deviceClass: 'ios', state, revision: 1, distribution: 'wallet', fields: {}, createdAt: t, expiresAt: t + 86_400_000, createdBy: 'act_sub_1', idempotencyKey: `seed_${state}`, requestHash: 'x', artifact: state === 'SIGNED' ? 'fake:artifact:seed' : null, providerVoid: 'NONE', replacedByRef: null, endedReason: isWalletTerminalState(state) ? 'SEED' : null, correlationId: 'cor_1' };
    expect(await h.store.commit({ writes: [{ record: rec, expected: null }], events: [], audit: [] })).toBe(true);
    return rec;
  };
  const OPS: Record<string, (h: Harness, p: PassRecord) => Promise<unknown>> = {
    authorize: (h, p) => h.svc.authorize(p.passId, patient()),
    sign: (h, p) => h.svc.sign(p.passId, patient()),
    reportInstall: (h, p) => h.svc.reportInstall(p.passId, patient()),
    confirmActive: (h, p) => h.svc.confirmActive(p.passId, SYS()),
    update: (h, p) => h.svc.update(p.passId, staff(), { fields: {} }),
    replace: (h, p) => h.svc.replace(p.passId, patient(), { idempotencyKey: 'rep_1' }),
    revoke: (h, p) => h.svc.revoke(p.passId, patient(), 'CONSENT_WITHDRAWN'),
  };
  const cases = WALLET_PASS_STATES.flatMap((s) => Object.keys(OPS).map((op) => [s, op] as const));
  it.each(cases)('from %s, %s never makes an illegal move and never reopens a terminal pass', async (from, op) => {
    const h = harness(); const p = await seed(h, from);
    await code(OPS[op](h, p));
    const after = await stateOf(h, p.passId);
    if (after !== from) {
      const twoStep = from === 'ACTIVE' && after === 'ACTIVE';
      expect(twoStep || canWalletTransition(from, after)).toBe(true);
    }
    if (isWalletTerminalState(from)) expect(after).toBe(from);
  });
});

describe('tenant isolation and subject binding', () => {
  it('another tenant cannot see, authorize, sign, revoke or list a pass: every answer is NOT_FOUND, same as unknown', async () => {
    const h = harness(); const { pass } = await drive(h, 'authorize');
    const other = staff('ten_b', 'staff_b', { canRevokeAny: true });
    const unknownId = 'wpa_' + '1'.repeat(26);
    for (const fn of [(id: string) => h.svc.get(id, other), (id: string) => h.svc.authorize(id, other), (id: string) => h.svc.sign(id, other), (id: string) => h.svc.revoke(id, other, 'ADMIN_ACTION'), (id: string) => h.svc.reportInstall(id, other)]) {
      expect(await code(fn(pass.passId))).toBe('WALLET_NOT_FOUND');
      expect(await code(fn(unknownId))).toBe('WALLET_NOT_FOUND');
    }
    expect(await code(h.svc.revokeByRef(pass.ref, other, 'ADMIN_ACTION'))).toBe('WALLET_NOT_FOUND');
    expect(await stateOf(h, pass.passId)).toBe('AUTHORIZED');
    expect(await h.store.isRevoked('ten_a', pass.ref)).toBe(false);
    expect(await h.svc.revocations(other, 0)).toEqual([]);
  });

  it('point of use: a foreign reference is indistinguishable from a missing one', async () => {
    const h = harness(); const { pass } = await drive(h, 'active');
    expect(await h.svc.check('ten_b', pass.ref)).toEqual({ valid: false, reason: 'unknown' });
    expect(await h.svc.check('ten_b', 'kq2_' + '2'.repeat(26))).toEqual({ valid: false, reason: 'unknown' });
    expect(await h.svc.check('ten_a', pass.ref)).toMatchObject({ valid: true });
    expect(await h.svc.check('ten_a', 'not-a-reference')).toEqual({ valid: false, reason: 'unknown' });
  });

  it('a subject cannot act on another subject pass in the same tenant (same NOT_FOUND)', async () => {
    const h = harness(); const { pass } = await drive(h, 'authorize');
    expect(await code(h.svc.sign(pass.passId, patient('sub_2')))).toBe('WALLET_NOT_FOUND');
    expect(await code(h.svc.revoke(pass.passId, patient('sub_2'), 'CONSENT_WITHDRAWN'))).toBe('WALLET_NOT_FOUND');
    expect(await code(h.svc.create(h.input({ actor: patient('sub_2'), subjectRef: 'sub_1', idempotencyKey: 'k2' })))).toBe('WALLET_INVALID_INPUT');
  });

  it('a distribution token is bound to tenant, subject and device class', async () => {
    const h = harness(); const { token } = await drive(h, 'sign');
    const t = token!;
    for (const bind of [{ tenantId: 'ten_b', subjectRef: 'sub_1', deviceClass: 'ios' as const }, { tenantId: 'ten_a', subjectRef: 'sub_2', deviceClass: 'ios' as const }, { tenantId: 'ten_a', subjectRef: 'sub_1', deviceClass: 'android' as const }]) {
      expect(await code(h.svc.consumeDistribution(t, bind))).toBe('WALLET_TOKEN_INVALID');
    }
    // wrong bindings did not burn the token: the right holder still redeems it once
    const ok = await h.svc.consumeDistribution(t, { tenantId: 'ten_a', subjectRef: 'sub_1', deviceClass: 'ios' });
    expect(ok.pass.state).toBe('DISTRIBUTED');
  });
});

describe('issuance authorization', () => {
  it('requires recorded consent, the product authorizer decision, and a step-up for identity templates', async () => {
    const h = harness({ authorizer: { canIssue: async (r) => r.actor.actorId !== 'blocked' } });
    const p1 = await h.svc.create(h.input({ templateId: 'patient_identity_ref', idempotencyKey: 'a1' }));
    expect(await code(h.svc.authorize(p1.passId, { ...patient(), stepUp: false }))).toBe('WALLET_NOT_AUTHORIZED');
    expect(await code(h.svc.authorize(p1.passId, { ...patient(), consent: false }))).toBe('WALLET_NOT_AUTHORIZED');
    expect(await code(h.svc.authorize(p1.passId, { ...patient(), actorId: 'blocked' }))).toBe('WALLET_NOT_AUTHORIZED');
    expect(await stateOf(h, p1.passId)).toBe('DRAFTED');
    expect((await h.svc.authorize(p1.passId, patient())).state).toBe('AUTHORIZED');
  });
  it('a throwing authorizer denies (no default allow)', async () => {
    const h = harness({ authorizer: { canIssue: async () => { throw new Error('down'); } } });
    const p = await h.svc.create(h.input());
    expect(await code(h.svc.authorize(p.passId, patient()))).toBe('WALLET_NOT_AUTHORIZED');
  });
  it('a subject cannot update template data; revoke needs the subject, the creator or canRevokeAny', async () => {
    const h = harness(); const { pass } = await drive(h, 'active');
    expect(await code(h.svc.update(pass.passId, patient(), { fields: {} }))).toBe('WALLET_NOT_AUTHORIZED');
    expect(await code(h.svc.revoke(pass.passId, staff('ten_a', 'other_staff'), 'STAFF_ACTION'))).toBe('WALLET_NOT_AUTHORIZED');
    expect((await h.svc.revoke(pass.passId, staff('ten_a', 'other_staff', { canRevokeAny: true }), 'STAFF_ACTION')).pass.state).toBe('REVOKED');
  });
});

describe('revocation', () => {
  it('puts the reference on the authoritative list in the same commit, BEFORE the provider void; a revoked pass is never reusable', async () => {
    const h = harness();
    const seenAtVoid: boolean[] = [];
    const orig = h.adapter.revoke!;
    h.adapter.revoke = async (r) => { seenAtVoid.push(await h.store.isRevoked(r.tenantId, r.ref)); return orig(r); };
    const { pass, actor } = await drive(h, 'active');
    const out = await h.svc.revoke(pass.passId, actor, 'CONSENT_WITHDRAWN');
    expect(out).toMatchObject({ alreadyEnded: false, providerVoid: 'DONE' });
    expect(seenAtVoid).toEqual([true]);
    expect(h.adapter.voided.has(pass.ref)).toBe(true);
    expect(await h.svc.check('ten_a', pass.ref)).toEqual({ valid: false, reason: 'revoked' });
    for (const op of ['authorize', 'sign', 'reportInstall', 'confirmActive', 'update', 'replace']) expect(await code(OPS2[op](h, pass.passId, actor))).not.toBe('NO_ERROR');
    expect(await stateOf(h, pass.passId)).toBe('REVOKED');
    expect(h.store.outbox.filter((e) => e.type === 'WalletPassRevoked').map((e) => e.data.providerVoid)).toEqual(['PENDING', 'DONE']);
  });
  const OPS2: Record<string, (h: Harness, id: string, a: WalletActor) => Promise<unknown>> = {
    authorize: (h, id, a) => h.svc.authorize(id, a), sign: (h, id, a) => h.svc.sign(id, a), reportInstall: (h, id, a) => h.svc.reportInstall(id, a),
    confirmActive: (h, id) => h.svc.confirmActive(id, SYS()), update: (h, id) => h.svc.update(id, staff(), { fields: {} }), replace: (h, id, a) => h.svc.replace(id, a, { idempotencyKey: 'again' }),
  };

  it('works with the global and every provider kill switch OFF, and with a throwing flag read', async () => {
    const flags = { enabled: true };
    const h = harness({ isEnabled: () => { if (!flags.enabled) throw new Error('flag store down'); return true; }, isProviderEnabled: () => flags.enabled });
    const d = await drive(h, 'active'); flags.enabled = false;
    const r = await h.svc.revoke(d.pass.passId, d.actor, 'SECURITY');
    expect(r.pass.state).toBe('REVOKED'); expect(r.providerVoid).toBe('DONE'); expect(h.adapter.calls.revoke).toHaveLength(1);
    expect(await h.svc.check('ten_a', d.pass.ref)).toEqual({ valid: false, reason: 'revoked' });
    expect(await h.store.isRevoked('ten_a', d.pass.ref)).toBe(true);
  });

  it('is idempotent and never reopens: a second revoke is a no-op with no duplicate event', async () => {
    const h = harness(); const { pass, actor } = await drive(h, 'active');
    await h.svc.revoke(pass.passId, actor, 'REFUND');
    const before = h.store.outbox.length;
    const again = await h.svc.revoke(pass.passId, actor, 'REFUND');
    expect(again.alreadyEnded).toBe(true); expect(h.store.outbox.length).toBe(before);
    expect(await h.store.listRevocations('ten_a', 0, 10)).toHaveLength(1);
  });

  it('a draft is cancelled (FAILED, the table has no DRAFTED -> REVOKED) but its reference is still listed', async () => {
    const h = harness(); const { pass, actor } = await drive(h, 'create');
    const r = await h.svc.revoke(pass.passId, actor, 'CONSENT_WITHDRAWN');
    expect(r.pass.state).toBe('FAILED'); expect(await h.store.isRevoked('ten_a', pass.ref)).toBe(true);
  });

  it('records a provider that cannot void as UNSUPPORTED (explicit) and retries a transient failure through the job', async () => {
    const h = harness({ adapterOpts: { operations: ['issue', 'update'] } });
    const a = await drive(h, 'active');
    expect((await h.svc.revoke(a.pass.passId, a.actor, 'REFUND')).providerVoid).toBe('UNSUPPORTED');
    const h2 = harness(); const b = await drive(h2, 'active');
    h2.adapter.failNext('revoke', 'TRANSIENT');
    expect((await h2.svc.revoke(b.pass.passId, b.actor, 'REFUND')).providerVoid).toBe('PENDING');
    expect(await h2.svc.check('ten_a', b.pass.ref)).toEqual({ valid: false, reason: 'revoked' }); // enforcement does not wait for the provider
    expect(await h2.svc.retryPendingVoids()).toBe(1);
    expect((await h2.store.getPass(b.pass.passId))!.providerVoid).toBe('DONE');
  });

  it('revocation list endpoint is tenant scoped, cursor based and staff only', async () => {
    const h = harness(); const a = await drive(h, 'active'); await h.svc.revoke(a.pass.passId, a.actor, 'REFUND');
    const list = await h.svc.revocations(staff(), 0);
    expect(list).toHaveLength(1); expect(list[0]).toMatchObject({ ref: a.pass.ref, reasonCode: 'REFUND' });
    expect(await h.svc.revocations(staff(), list[0].seq!)).toEqual([]);
    expect(await code(h.svc.revocations(patient(), 0))).toBe('WALLET_NOT_AUTHORIZED');
  });
});

describe('anti-replay of the distribution token', () => {
  it('is single use: the second redemption, a tampered value and an expired token all fail with the same code', async () => {
    const h = harness(); const { token } = await drive(h, 'sign'); const bind = { tenantId: 'ten_a', subjectRef: 'sub_1', deviceClass: 'ios' as const };
    const first = await h.svc.consumeDistribution(token!, bind);
    expect(first.artifact).toMatch(/^fake:artifact:/);
    expect(await code(h.svc.consumeDistribution(token!, bind))).toBe('WALLET_TOKEN_INVALID');
    expect(await code(h.svc.consumeDistribution(token!.slice(0, -1) + (token!.endsWith('0') ? '1' : '0'), bind))).toBe('WALLET_TOKEN_INVALID');
    const h2 = harness(); const s = await drive(h2, 'sign'); h2.clock.advance(11 * 60_000);
    expect(await code(h2.svc.consumeDistribution(s.token!, bind))).toBe('WALLET_TOKEN_INVALID');
  });
  it('is stored hashed only, and the artifact is gone from the record after delivery', async () => {
    const h = harness(); const { token } = await drive(h, 'distribute');
    expect(JSON.stringify(h.store.tokens())).not.toContain(token!);
    expect((await h.store.getPassByRef(h.store.passes()[0].ref))!.artifact).toBeNull();
  });
  it('a token for a pass revoked in between is useless', async () => {
    const h = harness(); const { pass, actor, token } = await drive(h, 'sign');
    await h.svc.revoke(pass.passId, actor, 'CONSENT_WITHDRAWN');
    expect(await code(h.svc.consumeDistribution(token!, { tenantId: 'ten_a', subjectRef: 'sub_1', deviceClass: 'ios' }))).toBe('WALLET_TOKEN_INVALID');
  });
  it('a lost response is retried by signing again: a new token works once, the old one cannot distribute twice', async () => {
    const h = harness(); const { pass, actor, token } = await drive(h, 'sign');
    const again = await h.svc.sign(pass.passId, actor); expect(again.kind).toBe('wallet');
    const bind = { tenantId: 'ten_a', subjectRef: 'sub_1', deviceClass: 'ios' as const };
    await h.svc.consumeDistribution((again as { distributionToken: string }).distributionToken, bind);
    expect(await code(h.svc.consumeDistribution(token!, bind))).toBe('WALLET_TOKEN_INVALID');
    expect(h.adapter.calls.issue).toHaveLength(1);
  });
});

describe('revocation list is authoritative and the store contract holds', () => {
  it('a listed reference is revoked at the point of use and for distribution even if the pass row lags behind', async () => {
    const h = harness(); const { pass } = await drive(h, 'active'); const sg = harness(); const signed = await drive(sg, 'sign');
    const entry = (ref: string, passId: string) => ({ ref, tenantId: 'ten_a', passId, revokedAt: h.clock.now(), reasonCode: 'SECURITY' });
    expect(await h.store.commit({ writes: [], revocations: [entry(pass.ref, pass.passId)], events: [], audit: [] })).toBe(true); // another writer listed it; the row is still ACTIVE
    expect(await stateOf(h, pass.passId)).toBe('ACTIVE');
    expect(await h.svc.check('ten_a', pass.ref)).toEqual({ valid: false, reason: 'revoked' });
    expect(await sg.store.commit({ writes: [], revocations: [entry(signed.pass.ref, signed.pass.passId)], events: [], audit: [] })).toBe(true);
    expect(await code(sg.svc.consumeDistribution(signed.token!, { tenantId: 'ten_a', subjectRef: 'sub_1', deviceClass: 'ios' }))).toBe('WALLET_TOKEN_INVALID');
  });
  it('store: a token is consumed once, atomically, and only with the right bindings; a failed compare-and-set writes nothing; a terminal row never reopens', async () => {
    const s = createMemoryWalletStore(); const tok = { tokenHash: 'h1', passId: 'wpa_a', tenantId: 'ten_a', subjectRef: 'sub_1', deviceClass: 'ios' as const, createdAt: 0, expiresAt: 1000, consumedAt: null };
    const rec = (state: WalletPassState, revision = 1): PassRecord => ({ passId: 'wpa_a', ref: 'kq2_a', tenantId: 'ten_a', subjectRef: 'sub_1', templateId: 'membership', templateVersion: 1, provider: 'fake', region: 'EG', deviceClass: 'ios', state, revision, distribution: 'pending', fields: {}, createdAt: 0, expiresAt: 9, createdBy: 'x', idempotencyKey: 'k', requestHash: 'h', artifact: null, providerVoid: 'NONE', replacedByRef: null, endedReason: null, correlationId: 'c' });
    expect(await s.commit({ writes: [{ record: rec('DRAFTED'), expected: null }], tokens: [tok], events: [], audit: [] })).toBe(true);
    const bind = { tenantId: 'ten_a', subjectRef: 'sub_1', deviceClass: 'ios' as const };
    expect(await s.consumeToken('h1', bind, 10)).not.toBeNull(); expect(await s.consumeToken('h1', bind, 11)).toBeNull();
    expect(await s.consumeToken('nope', bind, 10)).toBeNull();
    const ev = { type: 'WalletPassStateChanged' as const, aggregateId: 'kq2_a', data: {} };
    expect(await s.commit({ writes: [{ record: rec('AUTHORIZED'), expected: { state: 'AUTHORIZED', revision: 1 } }], events: [ev], audit: [] })).toBe(false); // stale expectation
    expect(s.outbox).toHaveLength(0);
    expect(await s.commit({ writes: [{ record: rec('REVOKED'), expected: { state: 'DRAFTED', revision: 1 } }], events: [], audit: [] })).toBe(true);
    expect(await s.commit({ writes: [{ record: rec('ACTIVE'), expected: { state: 'REVOKED', revision: 1 } }], events: [], audit: [] })).toBe(false);
    expect(await s.commit({ writes: [{ record: { ...rec('DRAFTED'), passId: 'wpa_b' }, expected: null }], events: [], audit: [] })).toBe(false); // reference and idempotency key are unique
  });
});

describe('idempotency', () => {
  it('create with the same key and input returns the same pass and writes nothing new; a different input is a conflict', async () => {
    const h = harness(); const a = await h.svc.create(h.input()); const n = h.store.outbox.length;
    const b = await h.svc.create(h.input()); expect(b.passId).toBe(a.passId); expect(h.store.outbox.length).toBe(n);
    expect(await code(h.svc.create(h.input({ templateId: 'loyalty' })))).toBe('WALLET_IDEMPOTENCY_CONFLICT');
    expect(await code(h.svc.create(h.input({ region: 'SA' })))).toBe('WALLET_IDEMPOTENCY_CONFLICT');
    expect((await h.svc.create(h.input({ idempotencyKey: 'idem_2' }))).passId).not.toBe(a.passId);
    // keys are tenant scoped
    expect((await h.svc.create(h.input({ actor: patient('sub_1', 'ten_b') }))).passId).not.toBe(a.passId);
  });
  it('repeating a step is a no-op without a second event (authorize, report install, activate)', async () => {
    const h = harness(); const { pass, actor } = await drive(h, 'active');
    const n = h.store.outbox.length;
    await h.svc.authorize(pass.passId, actor); await h.svc.reportInstall(pass.passId, actor); await h.svc.confirmActive(pass.passId, SYS());
    expect(h.store.outbox.length).toBe(n);
  });
  it('replace is idempotent on its key and issues exactly one successor', async () => {
    const h = harness(); const { pass, actor } = await drive(h, 'active');
    const r1 = await h.svc.replace(pass.passId, actor, { idempotencyKey: 'rep_a' });
    const r2 = await h.svc.replace(pass.passId, actor, { idempotencyKey: 'rep_a' });
    expect(r2.next.passId).toBe(r1.next.passId);
    expect(await code(h.svc.replace(pass.passId, actor, { idempotencyKey: 'rep_b' }))).toBe('WALLET_IDEMPOTENCY_CONFLICT');
    expect(h.store.passes()).toHaveLength(2);
  });
  it('passes the adapter a stable idempotency key per pass, revision and operation', async () => {
    const h = harness(); const { pass } = await drive(h, 'active');
    expect(h.adapter.calls.issue[0].idempotencyKey).toBe(`${pass.passId}:1:issue`);
  });
});

describe('replace', () => {
  it('REPLACED old (reference revoked, voided) and a new DRAFTED reference; the old pass is never edited into the new one', async () => {
    const h = harness(); const { pass, actor } = await drive(h, 'active');
    const { replaced, next } = await h.svc.replace(pass.passId, actor, { idempotencyKey: 'rep_1' });
    expect(replaced.state).toBe('REPLACED'); expect(next.state).toBe('DRAFTED'); expect(next.ref).not.toBe(pass.ref);
    expect(await h.svc.check('ten_a', pass.ref)).toEqual({ valid: false, reason: 'revoked' });
    expect(h.adapter.voided.has(pass.ref)).toBe(true);
    expect(await code(h.svc.revoke(pass.passId, actor, 'REFUND').then((r) => (r.alreadyEnded ? 'ENDED' : 'NEW')))).toBe('NO_ERROR');
  });
  it('only an ACTIVE or UPDATED pass can be replaced', async () => {
    const h = harness(); const { pass, actor } = await drive(h, 'distribute');
    expect(await code(h.svc.replace(pass.passId, actor, { idempotencyKey: 'r' }))).toBe('WALLET_ILLEGAL_TRANSITION');
  });
});

describe('unsupported provider, region, device, version and operation: explicit, with the in-app code fallback', () => {
  const inApp = async (h: Harness, o: Parameters<Harness['input']>[0] = {}) => {
    const inp = h.input(o); const p = await h.svc.create(inp); await h.svc.authorize(p.passId, inp.actor);
    return { p, r: await h.svc.sign(p.passId, inp.actor), actor: inp.actor };
  };
  it('no adapter for the provider', async () => { const h = harness(); const { p, r } = await inApp(h, { provider: 'apple' }); expect(r).toMatchObject({ kind: 'in_app_code', reason: 'UNSUPPORTED', code: p.ref }); expect(h.adapter.calls.issue).toHaveLength(0); });
  it('region not verified for the adapter', async () => { const h = harness(); const { r } = await inApp(h, { region: 'SA' }); expect(r).toMatchObject({ kind: 'in_app_code', reason: 'UNSUPPORTED' }); expect(h.adapter.calls.issue).toHaveLength(0); });
  it('empty region list (default for an unverified issuer) supports nothing', async () => { const h = harness({ adapterOpts: { regions: [] } }); expect((await inApp(h)).r).toMatchObject({ reason: 'UNSUPPORTED' }); });
  it('device class the adapter does not serve, and web', async () => {
    const h = harness({ adapterOpts: { deviceClasses: ['ios'] } });
    expect((await inApp(h, { deviceClass: 'android', idempotencyKey: 'k1' })).r).toMatchObject({ reason: 'UNSUPPORTED' });
    expect((await inApp(h, { deviceClass: 'web', idempotencyKey: 'k2' })).r).toMatchObject({ reason: 'UNSUPPORTED' });
  });
  it('template type or version the adapter does not list', async () => {
    const h = harness({ adapterOpts: { types: ['appointment'] } });
    expect((await inApp(h, { templateId: 'membership' })).r).toMatchObject({ reason: 'UNSUPPORTED' });
  });
  it('the in-app pass stays valid and revocable at the point of use', async () => {
    const h = harness(); const { p, r, actor } = await inApp(h, { provider: 'apple' });
    expect(r.kind).toBe('in_app_code');
    expect(await h.svc.check('ten_a', p.ref)).toMatchObject({ valid: true, state: 'AUTHORIZED' });
    await h.svc.revoke(p.passId, actor, 'CONSENT_WITHDRAWN');
    expect(await h.svc.check('ten_a', p.ref)).toEqual({ valid: false, reason: 'revoked' });
  });
  it('an adapter without update answers UNSUPPORTED and says replace instead; no silent success', async () => {
    const h = harness({ adapterOpts: { operations: ['issue', 'revoke'] } }); const { pass } = await drive(h, 'active');
    expect(await h.svc.update(pass.passId, staff(), { fields: {} })).toEqual({ ok: false, code: 'UNSUPPORTED', reason: 'UNSUPPORTED', replaceInstead: true });
    expect(await stateOf(h, pass.passId)).toBe('ACTIVE');
  });
  it('adapter outcomes: NOT_CONFIGURED and TRANSIENT fall back without failing the pass; a throw is TRANSIENT; PROVIDER_REJECTED fails it for good', async () => {
    const h = harness(); const inp = h.input(); const p = await h.svc.create(inp); await h.svc.authorize(p.passId, inp.actor);
    h.adapter.failNext('issue', 'NOT_CONFIGURED'); expect(await h.svc.sign(p.passId, inp.actor)).toMatchObject({ kind: 'in_app_code', reason: 'NOT_CONFIGURED' });
    h.adapter.failNext('issue', 'RATE_LIMITED'); expect(await h.svc.sign(p.passId, inp.actor)).toMatchObject({ kind: 'in_app_code', reason: 'TRANSIENT' });
    h.adapter.throwNext('issue'); expect(await h.svc.sign(p.passId, inp.actor)).toMatchObject({ kind: 'in_app_code', reason: 'TRANSIENT' });
    expect(await stateOf(h, p.passId)).toBe('AUTHORIZED');
    h.adapter.failNext('issue', 'PROVIDER_REJECTED');
    expect(await h.svc.sign(p.passId, inp.actor)).toMatchObject({ kind: 'failed', code: 'PROVIDER_REJECTED', pass: { state: 'FAILED' } });
    expect(await h.svc.check('ten_a', p.ref)).toEqual({ valid: false, reason: 'not_active' });
  });
});

describe('kill switch semantics', () => {
  it('global OFF: issuance and updates stop (in-app code), nothing else does', async () => {
    const f = { on: true }; const h = harness({ isEnabled: () => f.on });
    const a = await drive(h, 'active');
    const inp = h.input({ idempotencyKey: 'k2' }); const p2 = await h.svc.create(inp); await h.svc.authorize(p2.passId, inp.actor);
    f.on = false;
    expect(await h.svc.sign(p2.passId, inp.actor)).toMatchObject({ kind: 'in_app_code', reason: 'KILL_SWITCH' });
    expect(h.adapter.calls.issue).toHaveLength(1);
    expect(await h.svc.update(a.pass.passId, staff(), { fields: {} })).toMatchObject({ ok: false, reason: 'KILL_SWITCH' });
    expect(await h.svc.check('ten_a', a.pass.ref)).toMatchObject({ valid: true });
    expect(await h.svc.sweepExpired()).toBe(0);
    expect(await h.svc.capabilityMatrix()).toMatchObject([{ provider: 'fake', enabled: false }]);
  });
  it('per provider: apple OFF does not stop the fake/google adapter; a throwing read is OFF', async () => {
    const google = createFakeIssuerAdapter({ id: 'google' });
    const apple = createFakeIssuerAdapter({ id: 'apple' });
    const h = harness({ adapters: [apple, google], isProviderEnabled: (p) => p !== 'apple' });
    const i1 = h.input({ provider: 'apple', idempotencyKey: 'a' }); const p1 = await h.svc.create(i1); await h.svc.authorize(p1.passId, i1.actor);
    expect(await h.svc.sign(p1.passId, i1.actor)).toMatchObject({ kind: 'in_app_code', reason: 'KILL_SWITCH' });
    const i2 = h.input({ provider: 'google', idempotencyKey: 'g' }); const p2 = await h.svc.create(i2); await h.svc.authorize(p2.passId, i2.actor);
    expect((await h.svc.sign(p2.passId, i2.actor)).kind).toBe('wallet');
    const h3 = harness({ isEnabled: () => { throw new Error('x'); } }); const i3 = h3.input(); const p3 = await h3.svc.create(i3); await h3.svc.authorize(p3.passId, i3.actor);
    expect(await h3.svc.sign(p3.passId, i3.actor)).toMatchObject({ reason: 'KILL_SWITCH' });
  });
});

describe('privacy: nothing identifying on a pass, in an event, in the audit, or in an adapter request', () => {
  it('refuses unknown fields, names and initials, and every never-eligible kind', async () => {
    const h = harness();
    let n = 0;
    for (const fields of [{ name: 'A' }, { patientName: 'Ahmed' }, { initials: 'AS' }, { phone: '0100' }, { diagnosis: 'x' }, { amount: '5' }] as Array<Record<string, string>>) {
      expect(await code(h.svc.create(h.input({ templateId: 'appointment', fields: { startsAt: '2027-02-01T10:00:00Z', ...fields }, idempotencyKey: `f${n++}` })))).toBe('WALLET_INVALID_INPUT');
    }
    expect(await code(h.svc.create(h.input({ templateId: 'appointment', fields: { startsAt: '2027-02-01T10:00:00Z' }, idempotencyKey: 'f_ok' })))).toBe('NO_ERROR'); // the same input without the extra field is fine: the refusal was the field
    expect(await code(h.svc.create(h.input({ templateId: 'receipt' as never, idempotencyKey: 'r1' })))).toBe('WALLET_TEMPLATE_UNKNOWN');
    for (const kind of ['receipt', 'payment_reference', 'document', 'insurance', 'money', 'clinical']) expect(() => createTemplateRegistry([{ ...DEFAULT_TEMPLATES[2], id: kind as never }])).toThrow('WALLET_NEVER_ELIGIBLE');
    expect(() => createTemplateRegistry([{ ...DEFAULT_TEMPLATES[2], fields: { patientName: { type: 'enum', values: ['x'] } } }])).toThrow('WALLET_NEVER_ELIGIBLE');
    expect(() => createTemplateRegistry([{ ...DEFAULT_TEMPLATES[2], fields: { initials: { type: 'enum', values: ['x'] } } }])).toThrow('WALLET_NEVER_ELIGIBLE');
  });
  it('the reference is opaque kq2_ + 128 random bits and carries nothing about the subject', async () => {
    const h = harness(); const a = await h.svc.create(h.input({ subjectRef: 'sub_1' }));
    expect(a.ref).toMatch(/^kq2_[0-9a-hjkmnp-tv-z]{26}$/);
    expect(a.ref).not.toContain('sub_1');
  });
  it('subject handle, field values, token, artifact and pepper never appear in events, audit, adapter requests or views', async () => {
    const h = harness({ randomBytes: counterRandom() });
    const inp = h.input({ templateId: 'appointment', subjectRef: 'subject_handle_xyz', actor: patient('subject_handle_xyz'), fields: { startsAt: '2027-03-01T09:30:00.000Z' }, idempotencyKey: 'priv_1' });
    const p = await h.svc.create(inp); await h.svc.authorize(p.passId, inp.actor); const s = await h.svc.sign(p.passId, inp.actor) as { distributionToken: string };
    const d = await h.svc.consumeDistribution(s.distributionToken, { tenantId: 'ten_a', subjectRef: 'subject_handle_xyz', deviceClass: 'ios' });
    await h.svc.reportInstall(p.passId, inp.actor); await h.svc.confirmActive(p.passId, SYS()); await h.svc.check('ten_a', p.ref); await h.svc.check('ten_a', 'kq2_' + 'z'.repeat(26));
    await h.svc.revoke(p.passId, inp.actor, 'REFUND'); await code(h.svc.consumeDistribution(s.distributionToken, { tenantId: 'ten_a', subjectRef: 'subject_handle_xyz', deviceClass: 'ios' }));
    const sinks = JSON.stringify([h.store.outbox, h.store.audit, h.sinkEvents, h.adapter.calls.revoke, p, d.pass]);
    for (const secret of ['subject_handle_xyz', s.distributionToken, d.artifact, PEPPER, '09:30']) expect(sinks).not.toContain(secret);
    expect(JSON.stringify(h.adapter.calls.issue)).not.toContain('subject_handle_xyz');
  });
  it('secrets are never written to the console or a log stream during a full lifecycle, and errors carry only the code', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
    const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true); const err = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const h = harness(); const { pass, actor, token } = await drive(h, 'sign');
      await code(h.svc.consumeDistribution(token!, { tenantId: 'ten_a', subjectRef: 'wrong', deviceClass: 'ios' }));
      await h.svc.revoke(pass.passId, actor, 'REFUND');
      const e = await h.svc.sign(pass.passId, actor).catch((x: unknown) => x as Error);
      expect((e as Error).message).toBe((e as WalletIssuanceError).code); expect(Object.keys(e as object).sort()).toEqual(['code']);
      expect([...spies, out, err].every((s) => s.mock.calls.length === 0)).toBe(true);
    } finally { [...spies, out, err].forEach((s) => s.mockRestore()); }
  });
  it('rejects a short pepper at construction', () => {
    expect(() => createWalletIssuanceService({ store: createMemoryWalletStore(), adapters: [], authorizer: { canIssue: async () => true }, limiter: createMemoryRateLimiter(Date.now), pepper: 'short' })).toThrow('WALLET_MISCONFIGURED');
  });
});

describe('templates and versions', () => {
  it('a new version is additive; old passes keep theirs; update moves a pass to a new version; a retired version admits no new pass', async () => {
    const reg = createTemplateRegistry(); const h = harness({ templates: reg, adapterOpts: { versions: [1, 2] } });
    const { pass } = await drive(h, 'active');
    const v1 = reg.get('membership', 1)!;
    reg.register({ ...v1, version: 2, lifetimeCapSeconds: 30 * 86_400 });
    expect(() => reg.register({ ...v1, version: 2 })).toThrow('WALLET_INVALID_INPUT'); // existing versions are immutable
    expect(() => reg.register({ ...v1, version: 4 })).toThrow('WALLET_INVALID_INPUT'); // no gaps
    expect((await h.svc.get(pass.passId, patient())).templateVersion).toBe(1);
    const u = await h.svc.update(pass.passId, staff(), { templateVersion: 2 });
    expect(u).toMatchObject({ ok: true, pass: { templateVersion: 2, revision: 2, state: 'ACTIVE' } });
    expect(h.store.outbox.filter((e) => e.type === 'WalletPassStateChanged').slice(-2).map((e) => e.data.toState)).toEqual(['UPDATED', 'ACTIVE']);
    expect((await h.svc.create(h.input({ idempotencyKey: 'n1' }))).templateVersion).toBe(2); // latest active for a new pass
    reg.retire('membership', 1);
    expect(await code(h.svc.create(h.input({ idempotencyKey: 'n2', templateVersion: 1 })))).toBe('WALLET_TEMPLATE_RETIRED');
    expect(await code(h.svc.create(h.input({ idempotencyKey: 'n3', templateVersion: 9 })))).toBe('WALLET_TEMPLATE_UNKNOWN');
  });
  it('lifetime cap per template is enforced and a ttl below the minimum is refused', async () => {
    const h = harness();
    expect(await code(h.svc.create(h.input({ templateId: 'queue_ticket', ttlSeconds: 2 * 86_400, idempotencyKey: 'q1' })))).toBe('WALLET_INVALID_INPUT');
    expect(await code(h.svc.create(h.input({ templateId: 'queue_ticket', ttlSeconds: 10, idempotencyKey: 'q2' })))).toBe('WALLET_INVALID_INPUT');
    const ok = await h.svc.create(h.input({ templateId: 'queue_ticket', ttlSeconds: 3600, idempotencyKey: 'q3' }));
    expect(ok.expiresAt - h.clock.now()).toBe(3_600_000);
  });
  it('field values are closed shapes (ISO time, enum); an unparseable time is refused', async () => {
    const h = harness();
    expect(await code(h.svc.create(h.input({ templateId: 'appointment', fields: { startsAt: 'tomorrow' }, idempotencyKey: 't1' })))).toBe('WALLET_INVALID_INPUT');
    expect(await code(h.svc.create(h.input({ templateId: 'appointment', idempotencyKey: 't2' })))).toBe('WALLET_INVALID_INPUT'); // required field
    expect(await code(h.svc.create(h.input({ templateId: 'passport_ref', fields: { status: 'GOLD' }, idempotencyKey: 't3' })))).toBe('WALLET_INVALID_INPUT');
  });
  it('admits an existing Passport kq2_ handle only for passport_ref and only in the admitted shape', async () => {
    const h = harness(); const handle = 'kq2_01jf3zw000abcdefgh';
    const ok = await h.svc.create(h.input({ templateId: 'passport_ref', admittedRef: handle, idempotencyKey: 'p1' })); expect(ok.ref).toBe(handle);
    expect(await code(h.svc.create(h.input({ templateId: 'membership', admittedRef: handle, idempotencyKey: 'p2' })))).toBe('WALLET_INVALID_INPUT');
    for (const bad of ['kq2_short', 'KQ2_' + 'a'.repeat(20), 'kq2_' + 'a'.repeat(20) + ' Ahmed S', 'xyz_' + 'a'.repeat(20)]) expect(await code(h.svc.create(h.input({ templateId: 'passport_ref', admittedRef: bad, idempotencyKey: 'p3' })))).toBe('WALLET_INVALID_INPUT');
    expect(await code(h.svc.create(h.input({ templateId: 'passport_ref', admittedRef: handle, idempotencyKey: 'p4' })))).toBe('WALLET_CONFLICT'); // the reference is unique
  });
});

describe('rate limits and caps', () => {
  it('limits create per actor and fails closed when the limiter is unavailable', async () => {
    const h = harness();
    for (let i = 0; i < 30; i++) await h.svc.create(h.input({ idempotencyKey: `rl_${i}` }));
    expect(await code(h.svc.create(h.input({ idempotencyKey: 'rl_over' })))).toBe('WALLET_RATE_LIMITED');
    const down = harness({ limiter: { hit: async () => { throw new Error('redis down'); } } });
    expect(await code(down.svc.create(down.input()))).toBe('WALLET_RATE_LIMITED');
  });
  it('limits point-of-use checks per subject key and signing per subject', async () => {
    const h = harness(); const { pass } = await drive(h, 'active');
    for (let i = 0; i < 120; i++) await h.svc.check('ten_a', pass.ref, { subjectKey: 'k1' });
    expect(await code(h.svc.check('ten_a', pass.ref, { subjectKey: 'k1' }))).toBe('WALLET_RATE_LIMITED');
    expect(await code(h.svc.check('ten_a', pass.ref, { subjectKey: 'k2' }))).toBe('NO_ERROR');
  });
  it('honours a tenant daily cap', async () => {
    const h = harness({ tenantDailyCap: () => 2 });
    await h.svc.create(h.input({ idempotencyKey: 'c1' })); await h.svc.create(h.input({ idempotencyKey: 'c2' }));
    expect(await code(h.svc.create(h.input({ idempotencyKey: 'c3' })))).toBe('WALLET_RATE_LIMITED');
    h.clock.advance(86_400_000 + 1);
    expect(await code(h.svc.create(h.input({ idempotencyKey: 'c4' })))).toBe('NO_ERROR');
  });
  it('denials are audited without payload: rate_limited and replay_denied events carry ids and codes only', async () => {
    const h = harness({ tenantDailyCap: () => 0 });
    await code(h.svc.create(h.input()));
    expect(h.sinkEvents.map((e) => e.event)).toContain('wallet.rate_limited');
    for (const e of h.sinkEvents) expect(Object.keys(e).sort()).toEqual(['actorId', 'at', 'event', 'fromState', 'outcome', 'passId', 'provider', 'reason', 'ref', 'templateId', 'tenantId', 'toState']);
  });
});

describe('expiry', () => {
  it('check reports expired, the sweep job moves due passes to EXPIRED, and a mutating call sees the terminal state', async () => {
    const h = harness(); const a = await drive(h, 'active', { templateId: 'queue_ticket', ttlSeconds: 3600 }); const b = await drive(h, 'authorize', { templateId: 'queue_ticket', ttlSeconds: 3600, idempotencyKey: 'idem_b' });
    h.clock.advance(3_600_001);
    expect(await h.svc.check('ten_a', a.pass.ref)).toEqual({ valid: false, reason: 'expired' });
    expect(await h.svc.sweepExpired()).toBe(2); expect(await stateOf(h, a.pass.passId)).toBe('EXPIRED');
    expect(await code(h.svc.sign(b.pass.passId, b.actor))).toBe('WALLET_ILLEGAL_TRANSITION');
    expect(h.store.outbox.filter((e) => e.data.reasonCode === 'EXPIRED')).toHaveLength(2);
  });
  it('a due pass is expired lazily by the next mutating call', async () => {
    const h = harness(); const a = await drive(h, 'authorize', { templateId: 'queue_ticket', ttlSeconds: 3600 }); h.clock.advance(3_700_000);
    expect(await code(h.svc.sign(a.pass.passId, a.actor))).toBe('WALLET_ILLEGAL_TRANSITION'); expect(await stateOf(h, a.pass.passId)).toBe('EXPIRED');
  });
});

describe('outbox pattern: pass, token, revocation entry, events and audit are one atomic commit', () => {
  it('a failing store leaves no partial state and surfaces STORE_ERROR', async () => {
    const h = harness(); const { pass, actor } = await drive(h, 'active');
    const before = { events: h.store.outbox.length, audit: h.store.audit.length };
    h.store.failNextCommit();
    expect(await code(h.svc.revoke(pass.passId, actor, 'REFUND'))).toBe('WALLET_STORE_ERROR');
    expect(await stateOf(h, pass.passId)).toBe('ACTIVE'); expect(await h.store.isRevoked('ten_a', pass.ref)).toBe(false);
    expect(h.store.outbox.length).toBe(before.events); expect(h.store.audit.length).toBe(before.audit);
    expect(h.adapter.calls.revoke).toHaveLength(0); // the provider is never asked before the list is committed
  });
  it('a concurrent change turns into WALLET_CONFLICT, not a lost update', async () => {
    const h = harness(); const { pass, actor } = await drive(h, 'authorize');
    const realCommit = h.store.commit.bind(h.store);
    let raced = false;
    h.store.commit = async (b) => { if (!raced) { raced = true; await h.svc.revoke(pass.passId, actor, 'REFUND'); } return realCommit(b); };
    expect(await code(h.svc.sign(pass.passId, actor))).toBe('WALLET_CONFLICT');
    expect(await stateOf(h, pass.passId)).toBe('REVOKED');
  });
  it('every state change writes both a contract event and an audit row', async () => {
    const h = harness(); await drive(h, 'active');
    expect(h.store.audit.map((a) => a.event)).toEqual(['wallet.pass.created', 'wallet.pass.authorized', 'wallet.pass.signed', 'wallet.pass.distributed', 'wallet.pass.install_reported', 'wallet.pass.activated']);
    for (const e of h.store.outbox) expect(e.data).toEqual(expect.objectContaining({ eventVersion: 1, tenantId: 'ten_a', country: 'EG', passRef: e.aggregateId }));
  });
});

describe('adapter conformance (fake) and the capability matrix', () => {
  it('the fake adapter conforms, and the checker catches a non-conforming adapter', async () => {
    const f = createFakeIssuerAdapter();
    expect(await adapterConformanceProblems(f, { passId: 'wpa_x', ref: 'kq2_x', tenantId: 'ten_a', templateId: 'membership', templateVersion: 1, region: 'EG', deviceClass: 'ios', revision: 1, expiresAt: 1, fields: {}, idempotencyKey: 'k' })).toEqual([]);
    const bad = { ...createFakeIssuerAdapter(), health: async () => ({ configured: true, evidence: 'UNVERIFIED' as const, privateKey: '-----BEGIN PRIVATE KEY-----' }), issue: async () => ({ ok: false as const, code: 'PROVIDER_REJECTED' as const, reason: 'Apple said: certificate 12345 expired for Ahmed' }) };
    const problems = await adapterConformanceProblems(bad as never, { passId: 'wpa_x', ref: 'kq2_x', tenantId: 'ten_a', templateId: 'membership', templateVersion: 1, region: 'EG', deviceClass: 'ios', revision: 1, expiresAt: 1, fields: {}, idempotencyKey: 'k' });
    expect(problems.join('|')).toMatch(/secret-looking/); expect(problems.join('|')).toMatch(/provider text/);
    const mismatch = createFakeIssuerAdapter({ operations: ['issue', 'update'] }) as never as { revoke?: unknown };
    mismatch.revoke = async () => ({ ok: true });
    expect((await adapterConformanceProblems(mismatch as never)).join('|')).toMatch(/revoke exists but is not listed/);
  });
  it('capabilityMatrix reads describe() only (no network) and defaults to nothing verified', async () => {
    const h = harness({ adapterOpts: { regions: [] } });
    expect((await h.svc.capabilityMatrix())[0].capabilities).toMatchObject({ regions: [], evidence: 'FIXTURE_TESTED' });
  });
  it('the fake never claims more than FIXTURE_TESTED and keeps no key material', async () => {
    const f = createFakeIssuerAdapter(); expect(f.describe().evidence).toBe('FIXTURE_TESTED'); expect(f.describe().signing.method).toBe('none');
    expect(JSON.stringify(f.describe())).not.toMatch(/key|secret|cert/i);
  });
});
