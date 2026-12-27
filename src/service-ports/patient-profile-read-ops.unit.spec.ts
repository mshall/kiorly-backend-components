import { describe, expect, it } from '@jest/globals';
import { hasField, type CompletenessRecordExtended, type RequirementField } from '@kiorly/patient-identity';
import { PatientService } from '../patient/patient.service';
import { SuppressionService } from '../patient/consent/suppression.service';
import { addressHash } from '../common/privacy-hash';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { buildMaskedPatientAccountCard } from '../ops/control-center-patient-admin';
import { PortRegistry } from './port-registry';
import { SharedPortHandlers } from './shared-port-handlers';
import { maskedAccountCardOf } from './patient-account-card-op';
import { SCAN_PROFILES_MAX } from '../patient/profile-read-ops';

/**
 * AH-C2 P12-11b-bc: the PatientProfile read ops N1 profileFacts, surgicalIntakeMissing (R28), N4 resolveSubByAccountId, N5 maskedAccountCard, N6 scanProfiles, N7 contactChannelState.
 * FIXTURE_TESTED: synthetic subjects and values only (p-synth-N, +0000000N, synthetic-N@example.invalid), an in-memory PatientProfile and CommunicationSuppression table, no database, no network.
 * Equality: every op is compared with the LEGACY INLINE computation of the Marketplace / platform site it replaces; each `legacy*` helper below is that site's expression copied as written
 * (site and line named on the helper), so a drift of the op from the old behaviour turns the matrix red. Sites not reachable from this repo are copied from Marketplace origin/main at 56f072b7 (CODE-READ).
 */
const NOW = new Date('2026-12-28T10:00:00.000Z');
const D = (iso: string) => new Date(iso);
interface Row { id: string; sub: string; market: string; preferredLocale: string; phone: string | null; email: string | null; nameEn: string | null; nameAr: string | null; dateOfBirth: Date | null; gender: string | null; deletedAt: Date | null; createdAt: Date }
const row = (n: number, o: Partial<Row> = {}): Row => ({ id: `acct-synth-${n}`, sub: `p-synth-${String(n).padStart(3, '0')}`, market: 'EG', preferredLocale: 'ar', phone: `+0000000${n}`, email: `synthetic-${n}@example.invalid`, nameEn: `Synth Person${n} Lastname${n}`, nameAr: null, dateOfBirth: D('1990-05-17T00:00:00.000Z'), gender: 'female', deletedAt: null, createdAt: D('2026-12-01T00:00:00.000Z'), ...o });

/** The where shapes the sites use: { sub }, { id }, { deletedAt: null, market, sub: { gt } }; orderBy sub asc; take. */
const match = (r: Row, w: Record<string, unknown> = {}): boolean => Object.entries(w).every(([k, v]) => {
  const cur = (r as unknown as Record<string, unknown>)[k];
  if (v === null) return cur === null;
  if (v && typeof v === 'object' && !(v instanceof Date)) { const o = v as { gt?: string }; return o.gt !== undefined ? typeof cur === 'string' && cur > o.gt : false; }
  return cur === v;
});
const project = (r: Row, sel?: Record<string, boolean>) => (sel ? Object.fromEntries(Object.keys(sel).filter((k) => sel[k]).map((k) => [k, (r as unknown as Record<string, unknown>)[k]])) : { ...r });
const profileDb = (rows: Row[]) => {
  const calls: Array<{ op: string; args: unknown }> = [];
  return {
    calls,
    findUnique: async (a: { where: Record<string, unknown>; select?: Record<string, boolean> }) => { calls.push({ op: 'findUnique', args: a }); const r = rows.find((x) => match(x, a.where)); return r ? project(r, a.select) : null; },
    findMany: async (a: { where?: Record<string, unknown>; select?: Record<string, boolean>; orderBy?: { sub?: 'asc' }; take?: number }) => { calls.push({ op: 'findMany', args: a }); let m = rows.filter((x) => match(x, a.where)); if (a.orderBy?.sub === 'asc') m = [...m].sort((x, y) => (x.sub < y.sub ? -1 : x.sub > y.sub ? 1 : 0)); return m.slice(0, a.take ?? m.length).map((r) => project(r, a.select)); },
    count: async (a: { where?: Record<string, unknown> }) => { calls.push({ op: 'count', args: a }); return rows.filter((x) => match(x, a.where)).length; },
  };
};
interface Sup { market: string; channel: string; addressHash: string; reason: string; liftedAt: Date | null }
const suppressionDb = (rows: Sup[]) => ({
  count: async (a: { where: { market: string; addressHash: { in: string[] }; channel: { in: string[] }; liftedAt: null } }) =>
    rows.filter((s) => s.market === a.where.market && a.where.addressHash.in.includes(s.addressHash) && a.where.channel.in.includes(s.channel) && s.liftedAt === null).length,
});
const mk = (rows: Row[], sup: Sup[] = []) => {
  const pdb = profileDb(rows); const sdb = suppressionDb(sup);
  const prisma = { patientProfile: pdb, communicationSuppression: sdb };
  const svc = new PatientService(prisma as never, undefined as never, undefined as never, undefined as never, undefined as never, undefined as never);
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, svc as never, {} as never, {} as never, {} as never).onModuleInit();
  return { pdb, prisma, call: (op: string, input: unknown) => Promise.resolve(registry.get('patient-identity', op as never)(input as never, {} as never)) };
};
const refusedWith = async (p: Promise<unknown>, status: number) => { await expect(p).rejects.toMatchObject({ status }); };

const ROWS: Row[] = [
  row(1),
  row(2, { deletedAt: D('2026-12-10T00:00:00.000Z'), market: 'SA', preferredLocale: 'en' }),
  row(3, { phone: null, email: null, nameEn: null, nameAr: 'اسم عربي كامل', gender: null, dateOfBirth: null }),
  row(4, { phone: '', email: '   ', nameEn: '   ', gender: 'UNKNOWN' }),
  row(5, { gender: 'M', nameEn: 'Single', phone: '+00001' }),
  row(6, { gender: 'Male', nameAr: 'الاسم', nameEn: null, email: 'a@b.invalid', phone: '+000000066666' }),
  row(7, { gender: 'other', dateOfBirth: D('2000-02-29T00:00:00.000Z') }),
  row(8, { market: 'SA' }),
];
const PII = (r: Row) => [r.phone, r.email, r.nameEn, r.nameAr, r.gender, r.dateOfBirth?.toISOString(), r.id].filter((v): v is string => !!v && v.trim().length > 3);

/** Legacy R16 / R17 / R21 / R26 / journey-runner:81 / patient-notice:97: read the row, then `!!deletedAt`, `market`, `preferredLocale`, `!!phone`, `!!email` inline. */
const legacyFacts = (r: Row | undefined) => (r ? { exists: true, live: !r.deletedAt, hasPhone: !!r.phone, hasEmail: !!r.email, market: r.market, preferredLocale: r.preferredLocale } : { exists: false, live: false, hasPhone: false, hasEmail: false });
/** Legacy R28 (Marketplace surgical-intake-registration.ts:21-27 at 56f072b7), unchanged, with the real shared `hasField`. */
const legacyMissing = (p: Row | undefined, required: RequirementField[] = ['name', 'dob', 'sex']): RequirementField[] => {
  const record = { nameEn: p?.nameEn ?? undefined, nameAr: p?.nameAr ?? undefined, dob: p?.dateOfBirth?.toISOString().slice(0, 10), sex: p?.gender?.toLowerCase() ?? undefined, mobileE164: p?.phone ?? undefined } as unknown as CompletenessRecordExtended;
  return required.filter((f) => !hasField(record, f));
};

describe('declared as read only ops of the SHARED patient-identity port, old ops kept', () => {
  it('declares the six new ops with mutating false', () => {
    const ops = PORT_DEFS['patient-identity'].ops as Record<string, { mutating: boolean }>;
    for (const n of ['profileFacts', 'surgicalIntakeMissing', 'resolveSubByAccountId', 'maskedAccountCard', 'scanProfiles', 'contactChannelState']) expect(ops[n]).toMatchObject({ mutating: false });
    expect(Object.keys(ops)).toEqual(expect.arrayContaining(['resolveSubject', 'resolveSubjects', 'consentCheck', 'guardianCheck', 'guardianFacts', 'guardianDependantIds']));
  });
});

describe('N1 profileFacts equals the inline reads of R16, R17, R21, R26, journey-runner:81, patient-notice:97', () => {
  it('every fixture row answers exactly the legacy facts (live, hasPhone, hasEmail, market, preferredLocale)', async () => {
    const { call } = mk(ROWS);
    for (const r of ROWS) expect(await call('profileFacts', { sub: r.sub })).toEqual(legacyFacts(r));
  });
  it('an unknown, blank, non-string or over-long subject is the unknown answer (no read for a malformed one)', async () => {
    const { call, pdb } = mk(ROWS);
    expect(await call('profileFacts', { sub: 'p-synth-unknown' })).toEqual(legacyFacts(undefined));
    const before = pdb.calls.length;
    for (const sub of ['', '   ', 5, null, undefined, {}, 'x'.repeat(201)]) expect(await call('profileFacts', { sub })).toEqual(legacyFacts(undefined));
    expect(await call('profileFacts', undefined)).toEqual(legacyFacts(undefined));
    expect(pdb.calls.length).toBe(before);
  });
  it('a subject is looked up exactly as sent (no trim)', async () => {
    const { call } = mk(ROWS);
    expect(await call('profileFacts', { sub: ` ${ROWS[0].sub}` })).toEqual(legacyFacts(undefined));
  });
  it('the read selects only the five columns it derives from, never createdAt, names, phone value or ids', async () => {
    const { call, pdb } = mk(ROWS);
    await call('profileFacts', { sub: ROWS[0].sub });
    expect(pdb.calls.at(-1)).toEqual({ op: 'findUnique', args: { where: { sub: ROWS[0].sub }, select: { sub: true, market: true, preferredLocale: true, phone: true, email: true, deletedAt: true } } });
  });
  it('no identifying value in any answer', async () => {
    const { call } = mk(ROWS);
    for (const r of ROWS) { const s = JSON.stringify(await call('profileFacts', { sub: r.sub })); for (const v of PII(r)) expect(s).not.toContain(v); expect(s).not.toContain('createdAt'); }
  });
});

describe('R28 surgicalIntakeMissing equals missingSurgicalIntakeFields with the shared hasField (C2 matrix)', () => {
  const REQUIRED: RequirementField[][] = [['name', 'dob', 'sex'], ['name'], ['sex'], ['mobile'], ['name', 'dob', 'sex', 'mobile'], ['mobile', 'sex']];
  it('every fixture row for every required list, including invalid non-null gender (UNKNOWN, M stay missing), nameAr only, whitespace names, no dob, mobile with and without phone', async () => {
    const { call } = mk(ROWS);
    for (const r of ROWS) for (const required of REQUIRED) expect(await call('surgicalIntakeMissing', { sub: r.sub, required })).toEqual({ missing: legacyMissing(r, required) });
    // spot checks that the matrix really exercises the traps
    expect((await call('surgicalIntakeMissing', { sub: 'p-synth-004' }) as { missing: string[] }).missing).toEqual(['name', 'sex']); // whitespace name, gender UNKNOWN
    expect((await call('surgicalIntakeMissing', { sub: 'p-synth-005' }) as { missing: string[] }).missing).toEqual(['sex']); // gender 'M'
    expect((await call('surgicalIntakeMissing', { sub: 'p-synth-006' }) as { missing: string[] }).missing).toEqual([]); // nameAr only, 'Male' lower-cased
    expect((await call('surgicalIntakeMissing', { sub: 'p-synth-003', required: ['mobile'] }) as { missing: string[] }).missing).toEqual(['mobile']);
  });
  it('the default list is name, dob, sex; an unknown subject has everything required missing (a null profile)', async () => {
    const { call } = mk(ROWS);
    expect(await call('surgicalIntakeMissing', { sub: 'p-synth-001' })).toEqual({ missing: [] });
    expect(await call('surgicalIntakeMissing', { sub: 'nobody' })).toEqual({ missing: legacyMissing(undefined) });
    expect(await call('surgicalIntakeMissing', { sub: 'nobody', required: ['mobile', 'name'] })).toEqual({ missing: ['mobile', 'name'] });
    expect(await call('surgicalIntakeMissing', { sub: 'p-synth-003', required: [] })).toEqual({ missing: [] });
  });
  it('an unsupported or malformed required list is a 400 (a typo must not drop a requirement)', async () => {
    const { call } = mk(ROWS);
    for (const required of [['gender'], ['name', 'identityDocument'], 'name', [1], [null], new Array(9).fill('name')]) await refusedWith(call('surgicalIntakeMissing', { sub: 'p-synth-001', required }), 400);
  });
  it('the read selects only the five columns the check needs, and no value comes back', async () => {
    const { call, pdb } = mk(ROWS);
    const out = JSON.stringify(await call('surgicalIntakeMissing', { sub: 'p-synth-001' }));
    expect(pdb.calls.at(-1)).toEqual({ op: 'findUnique', args: { where: { sub: 'p-synth-001' }, select: { nameEn: true, nameAr: true, dateOfBirth: true, gender: true, phone: true } } });
    for (const v of PII(ROWS[0])) expect(out).not.toContain(v);
  });
});

describe('N4 resolveSubByAccountId equals the inline findUnique({ where: { id }, select: { sub } }) of R29, R30, R34', () => {
  it('known ids answer { sub } (a deleted profile too, as today), unknown ids answer null', async () => {
    const { call } = mk(ROWS);
    for (const r of ROWS) expect(await call('resolveSubByAccountId', { accountId: r.id })).toEqual({ sub: r.sub });
    expect(await call('resolveSubByAccountId', { accountId: 'acct-synth-unknown' })).toBeNull();
  });
  it('a malformed id is null without a read; the sub is not an account id; only { sub } crosses', async () => {
    const { call, pdb } = mk(ROWS);
    const before = pdb.calls.length;
    for (const accountId of ['', '  ', 4, null, undefined, 'x'.repeat(201)]) expect(await call('resolveSubByAccountId', { accountId })).toBeNull();
    expect(pdb.calls.length).toBe(before);
    expect(await call('resolveSubByAccountId', { accountId: ROWS[0].sub })).toBeNull();
    expect(Object.keys((await call('resolveSubByAccountId', { accountId: ROWS[0].id })) as object)).toEqual(['sub']);
    expect(pdb.calls.at(-1)).toEqual({ op: 'findUnique', args: { where: { id: ROWS[0].id }, select: { sub: true } } });
  });
});

describe('N5 maskedAccountCard: the builder fed the owner bundle equals the builder fed the raw profile (R31, R35)', () => {
  const lookups = { sanctions: [{ id: 'sx-1', kind: 'WARNING', status: 'ACTIVE', endsAt: null }], activeSessionCount: 2, revokedSessionCount: 1, bookings: [{ id: 'kx_bk_1', status: 'CONFIRMED', at: D('2026-12-20T09:00:00.000Z') }], pharmacyOrders: [], supportTickets: [], resolvedVia: 'accountId:acct-synth-1', now: NOW };
  const extra = [row(9, { nameEn: 'X', phone: '+12345', email: 'no-at-sign' }), row(10, { nameEn: null, nameAr: null, phone: null, email: null }), row(11, { nameEn: '  Two   Spaces  Here ' })];
  it('every fixture row: the whole card is deep-equal, for no sanctions, a warning and a suspension', async () => {
    const { call } = mk([...ROWS, ...extra]);
    for (const r of [...ROWS, ...extra]) for (const sanctions of [[], lookups.sanctions, [{ id: 'sx-2', kind: 'SUSPENSION', status: 'ACTIVE', endsAt: null }]]) {
      const bundle = (await call('maskedAccountCard', { sub: r.sub })) as NonNullable<ReturnType<typeof maskedAccountCardOf>>;
      const legacy = buildMaskedPatientAccountCard({ accountId: r.id, accountRef: 'acct_ref', market: r.market, nameEn: r.nameEn, nameAr: r.nameAr, phone: r.phone, email: r.email, deletedAt: r.deletedAt, ...lookups, sanctions });
      const viaOwner = buildMaskedPatientAccountCard({ accountId: bundle.accountId, accountRef: 'acct_ref', market: bundle.market, displayNameMasked: bundle.displayNameMasked, contact: bundle.contact, deleted: bundle.deleted, ...lookups, sanctions });
      expect(viaOwner).toEqual(legacy);
    }
  });
  it('the bundle holds only masked strings and booleans: no raw name, phone or email, and no timestamp', async () => {
    const { call } = mk(ROWS);
    for (const r of ROWS) {
      const b = await call('maskedAccountCard', { sub: r.sub });
      const s = JSON.stringify(b);
      for (const v of [r.phone, r.email, r.nameAr, r.nameEn?.split(/\s+/).slice(1).join(' ')].filter((x): x is string => !!x && x.trim().length > 3)) expect(s).not.toContain(v);
      expect(Object.keys(b as object).sort()).toEqual(['accountId', 'contact', 'deleted', 'displayNameMasked', 'market']);
      expect(s).not.toContain(r.createdAt.toISOString());
    }
  });
  it('an unknown or malformed subject is null; the read selects only what the masks need', async () => {
    const { call, pdb } = mk(ROWS);
    expect(await call('maskedAccountCard', { sub: 'nobody' })).toBeNull();
    const before = pdb.calls.length;
    for (const sub of ['', ' ', 3, null, 'x'.repeat(201)]) expect(await call('maskedAccountCard', { sub })).toBeNull();
    expect(pdb.calls.length).toBe(before);
    await call('maskedAccountCard', { sub: ROWS[0].sub });
    expect(pdb.calls.at(-1)).toEqual({ op: 'findUnique', args: { where: { sub: ROWS[0].sub }, select: { id: true, market: true, nameEn: true, nameAr: true, phone: true, email: true, deletedAt: true } } });
  });
  it('documents the privacy note: the first name token stays whole (parts[0] unmasked), later tokens are masked', async () => {
    expect(maskedAccountCardOf(row(1))!.displayNameMasked).toBe('Synth P••• L•••');
    expect(maskedAccountCardOf(row(1, { nameEn: 'Solo' }))!.displayNameMasked).toBe('S***');
  });
  it('the builder without the new optional inputs behaves exactly as before', () => {
    const r = ROWS[1];
    const a = buildMaskedPatientAccountCard({ accountId: r.id, accountRef: 'ref', market: r.market, nameEn: r.nameEn, phone: r.phone, email: r.email, deletedAt: r.deletedAt, ...lookups });
    expect(a.status).toBe('DELETED');
    expect(a.recovery.accountDeleted).toBe(true);
    expect(a.displayNameMasked).toBe('Synth P••• L•••');
  });
});

describe('N6 scanProfiles equals the inline R18 reconcile batch query and the R36 count', () => {
  /** Legacy R18 (lifecycle-state.service.ts:57 at 56f072b7): findMany { deletedAt: null, sub > after } orderBy sub asc take size select sub; next = last sub only when the page is full. */
  const legacyBatch = async (db: ReturnType<typeof profileDb>, afterSub: string | null, size: number) => {
    const rows = (await db.findMany({ where: { deletedAt: null, ...(afterSub ? { sub: { gt: afterSub } } : {}) }, orderBy: { sub: 'asc' }, take: size, select: { sub: true } })) as Array<{ sub: string }>;
    return { items: rows.map((r) => ({ sub: r.sub })), next: rows.length === size ? rows[rows.length - 1]!.sub : null };
  };
  const many = (n: number) => Array.from({ length: n }, (_, i) => row(i + 1, i % 7 === 3 ? { deletedAt: D('2026-12-02T00:00:00.000Z') } : {}));
  it('keyset paging with the same page size returns the same pages and the same cursors, to the end', async () => {
    for (const total of [0, 1, 2, 3, 4, 7, 12]) for (const size of [1, 2, 3, 5]) {
      const rows = many(total); const { call, pdb } = mk(rows);
      let a: string | null = null; let b: string | null = null; const owner: string[] = []; const legacy: string[] = [];
      for (let guard = 0; guard < 40; guard++) {
        const o = (await call('scanProfiles', { liveOnly: true, limit: size, ...(a ? { afterSub: a } : {}) })) as { items: Array<{ sub: string }>; next: string | null };
        const l = await legacyBatch(pdb, b, size);
        expect(o).toEqual(l);
        owner.push(...o.items.map((x) => x.sub)); legacy.push(...l.items.map((x) => x.sub));
        a = o.next; b = l.next; if (!a) break;
      }
      expect(owner).toEqual(legacy);
      expect(owner).toEqual(rows.filter((r) => !r.deletedAt).map((r) => r.sub).sort());
    }
  });
  it('size boundary: exactly size rows gives a cursor, size - 1 and 0 rows give null (the `rows.length === size` rule)', async () => {
    const { call } = mk(many(3).filter((r) => !r.deletedAt));
    expect((await call('scanProfiles', { liveOnly: true, limit: 3 }) as { next: string | null }).next).toBe('p-synth-003'); // exactly size rows: a cursor
    expect((await call('scanProfiles', { liveOnly: true, limit: 4 }) as { next: string | null }).next).toBeNull(); // size - 1 rows: null
    expect((await call('scanProfiles', { liveOnly: true, limit: 2 }) as { next: string | null }).next).toBe('p-synth-002');
    expect(await call('scanProfiles', { liveOnly: true, limit: 2, afterSub: 'p-synth-003' })).toEqual({ items: [], next: null });
  });
  it('count mode equals the R36 count({ deletedAt: null, market }); market and liveOnly filters are exact', async () => {
    const { call, pdb } = mk(ROWS);
    for (const market of ['EG', 'SA', 'XX']) expect(await call('scanProfiles', { mode: 'count', liveOnly: true, market })).toEqual({ count: await pdb.count({ where: { deletedAt: null, market } }) });
    expect(await call('scanProfiles', { mode: 'count' })).toEqual({ count: ROWS.length });
    expect(await call('scanProfiles', { mode: 'count', liveOnly: true })).toEqual({ count: ROWS.filter((r) => !r.deletedAt).length });
    expect(await call('scanProfiles', { liveOnly: true, market: 'SA' })).toEqual({ items: [{ sub: 'p-synth-008' }], next: null });
  });
  it('default limit is the cap of 100 and the answer holds sub only; larger, fractional, zero or malformed inputs are a 400', async () => {
    const big = Array.from({ length: 130 }, (_, i) => row(i + 1));
    const { call } = mk(big);
    const page = (await call('scanProfiles', {})) as { items: Array<Record<string, unknown>>; next: string | null };
    expect(SCAN_PROFILES_MAX).toBe(100);
    expect(page.items).toHaveLength(100);
    expect(page.next).toBe(page.items[99].sub);
    for (const it of page.items) expect(Object.keys(it)).toEqual(['sub']);
    for (const bad of [{ limit: 101 }, { limit: 0 }, { limit: 1.5 }, { limit: '5' }, { mode: 'all' }, { market: '' }, { market: 5 }, { liveOnly: 'yes' }, { afterSub: '' }, { afterSub: 7 }, { mode: 'count', limit: 5 }, { mode: 'count', afterSub: 'p' }]) await refusedWith(call('scanProfiles', bad), 400);
  });
  it('the read never selects anything but sub, always with an explicit order and take', async () => {
    const { call, pdb } = mk(ROWS);
    await call('scanProfiles', { liveOnly: true, limit: 5, afterSub: 'p-synth-001' });
    expect(pdb.calls.at(-1)).toEqual({ op: 'findMany', args: { where: { deletedAt: null, sub: { gt: 'p-synth-001' } }, select: { sub: true }, orderBy: { sub: 'asc' }, take: 5 } });
  });
});

describe('N7 contactChannelState equals SuppressionService.isSuppressed with the PreferenceCentre address rule', () => {
  const sup = (r: Row, channel: string, market = r.market, over: Partial<Sup> = {}): Sup[] => [
    ...(r.phone ? [{ market, channel, addressHash: addressHash(r.phone), reason: 'STOP', liftedAt: null, ...over }] : []),
    ...(r.email ? [{ market, channel, addressHash: addressHash(r.email), reason: 'STOP', liftedAt: null, ...over }] : []),
  ];
  /** Legacy: PreferenceCentreService.get lines 52, 61-63 and engagement.service.ts:67, :76, :165; send-gate.service.ts:46-55 (Marketplace 56f072b7). */
  const legacy = async (r: Row | undefined, channel: string, supRows: Sup[], marketArg?: string) => {
    const market = marketArg ?? r?.market ?? 'EG';
    const addr = channel === 'EMAIL' ? r?.email : channel === 'PUSH' || channel === 'INAPP' ? null : r?.phone;
    const svc = new SuppressionService({ communicationSuppression: suppressionDb(supRows) } as never);
    return { channel, hasAddress: !!addr, suppressed: channel === 'PUSH' ? false : await svc.isSuppressed([addr], channel, market) };
  };
  const CH = ['WHATSAPP', 'SMS', 'EMAIL', 'PUSH', 'INAPP'];
  it('matrix: every row, every channel, suppressed on the channel, on ALL, lifted, other market, other channel, with and without an explicit market', async () => {
    const r1 = ROWS[0]; const r2 = ROWS[1];
    const tables: Sup[][] = [
      [], sup(r1, 'SMS'), sup(r1, 'ALL'), sup(r1, 'EMAIL'), sup(r1, 'SMS', 'SA'), sup(r1, 'SMS', 'EG', { liftedAt: D('2026-12-05T00:00:00.000Z') }),
      sup(r2, 'WHATSAPP'), sup(r2, 'ALL', 'SA'), sup(r1, 'PUSH'), [...sup(r1, 'SMS'), ...sup(r2, 'ALL', 'SA')],
    ];
    for (const t of tables) {
      const { call } = mk(ROWS, t);
      for (const r of ROWS) for (const market of [undefined, 'SA', 'EG']) {
        const got = (await call('contactChannelState', { sub: r.sub, channels: CH, ...(market ? { market } : {}) })) as { items: unknown[] };
        const want = []; for (const c of CH) want.push(await legacy(r, c, t, market));
        expect(got.items).toEqual(want);
      }
    }
  });
  it('PUSH and INAPP have no address and are never suppressed even with an ALL row; the market defaults to EG for an unknown subject', async () => {
    const t = [...sup(ROWS[0], 'ALL')];
    const { call } = mk(ROWS, t);
    expect(await call('contactChannelState', { sub: ROWS[0].sub, channels: ['PUSH', 'INAPP', 'SMS'] })).toEqual({ items: [{ channel: 'PUSH', hasAddress: false, suppressed: false }, { channel: 'INAPP', hasAddress: false, suppressed: false }, { channel: 'SMS', hasAddress: true, suppressed: true }] });
    expect(await call('contactChannelState', { sub: 'nobody', channels: ['SMS', 'EMAIL'] })).toEqual({ items: [{ channel: 'SMS', hasAddress: false, suppressed: false }, { channel: 'EMAIL', hasAddress: false, suppressed: false }] });
  });
  it('the owner hashes the address: the query holds a keyed hash and no raw phone or email; the answer holds booleans only', async () => {
    const seen: unknown[] = [];
    const pdb = profileDb(ROWS);
    const prisma = { patientProfile: pdb, communicationSuppression: { count: async (a: unknown) => { seen.push(a); return 0; } } };
    const svc = new PatientService(prisma as never, undefined as never, undefined as never, undefined as never, undefined as never, undefined as never);
    const out = JSON.stringify(await svc.contactChannelState({ sub: ROWS[0].sub, channels: ['SMS', 'EMAIL'] }));
    expect(seen).toEqual([
      { where: { market: 'EG', addressHash: { in: [addressHash(ROWS[0].phone!)] }, channel: { in: ['SMS', 'ALL'] }, liftedAt: null } },
      { where: { market: 'EG', addressHash: { in: [addressHash(ROWS[0].email!)] }, channel: { in: ['EMAIL', 'ALL'] }, liftedAt: null } },
    ]);
    for (const v of PII(ROWS[0])) { expect(out).not.toContain(v); expect(JSON.stringify(seen)).not.toContain(v); }
    expect(Object.keys(JSON.parse(out).items[0]).sort()).toEqual(['channel', 'hasAddress', 'suppressed']);
  });
  it('bad channels, too many channels, a non-array and a blank market are a 400', async () => {
    const { call } = mk(ROWS);
    for (const bad of [{ channels: [] }, { channels: 'SMS' }, { channels: ['ALL'] }, { channels: ['sms'] }, { channels: [1] }, { channels: new Array(9).fill('SMS') }, { channels: ['SMS'], market: '' }, { channels: ['SMS'], market: 5 }, {}]) await refusedWith(call('contactChannelState', { sub: 'p-synth-001', ...bad }), 400);
  });
});

describe('no op echoes a rejected value and no answer carries a column the port contract does not name', () => {
  it('errors never contain the offending input', async () => {
    const { call } = mk(ROWS);
    const secret = 'NOT-A-REAL-VALUE-ZZZZ';
    for (const [op, input] of [['scanProfiles', { limit: secret }], ['scanProfiles', { market: { x: secret } }], ['contactChannelState', { sub: 'p-synth-001', channels: [secret] }], ['surgicalIntakeMissing', { sub: 'p-synth-001', required: [secret] }]] as const) {
      try { await call(op, input); throw new Error('expected a refusal'); } catch (e) { expect(String((e as Error).message)).not.toContain('ZZZZ'); expect(JSON.stringify(e)).not.toContain('ZZZZ'); }
    }
  });
});
