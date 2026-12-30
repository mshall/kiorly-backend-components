/**
 * Q-809 — CLINICAL writer-side binding for `restrictions.familyScope` (follow-up to merged BC PR 271 / Q-718 F2).
 *
 * The F2 reader (`relationship-owner-decision-ops.ts`, `delegationDecision`) is fail-closed on malformed rows, but until now
 * nothing stopped a writer storing `familyScope: ['CLINICAL']` on a row whose type/permissions cannot carry clinical access.
 * This spec pins the writer rule on BOTH writer paths that persist a `restrictions` block:
 *   1. `RelationshipsService.request()` — rejects an invalid `familyScope` or `CLINICAL` without the clinical permission + CARE purpose;
 *   2. `IdentityLifecycleService.carryOver()` — never propagates a disallowed legacy `CLINICAL` entry into the proposed row.
 * Synthetic data only; in-memory fakes; no DB, network, flag, deploy or consumer wiring.
 */
import { badRequest } from '../common/errors';
import { familyScopeWriteError, stripDisallowedFamilyScope } from './relationship-rules';
import { RelationshipsService, type RelationshipRequest } from './relationships.service';
import { IdentityLifecycleService } from './lifecycle.service';

const FUTURE = new Date(Date.now() + 30 * 86400_000).toISOString();
const AT = new Date('2027-06-01T10:00:00Z');

// ── pure writer rule ─────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('Q-809 familyScope writer rule (pure)', () => {
  const INVALID = 'RELATIONSHIP_FAMILY_SCOPE_INVALID';
  const CLINICAL = 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED';

  it('accepts rows without familyScope and delegations scoped to PAY/SCHEDULE', () => {
    expect(familyScopeWriteError('DELEGATED_ACCESS', ['VIEW_ORG', 'SCHEDULE'], {})).toBeNull();
    expect(familyScopeWriteError('DELEGATED_ACCESS', ['VIEW_ORG', 'SCHEDULE'], { familyScope: ['PAY', 'SCHEDULE'], purposes: ['CARE'] })).toBeNull();
    expect(familyScopeWriteError('MEMBER_OF', ['VIEW_ORG'], { familyScope: ['PAY'] })).toBeNull();
    expect(familyScopeWriteError('DELEGATED_ACCESS', ['SCHEDULE'], { purposes: ['CARE'] })).toBeNull();
  });

  it('rejects a malformed familyScope shape (non-array, non-string entry, unknown value)', () => {
    const bad: unknown[] = [
      'CLINICAL', 42, null, true, { 0: 'CLINICAL' },
      ['PAY', 1], ['PAY', null], [['CLINICAL']],
      ['DENTAL'], ['clinical'], [''], ['PAY', 'UNKNOWN'],
    ];
    for (const familyScope of bad) {
      expect(familyScopeWriteError('EMPLOYED_BY', ['PRACTISE'], { familyScope, purposes: ['CARE'] })).toBe(INVALID);
    }
  });

  it('rejects CLINICAL on DELEGATED_ACCESS for every permission/purpose combination (the type allows only VIEW_ORG/SCHEDULE)', () => {
    const combos: Array<{ permissions: string[]; purposes?: string[]; familyScope?: string[] }> = [
      { permissions: ['VIEW_ORG'], purposes: ['CARE'] },
      { permissions: ['SCHEDULE'], purposes: ['CARE'] },
      { permissions: ['VIEW_ORG', 'SCHEDULE'], purposes: ['CARE'] },
      { permissions: ['VIEW_ORG', 'SCHEDULE'], purposes: ['ADMIN', 'CARE'] },
      { permissions: ['VIEW_ORG', 'SCHEDULE'], purposes: [] },
      { permissions: ['VIEW_ORG', 'SCHEDULE'] },
      { permissions: ['VIEW_ORG', 'SCHEDULE'], purposes: ['ADMIN'] },
      { permissions: ['VIEW_ORG', 'SCHEDULE'], purposes: ['CARE'], familyScope: ['PAY', 'CLINICAL'] },
    ];
    for (const c of combos) {
      const restrictions = { familyScope: c.familyScope ?? ['CLINICAL'], ...(c.purposes ? { purposes: c.purposes } : {}) };
      expect(familyScopeWriteError('DELEGATED_ACCESS', c.permissions, restrictions)).toBe(CLINICAL);
    }
    // Even asking for the clinical permission on a delegation is refused: the type rule does not permit PRACTISE.
    expect(familyScopeWriteError('DELEGATED_ACCESS', ['PRACTISE'], { familyScope: ['CLINICAL'], purposes: ['CARE'] })).toBe(CLINICAL);
  });

  it('rejects CLINICAL on every type/purpose combination where the permission set or CARE purpose is missing', () => {
    const combos: Array<{ type: string; permissions: string[]; purposes?: string[] }> = [
      { type: 'MEMBER_OF', permissions: ['VIEW_ORG'], purposes: ['CARE'] },
      { type: 'OWNS', permissions: ['VIEW_ORG'], purposes: ['CARE'] },
      { type: 'EMPLOYED_BY', permissions: ['SCHEDULE'], purposes: ['CARE'] },
      { type: 'EMPLOYED_BY', permissions: [], purposes: ['CARE'] },
      { type: 'EMPLOYED_BY', permissions: ['PRACTISE'] }, // no purposes at all
      { type: 'EMPLOYED_BY', permissions: ['PRACTISE'], purposes: [] },
      { type: 'EMPLOYED_BY', permissions: ['PRACTISE'], purposes: ['ADMIN'] },
      { type: 'EMPLOYED_BY', permissions: ['PRACTISE'], purposes: ['FINANCE', 'OPERATIONS'] },
      { type: 'WORKS_AT', permissions: ['VIEW_ORG', 'SCHEDULE'], purposes: ['CARE'] },
      { type: 'CONTRACTS_WITH', permissions: ['SCHEDULE'], purposes: ['CARE'] },
      { type: 'COORDINATES_WITH', permissions: ['COORDINATE_CASES'], purposes: ['CARE'] },
    ];
    for (const c of combos) {
      const restrictions = { familyScope: ['CLINICAL'], ...(c.purposes ? { purposes: c.purposes } : {}) };
      expect(familyScopeWriteError(c.type, c.permissions, restrictions)).toBe(CLINICAL);
    }
  });

  it('allows CLINICAL only when the type permits PRACTISE, the row carries PRACTISE and purposes includes CARE', () => {
    expect(familyScopeWriteError('EMPLOYED_BY', ['PRACTISE'], { familyScope: ['CLINICAL'], purposes: ['CARE'] })).toBeNull();
    expect(familyScopeWriteError('EMPLOYED_BY', ['PRACTISE', 'SCHEDULE'], { familyScope: ['PAY', 'CLINICAL'], purposes: ['ADMIN', 'CARE'] })).toBeNull();
    expect(familyScopeWriteError('WORKS_AT', ['PRACTISE'], { familyScope: ['CLINICAL'], purposes: ['CARE'] })).toBeNull();
    expect(familyScopeWriteError('CONTRACTS_WITH', ['PRACTISE'], { familyScope: ['CLINICAL'], purposes: ['CARE'] })).toBeNull();
  });

  it('does not let extra keys or a non-object restrictions value grant CLINICAL or break the shape check', () => {
    expect(familyScopeWriteError('DELEGATED_ACCESS', ['VIEW_ORG'], { purposes: ['CARE'], other: 'x' })).toBeNull();
    expect(familyScopeWriteError('DELEGATED_ACCESS', ['VIEW_ORG'], { familyScope: ['CLINICAL'], purposes: ['CARE'], other: true })).toBe(CLINICAL);
    for (const restrictions of [null, undefined, 'x', 1, [], ['CLINICAL']]) {
      expect(familyScopeWriteError('DELEGATED_ACCESS', ['VIEW_ORG'], restrictions)).toBeNull();
    }
  });

  it('surviving-mutant guard (IR-69): a non-array purposes value (legacy string CARE) never satisfies the CARE requirement, so CLINICAL is rejected and stripped', () => {
    // request rule: `purposes` must be an array containing CARE; String.prototype.includes must not accept 'CARE' as a purposes list
    expect(familyScopeWriteError('EMPLOYED_BY', ['PRACTISE'], { familyScope: ['CLINICAL'], purposes: 'CARE' })).toBe('RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED');
    expect(familyScopeWriteError('WORKS_AT', ['PRACTISE'], { familyScope: ['CLINICAL'], purposes: 'CARE' })).toBe('RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED');
    expect(familyScopeWriteError('CONTRACTS_WITH', ['PRACTISE'], { familyScope: ['PAY', 'CLINICAL'], purposes: 'XCAREX' })).toBe('RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED');
    // carryOver sanitizer: a legacy string purposes means CLINICAL is stripped, never kept through a substring match
    expect(stripDisallowedFamilyScope('EMPLOYED_BY', ['PRACTISE'], { familyScope: ['CLINICAL'], purposes: 'CARE' })).toEqual({ purposes: 'CARE' });
    expect(stripDisallowedFamilyScope('WORKS_AT', ['PRACTISE'], { familyScope: ['CLINICAL', 'PAY'], purposes: 'CARE' })).toEqual({ familyScope: ['PAY'], purposes: 'CARE' });
    // an array still works: CLINICAL is allowed with PRACTISE + ['CARE'] and stripped with ['ADMIN']
    expect(stripDisallowedFamilyScope('WORKS_AT', ['PRACTISE'], { familyScope: ['CLINICAL'], purposes: ['CARE'] })).toEqual({ familyScope: ['CLINICAL'], purposes: ['CARE'] });
    expect(stripDisallowedFamilyScope('WORKS_AT', ['PRACTISE'], { familyScope: ['CLINICAL'], purposes: ['ADMIN'] })).toEqual({ purposes: ['ADMIN'] });
  });
});

// ── carried-row sanitizer ────────────────────────────────────────────────────────────────────────────────────────────────

describe('Q-809 carryOver sanitizer (pure)', () => {
  it('keeps PAY/SCHEDULE, strips a disallowed CLINICAL and preserves the other restriction keys', () => {
    expect(stripDisallowedFamilyScope('DELEGATED_ACCESS', ['VIEW_ORG'], { familyScope: ['PAY', 'CLINICAL'], purposes: ['CARE'], note: 'x' }))
      .toEqual({ familyScope: ['PAY'], purposes: ['CARE'], note: 'x' });
    expect(stripDisallowedFamilyScope('MEMBER_OF', ['VIEW_ORG'], { familyScope: ['CLINICAL', 'SCHEDULE'] })).toEqual({ familyScope: ['SCHEDULE'] });
  });

  it('drops the familyScope key when nothing valid remains (or the legacy value was malformed)', () => {
    expect(stripDisallowedFamilyScope('DELEGATED_ACCESS', ['VIEW_ORG'], { familyScope: ['CLINICAL'], purposes: ['CARE'] })).toEqual({ purposes: ['CARE'] });
    for (const familyScope of ['CLINICAL', 7, null, ['DENTAL'], ['PAY', 2, 'DENTAL'], { a: 1 }]) {
      const kept = familyScope;
      const expected = Array.isArray(kept) && kept.includes('PAY') ? { familyScope: ['PAY'], purposes: ['CARE'] } : { purposes: ['CARE'] };
      expect(stripDisallowedFamilyScope('DELEGATED_ACCESS', ['VIEW_ORG'], { familyScope, purposes: ['CARE'] })).toEqual(expected);
    }
  });

  it('preserves an allowed CLINICAL combination and values without familyScope', () => {
    const ok = { familyScope: ['CLINICAL', 'PAY'], purposes: ['CARE'] };
    expect(stripDisallowedFamilyScope('WORKS_AT', ['PRACTISE'], ok)).toEqual(ok);
    expect(stripDisallowedFamilyScope('DELEGATED_ACCESS', ['VIEW_ORG'], { purposes: ['CARE'] })).toEqual({ purposes: ['CARE'] });
    for (const v of [null, undefined, 'x', 1, []]) expect(stripDisallowedFamilyScope('DELEGATED_ACCESS', ['VIEW_ORG'], v)).toBe(v);
  });
});

// ── writer path 1: RelationshipsService.request() ──────────────────────────────────────────────────────────────────────────

function requestFixture() {
  const created: Array<Record<string, unknown>> = [];
  const prisma = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
    identityRelationship: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { id: 'rel-1', version: 1, ...data };
      },
    },
  };
  const support = {
    controls: async (_db: unknown, _sub: string, ref: { kind: string; id: string }) => ref.id === 'acct-principal' || ref.id === 'org-1',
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

describe('Q-809 writer path — RelationshipsService.request()', () => {
  it('rejects CLINICAL on DELEGATED_ACCESS with the CARE purpose and writes no row', async () => {
    const { svc, created } = requestFixture();
    await expect(svc.request(PRINCIPAL, delegation())).rejects.toMatchObject({ status: 400, code: 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED' });
    expect(created).toEqual([]);
  });

  it('rejects CLINICAL on DELEGATED_ACCESS for each missing permission/purpose combination and never reaches create', async () => {
    const cases: Array<Partial<RelationshipRequest>> = [
      { restrictions: { familyScope: ['CLINICAL'], purposes: ['CARE'] }, permissions: ['VIEW_ORG'] },
      { restrictions: { familyScope: ['CLINICAL'], purposes: ['CARE'] }, permissions: ['SCHEDULE'] },
      { restrictions: { familyScope: ['CLINICAL'], purposes: ['ADMIN'] } },
      { restrictions: { familyScope: ['CLINICAL'], purposes: [] } },
      { restrictions: { familyScope: ['CLINICAL'] } },
      { restrictions: { familyScope: ['PAY', 'CLINICAL'], purposes: ['CARE'] } },
    ];
    for (const c of cases) {
      const { svc, created } = requestFixture();
      await expect(svc.request(PRINCIPAL, delegation(c))).rejects.toMatchObject({ status: 400, code: 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED' });
      expect(created).toEqual([]);
    }
  });

  it('rejects a malformed familyScope before any write', async () => {
    for (const familyScope of ['CLINICAL', 1, ['DENTAL'], ['PAY', null]] as unknown[]) {
      const { svc, created } = requestFixture();
      await expect(svc.request(PRINCIPAL, delegation({ restrictions: { familyScope, purposes: ['CARE'] } })))
        .rejects.toMatchObject({ status: 400, code: 'RELATIONSHIP_FAMILY_SCOPE_INVALID' });
      expect(created).toEqual([]);
    }
  });

  it('still stores PAY/SCHEDULE familyScope on a delegation (no regression)', async () => {
    const { svc, created } = requestFixture();
    const row = await svc.request(PRINCIPAL, delegation({ restrictions: { familyScope: ['PAY', 'SCHEDULE'], purposes: ['CARE'] } }));
    expect(row).toBeTruthy();
    expect(created).toHaveLength(1);
    expect(created[0].restrictions).toEqual({ familyScope: ['PAY', 'SCHEDULE'], purposes: ['CARE'] });
  });

  it('allows CLINICAL only on a row that carries PRACTISE with CARE, and rejects the same row without CARE', async () => {
    const employedBy = (restrictions: Record<string, unknown>): RelationshipRequest => ({
      type: 'EMPLOYED_BY',
      source: { kind: 'ACCOUNT', id: 'acct-emp' },
      target: { kind: 'ORGANIZATION', id: 'org-1' },
      permissions: ['PRACTISE'],
      restrictions,
    });
    const ok = requestFixture();
    await ok.svc.request(PRINCIPAL, employedBy({ familyScope: ['CLINICAL'], purposes: ['CARE'] }));
    expect(ok.created).toHaveLength(1);
    expect(ok.created[0].restrictions).toEqual({ familyScope: ['CLINICAL'], purposes: ['CARE'] });

    for (const restrictions of [{ familyScope: ['CLINICAL'] }, { familyScope: ['CLINICAL'], purposes: ['ADMIN'] }]) {
      const bad = requestFixture();
      await expect(bad.svc.request(PRINCIPAL, employedBy(restrictions))).rejects.toMatchObject({ status: 400, code: 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED' });
      expect(bad.created).toEqual([]);
    }
    // PRACTISE absent → rejected even with CARE (type allows PRACTISE, the row does not carry it).
    const noPermission = requestFixture();
    await expect(noPermission.svc.request(PRINCIPAL, { ...employedBy({ familyScope: ['CLINICAL'], purposes: ['CARE'] }), permissions: ['SCHEDULE'] }))
      .rejects.toMatchObject({ status: 400, code: 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED' });
    expect(noPermission.created).toEqual([]);
  });
});

// ── writer path 2: IdentityLifecycleService.carryOver() ────────────────────────────────────────────────────────────────────

function carryFixture(legacy: Array<Record<string, unknown>>) {
  const created: Array<Record<string, unknown>> = [];
  const tx = {
    identityRelationship: {
      findMany: async () => legacy,
      update: async ({ where }: { where: { id: string } }) => ({ id: where.id, status: 'TERMINATED', version: 2 }),
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `rel-new-${created.length + 1}`, version: 1, ...data };
        created.push(data);
        return row;
      },
    },
  };
  const prisma = { $transaction: async <T>(fn: (t: unknown) => Promise<T>) => fn(tx) };
  const providerAccess = { masterOrganization: () => ({ findUnique: async () => ({ id: 'org-old', status: 'MERGED', mergedIntoId: 'org-new' }) }) };
  const support = { record: async () => undefined, notify: async () => undefined };
  const flags = { isEnabled: async () => false };
  const svc = new IdentityLifecycleService(prisma as never, providerAccess as never, support as never, flags as never, {} as never);
  return { svc, created };
}

const legacyRow = (over: Record<string, unknown> = {}) => ({
  id: 'rel-legacy',
  type: 'MEMBER_OF',
  sourceKind: 'ACCOUNT',
  sourceId: 'acct-1',
  targetKind: 'ORGANIZATION',
  targetId: 'org-old',
  branchId: null,
  allBranches: true,
  market: 'EG',
  permissions: ['VIEW_ORG'],
  restrictions: { familyScope: ['PAY', 'CLINICAL'], purposes: ['CARE'] },
  agreementRef: null,
  evidenceRef: null,
  validFrom: new Date('2026-01-01T00:00:00Z'),
  validTo: null,
  status: 'ACTIVE',
  version: 1,
  ...over,
});

describe('Q-809 writer path — IdentityLifecycleService.carryOver()', () => {
  it('never persists a disallowed legacy CLINICAL scope into the carried row (strips it, keeps PAY and purposes)', async () => {
    const { svc, created } = carryFixture([legacyRow()]);
    await svc.carryOver({ sub: 'ops-1', roles: ['ops_admin'] } as never, 'org-old', 'merge');
    expect(created).toHaveLength(1);
    expect(created[0].type).toBe('MEMBER_OF');
    expect(created[0].restrictions).toEqual({ familyScope: ['PAY'], purposes: ['CARE'] });
    const familyScope = (created[0].restrictions as { familyScope?: string[] }).familyScope;
    expect(familyScope).not.toContain('CLINICAL');
  });

  it('drops familyScope entirely when only CLINICAL was carried, and keeps a PAY/SCHEDULE-only legacy row intact', async () => {
    const onlyClinical = carryFixture([legacyRow({ id: 'r1', restrictions: { familyScope: ['CLINICAL'], purposes: ['CARE'] } })]);
    await onlyClinical.svc.carryOver({ sub: 'ops-1', roles: ['ops_admin'] } as never, 'org-old', 'merge');
    expect(onlyClinical.created[0].restrictions).toEqual({ purposes: ['CARE'] });

    const payOnly = carryFixture([legacyRow({ id: 'r2', restrictions: { familyScope: ['PAY', 'SCHEDULE'], purposes: ['CARE'] } })]);
    await payOnly.svc.carryOver({ sub: 'ops-1', roles: ['ops_admin'] } as never, 'org-old', 'merge');
    expect(payOnly.created[0].restrictions).toEqual({ familyScope: ['PAY', 'SCHEDULE'], purposes: ['CARE'] });
  });
});

// ── invariant ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('Q-809 writer invariant', () => {
  // Every permission combination the DELEGATED_ACCESS type allows, with every PURPOSE combination and every familyScope list:
  // no combination can persist CLINICAL. This is the invariant the F2 consumer relies on (flag-off until Q-809 ack).
  it('no DELEGATED_ACCESS permission/purpose combination can persist CLINICAL', () => {
    const typePermissions: string[][] = [[], ['VIEW_ORG'], ['SCHEDULE'], ['VIEW_ORG', 'SCHEDULE']];
    const purposeSets: Array<string[] | undefined> = [undefined, [], ['ADMIN'], ['CARE'], ['FINANCE'], ['OPERATIONS'], ['ADMIN', 'CARE'], ['FINANCE', 'OPERATIONS'], ['ADMIN', 'CARE', 'FINANCE', 'OPERATIONS']];
    for (const permissions of typePermissions) {
      for (const purposes of purposeSets) {
        const restrictions = { familyScope: ['CLINICAL'], ...(purposes ? { purposes } : {}) };
        expect(familyScopeWriteError('DELEGATED_ACCESS', permissions, restrictions)).toBe('RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED');
      }
    }
  });
});

// silence an unused import check for the helper kept for error-shape parity in other specs
void badRequest;
