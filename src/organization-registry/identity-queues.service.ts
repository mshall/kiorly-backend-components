import { Inject, Injectable, Optional } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { PATIENT_CONFLICT_COUNT, type PatientConflictCountPort } from '../common/ports/patient-conflict-count.port';
import { PrismaService } from '../prisma/prisma.service';
import { mayManage } from './identity-access';
import { migrationApplyEnabled, mergeEnabled } from './identity-governance.service';
import { record, table } from './identity-store';
import { ENTITY_TYPES, type EntityType } from './identity.types';

const TAKE = 100;
const OWNERSHIP = ['OWNS', 'OPERATES', 'REPRESENTS'];
const MEMBERSHIP = ['MEMBER_OF', 'EMPLOYED_BY', 'WORKS_AT'];

/**
 * One read-only view of everything waiting on a steward. It returns ids and states, never names or documents, and each list only for the domains of the caller.
 * Decisions stay with the module that owns the item: relationships, credentials and account claims on their routes, patient identity with EMPI.
 */
@Injectable()
export class IdentityQueuesService {
  constructor(private readonly prisma: PrismaService, @Optional() @Inject(PATIENT_CONFLICT_COUNT) private readonly patientConflictCount?: PatientConflictCountPort) {}

  async queues(u: AuthUser) {
    const domains = ENTITY_TYPES.filter((t) => mayManage(u, t));
    const records = await Promise.all(domains.map(async (t) => {
      const [duplicates, pendingProposals, unverified, suspended, suspendedMappings, disputes] = await Promise.all([
        this.prisma.identityDuplicateCandidate.count({ where: { entityType: t, status: 'OPEN' } }),
        this.prisma.identityProposal.findMany({ where: { entityType: t, status: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: TAKE, select: { id: true, kind: true, proposedBy: true, createdAt: true } }),
        table(this.prisma, t).findMany({ where: { status: 'DRAFT' }, select: { id: true }, orderBy: { id: 'asc' }, take: TAKE }),
        table(this.prisma, t).findMany({ where: { status: 'SUSPENDED' }, select: { id: true }, orderBy: { id: 'asc' }, take: TAKE }),
        this.prisma.identityMapping.findMany({ where: { entityType: t, status: 'SUSPENDED' }, select: { id: true, canonicalId: true, product: true }, orderBy: { id: 'asc' }, take: TAKE }),
        this.prisma.identityDispute.findMany({ where: { entityType: t, status: 'OPEN' }, select: { id: true, entityId: true }, orderBy: { createdAt: 'asc' }, take: TAKE }),
      ]);
      return { entityType: t, duplicates, pendingProposals, unverified: unverified.map((r) => r.id), suspended: suspended.map((r) => r.id), suspendedMappings, disputes };
    }));
    const [credentials, accountClaims, relationships, migrationExceptions, patientConflicts] = await Promise.all([
      this.credentials(domains), this.claims(domains), this.relationships(domains), this.migrationExceptions(domains), this.patientConflicts(u),
    ]);
    await record(this.prisma, u, 'queues_read', 'GOVERNANCE', '');
    return { domains: records, ...credentials, accountClaims, ...relationships, migrationExceptions, patientConflicts, locks: { merge: !mergeEnabled(), migrationApply: !migrationApplyEnabled() } };
  }

  private async credentials(domains: EntityType[]) {
    const where = { subjectKind: { in: domains as string[] } };
    const select = { id: true, subjectKind: true, subjectId: true, type: true, status: true } as const;
    const [credentialVerification, revokedCredentials] = await Promise.all([
      this.prisma.identityCredential.findMany({ where: { ...where, status: 'SUBMITTED' }, select, orderBy: { createdAt: 'asc' }, take: TAKE }),
      this.prisma.identityCredential.findMany({ where: { ...where, status: { in: ['REVOKED', 'SUSPENDED'] } }, select, orderBy: { statusChangedAt: 'desc' }, take: TAKE }),
    ]);
    return { credentialVerification, revokedCredentials };
  }

  private claims(domains: EntityType[]) {
    if (!domains.includes('PRACTITIONER')) return Promise.resolve([]);
    return this.prisma.identityAccountClaim.findMany({ where: { status: 'PENDING_REVIEW' }, select: { id: true, practitionerId: true, status: true }, orderBy: { createdAt: 'asc' }, take: TAKE });
  }

  /** There is no separate dispute state: a disputed relationship is suspended, and ownership claims wait under verification. */
  private async relationships(domains: EntityType[]) {
    const rows = domains.includes('ORGANIZATION')
      ? await this.prisma.identityRelationship.findMany({ where: { status: { in: ['SUSPENDED', 'UNDER_VERIFICATION'] } }, select: { id: true, type: true, status: true, targetKind: true, targetId: true }, orderBy: { createdAt: 'asc' }, take: 300 })
      : [];
    return {
      ownershipDisputes: rows.filter((r) => OWNERSHIP.includes(r.type)),
      membershipDisputes: rows.filter((r) => MEMBERSHIP.includes(r.type)),
      relationshipDisputes: rows.filter((r) => !OWNERSHIP.includes(r.type) && !MEMBERSHIP.includes(r.type)),
    };
  }

  private async migrationExceptions(domains: EntityType[]) {
    const runs = await this.prisma.identityMigrationRun.findMany({ where: { status: 'DRY_RUN' }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, source: true } });
    const counts = await this.prisma.identityMigrationItem.groupBy({
      by: ['runId'], _count: { _all: true },
      where: { runId: { in: runs.map((r) => r.id) }, entityType: { in: domains }, decision: { in: ['AMBIGUOUS', 'REVIEW_NAME', 'INSUFFICIENT'] } },
    });
    return runs.flatMap((r) => { const n = counts.find((c) => c.runId === r.id)?._count._all; return n ? [{ runId: r.id, source: r.source, count: n }] : []; });
  }

  /** A count only, and only for the super admin: the patient queue itself belongs to EMPI and its operators. `null` when EMPI is not mounted in this service. */
  private async patientConflicts(u: AuthUser): Promise<number | null> {
    if (!u.roles.includes('super_admin') || !this.patientConflictCount) return null;
    return this.patientConflictCount.openProposalCount();
  }
}
