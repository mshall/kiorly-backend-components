/**
 * Q-716 owner privacy ops: F1 complete Passport redeem on owner without national id/full row crossing, F2 minimum booking identity
 * with opaque refs and guardian/market rules, F3 owner-generated DSAR export with session requester verification and time-limited audited delivery.
 * Red-first spec: new modules are imported lazily so all tests execute and fail per test before implementation. Synthetic rows only, no DB/network.
 */
import { PORT_DEFS } from '../common/ports/port-definitions';
import { ApiError } from '../common/errors';
import { PortClients } from './port-clients';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { ServicePortsModule } from './service-ports.module';
import { PassportModule } from '../passport/passport.module';

type Row = Record<string, any>;

const loadPrivacy = () => import('../patient/owner-privacy-ops');
const loadRedeem = () => import('../passport/passport-owner-redeem');
const loadWiring = () => import('./owner-privacy-port-wiring');

const OP_F1 = 'passportRedeemComplete';
const OP_F2 = 'bookingIdentityOwner';
const OP_F3_GEN = 'dsarExportGenerateOwner';
const OP_F3_ST = 'dsarExportStatusOwner';
const OPS4 = [OP_F1, OP_F2, OP_F3_GEN, OP_F3_ST];

const SUB = 'sub-q716-synth-1';
const OTHER_SUB = 'sub-q716-other-2';
const NID = '29912314567890'; // synthetic 14-digit national id canary (never in any answer)
const NID2 = '28898765432101';
const SESSION = 'sid-synth-session-001';
const NOW = Date.UTC(2027, 5, 1, 12, 0, 0);
const KEY = Buffer.from('synthetic-q716-ticket-test-key-32bytes!!', 'utf8');
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

function profileRow(over: Row = {}): Row {
  return {
    sub: SUB, market: 'EG', phone: '+201000000111', nameEn: 'Sami Alpha Beta', nameAr: 'سمي', gender: 'MALE',
    email: 'synth@example.invalid', preferredLocale: 'ar', deletedAt: null, nationalIdEnc: NID, nationalIdHash: 'blindhash',
    createdAt: new Date(NOW - 86_400_000), ...over,
  };
}

function dependantRow(over: Row = {}): Row {
  return {
    id: 'dep-1', guardianSub: SUB, nameEn: 'Lina Beta', nameAr: null, gender: 'FEMALE', relationship: 'CHILD',
    evidence: 'EVIDENCE_CANARY_REF', expiresAt: new Date(NOW + 365 * 86_400_000), deletedAt: null, ...over,
  };
}

function makeBookingDb(rows: { profiles?: Row[]; deps?: Row[] } = {}) {
  const profiles = rows.profiles ?? [profileRow()];
  const deps = rows.deps ?? [];
  const calls: Row[] = [];
  return {
    calls,
    profile: {
      findUnique: async (args: Row) => {
        calls.push({ kind: 'profile', args });
        const r = profiles.find((p) => p.sub === args.where.sub);
        if (!r) return null;
        return Object.fromEntries(Object.keys(args.select).filter((k) => args.select[k]).map((k) => [k, r[k]]));
      },
    },
    dependant: {
      findFirst: async (args: Row) => {
        calls.push({ kind: 'dependant', args });
        const r = deps.find((d) => d.id === args.where.id && (args.where.guardianSub === undefined || d.guardianSub === args.where.guardianSub) && (args.where.deletedAt !== null || d.deletedAt === null));
        if (!r) return null;
        return Object.fromEntries(Object.keys(args.select).filter((k) => args.select[k]).map((k) => [k, r[k]]));
      },
    },
  };
}

function bookingInput(over: Row = {}): Row { return { sub: SUB, market: 'EG', ...over }; }

function makePartnerDeps(over: Row = {}) {
  const calls: Row[] = [];
  const principal = { orgRef: 'org-synth-1', product: 'CLINIC', clientKey: 'ck-synth-1' };
  return {
    calls,
    assertFlagEnabled: async () => {},
    authenticate: async (req: Row) => {
      calls.push({ kind: 'auth', req });
      return principal;
    },
    executeRedeem: async (a: Row, i: Row) => {
      calls.push({ kind: 'redeem', a, i });
      const nidLeak = over.leakNationalId === true;
      const fields: Row = { name: { ar: null, en: 'Sami Alpha Beta' }, phone: '+201000000111', ...(nidLeak ? { nationalIdFull: NID } : {}) };
      const grantedFields = ['name', 'phone', ...(nidLeak ? ['nationalIdFull'] : [])];
      return { http: 200, body: { status: 'GRANTED', kiorlyPatientRef: 'kxpr_abcdefghijklmnopqrstuvwxyz012345', subjectKind: 'SELF', purpose: 'CHECK_IN', grantedFields, notGrantedFields: [], fields, ...(over.extraBodyKeys ? { sub: SUB, id: 'row-id', dateOfBirth: '1990-01-01' } : {}) } };
    },
    ...over.extra,
  };
}

function redeemOpInput(bodyOver: Row = {}, authOver: Row = {}): Row {
  const body = { token: 'kxhp1.synthetic.token.value', providerProduct: 'CLINIC', purpose: 'CHECK_IN', ...bodyOver };
  return {
    headers: { 'x-kiorly-client-key': 'ck-synth-1', 'x-kiorly-signature': 'synth-sig', 'x-kiorly-timestamp': String(NOW), 'x-kiorly-nonce': 'nonce-1' },
    method: 'POST', originalUrl: '/api/v1/partner/passport/redeem', rawBody: JSON.stringify(body), ...authOver,
  };
}

function makeDsarDeps(over: Row = {}) {
  const state = { sessions: new Map<string, Row>([[SESSION, { sub: SUB, revokedAt: null }]]), rows: new Map<string, Row>(), audits: [] as Row[], calls: [] as Row[], failAudit: false };
  const rawExport = {
    generatedAt: 'raw-time', profile: { sub: SUB, nameEn: 'Sami Alpha Beta', phone: '+201000000111', hasNationalId: true, nationalId: NID, nationalIdEnc: NID, nationalIdLast4: '7890', market: 'EG' },
    dependants: [dependantRow({ nationalIdEnc: NID2, evidence: 'DEP_EVIDENCE' })],
    consents: [{ purpose: 'ANALYTICS_MEASUREMENT', granted: true, version: 'v1', createdAt: new Date(NOW).toISOString(), ipHash: 'iph' }],
    kiorlyLinks: [{ ref: 'lnk-synth' }],
    providerBookings: [{ id: 'bk-1', note: 'synthetic booking' }],
    extraHash: { secretHash: 'sh', tokenHash: 'th' },
  };
  const deps = {
    findSession: async (sid: string) => { state.calls.push({ kind: 'session', sid }); return state.sessions.get(sid) ?? null; },
    upsertExport: async (args: Row): Promise<{ id: string; requestedAt?: Date | string; result?: unknown }> => {
      state.calls.push({ kind: 'upsert', args });
      const prev = state.rows.get(args.id);
      if (prev) return prev as { id: string; requestedAt?: Date | string; result?: unknown };
      const row = { id: args.id, sub: args.sub, kind: 'EXPORT', status: 'COMPLETED', result: args.result, requestedAt: args.now, completedAt: args.now };
      state.rows.set(args.id, row);
      return row;
    },
    findExport: async (id: string): Promise<import('../patient/patient-public').DataRequestRowLike | null> => { state.calls.push({ kind: 'find', id }); return (state.rows.get(id) as import('../patient/patient-public').DataRequestRowLike | undefined) ?? null; },
    audit: async (ev: Row) => { state.calls.push({ kind: 'audit', ev }); if (state.failAudit) throw new Error('audit db down CANARY_AUDIT_FAIL'); state.audits.push(ev); },
    buildExport: async (sub: string) => { state.calls.push({ kind: 'build', sub }); if (over.buildThrows) throw new Error(`build failed with ${NID}`); return rawExport; },
  };
  return { deps, state };
}

function dsarGenInput(over: Row = {}): Row { return { sub: SUB, sessionSid: SESSION, callId: 'call-dsar-001', ...over }; }

describe('Q-716 port registration and module wiring metadata', () => {
  it('defines 4 additive ops on patient-identity with exact mutating/timeout/retry contract and zero retries on state-changing ops', async () => {
    const ops = (PORT_DEFS['patient-identity'] as Row).ops;
    expect(ops[OP_F1]).toMatchObject({ mutating: true, timeoutMs: 8000, retries: 0 });
    expect(typeof ops[OP_F1].idempotency).toBe('function');
    expect(ops[OP_F2]).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops[OP_F3_GEN]).toEqual({ mutating: true, timeoutMs: 15000, retries: 0 });
    expect(ops[OP_F3_ST]).toEqual({ mutating: false, timeoutMs: 3000 });
    // sibling ops preserved
    expect(ops.consentState).toBeDefined();
    expect(ops.consentChanges).toBeDefined();
  });

  it('OwnerPrivacyPortWiring is in ServicePortsModule providers and registers all 4 handlers on PortRegistry; PassportRedeemService exported', async () => {
    const { OwnerPrivacyPortWiring } = await loadWiring();
    const providers = Reflect.getMetadata('providers', ServicePortsModule) as unknown[];
    expect(providers).toContain(OwnerPrivacyPortWiring);
    const exportsList = Reflect.getMetadata('exports', PassportModule) as unknown[];
    const { PassportRedeemService } = await import('../passport/passport-redeem.service');
    expect(exportsList).toContain(PassportRedeemService);
    const registry = new PortRegistry();
    new OwnerPrivacyPortWiring(registry).onModuleInit();
    for (const op of OPS4) expect(registry.has('patient-identity' as never, op)).toBe(true);
  });

  it('unwired optional dependencies fail closed with typed 503 and fixed message, never raw TypeError or partial answer', async () => {
    const { OwnerPrivacyPortWiring } = await loadWiring();
    const registry = new PortRegistry();
    new OwnerPrivacyPortWiring(registry).onModuleInit();
    for (const [op, input] of [[OP_F1, {}], [OP_F2, bookingInput()], [OP_F3_GEN, dsarGenInput()], [OP_F3_ST, { sub: SUB, sessionSid: SESSION, requestId: 'r', deliveryRef: 'd' }]] as const) {
      await expect(registry.get('patient-identity' as never, op)(input, { port: 'patient-identity' as never, op, remote: false })).rejects.toMatchObject({ status: 503, code: 'OWNER_PRIVACY_PORT_UNAVAILABLE' });
    }
  });
});

describe('Q-716 F1 passportRedeemComplete: owner complete redeem, auth binding and zero national id / full row', () => {
  it('authenticates partner via owner auth callback, runs executeRedeem once, strips nationalIdFull before and after and returns allowlisted fields', async () => {
    const { runOwnerPassportRedeem } = await loadRedeem();
    const d = makePartnerDeps({ leakNationalId: true, extraBodyKeys: true });
    const r = await runOwnerPassportRedeem(d, redeemOpInput({ requestedFields: ['name', 'phone', 'nationalIdFull'] }));
    expect(d.calls[0].kind).toBe('auth');
    expect(d.calls[1].kind).toBe('redeem');
    const redeemInput = d.calls[1].i;
    expect(redeemInput.providerProduct).toBe('CLINIC');
    expect(redeemInput.requestedFields ?? []).not.toContain('nationalIdFull');
    expect(r.http).toBe(200);
    expect(r.body.status).toBe('GRANTED');
    expect(Object.keys(r.body.fields as Row).sort()).toEqual(['name', 'phone']);
    expect(r.body.grantedFields).toEqual(['name', 'phone']);
    expect(r.body.withheldFields).toContain('nationalIdFull');
    expect(r.body.kiorlyPatientRef).toBe('kxpr_abcdefghijklmnopqrstuvwxyz012345');
    for (const bad of ['sub', 'id', 'dateOfBirth']) expect(r.body).not.toHaveProperty(bad);
    expect(JSON.stringify(r)).not.toContain(NID);
    expect(r.body.nationalId).toBeUndefined();
  });

  it('redeem input is derived from the signed rawBody so body cannot differ from signature payload; non-national-only filter passes clean fields', async () => {
    const { runOwnerPassportRedeem } = await loadRedeem();
    const d = makePartnerDeps();
    await runOwnerPassportRedeem(d, redeemOpInput({ requestedFields: ['phone'] }));
    const redeemInput = d.calls[1].i;
    expect(redeemInput.token).toBe('kxhp1.synthetic.token.value');
    expect(redeemInput.requestedFields).toEqual(['phone']);
    expect(Object.keys(redeemInput).sort()).toEqual(['providerProduct', 'purpose', 'requestedFields', 'token']);
  });

  it('malformed closed input fails 400 INVALID_INPUT BEFORE any authenticate or redeem call and never echoes token/canary', async () => {
    const { runOwnerPassportRedeem } = await loadRedeem();
    const cases: unknown[] = [
      undefined, null, [], {}, { headers: {} }, { ...redeemOpInput(), extra: 1 },
      redeemOpInput({ token: '' }), redeemOpInput({ token: `t-${NID}` }, { rawBody: 'not-json' }),
      redeemOpInput({}, { method: 'GET' }), redeemOpInput({}, { rawBody: '{bad json' }), redeemOpInput({}, { originalUrl: 'no-slash' }),
      { headers: { 'x-a': 123 }, method: 'POST', originalUrl: '/a', rawBody: '{}' },
      new Proxy({}, { get() { throw new Error(NID); } }),
    ];
    for (const bad of cases) {
      const d = makePartnerDeps();
      let err: Row | null = null;
      try { await runOwnerPassportRedeem(d, bad); } catch (e) { err = e as Row; }
      expect(err).not.toBeNull();
      expect((err!.status ?? err!.getStatus?.())).toBe(400);
      expect(err!.code).toBe('INVALID_INPUT');
      expect(String(err!.message)).not.toContain(NID);
      expect(d.calls).toHaveLength(0);
    }
  });

  it('providerProduct mismatch from body vs authenticated product is left to owner redeem refusal and fixed safe code/message without cause echo', async () => {
    const { runOwnerPassportRedeem } = await loadRedeem();
    const d = makePartnerDeps();
    const canary = `cause detail ${NID}`;
    d.executeRedeem = async () => { throw new ApiError(403, 'PARTNER_PRODUCT_MISMATCH', canary); };
    let err: any = null;
    try { await runOwnerPassportRedeem(d, redeemOpInput({ providerProduct: 'LAB' })); } catch (e) { err = e; }
    expect(err).not.toBeNull();
    expect(err.status).toBe(403);
    expect(err.code).toBe('PARTNER_PRODUCT_MISMATCH');
    expect(String(err.message)).not.toContain(NID);
    // non-ApiError DB throw maps to fixed 503 without canary
    d.executeRedeem = async () => { throw new Error(`pg connection secret ${NID}`); };
    try { await runOwnerPassportRedeem(d, redeemOpInput()); expect(true).toBe(false); } catch (e: any) {
      expect(e.status).toBe(503);
      expect(e.code).toBe('PASSPORT_OWNER_REDEEM_UNAVAILABLE');
      expect(String(e.message)).not.toContain(NID);
    }
  });

  it('status 202 patient-approval branch returns only clean pending fields with approvalId and expiry, no fields row', async () => {
    const { runOwnerPassportRedeem } = await loadRedeem();
    const d = makePartnerDeps();
    d.executeRedeem = async () => ({ http: 202, body: { status: 'PENDING_PATIENT_APPROVAL', approvalId: 'appr_123456', expiresAt: new Date(NOW + 600_000).toISOString(), pollAfterSeconds: 3, withheldFields: ['nationalIdFull', NID], sub: SUB } });
    const r = await runOwnerPassportRedeem(d, redeemOpInput());
    expect(r.http).toBe(202);
    expect(r.body.status).toBe('PENDING_PATIENT_APPROVAL');
    expect(r.body.approvalId).toBe('appr_123456');
    expect(r.body.pollAfterSeconds).toBe(3);
    expect(r.body).not.toHaveProperty('sub');
    expect(JSON.stringify(r.body.withheldFields)).not.toContain(NID);
  });

  it('untrusted principal shape from broken auth callback refuses 503 rather than redeeming for arbitrary orgRef', async () => {
    const { runOwnerPassportRedeem } = await loadRedeem();
    const d = makePartnerDeps();
    let redeemed = false;
    d.authenticate = async () => ({});
    d.executeRedeem = async () => { redeemed = true; return { http: 200, body: { status: 'GRANTED', fields: {} } }; };
    await expect(runOwnerPassportRedeem(d, redeemOpInput())).rejects.toMatchObject({ status: 503 });
    expect(redeemed).toBe(false);
  });
});

describe('Q-716 F2 bookingIdentityOwner: opaque refs, minimum attributes, guardian/market refusals, no national id read', () => {
  it('self branch returns opaque refs and minimum fields only, never raw sub, dependantId, email or nationalId', async () => {
    const { runOwnerBookingIdentity } = await loadPrivacy();
    const db = makeBookingDb({ profiles: [profileRow()] });
    const r = await runOwnerBookingIdentity({ profile: db.profile, dependant: db.dependant }, bookingInput(), { nowMs: NOW });
    expect(r.subjectKind).toBe('SELF');
    expect(r.contactIsGuardian).toBe(false);
    expect(r.phone).toBe('+201000000111');
    expect(r.firstNameEn).toBe('Sami');
    expect(r.lastNameEn).toBe('Alpha Beta');
    expect(typeof r.subjectRef).toBe('string');
    expect(r.subjectRef).not.toBe(SUB);
    expect(r.subjectRef.length).toBeGreaterThanOrEqual(16);
    expect(Object.keys(r).sort()).toEqual(['contactIsGuardian', 'firstNameEn', 'gender', 'lastNameEn', 'locale', 'patientRef', 'phone', 'subjectKind', 'subjectRef']);
    expect(JSON.stringify(r)).not.toContain(SUB);
    expect(JSON.stringify(r)).not.toContain(NID);
    const sel = db.calls[0].args.select;
    expect(sel.nationalIdEnc).toBeUndefined();
    expect(sel.nationalId).toBeUndefined();
  });

  it('dependant branch keeps guardian link + expiry authority refusal rules, marks contactIsGuardian and uses dependant minimum name/gender with no DOB/evidence', async () => {
    const { runOwnerBookingIdentity } = await loadPrivacy();
    const db = makeBookingDb({ profiles: [profileRow()], deps: [dependantRow()] });
    const r = await runOwnerBookingIdentity({ profile: db.profile, dependant: db.dependant }, bookingInput({ dependantId: 'dep-1' }), { nowMs: NOW });
    expect(r.subjectKind).toBe('DEPENDANT');
    expect(r.contactIsGuardian).toBe(true);
    expect(r.firstNameEn).toBe('Lina');
    expect(r.gender).toBe('FEMALE');
    expect(r.patientRef).not.toBe('dep-1');
    expect(r.patientRef).not.toBe(r.subjectRef);
    expect(JSON.stringify(r)).not.toContain('EVIDENCE_CANARY_REF');
    expect(JSON.stringify(r)).not.toContain(NID2);
  });

  it('refusal codes and statuses preserved: PROFILE_NOT_FOUND (also market mismatch uniform 404), NOT_GUARDIAN, GUARDIAN_ACCESS_EXPIRED, PROFILE_INCOMPLETE', async () => {
    const { runOwnerBookingIdentity } = await loadPrivacy();
    const expectCode = async (input: Row, deps: any, status: number, code: string) => {
      let err: any = null;
      try { await runOwnerBookingIdentity(deps, input, { nowMs: NOW }); } catch (e) { err = e; }
      expect(err).not.toBeNull();
      expect(err.status).toBe(status);
      expect(err.code).toBe(code);
      expect(SAFE_CODE_RE.test(err.code)).toBe(true);
    };
    await expectCode(bookingInput({ sub: 'missing-sub' }), makeBookingDb(), 404, 'PROFILE_NOT_FOUND');
    await expectCode(bookingInput({ market: 'SA' }), makeBookingDb(), 404, 'PROFILE_NOT_FOUND'); // wrong market isolation -> same 404 as unknown
    await expectCode(bookingInput({ sub: SUB, dependantId: 'dep-other-guardian' }), makeBookingDb({ deps: [dependantRow({ id: 'dep-other-guardian', guardianSub: OTHER_SUB })] }), 403, 'NOT_GUARDIAN');
    await expectCode(bookingInput({ dependantId: 'dep-exp' }), makeBookingDb({ deps: [dependantRow({ id: 'dep-exp', expiresAt: new Date(NOW) })] }), 403, 'GUARDIAN_ACCESS_EXPIRED'); // ends AT expiry instant
    await expectCode(bookingInput(), makeBookingDb({ profiles: [profileRow({ phone: null })] }), 400, 'PROFILE_INCOMPLETE');
  });

  it('malformed/extra input refused INVALID_INPUT before DB; db throw with canary nationalId mapped to fixed code/message with no canary', async () => {
    const { runOwnerBookingIdentity } = await loadPrivacy();
    const db = makeBookingDb();
    let err: any = null;
    try { await runOwnerBookingIdentity({ profile: db.profile, dependant: db.dependant }, { sub: SUB, market: 'eg', extra: 1 }, { nowMs: NOW }); } catch (e) { err = e; }
    expect(err.status).toBe(400);
    expect(err.code).toBe('INVALID_INPUT');
    expect(db.calls).toHaveLength(0);
    const badDb = { profile: { findUnique: async () => { throw new Error(`db row leak ${NID}`); } }, dependant: db.dependant };
    try { await runOwnerBookingIdentity(badDb, bookingInput(), { nowMs: NOW }); } catch (e: any) {
      expect(String(e.message)).not.toContain(NID);
      expect(e.status >= 400 && e.status < 600).toBe(true);
    }
  });
});

describe('Q-716 F3 DSAR export: session requester verification, national-id scrub, time-limited HMAC ticket and audited delivery', () => {
  it('generate returns ONLY opaque delivery metadata (never result/profile/national id) and persists scrubbed export on owner', async () => {
    const { requestOwnerDsarExport, OWNER_DSAR_TICKET_TTL_MS } = await loadPrivacy();
    const { deps, state } = makeDsarDeps();
    const r = await requestOwnerDsarExport(deps, dsarGenInput(), { nowMs: NOW, ticketKey: KEY });
    expect(Object.keys(r).sort()).toEqual(['deliveryRef', 'expiresAt', 'legalCompletenessStatus', 'requestId', 'status']);
    expect(r.status).toBe('COMPLETED');
    expect(r.legalCompletenessStatus).toBe('PENDING_PROFESSIONAL_VALIDATION');
    expect(Date.parse(r.expiresAt)).toBe(NOW + OWNER_DSAR_TICKET_TTL_MS);
    const ansStr = JSON.stringify(r);
    expect(ansStr).not.toContain(NID);
    expect(ansStr).not.toContain(NID2);
    expect(ansStr).not.toContain('Sami Alpha Beta'); // no profile data in port answer
    const stored = [...state.rows.values()][0] as Row;
    expect(stored.result).toBeTruthy();
    const sStr = JSON.stringify(stored.result);
    expect(sStr).not.toContain(NID);
    expect(sStr).not.toContain(NID2);
    expect(sStr).not.toContain('iph'); // ipHash scrubbed
    expect(stored.result.profile.nameEn).toBe('Sami Alpha Beta'); // owner export sections preserved
    expect(stored.result.providerBookings).toEqual([{ id: 'bk-1', note: 'synthetic booking' }]);
    expect(stored.result.kiorlyLinks).toEqual([{ ref: 'lnk-synth' }]);
    expect(stored.result.legalCompletenessStatus).toBe('PENDING_PROFESSIONAL_VALIDATION');
    expect(state.audits.some((a) => a.action === 'dsar.export_generated')).toBe(true);
  });

  it('requester verification failures (unknown session, wrong sub, revoked session) refuse 403 before building export with fixed code and refusal audit', async () => {
    const { requestOwnerDsarExport } = await loadPrivacy();
    for (const mut of [
      (s: Map<string, Row>) => { s.delete(SESSION); },
      (s: Map<string, Row>) => { s.set(SESSION, { sub: OTHER_SUB, revokedAt: null }); },
      (s: Map<string, Row>) => { s.set(SESSION, { sub: SUB, revokedAt: new Date(NOW - 1000) }); },
    ]) {
      const { deps, state } = makeDsarDeps();
      mut(state.sessions);
      let err: any = null;
      try { await requestOwnerDsarExport(deps, dsarGenInput(), { nowMs: NOW, ticketKey: KEY }); } catch (e) { err = e; }
      expect(err).not.toBeNull();
      expect(err.status).toBe(403);
      expect(err.code).toBe('DSAR_REQUESTER_UNAUTHORIZED');
      expect(String(err.message)).not.toContain(NID);
      expect(state.calls.filter((c: Row) => c.kind === 'build')).toHaveLength(0); // export never built for unverified requester
      expect(state.rows.size).toBe(0);
      expect(state.audits.some((a) => a.action === 'dsar.export_refused')).toBe(true);
    }
  });

  it('invalid closed input (bad callId/sessionSid/extra key) refused 400 before session lookup or DB writes', async () => {
    const { requestOwnerDsarExport } = await loadPrivacy();
    for (const bad of [undefined, {}, dsarGenInput({ callId: 'bad call id spaces' }), dsarGenInput({ callId: '' }), dsarGenInput({ sessionSid: '' }), dsarGenInput({ extra: 1 })]) {
      const { deps, state } = makeDsarDeps();
      await expect(requestOwnerDsarExport(deps, bad, { nowMs: NOW, ticketKey: KEY })).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' });
      expect(state.calls).toHaveLength(0);
    }
  });

  it('repeated callId is idempotent via deterministic row id (upsert once and stable expiry and deliveryRef on retry)', async () => {
    const { requestOwnerDsarExport } = await loadPrivacy();
    const { deps, state } = makeDsarDeps();
    const r1 = await requestOwnerDsarExport(deps, dsarGenInput(), { nowMs: NOW, ticketKey: KEY });
    const r2 = await requestOwnerDsarExport(deps, dsarGenInput(), { nowMs: NOW + 60_000, ticketKey: KEY }); // retry 1 min later same callId
    expect(r2.requestId).toBe(r1.requestId);
    expect(r2.expiresAt).toBe(r1.expiresAt);
    expect(r2.deliveryRef).toBe(r1.deliveryRef);
    expect(state.rows.size).toBe(1);
  });

  it('status op returns status/expiry/ticket validity ONLY (never export result), uniform null shape for unknown or other-sub request, and false when expired or tampered', async () => {
    const { requestOwnerDsarExport, statusOwnerDsarExport } = await loadPrivacy();
    const { deps } = makeDsarDeps();
    const g = await requestOwnerDsarExport(deps, dsarGenInput(), { nowMs: NOW, ticketKey: KEY });
    const okS = await statusOwnerDsarExport(deps, { sub: SUB, sessionSid: SESSION, requestId: g.requestId, deliveryRef: g.deliveryRef }, { nowMs: NOW + 1000, ticketKey: KEY });
    expect(Object.keys(okS).sort()).toEqual(['expired', 'expiresAt', 'requestId', 'status', 'validTicket']);
    expect(okS).toMatchObject({ status: 'COMPLETED', expired: false, validTicket: true });
    expect(JSON.stringify(okS)).not.toContain('nameEn');
    const expS = await statusOwnerDsarExport(deps, { sub: SUB, sessionSid: SESSION, requestId: g.requestId, deliveryRef: g.deliveryRef }, { nowMs: Date.parse(g.expiresAt) + 1, ticketKey: KEY });
    expect(expS.validTicket).toBe(false);
    expect(expS.expired).toBe(true);
    const other = await statusOwnerDsarExport(deps, { sub: SUB, sessionSid: SESSION, requestId: 'dsar_nonexistent', deliveryRef: g.deliveryRef }, { nowMs: NOW + 1000, ticketKey: KEY });
    expect(other.status).toBeNull();
    expect(other.validTicket).toBe(false);
  });

  it('owner-internal deliverOwnerDsarExport delivers sanitized export only inside owner on valid session+ticket+unexpired, appends audit, and uniformly refuses all tamper/expiry/cross-sub cases with audit', async () => {
    const { requestOwnerDsarExport, deliverOwnerDsarExport } = await loadPrivacy();
    const { deps, state } = makeDsarDeps();
    const g = await requestOwnerDsarExport(deps, dsarGenInput(), { nowMs: NOW, ticketKey: KEY });
    const out = await deliverOwnerDsarExport(deps, { sub: SUB, sessionSid: SESSION, requestId: g.requestId, deliveryRef: g.deliveryRef }, { nowMs: NOW + 1000, ticketKey: KEY });
    expect((out.profile as Row).nameEn).toBe('Sami Alpha Beta');
    expect(JSON.stringify(out)).not.toContain(NID);
    expect(state.audits.some((a) => a.action === 'dsar.export_delivered')).toBe(true);

    const badCases: { input: Row; nowMs: number }[] = [
      { input: { sub: OTHER_SUB, sessionSid: SESSION, requestId: g.requestId, deliveryRef: g.deliveryRef }, nowMs: NOW + 1 }, // session sub mismatch (session belongs to SUB)
      { input: { sub: SUB, sessionSid: SESSION, requestId: g.requestId, deliveryRef: g.deliveryRef.slice(0, -2) + 'xx' }, nowMs: NOW + 1 }, // tampered sig
      { input: { sub: SUB, sessionSid: SESSION, requestId: g.requestId, deliveryRef: g.deliveryRef }, nowMs: Date.parse(g.expiresAt) + 1 }, // expired
    ];
    for (const c of badCases) {
      let err: any = null;
      const before = state.audits.length;
      try { await deliverOwnerDsarExport(deps, c.input, { nowMs: c.nowMs, ticketKey: KEY }); } catch (e) { err = e; }
      expect(err).not.toBeNull();
      expect(err.status).toBe(403);
      expect(err.code).toBe('DSAR_DELIVERY_REFUSED');
      expect(String(err.message)).not.toContain(NID);
      expect(state.audits.length).toBe(before + 1); // refusal audited
    }
  });

  it('success path fails closed when audit write fails (no ticket and no delivery payload without an audit trail)', async () => {
    const { requestOwnerDsarExport, deliverOwnerDsarExport } = await loadPrivacy();
    const { deps, state } = makeDsarDeps();
    const g = await requestOwnerDsarExport(deps, dsarGenInput(), { nowMs: NOW, ticketKey: KEY });
    state.failAudit = true;
    await expect(requestOwnerDsarExport(deps, dsarGenInput({ callId: 'call-dsar-audit-fail' }), { nowMs: NOW, ticketKey: KEY })).rejects.toMatchObject({ status: 503, code: 'DSAR_AUDIT_UNAVAILABLE' });
    await expect(deliverOwnerDsarExport(deps, { sub: SUB, sessionSid: SESSION, requestId: g.requestId, deliveryRef: g.deliveryRef }, { nowMs: NOW, ticketKey: KEY })).rejects.toMatchObject({ status: 503, code: 'DSAR_AUDIT_UNAVAILABLE' });
  });

  it('default TTL cap is a code constant <= 30 minutes even if caller opts asks for larger ttl', async () => {
    const { requestOwnerDsarExport, OWNER_DSAR_TICKET_TTL_MS } = await loadPrivacy();
    expect(OWNER_DSAR_TICKET_TTL_MS).toBeLessThanOrEqual(30 * 60_000);
    const { deps } = makeDsarDeps();
    const r = await requestOwnerDsarExport(deps, dsarGenInput(), { nowMs: NOW, ticketKey: KEY, ttlMs: 999 * 86_400_000 });
    expect(Date.parse(r.expiresAt) - NOW).toBeLessThanOrEqual(OWNER_DSAR_TICKET_TTL_MS);
  });
});

describe('Q-716 wiring on real PortRegistry and local PortClients transport', () => {
  it('local PortClients F2 booking with prisma delegate returns clean opaque answer and mutating F1/F3 require idempotency key; F3 returns ticket only', async () => {
    const { OwnerPrivacyPortWiring } = await loadWiring();
    const db = makeBookingDb();
    const prisma = {
      patientProfile: { findUnique: (args: Row) => db.profile.findUnique(args) },
      dependant: { findFirst: (args: Row) => db.dependant.findFirst(args) },
      authSession: { findUnique: async () => ({ sub: SUB, revokedAt: null }) },
      dataRequest: {
        upsert: async ({ create }: Row) => ({ id: create.id, sub: create.sub, kind: create.kind, status: create.status, result: create.result, requestedAt: create.requestedAt }),
        findUnique: async () => null,
      },
      auditLog: { create: async () => ({}) },
    };
    const registry = new PortRegistry();
    new OwnerPrivacyPortWiring(registry, { buildExport: async () => ({ profile: { nameEn: 'Sami', nationalId: NID } }) } as never, prisma as never, { authenticate: async () => ({ orgRef: 'o', product: 'CLINIC', clientKey: 'c' }) } as never, { redeem: async () => ({ http: 200, body: { status: 'GRANTED', fields: {} } }) } as never).onModuleInit();
    const clients = new PortClients(registry, new MemoryPortStateStore(), {} as never);
    clients.env = { ...process.env, SEPARATION_PORT_PATIENT_IDENTITY_REMOTE: 'false' };

    const b = await clients.call('patient-identity' as never, OP_F2, bookingInput(), {});
    expect(b.subjectKind).toBe('SELF');
    expect(JSON.stringify(b)).not.toContain(NID);

    await expect(clients.call('patient-identity' as never, OP_F3_GEN, dsarGenInput(), {})).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
    const g = await clients.call('patient-identity' as never, OP_F3_GEN, dsarGenInput(), { idempotencyKey: 'idem-dsar-1' });
    expect(g.status).toBe('COMPLETED');
    expect(g).not.toHaveProperty('result');
    expect(JSON.stringify(g)).not.toContain(NID);

    await expect(clients.call('patient-identity' as never, OP_F1, redeemOpInput(), {})).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
  });

  it('PORT_DEFS mutating contract matches real port layer expectation (mutating ops require idempotency key on PortClients)', async () => {
    const ops = (PORT_DEFS['patient-identity'] as Row).ops;
    for (const op of [OP_F1, OP_F3_GEN]) expect(ops[op].mutating).toBe(true);
    for (const op of [OP_F2, OP_F3_ST]) expect(ops[op].mutating).toBe(false);
  });
});

describe('Q-716 IR review blockers at c755f67f (B1 field filter empty-refusal, B2 health_passport flag, B3 idempotency storage, path pin, 429 retry)', () => {
  it('B1: nationalIdFull-only request fails 400 PASSPORT_FIELDS_EMPTY BEFORE executeRedeem (token kept, no default release), and nationalIdLast4 is explicit', async () => {
    const { runOwnerPassportRedeem } = await loadRedeem();
    for (const rf of [['nationalIdFull'], ['nationalIdFull', 'nationalIdFull']]) {
      const d = makePartnerDeps();
      let err: any = null;
      try { await runOwnerPassportRedeem(d, redeemOpInput({ requestedFields: rf })); } catch (e) { err = e; }
      expect(err).not.toBeNull();
      expect(err.status).toBe(400);
      expect(err.code).toBe('PASSPORT_FIELDS_EMPTY');
      expect(d.calls.filter((c: Row) => c.kind === 'redeem')).toHaveLength(0);
      expect(JSON.stringify(err.getResponse ? err.getResponse() : err)).not.toContain(NID);
    }
    // nationalIdFull + name passes ONLY ['name'] to redeem (never undefined), marks nationalIdFull withheld as code only
    const d2 = makePartnerDeps({ leakNationalId: true });
    const r2 = await runOwnerPassportRedeem(d2, redeemOpInput({ requestedFields: ['nationalIdFull', 'name'] }));
    expect(d2.calls.find((c: Row) => c.kind === 'redeem').i.requestedFields).toEqual(['name']);
    expect(r2.body.withheldFields).toEqual(expect.arrayContaining(['nationalIdFull']));
    expect(r2.body.fields).toEqual({ name: { ar: null, en: 'Sami Alpha Beta' } });
    expect(JSON.stringify(r2)).not.toContain(NID);

    // nationalIdLast4 alone is explicit: passed as ['nationalIdLast4'], returned only as exact 4 digits (never full 14-digit value even if upstream misbehaves)
    const d3 = makePartnerDeps({ leakNationalId: true });
    d3.executeRedeem = async (a: Row, i: Row) => { d3.calls.push({ kind: 'redeem', a, i }); return { http: 200, body: { status: 'GRANTED', fields: { nationalIdLast4: '7890' }, grantedFields: ['nationalIdLast4'], nationalIdLast4: NID } }; };
    const r3 = await runOwnerPassportRedeem(d3, redeemOpInput({ requestedFields: ['nationalIdLast4'] }));
    expect(d3.calls.find((c: Row) => c.kind === 'redeem').i.requestedFields).toEqual(['nationalIdLast4']);
    expect(r3.body.withheldFields).not.toContain('nationalIdLast4');
    expect(r3.body.withheldFields).not.toContain('nationalIdFull');
    expect(r3.body.fields).toEqual({ nationalIdLast4: '7890' });
    expect(JSON.stringify(r3)).not.toContain(NID);
    // hostile upstream returning 14 digits under nationalIdLast4 key is dropped by shape check
    d3.executeRedeem = async (a: Row, i: Row) => { d3.calls.push({ kind: 'redeem', a, i }); return { http: 200, body: { status: 'GRANTED', fields: { nationalIdLast4: NID }, grantedFields: ['nationalIdLast4'] } }; };
    const r4 = await runOwnerPassportRedeem(d3, redeemOpInput({ requestedFields: ['nationalIdLast4'] }));
    expect(r4.body.fields).toEqual({});
    expect(JSON.stringify(r4)).not.toContain(NID);

    // omitted requestedFields passes explicit safe defaults to redeem, never undefined
    const d5 = makePartnerDeps();
    await runOwnerPassportRedeem(d5, redeemOpInput({ requestedFields: undefined }));
    expect(d5.calls.find((c: Row) => c.kind === 'redeem').i.requestedFields).toEqual(['name', 'dob', 'sex', 'phone']);
  });

  it('B2: kiorly.health_passport kill switch checked first with exact key; OFF, throwing source, or ABSENT flag source all fail closed without auth or redeem', async () => {
    const { runOwnerPassportRedeem } = await loadRedeem();
    const d1 = makePartnerDeps({ extra: { assertFlagEnabled: async (k: string) => { expect(k).toBe('kiorly.health_passport'); throw new ApiError(403, 'FEATURE_DISABLED', 'off CANARY_RAW'); } } });
    await expect(runOwnerPassportRedeem(d1, redeemOpInput())).rejects.toMatchObject({ status: 403, code: 'FEATURE_DISABLED' });
    expect(d1.calls).toHaveLength(0); // neither authenticate nor redeem ran when flag off

    const d2 = makePartnerDeps({ extra: { assertFlagEnabled: async () => { throw new Error('flag db down ' + NID); } } });
    let e2: any = null;
    try { await runOwnerPassportRedeem(d2, redeemOpInput()); } catch (e) { e2 = e; }
    expect(e2).not.toBeNull();
    expect([403, 503]).toContain(e2.status);
    expect(String(e2.message)).not.toContain(NID);
    expect(d2.calls).toHaveLength(0);

    const d3 = makePartnerDeps(); delete (d3 as any).assertFlagEnabled;
    await expect(runOwnerPassportRedeem(d3, redeemOpInput())).rejects.toMatchObject({ status: 403, code: 'FEATURE_DISABLED' });
    expect(d3.calls).toHaveLength(0);

    // wiring level: FlagsService resolved via ModuleRef must run assertEnabled('kiorly.health_passport'); absent provider in ModuleRef fails closed
    const { OwnerPrivacyPortWiring } = await loadWiring();
    const seenKeys: string[] = [];
    const moduleRefOff = { get: () => ({ assertEnabled: async (k: string) => { seenKeys.push(k); throw new ApiError(403, 'FEATURE_DISABLED', 'flag off'); } }) };
    const reg1 = new PortRegistry();
    new OwnerPrivacyPortWiring(reg1, undefined, undefined, { authenticate: async () => ({ orgRef: 'o', product: 'CLINIC' }) } as never, { redeem: jest.fn() } as never, moduleRefOff as never).onModuleInit();
    await expect(reg1.get('patient-identity' as never, OP_F1)(redeemOpInput(), { port: 'patient-identity' as never, op: OP_F1, remote: false })).rejects.toMatchObject({ status: 403, code: 'FEATURE_DISABLED' });
    expect(seenKeys).toEqual(['kiorly.health_passport']);

    const moduleRefMissing = { get: () => { throw new Error('UnknownElementException: FlagsService not found'); } };
    const reg2 = new PortRegistry();
    new OwnerPrivacyPortWiring(reg2, undefined, undefined, { authenticate: async () => ({ orgRef: 'o', product: 'CLINIC' }) } as never, { redeem: jest.fn() } as never, moduleRefMissing as never).onModuleInit();
    await expect(reg2.get('patient-identity' as never, OP_F1)(redeemOpInput(), { port: 'patient-identity' as never, op: OP_F1, remote: false })).rejects.toMatchObject({ status: 403, code: 'FEATURE_DISABLED' });
  });

  it('B3: stored idempotency copy and replay answer carry ZERO personal fields / patient ref and short ttlMs (<=60s), first call still full clean answer', async () => {
    const { OwnerPrivacyPortWiring } = await loadWiring();
    const moduleRefOn = { get: () => ({ assertEnabled: async () => {} }) };
    const reg = new PortRegistry();
    const fullName = 'Sami Alpha Beta';
    new OwnerPrivacyPortWiring(reg, undefined, undefined, { authenticate: async () => ({ orgRef: 'o', product: 'CLINIC' }) } as never, {
      redeem: async () => ({ http: 200, body: { status: 'GRANTED', kiorlyPatientRef: 'kxpr_abcdefghijklmnopqrstuvwxyz012345', grantedFields: ['name', 'phone'], fields: { name: { ar: null, en: fullName }, phone: '+201000000111' } } }),
    } as never, moduleRefOn as never).onModuleInit();

    const store = new MemoryPortStateStore();
    const writes: Row[] = [];
    const origWrite = (store as any).write.bind(store);
    (store as any).write = async (k: string, v: Row, ttl: number) => { writes.push({ k, v, ttl }); return origWrite(k, v, ttl); };
    const clients = new PortClients(reg, store, {} as never);
    clients.env = { ...process.env, SEPARATION_PORT_PATIENT_IDENTITY_REMOTE: 'false' };
    const input = redeemOpInput({ requestedFields: ['name', 'phone'] });
    const first = await clients.call('patient-identity' as never, OP_F1, input, { idempotencyKey: 'idem-f1-b3-key' });
    expect(JSON.stringify(first)).toContain(fullName); // first caller gets its fresh answer

    expect(writes.length).toBeGreaterThan(0);
    const doneWrites = writes.filter((w) => w.v?.state === 'DONE');
    expect(doneWrites.length).toBe(1);
    expect(JSON.stringify(doneWrites[0].v)).not.toContain(fullName);
    expect(JSON.stringify(doneWrites[0].v)).not.toContain('+201000000111');
    expect(JSON.stringify(doneWrites[0].v)).not.toContain('kxpr_abcdefghijklmnopqrstuvwxyz012345');
    expect(doneWrites[0].ttl).toBeLessThanOrEqual(60_000);

    const second = await clients.call('patient-identity' as never, OP_F1, input, { idempotencyKey: 'idem-f1-b3-key' });
    expect(JSON.stringify(second)).not.toContain(fullName);
    expect(JSON.stringify(second)).not.toContain('+201000000111');
    expect(JSON.stringify(second)).not.toContain('kxpr_');
    expect((second as Row).fields).toBeUndefined();
    expect((second as Row).body?.fields).toBeUndefined();
  });

  it('Non-blocking: originalUrl path pinned to /api/v1/partner/passport/redeem and 429 retryAfterSec preserved safely without raw message', async () => {
    const { runOwnerPassportRedeem } = await loadRedeem();
    for (const u of ['/api/v1/partner/passport/revoke', '/api/v1/partner/other', '/partner/passport/redeem?x=/other']) {
      const d = makePartnerDeps();
      let err: any = null;
      try { await runOwnerPassportRedeem(d, redeemOpInput({}, { originalUrl: u })); } catch (e) { err = e; }
      expect(err).not.toBeNull();
      expect(err.status).toBe(400);
      expect(d.calls).toHaveLength(0); // refused before authenticate/redeem
    }
    const d2 = makePartnerDeps({ extra: { authenticate: async () => { throw new ApiError(429, 'RATE_LIMITED', 'raw cause ' + NID, { retryAfterSec: 17 }); } } });
    let e429: any = null;
    try { await runOwnerPassportRedeem(d2, redeemOpInput()); } catch (e) { e429 = e; }
    expect(e429).not.toBeNull();
    expect(e429.status).toBe(429);
    expect(e429.code).toBe('RATE_LIMITED');
    const resp = typeof e429.getResponse === 'function' ? e429.getResponse() : {};
    expect(resp.retryAfterSec).toBe(17);
    expect(JSON.stringify(resp)).not.toContain(NID);
  });
});

