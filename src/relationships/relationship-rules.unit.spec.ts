import { decide, type GrantFact } from './authorization';
import { blockingReasons, canChangeCredential, type CredentialFact } from './credential-rules';
import { canMove, effectiveStatus, isLive, OPEN_STATUSES } from './relationship-rules';

const AT = new Date('2027-06-01T10:00:00Z');
const day = (n: number) => new Date(AT.getTime() + n * 86400_000);
const grant = (o: Partial<GrantFact> = {}): GrantFact => ({ id: 'r1', type: 'MEMBER_OF', sourceKind: 'ACCOUNT', sourceId: 'doc', targetKind: 'ORGANIZATION', targetId: 'orgA', branchId: null, allBranches: false, permissions: ['SCHEDULE'], status: 'ACTIVE', validFrom: day(-10), validTo: null, ...o });
const operates = (facility: string, o: Partial<GrantFact> = {}) => grant({ id: 'op', type: 'OPERATES', sourceKind: 'ORGANIZATION', sourceId: 'orgA', targetKind: 'FACILITY', targetId: facility, permissions: [], ...o });
const ask = (grants: GrantFact[], context: object, permission: 'SCHEDULE' | 'VIEW_FINANCE' = 'SCHEDULE', ops: GrantFact[] = []) =>
  decide({ subjects: [{ kind: 'ACCOUNT', id: 'doc' }], permission, context, grants, operates: ops }, AT);

describe('contextual authorization', () => {
  it('never carries a permission from one organisation to another', () => {
    const grants = [grant({ permissions: ['SCHEDULE', 'VIEW_FINANCE'] }), grant({ id: 'r2', targetId: 'orgB' })];
    expect(ask(grants, { organizationId: 'orgA' }, 'VIEW_FINANCE').allowed).toBe(true);
    expect(ask(grants, { organizationId: 'orgB' }, 'VIEW_FINANCE').reasons).toEqual(['PERMISSION_NOT_GRANTED']);
    expect(ask(grants, { organizationId: 'orgC' }).reasons).toEqual(['NO_RELATIONSHIP_IN_CONTEXT']);
    expect(ask(grants, {}).reasons).toEqual(['CONTEXT_REQUIRED']);
  });

  it('refuses suspended, revoked, expired and not-yet-started relationships', () => {
    for (const o of [{ status: 'SUSPENDED' }, { status: 'REVOKED' }, { status: 'PENDING_COUNTERPARTY' }, { validTo: day(-1) }, { validFrom: day(1) }]) {
      expect(ask([grant(o)], { organizationId: 'orgA' }).reasons).toEqual(['RELATIONSHIP_NOT_ACTIVE']);
    }
  });

  it('keeps branch A apart from branch B, and an organisation grant needs to say it covers branches', () => {
    expect(ask([grant({ branchId: 'A' })], { organizationId: 'orgA', branchId: 'A' }).allowed).toBe(true);
    expect(ask([grant({ branchId: 'A' })], { organizationId: 'orgA', branchId: 'B' }).allowed).toBe(false);
    expect(ask([grant({ branchId: 'A' })], { organizationId: 'orgA' }).allowed).toBe(false);
    expect(ask([grant()], { organizationId: 'orgA', branchId: 'A' }).allowed).toBe(false);
    expect(ask([grant({ allBranches: true })], { organizationId: 'orgA', branchId: 'A' }).allowed).toBe(true);
  });

  it('reaches a facility only while the organisation operates it', () => {
    const g = [grant({ allBranches: true })];
    const ctx = { organizationId: 'orgA', facilityId: 'f1' };
    expect(ask(g, ctx, 'SCHEDULE', [operates('f1')]).allowed).toBe(true);
    expect(ask(g, ctx, 'SCHEDULE', [operates('f2')]).reasons).toEqual(['FACILITY_NOT_OPERATED_BY_ORGANIZATION']);
    expect(ask(g, ctx, 'SCHEDULE', [operates('f1', { status: 'TERMINATED' })]).allowed).toBe(false);
  });

  it('ignores a permission the relationship type cannot carry and other people\'s relationships', () => {
    expect(ask([grant({ type: 'COORDINATES_WITH' })], { organizationId: 'orgA' }).allowed).toBe(false);
    expect(ask([grant({ sourceId: 'someone-else' })], { organizationId: 'orgA' }).allowed).toBe(false);
  });
});

describe('lifecycle', () => {
  it('has no way back from a terminal state', () => {
    for (const from of ['REVOKED', 'TERMINATED', 'REJECTED']) for (const to of [...OPEN_STATUSES]) expect(canMove(from, to)).toBe(false);
    for (const to of ['VERIFIED', 'SUSPENDED'] as const) { expect(canChangeCredential('REVOKED', to)).toBe(false); expect(canChangeCredential('REJECTED', to)).toBe(false); }
  });
  it('derives expiry from the dates', () => {
    expect(effectiveStatus({ status: 'ACTIVE', validFrom: day(-10), validTo: day(-1) }, AT)).toBe('EXPIRED');
    expect(effectiveStatus({ status: 'ACTIVE', validFrom: day(-10), validTo: day(5) }, AT)).toBe('EXPIRING');
    expect(isLive({ status: 'ACTIVE', validFrom: day(-10), validTo: AT }, AT)).toBe(false);
  });
});

describe('credential blocks', () => {
  const cred = (o: Partial<CredentialFact> = {}): CredentialFact => ({ type: 'PROFESSIONAL_LICENCE', market: 'EG', status: 'VERIFIED', effectiveFrom: day(-100), expiresAt: day(100), verifiedAt: day(-90), statusChangedAt: day(-90), ...o });
  it('blocks revoked, suspended and expired, and not a pending submission', () => {
    expect(blockingReasons([cred({ status: 'SUBMITTED', verifiedAt: null })], AT)).toEqual([]);
    expect(blockingReasons([cred()], AT)).toEqual([]);
    expect(blockingReasons([cred({ status: 'REVOKED', statusChangedAt: day(-1) })], AT)).toEqual(['PROFESSIONAL_LICENCE_REVOKED']);
    expect(blockingReasons([cred({ status: 'SUSPENDED' })], AT)).toEqual(['PROFESSIONAL_LICENCE_SUSPENDED']);
    expect(blockingReasons([cred({ expiresAt: day(-1) })], AT)).toEqual(['PROFESSIONAL_LICENCE_EXPIRED']);
    expect(blockingReasons([cred({ expiresAt: day(10) })], day(20))).toEqual(['PROFESSIONAL_LICENCE_EXPIRED']);
  });
  it('an older verified record cannot undo a later revocation; a newer verification can', () => {
    const revoked = cred({ status: 'REVOKED', statusChangedAt: day(-5) });
    expect(blockingReasons([revoked, cred({ verifiedAt: day(-90) })], AT)).toEqual(['PROFESSIONAL_LICENCE_REVOKED']);
    expect(blockingReasons([revoked, cred({ verifiedAt: day(-1) })], AT)).toEqual([]);
  });
});
