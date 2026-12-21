import { describe, expect, it } from '@jest/globals';
import type { AuthUser } from '../common/auth';
import {
  facilityLicenceBucket, facilityLicenceHealth, participationState, partnerLookups, subscriptionSection, verificationOf, type MappingRef,
} from './organization-overview';
import { OrganizationOverviewService } from './organization-overview.service';

const mapping = (over: Partial<MappingRef>): MappingRef => ({ id: 'm1', entityType: 'ORGANIZATION', canonicalId: 'org_1', product: 'KIORLY_CLINIC', localId: 'clinic_9', sourceOrgRef: '', status: 'ACTIVE', ...over });

describe('organization overview: pure rules', () => {
  it('links marketplace participation only through ACTIVE mappings of a partner product', () => {
    const l = partnerLookups([
      mapping({ id: 'a' }),
      mapping({ id: 'b', status: 'SUSPENDED' }),
      mapping({ id: 'c', product: 'KIORLY' }),
      mapping({ id: 'd', product: 'KIORLY_LAB', entityType: 'FACILITY', localId: 'lab_3' }),
    ]);
    expect(l).toEqual([
      { mappingId: 'a', product: 'KIORLY_CLINIC', kind: 'CLINIC', orgRef: 'clinic_9' },
      { mappingId: 'd', product: 'KIORLY_LAB', kind: 'LAB', orgRef: 'lab_3' },
    ]);
  });
  it('maps partner connection status to a participation state', () => {
    expect(participationState(null)).toBe('NOT_CONNECTED');
    expect(participationState('LIVE')).toBe('LIVE');
    expect(participationState('AWAITING_APPROVAL')).toBe('IN_ONBOARDING');
    expect(participationState('PAUSED')).toBe('PAUSED');
    expect(participationState('REJECTED')).toBe('REJECTED');
  });
  it('maker-checker evidence of the record', () => {
    expect(verificationOf({ status: 'VERIFIED', createdBy: 'a', verifiedBy: 'b' })).toEqual({ status: 'VERIFIED', verified: true, makerChecker: true });
    expect(verificationOf({ status: 'DRAFT', createdBy: 'a', verifiedBy: null })).toEqual({ status: 'DRAFT', verified: false, makerChecker: null });
  });
  it('subscriptions are owned by the products: the section lists tenants to look up, never a made-up plan', () => {
    const s = subscriptionSection([mapping({}), mapping({ id: 'x', product: 'KIORLY', localId: 'p1' }), mapping({ id: 'y', status: 'SUSPENDED', product: 'KIORLY_LAB' })]);
    expect(s).toEqual({ state: 'needs_domain_api', owner: 'product', tenants: [{ product: 'KIORLY_CLINIC', localId: 'clinic_9' }] });
  });
  it('facility licence health buckets existing licenceValidTo without inventing dates', () => {
    const now = new Date('2026-12-14T00:00:00.000Z');
    expect(facilityLicenceBucket(null, now)).toBe('missing');
    expect(facilityLicenceBucket(new Date('2026-12-01T00:00:00.000Z'), now)).toBe('expired');
    expect(facilityLicenceBucket(new Date('2026-12-20T00:00:00.000Z'), now)).toBe('expiring_30d');
    expect(facilityLicenceBucket(new Date('2027-06-01T00:00:00.000Z'), now)).toBe('valid');
    const h = facilityLicenceHealth(
      [
        { id: 'a', status: 'VERIFIED', licenceValidTo: null },
        { id: 'b', status: 'VERIFIED', licenceValidTo: new Date('2026-11-01T00:00:00.000Z') },
        { id: 'c', status: 'DRAFT', licenceValidTo: new Date('2027-01-01T00:00:00.000Z') },
      ],
      now,
    );
    expect(h.total).toBe(3);
    expect(h.licence.missing).toBe(1);
    expect(h.licence.expired).toBe(1);
    expect(h.licence.expiring_30d).toBe(1);
    expect(h.attention).toBe(3);
  });
});

function fakePrisma() {
  const calls: Array<{ model: string; op: string; args: unknown }> = [];
  const org = { id: 'org_1', market: 'EG', status: 'VERIFIED', legalName: 'Acme Clinics', legalNameAr: 'أكمي', tradingNames: [], classifications: ['CLINIC_ORGANIZATION'], registrationAuthority: 'GAFI', registrationNumber: 'CR-1', mergedIntoId: null, createdBy: 'maker', verifiedBy: 'checker', updatedAt: new Date() };
  const m = (model: string, rows: unknown[] | ((a: unknown) => unknown)) => {
    const run = (op: string) => async (args: unknown) => {
      calls.push({ model, op, args });
      const r = typeof rows === 'function' ? rows(args) : rows;
      if (op === 'count') return Array.isArray(r) ? r.length : 0;
      if (op === 'findUnique' || op === 'findFirst') return Array.isArray(r) ? (r[0] ?? null) : r;
      return r;
    };
    return { findMany: run('findMany'), findUnique: run('findUnique'), findFirst: run('findFirst'), count: run('count') };
  };
  const prisma = {
    masterOrganization: m('masterOrganization', (a) => ((a as { where: { id: string } }).where.id === 'org_1' ? org : null)),
    identityRegistration: m('identityRegistration', []),
    registryBranch: m('registryBranch', [{ id: 'br_1', nameEn: 'Main', nameAr: 'الرئيسي', status: 'VERIFIED', market: 'EG', facilityId: 'fac_1' }]),
    registryFacility: m('registryFacility', [{ id: 'fac_1', nameEn: 'Acme Lab', nameAr: 'معمل', kind: 'LAB', status: 'DRAFT', licenceValidTo: null }]),
    identityOrgUnit: m('identityOrgUnit', []),
    identityRelationship: m('identityRelationship', []),
    identityDispute: m('identityDispute', []),
    identityDuplicateCandidate: m('identityDuplicateCandidate', []),
    identityCredential: m('identityCredential', [{ id: 'cr_1', subjectKind: 'FACILITY', subjectId: 'fac_1', type: 'LICENCE', status: 'SUBMITTED', expiresAt: null }]),
    identityMapping: m('identityMapping', [
      { id: 'mp_1', entityType: 'ORGANIZATION', canonicalId: 'org_1', product: 'KIORLY_CLINIC', localId: 'clinic_9', sourceOrgRef: '', status: 'ACTIVE' },
      { id: 'mp_2', entityType: 'FACILITY', canonicalId: 'fac_1', product: 'KIORLY_LAB', localId: 'lab_3', sourceOrgRef: '', status: 'SUSPENDED' },
    ]),
    partnerConnection: m('partnerConnection', [{ id: 'pc_1', kind: 'CLINIC', orgRef: 'clinic_9', status: 'LIVE', market: 'EG', approvedAt: null, liveAt: null }]),
    provider: m('provider', [{ status: 'LIVE' }, { status: 'LIVE' }, { status: 'PAUSED' }]),
    auditLog: { create: async (a: unknown) => { calls.push({ model: 'auditLog', op: 'create', args: a }); return a; } },
    outboxEvent: { create: async () => ({}) },
  };
  return { prisma, calls };
}
const registry = { canonicalId: async (_t: string, id: string) => id };
const user = (roles: string[]): AuthUser => ({ sub: 'steward_1', roles });

describe('organization overview service (FIXTURE_TESTED)', () => {
  it('only an organization steward (or super admin) may open it', async () => {
    const p = fakePrisma();
    const svc = new OrganizationOverviewService(p.prisma as never, registry as never);
    await expect(svc.overview(user(['identity_provider_steward']), 'org_1')).rejects.toMatchObject({ code: 'IDENTITY_DOMAIN_DENIED' });
    await expect(svc.overview(user(['ops_admin']), 'org_1')).rejects.toMatchObject({ code: 'IDENTITY_DOMAIN_DENIED' });
    expect(p.calls).toHaveLength(0);
  });

  it('an unknown id answers 404', async () => {
    const svc = new OrganizationOverviewService(fakePrisma().prisma as never, registry as never);
    await expect(svc.overview(user(['identity_org_steward']), 'nope')).rejects.toMatchObject({ code: 'IDENTITY_NOT_FOUND' });
  });

  it('joins identity, structure, verification, mappings and participation by exact ids, and audits the read', async () => {
    const p = fakePrisma();
    const out = await new OrganizationOverviewService(p.prisma as never, registry as never).overview(user(['identity_org_steward']), 'org_1');
    expect(out.identity).toEqual(expect.objectContaining({ id: 'org_1', status: 'VERIFIED', survivorId: null }));
    expect(out.structure.facilities.map((f) => f.id)).toEqual(['fac_1']);
    expect(out.verification.record).toEqual({ status: 'VERIFIED', verified: true, makerChecker: true });
    expect(out.verification.credentialsByStatus).toEqual({ SUBMITTED: 1 });
    expect(out.participation).toEqual([expect.objectContaining({ product: 'KIORLY_CLINIC', state: 'LIVE', partnerConnectionId: 'pc_1', listingsByStatus: { LIVE: 2, PAUSED: 1 } })]);
    expect(out.subscription.state).toBe('needs_domain_api');

    const pc = p.calls.filter((c) => c.model === 'partnerConnection');
    expect(pc).toHaveLength(1);
    expect(pc[0]!.args).toEqual(expect.objectContaining({ where: { kind_orgRef: { kind: 'CLINIC', orgRef: 'clinic_9' } } }));
    expect(JSON.stringify((pc[0]!.args as { select: unknown }).select)).not.toMatch(/secret|contactEmail|statusTokenHash|intakeKeyHash/i);
    expect(JSON.stringify(p.calls.map((c) => c.args))).not.toMatch(/phone/i);
    expect(p.calls.find((c) => c.model === 'auditLog')!.args).toEqual({ data: expect.objectContaining({ action: 'identity.organization_overview_read', resource: 'ORGANIZATION', resourceId: 'org_1' }) });
  });
});
