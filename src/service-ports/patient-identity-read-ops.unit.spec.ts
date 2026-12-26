import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { PLATFORM_ZONE_READ_POLICY, projectPlatformRow, sanitizePlatformZoneRead } from '../common/ports/platform-zone-read-policy';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { ZONE_READ_OWNER } from './owner-port-catalogue';
import { OwnerPortHandlers } from './owner-port-handlers';
import { PortRegistry } from './port-registry';
import { RESOLVE_SUBJECTS_MAX, SharedPortHandlers } from './shared-port-handlers';
import { ZoneReads } from '../prisma/zone-reads';
import type { PortName } from './port-contract';

/**
 * AH-C2 P12-10 (W912): read ops on the patient-identity port and the owner policy of owner-read-platform.zoneRead for PatientProfile.
 * FIXTURE_TESTED: synthetic subjects only (s-synth-N), no database, no network, no real data.
 */
const POLICY = PLATFORM_ZONE_READ_POLICY.PatientProfile;
// The fields the existing port contract names for a profile (shared-port-handlers.ts resolveOne): sub, market, locale (= the preferredLocale column). Nothing else is a contract field of a profile.
const CONTRACT_COLUMNS = ['sub', 'market', 'preferredLocale'];
// Every other PatientProfile column (schema.prisma): each is NOT in the subset and must never be selectable, filterable or returned.
const NOT_IN_SUBSET = ['id', 'nameEn', 'nameAr', 'phone', 'email', 'dateOfBirth', 'gender', 'nationalIdEnc', 'nationalIdHash', 'noShowCount', 'deletedAt', 'createdAt', 'updatedAt'];
const refused = (fn: () => unknown, status: number, code: string) => { try { fn(); } catch (e) { expect(e).toMatchObject({ status, code }); return; } throw new Error('expected a refusal'); };

describe('subset proof: the policy returns only fields the port contract already names', () => {
  it('selectFields and defaultSelect are exactly the contract columns, nothing more', () => {
    expect([...POLICY.selectFields].sort()).toEqual([...CONTRACT_COLUMNS].sort());
    expect([...POLICY.defaultSelect].sort()).toEqual([...CONTRACT_COLUMNS].sort());
    for (const f of POLICY.defaultSelect) expect(POLICY.selectFields).toContain(f);
  });
  it('every column outside the subset is refused in select and in where, and never survives a projection', () => {
    for (const f of NOT_IN_SUBSET) {
      refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub: 's-synth-1' }, select: { [f]: true } }), 403, 'OP_NOT_ALLOWED');
      refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub: 's-synth-1', [f]: 'x' } }), 403, 'OP_NOT_ALLOWED');
    }
    const full = Object.fromEntries([...CONTRACT_COLUMNS, ...NOT_IN_SUBSET].map((k) => [k, 'v']));
    expect(Object.keys(projectPlatformRow('PatientProfile', full) as object).sort()).toEqual([...CONTRACT_COLUMNS].sort());
    expect((projectPlatformRow('PatientProfile', [full, full]) as object[]).every((r) => Object.keys(r).length === 3)).toBe(true);
  });
  it('the allow-list has no wildcard and no relation or national id key', () => {
    for (const f of [...POLICY.selectFields, ...POLICY.whereFields]) { expect(f).not.toContain('*'); expect(/national|include/i.test(f)).toBe(false); }
  });
});

describe('sanitizePlatformZoneRead', () => {
  const ok = (op: string, a: unknown) => sanitizePlatformZoneRead('PatientProfile', op, a).args;
  it('builds fresh args: default select, take cap, sub only', () => {
    expect(ok('findUnique', { where: { sub: 's-synth-1' } })).toEqual({ where: { sub: 's-synth-1' }, select: { sub: true, market: true, preferredLocale: true } });
    expect(ok('findFirst', { where: { sub: { equals: 's-synth-1' } }, select: { sub: true } })).toEqual({ where: { sub: 's-synth-1' }, select: { sub: true } });
    expect(ok('findMany', { where: { sub: { in: ['s-synth-1', 's-synth-2'] } } })).toMatchObject({ take: 100, where: { sub: { in: ['s-synth-1', 's-synth-2'] } } });
    expect(ok('findMany', { where: { sub: { in: ['s-synth-1'] } }, take: 5 })).toMatchObject({ take: 5 });
    expect(ok('count', { where: { sub: { in: ['s-synth-1'] } } })).toEqual({ where: { sub: { in: ['s-synth-1'] } } });
  });
  it('is idempotent', () => {
    const once = ok('findMany', { where: { sub: { in: ['s-synth-1'] } }, select: { market: true } });
    expect(ok('findMany', once)).toEqual(once);
  });
  it('refuses include, orderBy, skip, cursor, distinct and every other key (403)', () => {
    for (const k of ['include', 'orderBy', 'skip', 'cursor', 'distinct', 'having', '_count', 'by']) refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub: 's-synth-1' }, [k]: {} }), 403, 'OP_NOT_ALLOWED');
    refused(() => sanitizePlatformZoneRead('PatientProfile', 'findUnique', { where: { sub: 's-synth-1' }, take: 1 }), 403, 'OP_NOT_ALLOWED'); // take only on findMany
    refused(() => sanitizePlatformZoneRead('PatientProfile', 'count', { where: { sub: 's-synth-1' }, select: { sub: true } }), 403, 'OP_NOT_ALLOWED');
  });
  it('refuses a where without sub (no table scan), operators other than equals and in, and bad shapes (400 or 403)', () => {
    refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: {} }), 400, 'INVALID_INPUT');
    refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', {}), 400, 'INVALID_INPUT');
    refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', undefined), 400, 'INVALID_INPUT');
    refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', [] as never), 400, 'INVALID_INPUT');
    for (const op of [{ contains: 's' }, { startsWith: 's' }, { not: 's' }, { gt: 'a' }, { in: ['a'], equals: 'a' }, { equals: 'a', mode: 'insensitive' }]) refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub: op } }), 403, 'OP_NOT_ALLOWED');
    for (const bad of [{ OR: [] }, { AND: [] }, { NOT: {} }]) refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub: 's-synth-1', ...bad } }), 403, 'OP_NOT_ALLOWED');
    for (const sub of [1, null, '', '  ', 'x'.repeat(201), {}]) refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub } }), sub && typeof sub === 'object' ? 403 : 400, sub && typeof sub === 'object' ? 'OP_NOT_ALLOWED' : 'INVALID_INPUT');
    refused(() => sanitizePlatformZoneRead('PatientProfile', 'findUnique', { where: { sub: { in: ['a'] } } }), 400, 'INVALID_INPUT');
  });
  it('bounds in, take and select', () => {
    refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub: { in: [] } } }), 400, 'INVALID_INPUT');
    refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub: { in: Array.from({ length: 101 }, (_, i) => `s-synth-${i}`) } } }), 400, 'INVALID_INPUT');
    for (const take of [0, -1, 101, 1.5, '5', Infinity, NaN]) refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub: 's-synth-1' }, take }), 400, 'INVALID_INPUT');
    for (const select of [{}, [], 'sub', { sub: false }, { sub: { select: { id: true } } }]) refused(() => sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub: 's-synth-1' }, select }), select && typeof select === 'object' && !Array.isArray(select) && Object.keys(select).length ? 400 : 400, 'INVALID_INPUT');
  });
  it('refuses an op outside the allow-list and a model with no policy; a Prototype name is not a model', () => {
    for (const op of ['aggregate', 'groupBy', 'findFirstOrThrow', 'create', 'update', 'delete', '']) refused(() => sanitizePlatformZoneRead('PatientProfile', op, { where: { sub: 's' } }), 403, 'OP_NOT_ALLOWED');
    for (const m of ['Provider', 'NoSuchModel', 'toString', '__proto__', 'constructor']) refused(() => sanitizePlatformZoneRead(m, 'findMany', { where: { sub: 's' } }), 403, 'OP_NOT_ALLOWED');
  });
  it('never echoes a rejected value in the error', () => {
    const secret = 'NOT-A-REAL-ID-ZZZZ';
    for (const a of [{ where: { sub: 's', nameEn: secret } }, { where: { sub: 's' }, select: { [secret]: true } }, { where: { sub: { contains: secret } } }]) {
      try { sanitizePlatformZoneRead('PatientProfile', 'findMany', a); } catch (e) { expect(String((e as Error).message)).not.toContain('ZZZZ'); }
    }
    try { sanitizePlatformZoneRead('PatientProfile', 'findMany', { where: { sub: 's' }, select: { phone: true } }); } catch (e) { expect(JSON.stringify(e)).not.toContain('+20'); }
  });
  it('every PLATFORM model in the catalogue has a policy (a policy-less model is refused)', () => {
    for (const [m, z] of Object.entries(ZONE_READ_OWNER)) if (z === 'PLATFORM') expect(Object.keys(PLATFORM_ZONE_READ_POLICY)).toContain(m);
  });
});

describe('owner zoneRead for PatientProfile: narrowed end to end', () => {
  const KEY = 'SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE';
  let saved: string | undefined;
  beforeAll(() => { saved = process.env[KEY]; process.env[KEY] = 'true'; });
  afterAll(() => { if (saved === undefined) delete process.env[KEY]; else process.env[KEY] = saved; });
  const FULL = { id: 'i1', sub: 's-synth-1', market: 'EG', preferredLocale: 'ar', nameEn: 'Synthetic One', phone: '+0000000000', email: 'synthetic@example.invalid', nationalIdEnc: 'enc', nationalIdHash: 'hash', dateOfBirth: '2000-01-01', gender: 'X', deletedAt: null };
  const build = () => {
    const seen: Array<{ op: string; args: unknown }> = [];
    const reader = Object.fromEntries(['findUnique', 'findFirst', 'findMany', 'count'].map((op) => [op, async (args: unknown) => { seen.push({ op, args }); return op === 'count' ? 1 : op === 'findMany' ? [FULL, FULL] : FULL; }]));
    const zr = new ZoneReads();
    zr.provide('PatientProfile', reader as never);
    const registry = new PortRegistry();
    new OwnerPortHandlers(registry, { get: () => null } as never, zr).onModuleInit();
    return { seen, call: (input: unknown) => Promise.resolve(registry.get('owner-read-platform' as PortName, 'zoneRead')(input, { port: 'owner-read-platform' as PortName, op: 'zoneRead', remote: true })) };
  };
  it('the reader receives sanitised args only, and the caller never sees a column outside the subset', async () => {
    const { seen, call } = build();
    const one = (await call({ model: 'PatientProfile', op: 'findUnique', args: { where: { sub: 's-synth-1' } } })) as Record<string, unknown>;
    expect(Object.keys(one).sort()).toEqual(['market', 'preferredLocale', 'sub']);
    const many = (await call({ model: 'PatientProfile', op: 'findMany', args: { where: { sub: { in: ['s-synth-1'] } } } })) as Array<Record<string, unknown>>;
    expect(many.map((r) => Object.keys(r).sort())).toEqual([['market', 'preferredLocale', 'sub'], ['market', 'preferredLocale', 'sub']]);
    await expect(call({ model: 'PatientProfile', op: 'count', args: { where: { sub: 's-synth-1' } } })).resolves.toBe(1);
    expect(seen[0].args).toEqual({ where: { sub: 's-synth-1' }, select: { sub: true, market: true, preferredLocale: true } });
  });
  it('a refused call never reaches the reader (include, select outside the subset, no where, unbounded take)', async () => {
    const { seen, call } = build();
    const bad = [{ include: { x: true }, where: { sub: 's' } }, { where: { sub: 's' }, select: { phone: true } }, {}, { where: { sub: 's' }, take: 100000000 }, { where: { nationalIdHash: 'h' } }, undefined];
    for (const args of bad) await expect(call({ model: 'PatientProfile', op: 'findMany', args })).rejects.toMatchObject({ status: expect.any(Number) });
    expect(seen).toHaveLength(0);
  });
  it('a reader that over-returns is projected (defence in depth); an unreadable result is a typed 503', async () => {
    const zr = new ZoneReads();
    zr.provide('PatientProfile', { findUnique: async () => 'not a row' } as never);
    const registry = new PortRegistry();
    new OwnerPortHandlers(registry, { get: () => null } as never, zr).onModuleInit();
    await expect(Promise.resolve(registry.get('owner-read-platform' as PortName, 'zoneRead')({ model: 'PatientProfile', op: 'findUnique', args: { where: { sub: 's' } } }, { port: 'owner-read-platform' as PortName, op: 'zoneRead', remote: true }))).rejects.toMatchObject({ status: 503, code: 'ZONE_READ_UNAVAILABLE' });
  });
});

describe('patient-identity.resolveSubjects and the locale field', () => {
  const profiles: Record<string, unknown> = {
    's-synth-1': { sub: 's-synth-1', preferredLocale: 'ar', market: 'EG', phone: '+0000000000', nameEn: 'Synthetic One', nationalIdEnc: 'enc' },
    's-synth-2': { sub: 's-synth-2', preferredLocale: 'en', market: 'AE', phone: null, nameEn: null },
  };
  const setup = () => {
    const registry = new PortRegistry();
    const patients = { profileBySub: jest.fn(async (s: string) => profiles[s] ?? null) };
    new SharedPortHandlers(registry, patients as never, {} as never, {} as never, {} as never).onModuleInit();
    const ctx = {} as never;
    return { patients, one: (sub: unknown) => registry.get('patient-identity', 'resolveSubject')({ sub }, ctx), many: (subs: unknown) => registry.get('patient-identity', 'resolveSubjects')({ subs }, ctx) };
  };
  it('the op is declared read only on the SHARED port', () => {
    expect(PORT_DEFS['patient-identity'].ops.resolveSubjects).toMatchObject({ mutating: false });
    expect(Object.keys(PORT_DEFS['patient-identity'].ops)).toEqual(expect.arrayContaining(['resolveSubject', 'resolveSubjects', 'consentCheck', 'guardianCheck']));
  });
  it('locale is the profile preferredLocale (it was always null before)', async () => {
    expect(await setup().one('s-synth-1')).toEqual({ exists: true, sub: 's-synth-1', locale: 'ar', profileComplete: true, market: 'EG' });
  });
  it('resolveSubjects answers exactly what resolveSubject answers, per position; unknown and blank entries are exists:false; nothing outside the contract keys', async () => {
    const t = setup();
    const r = (await t.many(['s-synth-2', 'nobody', 's-synth-1', '', 7, 's-synth-1'])) as { items: Array<Record<string, unknown>> };
    expect(r.items).toEqual([await t.one('s-synth-2'), { exists: false }, await t.one('s-synth-1'), { exists: false }, { exists: false }, await t.one('s-synth-1')]);
    for (const it of r.items) for (const k of Object.keys(it)) expect(['exists', 'sub', 'locale', 'profileComplete', 'market']).toContain(k);
    expect(JSON.stringify(r)).not.toMatch(/Synthetic One|\+0000|enc/);
  });
  it('the cap is the literal 50 (changing the constant fails this)', () => { expect(RESOLVE_SUBJECTS_MAX).toBe(50); });
  it('resolveSubject and resolveSubjects apply ONE input rule: exact string, no trim, 200 cap, no coercion; padded is looked up as sent (not found), the rest never reach the read', async () => {
    const t = setup();
    const odd = [' s-synth-1', 's-synth-1 ', 'x'.repeat(201), '', '   ', 7, null, {}, ['s-synth-1']];
    for (const v of odd) {
      expect(await t.one(v)).toEqual({ exists: false });
      expect(((await t.many([v])) as { items: unknown[] }).items).toEqual([{ exists: false }]);
    }
    // only the padded strings reach the read, EXACTLY as sent (never trimmed into a match); blank, oversized and non-string values never reach it
    expect(new Set(t.patients.profileBySub.mock.calls.map((c) => c[0]))).toEqual(new Set([' s-synth-1', 's-synth-1 ']));
    expect((await t.one('s-synth-1') as { exists: boolean }).exists).toBe(true);
    expect(((await t.many(['s-synth-1'])) as { items: Array<{ exists: boolean }> }).items[0].exists).toBe(true);
  });
  it('fails closed on a bad shape or too many subjects (400, no partial answer, no read)', async () => {
    const t = setup();
    for (const subs of [undefined, null, 'a', {}, [], Array.from({ length: 51 }, (_, i) => `s-synth-${i}`)]) await expect(Promise.resolve(t.many(subs))).rejects.toMatchObject({ status: 400 });
    expect(t.patients.profileBySub).not.toHaveBeenCalled();
    await expect(Promise.resolve(t.many(Array.from({ length: 50 }, (_, i) => `s-synth-${i}`)))).resolves.toBeDefined();
  });
  it('an unexpected read failure propagates (never an empty or partial answer)', async () => {
    const registry = new PortRegistry();
    new SharedPortHandlers(registry, { profileBySub: async (s: string) => { if (s === 'boom') throw new Error('db down'); return profiles[s] ?? null; } } as never, {} as never, {} as never, {} as never).onModuleInit();
    await expect(Promise.resolve(registry.get('patient-identity', 'resolveSubjects')({ subs: ['s-synth-1', 'boom'] }, {} as never))).rejects.toThrow('db down');
  });
});
