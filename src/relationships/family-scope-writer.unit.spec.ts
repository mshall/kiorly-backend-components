/**
 * Q-809 follow-up — founder ruling 2026-12-30: `restrictions.familyScope` REJECTS `CLINICAL` for ALL relationship types, with the
 * explicit error `RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED`; never silently dropped, never silently broadened. A relationship must
 * never automatically grant access to another person's clinical records.
 * Pins the rule on the pure helper AND on both server-side writer paths (`RelationshipsService.request`, `IdentityLifecycleService.carryOver`).
 * Synthetic data only; in-memory fakes; no DB, network, flag, deploy or F2/F4 consumer wiring.
 */
import { carryOverFamilyScope, FAMILY_SCOPES, familyScopeWriteError, isClinicalLike, PURPOSES, RELATIONSHIP_TYPES, stripDisallowedFamilyScope } from './relationship-rules';
import { RelationshipsService, type RelationshipRequest } from './relationships.service';
import { IdentityLifecycleService } from './lifecycle.service';

const FUTURE = new Date(Date.now() + 30 * 86400_000).toISOString();
const INVALID = 'RELATIONSHIP_FAMILY_SCOPE_INVALID';
const CLINICAL = 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED';
const TYPES = Object.keys(RELATIONSHIP_TYPES) as Array<keyof typeof RELATIONSHIP_TYPES>;
const permissionsOf = (t: keyof typeof RELATIONSHIP_TYPES) => [...(RELATIONSHIP_TYPES[t].permissions as readonly string[])];

// ── pure rule ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('Q-809 familyScope writer rule (pure): CLINICAL rejected for every relationship type', () => {
  it('rejects CLINICAL for every type x every permission subset x every purpose set (the old PRACTISE+CARE escape is gone)', () => {
    const purposeSets: Array<readonly string[] | undefined> = [undefined, [], ...PURPOSES.map((p) => [p]), ['ADMIN', 'CARE'], [...PURPOSES]];
    let checked = 0;
    for (const type of TYPES) {
      const all = permissionsOf(type);
      const subsets = [[], ...all.map((p) => [p]), all, [...all, 'PRACTISE']];
      for (const permissions of subsets) {
        for (const purposes of purposeSets) {
          for (const familyScope of [['CLINICAL'], ['PAY', 'CLINICAL'], ['SCHEDULE', 'CLINICAL', 'PAY']]) {
            expect(familyScopeWriteError(type, permissions, { familyScope, ...(purposes ? { purposes } : {}) })).toBe(CLINICAL);
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it('specifically rejects the three types PR 277 allowed (EMPLOYED_BY, WORKS_AT, CONTRACTS_WITH) with PRACTISE + CARE', () => {
    for (const type of ['EMPLOYED_BY', 'WORKS_AT', 'CONTRACTS_WITH']) {
      expect(familyScopeWriteError(type, ['PRACTISE'], { familyScope: ['CLINICAL'], purposes: ['CARE'] })).toBe(CLINICAL);
    }
  });

  it('rejects CLINICAL on DELEGATED_ACCESS and on an unknown type', () => {
    expect(familyScopeWriteError('DELEGATED_ACCESS', ['VIEW_ORG', 'SCHEDULE'], { familyScope: ['CLINICAL'], purposes: ['CARE'] })).toBe(CLINICAL);
    expect(familyScopeWriteError('NOT_A_TYPE', [], { familyScope: ['CLINICAL'] })).toBe(CLINICAL);
  });

  it('accepts PAY / SCHEDULE (any order, duplicates) and rows without familyScope, on every type', () => {
    for (const type of TYPES) {
      for (const restrictions of [{}, { purposes: ['CARE'] }, { familyScope: [] }, { familyScope: ['PAY'] }, { familyScope: ['SCHEDULE', 'PAY'] }, { familyScope: ['PAY', 'PAY'], purposes: ['CARE'] }]) {
        expect(familyScopeWriteError(type, permissionsOf(type), restrictions)).toBeNull();
      }
    }
  });

  it('treats a non-object restrictions value as "no familyScope" (nothing is stored from it)', () => {
    for (const restrictions of [null, undefined, 'x', 1, [], ['CLINICAL']]) expect(familyScopeWriteError('EMPLOYED_BY', ['PRACTISE'], restrictions)).toBeNull();
  });

  it('rejects malformed familyScope: non-array, non-string entries, unknown value, nested, object, oversize', () => {
    const bad: unknown[] = [42, null, true, { 0: 'CLINICAL_X' }, { a: 1 }, ['PAY', 1], ['PAY', null], [['PAY']], [[['CLINICAL']]], [{ v: 'CLINICAL' }], ['DENTAL'], [''], ['PAY', 'UNKNOWN'], Array(17).fill('PAY'), Array(100_000).fill('PAY')];
    for (const familyScope of bad) expect(familyScopeWriteError('EMPLOYED_BY', ['PRACTISE'], { familyScope, purposes: ['CARE'] })).toBe(INVALID);
  });

  it('rejects a bare string CLINICAL (non-array) with the explicit clinical error, not as a quiet shape error', () => {
    expect(familyScopeWriteError('EMPLOYED_BY', ['PRACTISE'], { familyScope: 'CLINICAL' })).toBe(CLINICAL);
  });

  it('bypass attempts: case variants, whitespace, zero-width characters, full-width forms and duplicates are all rejected, never accepted', () => {
    const variants = ['clinical', 'Clinical', ' CLINICAL', 'CLINICAL ', '\tCLINICAL\n', 'CLIN ICAL', 'CLI\u200BNICAL', 'CLINICAL\uFEFF', '\uFF23\uFF2C\uFF29\uFF2E\uFF29\uFF23\uFF21\uFF2C'];
    for (const v of variants) {
      expect(isClinicalLike(v)).toBe(true);
      expect(familyScopeWriteError('MEMBER_OF', ['VIEW_ORG'], { familyScope: [v] })).toBe(CLINICAL);
      expect(familyScopeWriteError('MEMBER_OF', ['VIEW_ORG'], { familyScope: ['PAY', v, 'PAY'] })).toBe(CLINICAL);
    }
    expect(familyScopeWriteError('MEMBER_OF', ['VIEW_ORG'], { familyScope: ['PAY', 'CLINICAL', 'CLINICAL', 'CLINICAL'] })).toBe(CLINICAL);
  });

  it('unicode lookalikes (Cyrillic/Greek letters) are not CLINICAL but are unknown values, so they are rejected as invalid, never stored', () => {
    for (const v of ['CL\u0406NICAL', '\u0421LINICAL', 'CLINICA\u039B']) {
      expect(isClinicalLike(v)).toBe(false);
      expect(familyScopeWriteError('MEMBER_OF', ['VIEW_ORG'], { familyScope: [v] })).toBe(INVALID);
    }
  });

  it('does not let extra keys or a prototype-less/odd object change the outcome', () => {
    expect(familyScopeWriteError('OWNS', ['VIEW_ORG'], { purposes: ['CARE'], other: 'x' })).toBeNull();
    expect(familyScopeWriteError('OWNS', ['VIEW_ORG'], { familyScope: ['CLINICAL'], other: true })).toBe(CLINICAL);
    const bare = Object.create(null) as Record<string, unknown>;
    bare.familyScope = ['CLINICAL'];
    expect(familyScopeWriteError('OWNS', ['VIEW_ORG'], bare)).toBe(CLINICAL);
  });
});

// ── carry-over sanitizer (pure) ──────────────────────────────────────────────────────────────────────────────────────────────

describe('Q-809 carry-over sanitizer (pure)', () => {
  it('strips CLINICAL (and its spellings) from the new block, keeps PAY/SCHEDULE and every other key, reports what it removed', () => {
    const input = { familyScope: ['PAY', 'CLINICAL', ' clinical'], purposes: ['CARE'], note: 'x' };
    const snapshot = JSON.parse(JSON.stringify(input));
    const out = carryOverFamilyScope(input);
    expect(out).toEqual({ restrictions: { familyScope: ['PAY'], purposes: ['CARE'], note: 'x' }, clinicalRemoved: true, invalidRemoved: 0 });
    expect(input).toEqual(snapshot); // the historical block is never mutated
  });

  it('drops the familyScope key when nothing valid remains, and counts malformed entries separately', () => {
    expect(carryOverFamilyScope({ familyScope: ['CLINICAL'], purposes: ['CARE'] })).toEqual({ restrictions: { purposes: ['CARE'] }, clinicalRemoved: true, invalidRemoved: 0 });
    expect(carryOverFamilyScope({ familyScope: ['PAY', 2, 'DENTAL', null] })).toEqual({ restrictions: { familyScope: ['PAY'] }, clinicalRemoved: false, invalidRemoved: 3 });
    expect(carryOverFamilyScope({ familyScope: 'CLINICAL' })).toEqual({ restrictions: {}, clinicalRemoved: true, invalidRemoved: 0 });
    expect(carryOverFamilyScope({ familyScope: 7 })).toEqual({ restrictions: {}, clinicalRemoved: false, invalidRemoved: 1 });
  });

  it('is bounded on a huge legacy list and de-duplicates the kept scopes', () => {
    const out = carryOverFamilyScope({ familyScope: [...Array(5000).fill('PAY'), 'CLINICAL'] });
    expect(out.restrictions).toEqual({ familyScope: ['PAY'] });
    expect(out.invalidRemoved).toBeGreaterThan(3000); // the tail beyond the bound is counted as removed, not scanned
  });

  it('leaves values without familyScope untouched, and the legacy-named wrapper agrees', () => {
    for (const v of [null, undefined, 'x', 1, [], { purposes: ['CARE'] }]) expect(carryOverFamilyScope(v)).toEqual({ restrictions: v, clinicalRemoved: false, invalidRemoved: 0 });
    expect(stripDisallowedFamilyScope('WORKS_AT', ['PRACTISE'], { familyScope: ['CLINICAL', 'PAY'], purposes: ['CARE'] })).toEqual({ familyScope: ['PAY'], purposes: ['CARE'] });
  });
});

// ── writer path 1: RelationshipsService.request() — server side ────────────────────────────────────────────────────────────

function requestFixture() {
  const created: Array<Record<string, unknown>> = [];
  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    identityRelationship: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { id: `rel-${created.length}`, version: 1, ...data };
      },
    },
  };
  const support = {
    controls: async (_db: unknown, _sub: string, ref: { kind: string; id: string }) => ref.id === 'acct-principal' || ref.id === 'org-1' || ref.id === 'acct-emp',
    record: async () => undefined,
  };
  const zoneReads = { of: () => ({ findUnique: async () => ({ id: 'x', status: 'ACTIVE' }) }) };
  const svc = new RelationshipsService(prisma as never, support as never, zoneReads as never);
  return { svc, created };
}
const PRINCIPAL = { sub: 'acct-principal', roles: [] } as never;

const delegation = (over: Partial<RelationshipRequest> = {}): RelationshipRequest => ({
  type: 'DELEGATED_ACCESS',
  source: { kind: 'ACCOUNT', id: 'acct-delegate' },
  target: { kind: 'ACCOUNT', id: 'acct-principal' },
  permissions: ['VIEW_ORG', 'SCHEDULE'],
  restrictions: { familyScope: ['CLINICAL'], purposes: ['CARE'] },
  validTo: FUTURE,
  ...over,
});
const employedBy = (restrictions: Record<string, unknown>, permissions: string[] = ['PRACTISE']): RelationshipRequest => ({
  type: 'EMPLOYED_BY', source: { kind: 'ACCOUNT', id: 'acct-emp' }, target: { kind: 'ORGANIZATION', id: 'org-1' }, permissions: permissions as never, restrictions,
});
const worksAt = (restrictions: Record<string, unknown>): RelationshipRequest => ({
  type: 'WORKS_AT', source: { kind: 'ACCOUNT', id: 'acct-emp' }, target: { kind: 'FACILITY', id: 'org-1' }, permissions: ['PRACTISE'], restrictions,
});
const contracts = (restrictions: Record<string, unknown>): RelationshipRequest => ({
  type: 'CONTRACTS_WITH', source: { kind: 'ORGANIZATION', id: 'org-1' }, target: { kind: 'ORGANIZATION', id: 'org-2' }, permissions: ['PRACTISE'], restrictions, agreementRef: 'agr-1',
});

describe('Q-809 writer path — RelationshipsService.request() rejects CLINICAL server-side for every type, writes nothing', () => {
  const clinicalRestrictions = { familyScope: ['CLINICAL'], purposes: ['CARE'] };

  it.each([
    ['DELEGATED_ACCESS', () => delegation()],
    ['DELEGATED_ACCESS without clinical permissions', () => delegation({ permissions: ['VIEW_ORG'] })],
    ['EMPLOYED_BY with PRACTISE + CARE (allowed by PR 277)', () => employedBy(clinicalRestrictions)],
    ['WORKS_AT with PRACTISE + CARE (allowed by PR 277)', () => worksAt(clinicalRestrictions)],
    ['CONTRACTS_WITH with PRACTISE + CARE (allowed by PR 277)', () => contracts(clinicalRestrictions)],
    ['professional affiliation without a care relationship (no CARE purpose)', () => employedBy({ familyScope: ['CLINICAL'] })],
    ['professional affiliation, ADMIN purpose only', () => employedBy({ familyScope: ['CLINICAL'], purposes: ['ADMIN'] })],
    ['EMPLOYED_BY without PRACTISE', () => employedBy(clinicalRestrictions, ['SCHEDULE'])],
    ['family-type style request (MEMBER_OF) without authorization', () => ({ type: 'MEMBER_OF', source: { kind: 'ACCOUNT', id: 'acct-emp' }, target: { kind: 'ORGANIZATION', id: 'org-1' }, permissions: ['VIEW_ORG'], restrictions: clinicalRestrictions }) as RelationshipRequest],
    ['case variant', () => employedBy({ familyScope: ['clinical'], purposes: ['CARE'] })],
    ['padded variant', () => delegation({ restrictions: { familyScope: [' CLINICAL '], purposes: ['CARE'] } })],
    ['duplicates', () => delegation({ restrictions: { familyScope: ['PAY', 'CLINICAL', 'CLINICAL'] } })],
  ])('%s', async (_name, build) => {
    const { svc, created } = requestFixture();
    await expect(svc.request(PRINCIPAL, build())).rejects.toMatchObject({ status: 400, code: CLINICAL });
    expect(created).toEqual([]);
  });

  it('rejects malformed familyScope (non-array, non-string, unknown, nested, huge) before any write', async () => {
    for (const familyScope of [1, ['DENTAL'], ['PAY', null], [['PAY']], { x: 1 }, Array(1000).fill('PAY')] as unknown[]) {
      const { svc, created } = requestFixture();
      await expect(svc.request(PRINCIPAL, delegation({ restrictions: { familyScope, purposes: ['CARE'] } }))).rejects.toMatchObject({ status: 400, code: INVALID });
      expect(created).toEqual([]);
    }
  });

  it('still stores PAY/SCHEDULE familyScope (no regression) and a row with PRACTISE + CARE but no CLINICAL scope', async () => {
    const a = requestFixture();
    await a.svc.request(PRINCIPAL, delegation({ restrictions: { familyScope: ['PAY', 'SCHEDULE'], purposes: ['CARE'] } }));
    expect(a.created[0].restrictions).toEqual({ familyScope: ['PAY', 'SCHEDULE'], purposes: ['CARE'] });
    const b = requestFixture();
    await b.svc.request(PRINCIPAL, employedBy({ purposes: ['CARE'] }));
    expect(b.created[0].restrictions).toEqual({ purposes: ['CARE'] });
  });

  it('idempotent: the same rejected request, repeated and issued concurrently, always rejects and never writes', async () => {
    const { svc, created } = requestFixture();
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => svc.request(PRINCIPAL, employedBy({ familyScope: ['CLINICAL'], purposes: ['CARE'] }))));
    expect(results.every((r) => r.status === 'rejected' && (r.reason as { code?: string }).code === CLINICAL)).toBe(true);
    expect(created).toEqual([]);
  });
});

// ── writer path 2: IdentityLifecycleService.carryOver() — new record corrected, history untouched, audited ────────────────

function carryFixture(legacy: Array<Record<string, unknown>>) {
  const created: Array<Record<string, unknown>> = [];
  const audits: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  const tx = {
    identityRelationship: {
      findMany: async () => legacy,
      update: async (arg: { where: { id: string }; data: Record<string, unknown> }) => {
        updates.push(arg);
        const row = legacy.find((l) => l.id === arg.where.id) ?? {};
        return { ...row, id: arg.where.id, status: 'TERMINATED', version: 2 };
      },
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { id: `rel-new-${created.length}`, version: 1, ...data };
      },
    },
    auditLog: { create: async ({ data }: { data: Record<string, unknown> }) => { audits.push(data); return data; } },
  };
  const prisma = { $transaction: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx) };
  const providerAccess = { masterOrganization: () => ({ findUnique: async () => ({ id: 'org-old', status: 'MERGED', mergedIntoId: 'org-new' }) }) };
  const support = { record: async () => undefined, notify: async () => undefined };
  const flags = { isEnabled: async () => false };
  const svc = new IdentityLifecycleService(prisma as never, providerAccess as never, support as never, flags as never, {} as never);
  return { svc, created, audits, updates };
}
const OPS = { sub: 'ops-1', roles: ['ops_admin'] } as never;

const legacyRow = (over: Record<string, unknown> = {}) => ({
  id: 'rel-legacy', type: 'EMPLOYED_BY', sourceKind: 'ACCOUNT', sourceId: 'acct-1', targetKind: 'ORGANIZATION', targetId: 'org-old',
  branchId: null, allBranches: true, market: 'EG', permissions: ['PRACTISE'], restrictions: { familyScope: ['PAY', 'CLINICAL'], purposes: ['CARE'] },
  agreementRef: null, evidenceRef: null, validFrom: new Date('2026-01-01T00:00:00Z'), validTo: null, status: 'ACTIVE', version: 1, ...over,
});

describe('Q-809 writer path — IdentityLifecycleService.carryOver()', () => {
  it('strips a legacy CLINICAL from the NEW record on every type, keeps PAY and purposes, and writes an auditable correction naming the superseded row', async () => {
    for (const type of TYPES) {
      const { svc, created, audits } = carryFixture([legacyRow({ type, permissions: permissionsOf(type) })]);
      await svc.carryOver(OPS, 'org-old', 'merge');
      expect(created).toHaveLength(1);
      expect(created[0].restrictions).toEqual({ familyScope: ['PAY'], purposes: ['CARE'] });
      const corrections = audits.filter((a) => a.action === 'identity.relationship_family_scope_corrected');
      expect(corrections).toHaveLength(1);
      expect(corrections[0]).toMatchObject({ resource: 'IdentityRelationship', resourceId: 'rel-new-1', actor: 'ops-1', metadata: { carriedFrom: 'rel-legacy', removed: ['CLINICAL'], invalidRemoved: 0, reason: 'merge' } });
    }
  });

  it('never rewrites or deletes the historical row: the only update is the supersede-to-ended transition, no restrictions change', async () => {
    const { svc, updates } = carryFixture([legacyRow()]);
    await svc.carryOver(OPS, 'org-old', 'merge');
    for (const u of updates) expect(Object.keys(u.data as object)).not.toContain('restrictions');
  });

  it('writes no correction when nothing was removed, and drops the key when only CLINICAL (or a case variant) was carried', async () => {
    const clean = carryFixture([legacyRow({ restrictions: { familyScope: ['PAY', 'SCHEDULE'], purposes: ['CARE'] } })]);
    await clean.svc.carryOver(OPS, 'org-old', 'merge');
    expect(clean.created[0].restrictions).toEqual({ familyScope: ['PAY', 'SCHEDULE'], purposes: ['CARE'] });
    expect(clean.audits.filter((a) => a.action === 'identity.relationship_family_scope_corrected')).toEqual([]);

    const only = carryFixture([legacyRow({ restrictions: { familyScope: ['clinical'], purposes: ['CARE'] } })]);
    await only.svc.carryOver(OPS, 'org-old', 'merge');
    expect(only.created[0].restrictions).toEqual({ purposes: ['CARE'] });
    expect(only.audits.filter((a) => a.action === 'identity.relationship_family_scope_corrected')).toHaveLength(1);
  });

  it('handles several legacy rows independently (one correction per corrected row) and a malformed legacy value fails closed', async () => {
    const { svc, created, audits } = carryFixture([
      legacyRow({ id: 'r1' }),
      legacyRow({ id: 'r2', type: 'WORKS_AT', targetKind: 'ORGANIZATION', restrictions: { familyScope: 'CLINICAL' } }),
      legacyRow({ id: 'r3', type: 'MEMBER_OF', permissions: ['VIEW_ORG'], restrictions: { familyScope: [['CLINICAL'], 'PAY'] } }),
    ]);
    await svc.carryOver(OPS, 'org-old', 'merge');
    expect(created.map((c) => c.restrictions)).toEqual([{ familyScope: ['PAY'], purposes: ['CARE'] }, {}, { familyScope: ['PAY'] }]);
    expect(audits.filter((a) => a.action === 'identity.relationship_family_scope_corrected').map((a) => (a.metadata as { carriedFrom: string }).carriedFrom)).toEqual(['r1', 'r2', 'r3']);
  });

  it('repeated and concurrent carryOver runs never produce a CLINICAL scope in any created record', async () => {
    const runs = await Promise.all(Array.from({ length: 10 }, () => {
      const f = carryFixture([legacyRow()]);
      return f.svc.carryOver(OPS, 'org-old', 'merge').then(() => f.created);
    }));
    for (const created of runs) for (const c of created) expect(JSON.stringify(c.restrictions)).not.toMatch(/clinical/i);
  });
});

// ── atomicity: correction audit + stripped new record + supersede commit or roll back together, on the SAME tx ─────────────

/** A transactional fake: writes inside `$transaction` are staged and committed only if the callback resolves. Writes on the root client are recorded separately. */
function atomicFixture(legacy: Array<Record<string, unknown>>, failOn?: 'audit' | 'create') {
  const committed = { created: [] as Array<Record<string, unknown>>, audits: [] as Array<Record<string, unknown>>, updates: [] as Array<Record<string, unknown>> };
  const rootWrites: string[] = [];
  let staged = { created: [] as Array<Record<string, unknown>>, audits: [] as Array<Record<string, unknown>>, updates: [] as Array<Record<string, unknown>> };
  const tx = {
    identityRelationship: {
      findMany: async () => legacy,
      update: async (arg: { where: { id: string }; data: Record<string, unknown> }) => { staged.updates.push(arg); return { ...(legacy.find((l) => l.id === arg.where.id) ?? {}), status: 'TERMINATED', version: 2 }; },
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (failOn === 'create') throw new Error('create failed');
        staged.created.push(data);
        return { id: `rel-new-${staged.created.length}`, version: 1, ...data };
      },
    },
    auditLog: { create: async ({ data }: { data: Record<string, unknown> }) => { if (failOn === 'audit') throw new Error('audit failed'); staged.audits.push(data); return data; } },
  };
  const prisma = {
    // Any write through the root client (instead of tx) is a transactionality bug.
    auditLog: { create: async () => { rootWrites.push('auditLog.create'); } },
    identityRelationship: { create: async () => { rootWrites.push('identityRelationship.create'); }, update: async () => { rootWrites.push('identityRelationship.update'); } },
    $transaction: async <T>(fn: (t: unknown) => Promise<T>) => {
      staged = { created: [], audits: [], updates: [] };
      const out = await fn(tx);
      committed.created.push(...staged.created); committed.audits.push(...staged.audits); committed.updates.push(...staged.updates);
      return out;
    },
  };
  const providerAccess = { masterOrganization: () => ({ findUnique: async () => ({ id: 'org-old', status: 'MERGED', mergedIntoId: 'org-new' }) }) };
  const support = { record: async () => undefined, notify: async () => undefined };
  const svc = new IdentityLifecycleService(prisma as never, providerAccess as never, support as never, { isEnabled: async () => false } as never, {} as never);
  return { svc, committed, rootWrites };
}

describe('Q-809 carryOver atomicity', () => {
  it('writes the correction audit, the stripped new record and the supersede update on the transaction client only, and commits them together', async () => {
    const f = atomicFixture([legacyRow()]);
    await f.svc.carryOver(OPS, 'org-old', 'merge');
    expect(f.rootWrites).toEqual([]);
    expect(f.committed.created).toHaveLength(1);
    expect(f.committed.created[0].restrictions).toEqual({ familyScope: ['PAY'], purposes: ['CARE'] });
    expect(f.committed.audits.filter((a) => a.action === 'identity.relationship_family_scope_corrected')).toHaveLength(1);
    expect(f.committed.updates).toHaveLength(1);
  });

  it('rolls back everything (no new record, no supersede, no audit) when the correction audit write fails, and never touches the historical restrictions', async () => {
    const f = atomicFixture([legacyRow()], 'audit');
    await expect(f.svc.carryOver(OPS, 'org-old', 'merge')).rejects.toThrow('audit failed');
    expect(f.committed).toEqual({ created: [], audits: [], updates: [] });
    expect(f.rootWrites).toEqual([]);
  });

  it('writes no correction audit and no record when the new record creation fails', async () => {
    const f = atomicFixture([legacyRow()], 'create');
    await expect(f.svc.carryOver(OPS, 'org-old', 'merge')).rejects.toThrow('create failed');
    expect(f.committed).toEqual({ created: [], audits: [], updates: [] });
  });

  it('the original historical row object is not mutated', async () => {
    const row = legacyRow();
    const before = JSON.stringify(row);
    await atomicFixture([row]).svc.carryOver(OPS, 'org-old', 'merge');
    expect(JSON.stringify(row)).toBe(before);
  });
});

describe('Q-809 familyScope vocabulary', () => {
  it('the accepted vocabulary never contains CLINICAL (in any spelling) and is exactly PAY, SCHEDULE', () => {
    expect([...FAMILY_SCOPES]).toEqual(['PAY', 'SCHEDULE']);
    for (const v of FAMILY_SCOPES) expect(isClinicalLike(v)).toBe(false);
  });
});
