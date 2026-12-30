/**
 * Q-717 owner phone and display-name ops (`displayNameProjection`, `resolveSubByPhone`, `confirmAddressPhone`) on `patient-identity`.
 * Red-first spec: imports the new pure module lazily so the suite executes on unmodified base source and fails per test. Synthetic data only:
 * all phone numbers use the NANP reserved fictional 555-01xx range (`+120255501xx`, matching strict E.164 shape); no emails, no real data, no DB,
 * no network. Rate-limit boundaries and timing/work-step checks use injected clocks and step recorders (deterministic, no wall-clock pass/fail).
 */
import { PORT_DEFS, PORT_NAMES } from '../common/ports/port-definitions';
import { maskDisplayName } from '../common/contact-masks';
import type { RateLimiter } from '../common/rate-limit';
import { ConsentService } from '../patient/consent/consent.service';
import { PatientService } from '../patient/patient.service';
import * as patientPublic from '../patient/patient-public';
import { PortClients } from './port-clients';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { SharedPortHandlers } from './shared-port-handlers';

type Row = Record<string, any>;

const OP_NAME = 'displayNameProjection';
const OP_PHONE = 'resolveSubByPhone';
const OP_CONFIRM = 'confirmAddressPhone';

const SUB_A = 'sub-q717-synth-a';
const SUB_B = 'sub-q717-synth-b';
const SUB_C = 'sub-q717-synth-c';
const SUB_D = 'sub-q717-synth-d';
// NANP reserved fictional 555-01xx numbers (documented synthetic, strict E.164 /^\+[1-9]\d{7,14}$/):
const P1 = '+12025550101';
const P2 = '+12025550102';
const P3 = '+12025550103';
const P_UNKNOWN = '+12025550199';
const CANARY = 'Q717_SYNTH_CANARY_DO_NOT_LEAK_5521';

const loadOpsModule = () => import('../patient/identity-phone-owner-ops');

interface ProfileFixture {
  sub: string; phone: string | null; nameEn: string | null; nameAr: string | null; deletedAt: Date | null;
  email: string | null; dateOfBirth: Date | null; gender: string | null; nationalIdHash: string | null;
}

const profile = (sub: string, phone: string | null, nameEn: string | null, extra: Partial<ProfileFixture> = {}): ProfileFixture => ({
  sub, phone, nameEn, nameAr: null, deletedAt: null, email: `synthetic-${sub}@example.invalid`, dateOfBirth: new Date('1990-01-01T00:00:00.000Z'),
  gender: 'unspecified', nationalIdHash: `nhash-${sub}`, ...extra,
});

function projectRow(r: ProfileFixture, select?: Record<string, boolean>) {
  if (!select) return { ...r };
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, r[k as keyof ProfileFixture]]));
}

function makeDb(profiles: ProfileFixture[]) {
  const findUniqueCalls: Row[] = [];
  const findManyCalls: Row[] = [];
  const findUnique = jest.fn(async (args: { where: { sub?: string }; select?: Record<string, boolean> }) => {
    findUniqueCalls.push(args);
    const r = profiles.find((p) => p.sub === args.where.sub);
    return r ? projectRow(r, args.select) : null;
  });
  const findMany = jest.fn(async (args: { where: { phone?: string; deletedAt?: null }; take?: number; select?: Record<string, boolean> }) => {
    findManyCalls.push(args);
    const list = profiles.filter((p) => p.phone === args.where.phone && (args.where.deletedAt !== null || p.deletedAt === null));
    return list.slice(0, args.take ?? 2).map((r) => projectRow(r, args.select));
  });
  return { prisma: { patientProfile: { findUnique, findMany } }, findUnique, findMany, findUniqueCalls, findManyCalls };
}

function makeHarness(profiles: ProfileFixture[] = [profile(SUB_A, P1, 'SynthAlpha Beta Gamma')]) {
  const db = makeDb(profiles);
  const outbox = { register: jest.fn(), enqueue: jest.fn() };
  const consentSvc = new ConsentService(db.prisma as never, outbox as never);
  const patients = new PatientService(db.prisma as never, {} as never, {} as never, outbox as never, {} as never, consentSvc as never, undefined);
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, patients, {} as never, {} as never, {} as never, undefined, db.prisma as never).onModuleInit();
  const transport = { call: jest.fn(async () => { throw new Error('remote transport must not be called'); }) };
  const clients = new PortClients(registry, new MemoryPortStateStore(), transport as never, undefined, undefined);
  const call = (op: string, input: unknown) => clients.call('patient-identity' as never, op as never, input) as Promise<Row>;
  return { ...db, patients, registry, clients, transport, outbox, call };
}

const refusal = async (fn: () => Promise<unknown> | unknown) => {
  try { await fn(); } catch (e) {
    const x = e as Row;
    return { e: x, status: x?.status ?? x?.getStatus?.(), code: x?.code ?? x?.getResponse?.()?.code, msg: String(x?.message ?? '') };
  }
  throw new Error('expected refusal, call resolved');
};

const baseProfiles = () => [
  profile(SUB_A, P1, 'SynthAlpha Beta Gamma', { nameAr: 'SynthArAlpha Other' }),
  profile(SUB_B, P2, 'SynthGamma Delta'),
  profile(SUB_C, P3, 'Deleted Person', { deletedAt: new Date('2026-12-01T00:00:00.000Z') }),
  profile(SUB_D, null, 'NoPhone Person'),
];

describe('Q-717 registration, op definitions and public barrel', () => {
  it('registers exactly three additive non-mutating 3000 ms ops matching exported port consts, preserving sibling ops and port count', async () => {
    const m = await loadOpsModule();
    const ops: Row = (PORT_DEFS['patient-identity'] as Row).ops;
    expect(ops[OP_NAME]).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops[OP_PHONE]).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops[OP_CONFIRM]).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops[OP_NAME].durable).toBeFalsy();
    expect(ops[OP_PHONE].durable).toBeFalsy();
    expect(ops[OP_CONFIRM].durable).toBeFalsy();
    expect(m.DISPLAY_NAME_PROJECTION_PORT).toEqual({ port: 'patient-identity', op: OP_NAME, mutating: false, timeoutMs: 3000 });
    expect(m.RESOLVE_SUB_BY_PHONE_PORT).toEqual({ port: 'patient-identity', op: OP_PHONE, mutating: false, timeoutMs: 3000 });
    expect(m.CONFIRM_ADDRESS_PHONE_PORT).toEqual({ port: 'patient-identity', op: OP_CONFIRM, mutating: false, timeoutMs: 3000 });
    expect(ops.resolveSubByAccountId).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops.effectiveConsent).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(PORT_NAMES).toHaveLength(Object.keys(PORT_DEFS).length);
    expect(PORT_DEFS['patient-identity'].callee).toBe('SHARED');
  });

  it('registers all three handlers on SharedPortHandlers and methods on PatientService, and exports contract/parsers from patient-public', async () => {
    const m = await loadOpsModule();
    const h = makeHarness();
    for (const op of [OP_NAME, OP_PHONE, OP_CONFIRM]) expect(h.registry.has('patient-identity' as never, op)).toBe(true);
    expect(typeof (h.patients as Row).displayNameProjection).toBe('function');
    expect(typeof (h.patients as Row).resolveSubByPhone).toBe('function');
    expect(typeof (h.patients as Row).confirmAddressPhone).toBe('function');
    const pub = patientPublic as Row;
    for (const k of ['DISPLAY_NAME_PROJECTION_PORT', 'RESOLVE_SUB_BY_PHONE_PORT', 'CONFIRM_ADDRESS_PHONE_PORT', 'DISPLAY_NAME_PURPOSES', 'PHONE_LOOKUP_PURPOSES', 'ADDRESS_CONFIRM_PURPOSES', 'parseDisplayNameProjectionAnswer', 'parseResolveSubByPhoneAnswer', 'parseConfirmAddressPhoneAnswer', 'isValidE164Phone']) {
      expect(pub[k]).toBeDefined();
    }
    expect(m.DISPLAY_NAME_PURPOSES).toEqual(['clinic-booking', 'care-team', 'directory-public']);
    expect(m.PHONE_LOOKUP_PURPOSES.length).toBeGreaterThanOrEqual(1);
    expect(m.ADDRESS_CONFIRM_PURPOSES.length).toBeGreaterThanOrEqual(1);
  });

  it('is callable locally through PortClients with no idempotency key, zero remote transport and zero outbox calls', async () => {
    const m = await loadOpsModule();
    const h = makeHarness();
    const a = await h.call(OP_PHONE, { phone: P1, purpose: m.PHONE_LOOKUP_PURPOSES[0] });
    expect(m.parseResolveSubByPhoneAnswer(a)).toEqual({ sub: SUB_A });
    const n = await h.call(OP_NAME, { sub: SUB_A, purpose: 'clinic-booking' });
    expect(m.parseDisplayNameProjectionAnswer(n)).toEqual({ name: 'SynthAlpha' });
    const c = await h.call(OP_CONFIRM, { sub: SUB_A, phone: P1, purpose: m.ADDRESS_CONFIRM_PURPOSES[0] });
    expect(m.parseConfirmAddressPhoneAnswer(c)).toEqual({ confirmed: true });
    expect(h.transport.call).not.toHaveBeenCalled();
    expect(h.outbox.enqueue).not.toHaveBeenCalled();
  });
});

describe('Q-717 displayNameProjection policy and non-disclosure', () => {
  it('projects per purpose policy map (given-name, masked-name) and never returns full profile fields', async () => {
    const m = await loadOpsModule();
    const factory = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never);
    const g = await factory.displayNameProjection({ sub: SUB_A, purpose: 'clinic-booking' });
    expect(g).toEqual({ name: 'SynthAlpha' });
    expect(Object.keys(g)).toEqual(['name']);

    const care = await factory.displayNameProjection({ sub: SUB_A, purpose: 'care-team' });
    expect(care).toEqual({ name: maskDisplayName('SynthAlpha Beta Gamma') });
    expect(care.name).not.toContain('Gamma');
    const dir = await factory.displayNameProjection({ sub: SUB_A, purpose: 'directory-public' });
    expect(Object.keys(dir)).toEqual(['name']);
    expect(JSON.stringify(dir)).not.toContain('email');
  });

  it('answers uniform { name: null } for unknown, soft-deleted and nameless subjects and unauthorized or malformed input', async () => {
    const m = await loadOpsModule();
    const db = makeDb([...baseProfiles(), profile('sub-nm', null, '   ')]);
    const factory = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never);
    expect(await factory.displayNameProjection({ sub: 'sub-missing', purpose: 'clinic-booking' })).toEqual({ name: null });
    expect(await factory.displayNameProjection({ sub: SUB_C, purpose: 'clinic-booking' })).toEqual({ name: null });
    expect(await factory.displayNameProjection({ sub: 'sub-nm', purpose: 'clinic-booking' })).toEqual({ name: null });

    const dbBefore = db.findUniqueCalls.length;
    const uniformEmpty = { name: null };
    for (const p of ['admin-export', 'CONSENT', '', 123, CANARY]) {
      expect(await factory.displayNameProjection({ sub: SUB_A, purpose: p })).toEqual(uniformEmpty);
    }
    for (const bad of [undefined, null, [], {}, { sub: SUB_A }, { purpose: 'clinic-booking' }, { sub: SUB_A, purpose: 'clinic-booking', extra: 1 },
      { sub: '', purpose: 'clinic-booking' }, { sub: 'x'.repeat(201), purpose: 'clinic-booking' },
      new Proxy({ sub: SUB_A, purpose: 'clinic-booking' }, { get() { throw new Error(CANARY); } }),
      new Proxy({ sub: SUB_A, purpose: 'clinic-booking' }, { ownKeys() { throw new Error(CANARY); } })]) {
      const ans = await factory.displayNameProjection(bad);
      expect(ans).toEqual(uniformEmpty);
      expect(JSON.stringify(ans)).not.toContain(CANARY);
    }
    expect(db.findUniqueCalls.length).toBe(dbBefore); // neither unauthorized purpose nor malformed input touches DB
  });
});

describe('Q-717 resolveSubByPhone non-disclosure and strict input', () => {
  const lookupPurpose = 'whatsapp-booking';

  it('resolves live profile phone on allowed purpose to exact { sub } and filters deletedAt on owner query', async () => {
    const m = await loadOpsModule();
    const db = makeDb(baseProfiles());
    const factory = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never);
    const ok = await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose });
    expect(ok).toEqual({ sub: SUB_A });
    expect(Object.keys(ok)).toEqual(['sub']);
    expect(JSON.stringify(ok)).not.toContain(P1);
    expect(db.findManyCalls).toHaveLength(1);
    expect(db.findManyCalls[0].where).toEqual({ phone: P1, deletedAt: null });
    expect(db.findManyCalls[0].take).toBe(2);
    expect(Object.keys(db.findManyCalls[0].select).sort()).toEqual(['phone', 'sub']);

    // Soft-deleted phone row is not resolved (callers R1/R3/R33 all use deletedAt: null)
    expect(await factory.resolveSubByPhone({ phone: P3, purpose: lookupPurpose })).toEqual({ sub: null });
  });

  it('answers deep-equal { sub: null } for unknown phone, malformed phone, unauthorized purpose and extra/missing keys', async () => {
    const m = await loadOpsModule();
    const db = makeDb(baseProfiles());
    const factory = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never);
    const unknown = await factory.resolveSubByPhone({ phone: P_UNKNOWN, purpose: lookupPurpose });
    expect(unknown).toEqual({ sub: null });
    const cases: unknown[] = [
      { phone: P1, purpose: 'public-enum' }, // real existing phone on UNAUTHORIZED purpose
      { phone: P1, purpose: CANARY },
      { phone: '2025550101', purpose: lookupPurpose }, // missing +
      { phone: '+02025550101', purpose: lookupPurpose }, // leading zero after +
      { phone: '+123456', purpose: lookupPurpose }, // too short
      { phone: '+1234567890123456', purpose: lookupPurpose }, // 16 digits, too long
      { phone: '+1 202 555 0101', purpose: lookupPurpose }, // spaces rejected (no silent coercion)
      { phone: `+1202555010${CANARY}`, purpose: lookupPurpose }, // letters
      { phone: P1, purpose: lookupPurpose, extra: 1 },
      { phone: P1 },
      { purpose: lookupPurpose },
      { phone: P1, purpose: lookupPurpose, sub: SUB_B },
      { phone: 123, purpose: lookupPurpose },
      null, undefined, [], 'phone',
      new Proxy({ phone: P1, purpose: lookupPurpose }, { get() { throw new Error(CANARY); } }),
      new Proxy({ phone: P1, purpose: lookupPurpose }, { ownKeys() { throw new Error(CANARY); } }),
    ];
    for (const c of cases) {
      const ans = await factory.resolveSubByPhone(c);
      expect(ans).toEqual(unknown); // deep-equal uniform response across all denial classes
      expect(JSON.stringify(ans)).not.toContain(CANARY);
      expect(JSON.stringify(ans)).not.toContain(P1);
    }
    // Invalid E.164 shapes and wrong key sets never query DB for the attacker phone string (uses dummy lookup or refuses)
    for (const arg of db.findManyCalls) expect(arg.where.phone).not.toContain(CANARY);
  });

  it('reads phone and purpose ONCE (flip-flopping getters cannot change validated inputs)', async () => {
    const m = await loadOpsModule();
    const db = makeDb(baseProfiles());
    const factory = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never);
    let phoneReads = 0, purposeReads = 0;
    const o = {
      get phone() { phoneReads += 1; return phoneReads === 1 ? P1 : P_UNKNOWN; },
      get purpose() { purposeReads += 1; return purposeReads === 1 ? lookupPurpose : 'public-enum'; },
    };
    const ans = await factory.resolveSubByPhone(o);
    expect(phoneReads).toBe(1);
    expect(purposeReads).toBe(1);
    expect(ans).toEqual({ sub: SUB_A });
  });
});

describe('Q-717 confirmAddressPhone non-disclosure and pairing', () => {
  const confirmPurpose = 'address-confirmation';

  it('confirms ONLY authorised matched (sub, live profile, exact non-null phone) pair to exact { confirmed: true } and returns false uniformly otherwise', async () => {
    const m = await loadOpsModule();
    const db = makeDb(baseProfiles());
    const factory = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never);

    const ok = await factory.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: confirmPurpose });
    expect(ok).toEqual({ confirmed: true });
    expect(Object.keys(ok)).toEqual(['confirmed']);
    expect(JSON.stringify(ok)).not.toContain(P1);

    const uniformFalse = { confirmed: false };
    const denials: unknown[] = [
      { sub: SUB_A, phone: P2, purpose: confirmPurpose }, // mismatch phone on real subject
      { sub: 'sub-does-not-exist', phone: P1, purpose: confirmPurpose }, // unknown subject
      { sub: SUB_C, phone: P3, purpose: confirmPurpose }, // soft-deleted subject
      { sub: SUB_D, phone: P1, purpose: confirmPurpose }, // stored profile phone is null -> never confirms arbitrary phone
      { sub: SUB_A, phone: P1, purpose: 'phone-enum' }, // unauthorized purpose with exact valid pair
      { sub: SUB_A, phone: 'bad-phone', purpose: confirmPurpose }, // malformed phone
      { sub: '', phone: P1, purpose: confirmPurpose },
      { sub: SUB_A, phone: P1, purpose: confirmPurpose, extra: true },
      { sub: SUB_A, phone: P1 },
      null, [], { sub: SUB_A },
      new Proxy({ sub: SUB_A, phone: P1, purpose: confirmPurpose }, { get() { throw new Error(CANARY); } }),
    ];
    for (const d of denials) {
      const ans = await factory.confirmAddressPhone(d);
      expect(ans).toEqual(uniformFalse);
      expect(JSON.stringify(ans)).not.toContain(CANARY);
      expect(JSON.stringify(ans)).not.toContain(P1);
    }
  });
});

describe('Q-717 rate limits: exact boundary, reset, bucket scope and fail-closed limiter errors', () => {
  const lookupPurpose = 'whatsapp-booking';

  it('default in-memory fixed-window limiter allows exactly limit, refuses limit+1 identically to unknown phone, and resets at window boundary and resetRateLimits()', async () => {
    const m = await loadOpsModule();
    const db = makeDb(baseProfiles());
    let clock = 1_000_000; // aligned to windowMs 1000
    const factory = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never, { nowMs: () => clock, rate: { phoneLookupLimit: 3, phoneLookupWindowMs: 1000 } });

    // Calls 1,2,3 (exact limit) succeed and return real sub; call 4 is refused with { sub: null } even though phone exists
    for (let i = 1; i <= 3; i++) expect(await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose })).toEqual({ sub: SUB_A });
    const unknown = await factory.resolveSubByPhone({ phone: P_UNKNOWN, purpose: 'other-bucket-test' }).catch(() => null); // different purpose bucket -> allowed (returns { sub: null } for unknown)
    expect(unknown).toEqual({ sub: null });
    const r4 = await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose });
    expect(r4).toEqual({ sub: null }); // rate-limited existing phone indistinguishable from unknown phone

    clock += 999; // still inside 1000 ms window
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose })).toEqual({ sub: null });
    clock += 1; // window boundary crossed (t - start >= windowMs)
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose })).toEqual({ sub: SUB_A });

    // Scope per (purpose, caller): exhausting bucket (purpose1, callerA) does not block callerB or purpose2, and resetRateLimits clears immediately
    clock = 1_000_000;
    for (let i = 0; i < 3; i++) await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose }, 'callerA');
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose }, 'callerA')).toEqual({ sub: null });
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose }, 'callerB')).toEqual({ sub: SUB_A });
    const p2 = m.PHONE_LOOKUP_PURPOSES.find((p) => p !== lookupPurpose)!;
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: p2 }, 'callerA')).toEqual({ sub: SUB_A });
    await factory.resetRateLimits();
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose }, 'callerA')).toEqual({ sub: SUB_A });
  });

  it('default rate constants are pinned and confirmAddressPhone rate limit refuses correct phone pair after exact limit', async () => {
    const m = await loadOpsModule();
    expect(m.PHONE_LOOKUP_RATE).toEqual({ limit: 20, windowMs: 60_000 });
    expect(m.ADDRESS_CONFIRM_RATE).toEqual({ limit: 30, windowMs: 60_000 });
    const db = makeDb(baseProfiles());
    let clock = 5_000_000;
    const factory = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never, { nowMs: () => clock, rate: { addressConfirmLimit: 2, addressConfirmWindowMs: 1000 } });
    expect(await factory.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation' })).toEqual({ confirmed: true });
    expect(await factory.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation' })).toEqual({ confirmed: true });
    expect(await factory.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation' })).toEqual({ confirmed: false });
    clock += 1000;
    expect(await factory.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation' })).toEqual({ confirmed: true });
  });

  it('injected RateLimiter (e.g. PgRateLimiter interface) is honoured and limiter failure fails closed without leaking cause', async () => {
    const m = await loadOpsModule();
    const db = makeDb(baseProfiles());
    const hits: string[] = [];
    let primaryHits = 0;
    const limiter: RateLimiter = {
      hit: async (key: string, limit: number, windowMs: number) => { hits.push(key); expect(limit === 5 || limit === m.PHONE_LOOKUP_SERVICE_CEILING.limit).toBe(true); expect(windowMs).toBe(1000); if (limit === 5) primaryHits += 1; return { ok: primaryHits <= 1, retryAfterSec: 0 }; },
      blocked: () => ({ ok: true, retryAfterSec: 0 }),
      reset: () => { hits.length = 0; primaryHits = 0; },
    };
    const factory = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never, { limiter, rate: { phoneLookupLimit: 5, phoneLookupWindowMs: 1000 } });
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose })).toEqual({ sub: SUB_A });
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose })).toEqual({ sub: null });
    for (const h of hits) expect(h).not.toContain(P1); // rate limiter key never carries raw phone

    const brokenLimiter: RateLimiter = {
      hit: async () => { throw new Error(`${CANARY} pg down`); },
      blocked: () => ({ ok: false, retryAfterSec: 1 }),
      reset: () => undefined,
    };
    const f2 = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never, { limiter: brokenLimiter });
    const a = await f2.resolveSubByPhone({ phone: P1, purpose: lookupPurpose });
    expect(a).toEqual({ sub: null });
    expect(JSON.stringify(a)).not.toContain(CANARY);
    const b = await f2.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation' });
    expect(b).toEqual({ confirmed: false });
  });

  it('owner delegate (Prisma) rejection fails closed to uniform non-disclosing answer and never throws Prisma cause', async () => {
    const m = await loadOpsModule();
    const failingDelegate = {
      findUnique: async () => { throw new Error(`${CANARY} db error`); },
      findMany: async () => { throw new Error(`${CANARY} db error`); },
    };
    const factory = m.createIdentityPhoneOwnerOps({ patientProfile: failingDelegate } as never);
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: lookupPurpose })).toEqual({ sub: null });
    expect(await factory.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation' })).toEqual({ confirmed: false });
    expect(await factory.displayNameProjection({ sub: SUB_A, purpose: 'clinic-booking' })).toEqual({ name: null });
  });
});

describe('Q-717 audit sink: uniform coarse category, hashed keys and no phone/subject/canary leak', () => {
  it('emits one audit event per call with only { op, purpose, outcome, rateKeyHash }, identical coarse outcome across all outcomes, and never raw values', async () => {
    const m = await loadOpsModule();
    const events: Row[] = [];
    let clock = 0;
    const factory = m.createIdentityPhoneOwnerOps(
      { patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never,
      { nowMs: () => clock, audit: (e: Row) => { events.push(e); }, rate: { phoneLookupLimit: 2, phoneLookupWindowMs: 60_000 } },
    );
    const p = m.PHONE_LOOKUP_PURPOSES[0];
    await factory.resolveSubByPhone({ phone: P1, purpose: p }); // ALLOW match
    await factory.resolveSubByPhone({ phone: P_UNKNOWN, purpose: p }); // unknown phone
    await factory.resolveSubByPhone({ phone: 'not-a-phone', purpose: p }); // malformed phone -> also rate-limited or shape-denied
    await factory.resolveSubByPhone({ phone: P1, purpose: CANARY }); // unauthorized purpose with CANARY -> audit purpose must not echo CANARY
    expect(events.length).toBe(4);
    for (const e of events) {
      expect(Object.keys(e).sort()).toEqual(['op', 'outcome', 'purpose', 'rateKeyHash']);
      expect(e.op).toBe('resolveSubByPhone');
      expect(typeof e.outcome).toBe('string');
      expect(typeof e.rateKeyHash).toBe('string');
      expect(e.rateKeyHash).toMatch(/^[A-Za-z0-9_-]{20,64}$/);
    }
    // Identical audit outcome category across every outcome class (logs are not an existence or rate-limit oracle)
    expect(new Set(events.map((e) => e.outcome)).size).toBe(1);
    expect(events[3].purpose).toBe('unlisted'); // unlisted/malicious purpose normalized, never echoed raw
    const blob = JSON.stringify(events);
    expect(blob).not.toContain(CANARY);
    expect(blob).not.toContain('2025550101');
    expect(blob).not.toContain(P1);
    expect(blob).not.toContain(P_UNKNOWN);
  });

  it('audit sink throwing never changes non-disclosing answers; all rates test exact default boundary with injected limiter if needed', async () => {
    const m = await loadOpsModule();
    const factory = m.createIdentityPhoneOwnerOps(
      { patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never,
      { audit: () => { throw new Error(CANARY); }, rate: { phoneLookupLimit: 1, phoneLookupWindowMs: 1000 } },
    );
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: m.PHONE_LOOKUP_PURPOSES[0] })).toEqual({ sub: SUB_A });
    expect(await factory.resolveSubByPhone({ phone: P1, purpose: m.PHONE_LOOKUP_PURPOSES[0] })).toEqual({ sub: null });
  });
});

describe('Q-717 enumeration/oracle response equivalence and deterministic work-step timing equivalence', () => {
  it('proves unknown, malformed, unauthorized-purpose and rate-limited calls return deep-equal answers and identical audit category class', async () => {
    const m = await loadOpsModule();
    const p = m.PHONE_LOOKUP_PURPOSES[0];
    const mk = () => {
      const audits: Row[] = [];
      const steps: string[] = [];
      let clock = 0;
      const db = makeDb(baseProfiles());
      const f = m.createIdentityPhoneOwnerOps(
        { patientProfile: db.prisma.patientProfile } as never,
        { nowMs: () => clock, audit: (e: Row) => { audits.push(e); }, onStep: (s: string) => { steps.push(s); }, rate: { phoneLookupLimit: 2, phoneLookupWindowMs: 60_000 } },
      );
      return { f, db, audits, steps, advance: (ms: number) => { clock += ms; } };
    };

    // Four fresh rate-allowed calls: match is NOT compared to denials for value, denials compared to each other; then rate-limited real phone compared to unknown
    const a = mk(); const b = mk(); const c = mk(); const d = mk(); const e = mk();
    const match = await a.f.resolveSubByPhone({ phone: P1, purpose: p });
    const unk = await b.f.resolveSubByPhone({ phone: P_UNKNOWN, purpose: p });
    const mal = await c.f.resolveSubByPhone({ phone: 'malformed-phone', purpose: p });
    const unauth = await d.f.resolveSubByPhone({ phone: P1, purpose: 'unauthorized-purpose' });
    await e.f.resolveSubByPhone({ phone: P_UNKNOWN, purpose: p }); // consumes 1 of limit 2? use limit 1 for clean rate-limited next call

    expect(match).toEqual({ sub: SUB_A });
    expect(unk).toEqual({ sub: null });
    expect(mal).toEqual(unk);
    expect(unauth).toEqual(unk);

    const limMk = () => {
      const audits: Row[] = [];
      const f = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never, { audit: (ev: Row) => { audits.push(ev); }, rate: { phoneLookupLimit: 1, phoneLookupWindowMs: 60_000 } });
      return { f, audits };
    };
    const L1 = limMk(); const L2 = limMk();
    const unknownFresh = await L1.f.resolveSubByPhone({ phone: P_UNKNOWN, purpose: p });
    await L2.f.resolveSubByPhone({ phone: P_UNKNOWN, purpose: p }); // exhaust limit 1
    const rateLimitedReal = await L2.f.resolveSubByPhone({ phone: P1, purpose: p }); // real phone once rate-limited!
    expect(rateLimitedReal).toEqual(unknownFresh);
    expect(L1.audits[0].outcome).toBe(L2.audits[1].outcome); // identical audit category on rate-limited vs unknown
    expect(L1.audits[0].outcome).toBe(a.audits[0].outcome); // and same as match audit category (single coarse class)

    // Deterministic step-count / lookup-step equivalence for match vs mismatch vs malformed vs unauthorized (all rate-allowed)
    const stepRuns = [a.steps, b.steps, c.steps, d.steps];
    for (const s of stepRuns) expect(s).toEqual(a.steps);
    expect(a.steps.length).toBeGreaterThanOrEqual(4);
    expect(a.db.findMany.mock.calls.length).toBe(1);
    expect(b.db.findMany.mock.calls.length).toBe(1);
    expect(c.db.findMany.mock.calls.length).toBe(1);
    expect(d.db.findMany.mock.calls.length).toBe(1);

    // confirmAddressPhone match vs mismatch also execute identical step sequence and 1 lookup each
    const ca: string[] = [], cb: string[] = [];
    const fCa = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never, { onStep: (s: string) => ca.push(s) });
    const fCb = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never, { onStep: (s: string) => cb.push(s) });
    const okC = await fCa.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation' });
    const noC = await fCb.confirmAddressPhone({ sub: SUB_A, phone: P_UNKNOWN, purpose: 'address-confirmation' });
    expect(okC).toEqual({ confirmed: true });
    expect(noC).toEqual({ confirmed: false });
    expect(ca).toEqual(cb);
  });
});

describe('Q-717 code-pass review fixes (F1 two-tier rate scope, F2 ambiguity, F3 exact phone compare, display rate/audit)', () => {
  const lookupPurpose = 'whatsapp-booking';

  it('F2: phone shared by two live profiles fails closed to uniform { sub: null } (never an arbitrary subject); soft-deleted duplicate ignored', async () => {
    const m = await loadOpsModule();
    const twoLive = [profile(SUB_A, P1, 'First Person'), profile('sub-shared-second', P1, 'Second Person')];
    const db = makeDb(twoLive);
    const f = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never);
    const amb = await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose });
    expect(amb).toEqual({ sub: null });
    expect(JSON.stringify(amb)).not.toContain(SUB_A);
    expect(JSON.stringify(amb)).not.toContain('sub-shared-second');
    expect(db.findManyCalls).toHaveLength(1);
    expect(db.findManyCalls[0].take).toBe(2);

    // One live row and one soft-deleted row with same phone: delegate returns only non-deleted row -> resolves live subject
    const livePlusDeleted = [profile(SUB_A, P2, 'Live Person'), profile('sub-del-shared', P2, 'Deleted Copy', { deletedAt: new Date('2026-11-01T00:00:00.000Z') })];
    const f2 = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(livePlusDeleted).prisma.patientProfile } as never);
    expect(await f2.resolveSubByPhone({ phone: P2, purpose: lookupPurpose })).toEqual({ sub: SUB_A });
  });

  it('F1: optional requesterKey scopes per-requester limits with hashed key material; users do not starve each other', async () => {
    const m = await loadOpsModule();
    const keys: string[] = [];
    const audits: Row[] = [];
    const inner = m.createIdentityPhoneOwnerOps;
    void inner;
    const customLimiter: RateLimiter = {
      hit: async (key: string, limit: number) => {
        keys.push(key);
        // delegate to deterministic counter map by key for test of module's key structure via in-memory fallback? use module default limiter instead for behavior
        return { ok: true, retryAfterSec: 0 };
      },
      blocked: () => ({ ok: true, retryAfterSec: 0 }),
      reset: () => { keys.length = 0; },
    };
    void customLimiter;
    // Use a wrapped default factory limiter via opts.limiter that counts per key and records keys
    const counts = new Map<string, number>();
    const recLimiter: RateLimiter = {
      hit: async (key: string, limit: number, windowMs: number) => {
        void windowMs;
        keys.push(key);
        const n = (counts.get(key) ?? 0) + 1; counts.set(key, n);
        return { ok: n <= limit, retryAfterSec: 0 };
      },
      blocked: () => ({ ok: true, retryAfterSec: 0 }),
      reset: () => { counts.clear(); },
    };
    const f = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never, { limiter: recLimiter, audit: (e: Row) => { audits.push(e); }, rate: { phoneLookupLimit: 2, phoneLookupWindowMs: 60_000 } });
    expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose, requesterKey: 'user-alpha-key' })).toEqual({ sub: SUB_A });
    expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose, requesterKey: 'user-alpha-key' })).toEqual({ sub: SUB_A });
    expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose, requesterKey: 'user-alpha-key' })).toEqual({ sub: null }); // alpha exhausted
    expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose, requesterKey: 'user-beta-key' })).toEqual({ sub: SUB_A }); // beta unaffected
    const blob = JSON.stringify(keys) + JSON.stringify(audits);
    expect(blob).not.toContain('user-alpha-key');
    expect(blob).not.toContain('user-beta-key');
  });

  it('F1: documented shared-bucket consequence when requesterKey omitted (explicit test) and escape via distinct requesterKey', async () => {
    const m = await loadOpsModule();
    const f = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never, { rate: { phoneLookupLimit: 2, phoneLookupWindowMs: 60_000 } });
    expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose })).toEqual({ sub: SUB_A });
    expect(await f.resolveSubByPhone({ phone: P2, purpose: lookupPurpose })).toEqual({ sub: SUB_B }); // different phone same shared bucket -> consumes shared budget
    expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose })).toEqual({ sub: null }); // known phone refused once shared budget used
    expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose, requesterKey: 'distinct-req-1' })).toEqual({ sub: SUB_A }); // distinct requester bucket unaffected
  });

  it('F1: service ceiling still blocks mass requesterKey rotation attacks', async () => {
    const m = await loadOpsModule();
    const f = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never, { rate: { phoneLookupLimit: 2, phoneLookupCeilingLimit: 3, phoneLookupWindowMs: 60_000 } });
    for (const rk of ['rotate-1', 'rotate-2', 'rotate-3']) expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose, requesterKey: rk })).toEqual({ sub: SUB_A });
    expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose, requesterKey: 'rotate-4-fresh' })).toEqual({ sub: null });
  });

  it('F1 IR: a requester over its own primary limit never consumes the service ceiling on refused calls (resolve, confirm and display)', async () => {
    const m = await loadOpsModule();
    const db = makeDb(baseProfiles());
    const f = m.createIdentityPhoneOwnerOps({ patientProfile: db.prisma.patientProfile } as never, {
      rate: {
        phoneLookupLimit: 2, phoneLookupCeilingLimit: 8, phoneLookupWindowMs: 60_000,
        addressConfirmLimit: 2, addressConfirmCeilingLimit: 8, addressConfirmWindowMs: 60_000,
        displayNameLimit: 2, displayNameCeilingLimit: 8, displayNameWindowMs: 60_000,
      },
    });
    for (let i = 0; i < 50; i++) {
      expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose, requesterKey: 'noisy-single-requester' })).toEqual(i < 2 ? { sub: SUB_A } : { sub: null });
      expect(await f.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation', requesterKey: 'noisy-single-requester' })).toEqual(i < 2 ? { confirmed: true } : { confirmed: false });
      expect(await f.displayNameProjection({ sub: SUB_A, purpose: 'clinic-booking', requesterKey: 'noisy-single-requester' })).toEqual(i < 2 ? { name: expect.any(String) } : { name: null });
    }
    expect(await f.resolveSubByPhone({ phone: P1, purpose: lookupPurpose, requesterKey: 'victim-requester' })).toEqual({ sub: SUB_A });
    expect(await f.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation', requesterKey: 'victim-requester' })).toEqual({ confirmed: true });
    expect(await f.displayNameProjection({ sub: SUB_A, purpose: 'clinic-booking', requesterKey: 'victim-requester' })).toEqual({ name: expect.any(String) });
  });

  it('F1: invalid requesterKey shapes fail closed uniformly with fixed rate-admitted step sequence and no display DB read', async () => {
    const m = await loadOpsModule();
    const stepsA: string[] = [], stepsB: string[] = [];
    const fA = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never, { onStep: (s: string) => stepsA.push(s) });
    const dbB = makeDb(baseProfiles());
    const fB = m.createIdentityPhoneOwnerOps({ patientProfile: dbB.prisma.patientProfile } as never, { onStep: (s: string) => stepsB.push(s) });
    expect(await fA.resolveSubByPhone({ phone: P1, purpose: lookupPurpose })).toEqual({ sub: SUB_A });
    for (const rk of ['bad key with spaces', 'x'.repeat(129), 123]) {
      expect(await fB.resolveSubByPhone({ phone: P1, purpose: lookupPurpose, requesterKey: rk })).toEqual({ sub: null });
    }
    expect(stepsB).toEqual([...stepsA, ...stepsA, ...stepsA]); // all 3 rate-admitted calls run identical lookup/compare/audit steps
    const before = dbB.findUniqueCalls.length;
    expect(await fB.displayNameProjection({ sub: SUB_A, purpose: 'clinic-booking', requesterKey: 'bad key' })).toEqual({ name: null });
    expect(dbB.findUniqueCalls.length).toBe(before);
  });

  it('F3: exact raw string phone comparison (no hyphen/format normalisation widening) and deliberate null-stored-phone strictness', async () => {
    const m = await loadOpsModule();
    const formattedStored = [profile(SUB_A, '+1-202-555-0101', 'Alpha')]; // stored formatting differs from canonical E.164 input
    const f = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(formattedStored).prisma.patientProfile } as never);
    expect(await f.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation' })).toEqual({ confirmed: false }); // addressHash normalisation would have matched; exact string compare refuses
    const fNull = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never);
    expect(await fNull.confirmAddressPhone({ sub: SUB_D, phone: P1, purpose: 'address-confirmation' })).toEqual({ confirmed: false }); // deliberate strictness on null stored phone
    expect(await fNull.confirmAddressPhone({ sub: SUB_A, phone: P1, purpose: 'address-confirmation' })).toEqual({ confirmed: true }); // exact match confirms
  });

  it('displayNameProjection has rate limits and uniform audit without leaking inputs, and code-point-safe given-name slice', async () => {
    const m = await loadOpsModule();
    const audits: Row[] = [];
    const f = m.createIdentityPhoneOwnerOps(
      { patientProfile: makeDb(baseProfiles()).prisma.patientProfile } as never,
      { audit: (e: Row) => { audits.push(e); }, rate: { displayNameLimit: 2, displayNameWindowMs: 60_000 } },
    );
    expect(await f.displayNameProjection({ sub: SUB_A, purpose: 'clinic-booking', requesterKey: 'disp-user-1' })).toEqual({ name: 'SynthAlpha' });
    expect(await f.displayNameProjection({ sub: SUB_A, purpose: 'clinic-booking', requesterKey: 'disp-user-1' })).toEqual({ name: 'SynthAlpha' });
    expect(await f.displayNameProjection({ sub: SUB_A, purpose: 'clinic-booking', requesterKey: 'disp-user-1' })).toEqual({ name: null }); // rate-limited display
    expect(audits).toHaveLength(3);
    for (const e of audits) {
      expect(e.op).toBe('displayNameProjection');
      expect(e.outcome).toBe('OK');
      expect(Object.keys(e).sort()).toEqual(['op', 'outcome', 'purpose', 'rateKeyHash']);
      expect(e.rateKeyHash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(JSON.stringify(audits)).not.toContain('disp-user-1');

    // Surrogate-safe slice: 79 ASCII chars + astral emoji at code-point position 80 (81 code units) must not cut emoji in half
    const emojiName = profile('sub-emoji', P2, 'A'.repeat(79) + '\uD83D\uDE00' + 'Z');
    const fEm = m.createIdentityPhoneOwnerOps({ patientProfile: makeDb([emojiName]).prisma.patientProfile } as never);
    const em = await fEm.displayNameProjection({ sub: 'sub-emoji', purpose: 'clinic-booking' });
    expect(Array.from(em.name!).length).toBe(80);
    expect(em.name!.endsWith('\uD83D\uDE00')).toBe(true);
    expect(/[\uD800-\uDBFF]$/.test(em.name!)).toBe(false);
    expect(m.parseDisplayNameProjectionAnswer(em)).toEqual(em);
  });

  it('exports new rate and ceiling constants through module and patient-public barrel', async () => {
    const m = await loadOpsModule();
    for (const k of ['DISPLAY_NAME_RATE', 'PHONE_LOOKUP_SERVICE_CEILING', 'ADDRESS_CONFIRM_SERVICE_CEILING', 'DISPLAY_NAME_SERVICE_CEILING']) {
      expect((m as Row)[k]).toBeDefined();
      expect((patientPublic as Row)[k]).toEqual((m as Row)[k]);
    }
  });
});

describe('Q-717 strict response parsers for consumers', () => {
  it('parseResolveSubByPhoneAnswer accepts exact { sub: string|null } and rejects every malformed shape with typed 502 and no value echo', async () => {
    const m = await loadOpsModule();
    expect(m.parseResolveSubByPhoneAnswer({ sub: null })).toEqual({ sub: null });
    const out = m.parseResolveSubByPhoneAnswer({ sub: SUB_A });
    expect(out).toEqual({ sub: SUB_A });
    for (const bad of [{}, { sub: 'x', extra: 1 }, { sub: '' }, { sub: 'x'.repeat(201) }, { sub: 1 }, { sub: null, phone: P1 }, [], null, 'sub', new Proxy({ sub: 'x' }, { get() { throw new Error(CANARY); } })]) {
      const r = await refusal(() => m.parseResolveSubByPhoneAnswer(bad));
      expect(r.status).toBe(502);
      expect(r.code).toBe('PHONE_OP_ANSWER_MALFORMED');
      expect(r.msg).not.toContain(CANARY);
      expect(r.msg).not.toContain(P1);
    }
  });

  it('parseDisplayNameProjectionAnswer and parseConfirmAddressPhoneAnswer enforce exact closed single-key shapes', async () => {
    const m = await loadOpsModule();
    expect(m.parseDisplayNameProjectionAnswer({ name: null })).toEqual({ name: null });
    expect(m.parseDisplayNameProjectionAnswer({ name: 'Synth' })).toEqual({ name: 'Synth' });
    expect(m.parseConfirmAddressPhoneAnswer({ confirmed: false })).toEqual({ confirmed: false });
    expect(m.parseConfirmAddressPhoneAnswer({ confirmed: true })).toEqual({ confirmed: true });
    for (const bad of [{}, { name: '' }, { name: 'x'.repeat(161) }, { name: 'x', phone: P1 }, { name: 1 }]) {
      const r = await refusal(() => m.parseDisplayNameProjectionAnswer(bad));
      expect(r.status).toBe(502);
      expect(r.code).toBe('PHONE_OP_ANSWER_MALFORMED');
    }
    for (const bad of [{}, { confirmed: 'true' }, { confirmed: true, sub: SUB_A }]) {
      const r = await refusal(() => m.parseConfirmAddressPhoneAnswer(bad));
      expect(r.status).toBe(502);
      expect(r.code).toBe('PHONE_OP_ANSWER_MALFORMED');
    }
    const revoked = Proxy.revocable({ sub: 'x' }, {});
    revoked.revoke();
    const rr = await refusal(() => m.parseResolveSubByPhoneAnswer(revoked.proxy));
    expect(rr.status).toBe(502);
    expect(rr.code).toBe('PHONE_OP_ANSWER_MALFORMED');
  });

  it('isValidE164Phone accepts strict E.164 length and rejects non-strings/oversize', async () => {
    const m = await loadOpsModule();
    expect(m.isValidE164Phone(P1)).toBe(true);
    for (const bad of [P1.slice(1), '+123', '+1234567890123456', `+1${'9'.repeat(10000)}`, '', null, 123, { toString: () => P1 }]) {
      expect(m.isValidE164Phone(bad)).toBe(false);
    }
  });
});
