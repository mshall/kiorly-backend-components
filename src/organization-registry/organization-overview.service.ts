import { Injectable } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { assertDomain } from './identity-access';
import { load, record } from './identity-store';
import {
  countBy, facilityLicenceHealth, participationState, partnerLookups, subscriptionSection, verificationOf, type MappingRef, type PartnerRef,
} from './organization-overview';
import { OrganizationRegistryService } from './organization-registry.service';

const TAKE = 200;

/**
 * One read-only page per organization for the Control Center: identity, structure, verification, product mappings, marketplace participation and where
 * subscriptions live. Opened by canonical id only (no name search or listing, like the rest of the registry). Every read is audited.
 */
@Injectable()
export class OrganizationOverviewService {
  constructor(private readonly prisma: PrismaService, private readonly registry: OrganizationRegistryService) {}

  async overview(u: AuthUser, id: string) {
    assertDomain(u, 'ORGANIZATION');
    const p = this.prisma;
    const org = await load(p, 'ORGANIZATION', id);
    const survivorId = org.mergedIntoId ? await this.registry.canonicalId('ORGANIZATION', id) : null;

    const [registrations, branches, facilities, units, control, disputes, duplicates] = await Promise.all([
      p.identityRegistration.findMany({ where: { entityType: 'ORGANIZATION', entityId: id }, select: { id: true, market: true, authority: true, scheme: true, status: true, validTo: true }, take: TAKE }),
      p.registryBranch.findMany({ where: { organizationId: id }, select: { id: true, nameEn: true, nameAr: true, status: true, market: true, facilityId: true }, orderBy: { createdAt: 'asc' }, take: TAKE }),
      p.registryFacility.findMany({ where: { organizationId: id }, select: { id: true, nameEn: true, nameAr: true, kind: true, status: true, licenceValidTo: true }, orderBy: { createdAt: 'asc' }, take: TAKE }),
      p.identityOrgUnit.count({ where: { organizationId: id, active: true } }),
      p.identityRelationship.findMany({ where: { targetKind: 'ORGANIZATION', targetId: id, type: { in: ['OWNS', 'OPERATES', 'REPRESENTS'] } }, select: { id: true, type: true, sourceKind: true, sourceId: true, status: true }, take: TAKE }),
      p.identityDispute.count({ where: { entityType: 'ORGANIZATION', entityId: id, status: 'OPEN' } }),
      p.identityDuplicateCandidate.count({ where: { entityType: 'ORGANIZATION', status: 'OPEN', OR: [{ aId: id }, { bId: id }] } }),
    ]);
    const facilityIds = facilities.map((f) => f.id);
    const branchIds = branches.map((b) => b.id);

    const [credentials, mappings] = await Promise.all([
      p.identityCredential.findMany({
        where: { OR: [{ subjectKind: 'ORGANIZATION', subjectId: id }, ...(facilityIds.length ? [{ subjectKind: 'FACILITY', subjectId: { in: facilityIds } }] : [])] },
        select: { id: true, subjectKind: true, subjectId: true, type: true, status: true, expiresAt: true }, take: TAKE,
      }),
      p.identityMapping.findMany({
        where: {
          status: { in: ['ACTIVE', 'SUSPENDED'] },
          OR: [
            { entityType: 'ORGANIZATION', canonicalId: id },
            ...(facilityIds.length ? [{ entityType: 'FACILITY', canonicalId: { in: facilityIds } }] : []),
            ...(branchIds.length ? [{ entityType: 'BRANCH', canonicalId: { in: branchIds } }] : []),
          ],
        },
        select: { id: true, entityType: true, canonicalId: true, product: true, localId: true, sourceOrgRef: true, status: true }, take: TAKE,
      }) as Promise<MappingRef[]>,
    ]);

    const participation = await Promise.all(partnerLookups(mappings).map(async (l) => {
      const pc = await p.partnerConnection.findUnique({
        where: { kind_orgRef: { kind: l.kind, orgRef: l.orgRef } },
        select: { id: true, kind: true, orgRef: true, status: true, market: true, approvedAt: true, liveAt: true },
      }) as PartnerRef | null;
      const listings = l.product === 'KIORLY_CLINIC'
        ? countBy(await p.provider.findMany({ where: { clinicId: l.orgRef }, select: { status: true }, take: 500 }), (r) => r.status)
        : null;
      return {
        mappingId: l.mappingId, product: l.product, kind: l.kind, localId: l.orgRef,
        state: participationState(pc?.status), partnerConnectionId: pc?.id ?? null, partnerStatus: pc?.status ?? null,
        approvedAt: pc?.approvedAt ?? null, liveAt: pc?.liveAt ?? null, listingsByStatus: listings,
      };
    }));

    await record(p, u, 'organization_overview_read', 'ORGANIZATION', id);
    return {
      generatedAt: new Date().toISOString(),
      identity: {
        id: org.id, market: org.market, status: org.status, legalName: org.legalName, legalNameAr: org.legalNameAr, tradingNames: org.tradingNames,
        classifications: org.classifications, registrationAuthority: org.registrationAuthority, registrationNumber: org.registrationNumber,
        mergedIntoId: org.mergedIntoId, survivorId, registrations,
      },
      structure: {
        branches,
        facilities,
        activeUnits: units,
        // WS5: facility licence health over existing RegistryFacility rows (no new SoR).
        facilityHealth: facilityLicenceHealth(facilities),
      },
      verification: {
        record: verificationOf(org as { status: string; createdBy: string; verifiedBy?: string | null }),
        facilitiesByStatus: countBy(facilities, (f) => f.status),
        credentialsByStatus: countBy(credentials, (c) => c.status),
        credentials,
        openDisputes: disputes,
        openDuplicateCandidates: duplicates,
        control,
      },
      mappings,
      participation,
      subscription: subscriptionSection(mappings),
    };
  }
}
