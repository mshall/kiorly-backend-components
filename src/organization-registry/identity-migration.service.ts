import { Injectable } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Prisma, type IdentityProposal } from '@kiorly/prisma-client';
import { PrismaService, type Tx } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { assertDomain, mayManage } from './identity-access';
import { IdentityGovernanceService, migrationApplyEnabled } from './identity-governance.service';
import { record, table } from './identity-store';
import type { EntityType } from './identity.types';
import { identifierKey, nameKey } from './normalize';

export interface SourceRecord { entityType: EntityType; product: string; sourceOrgRef?: string; localId: string; market?: string; name?: string; authority?: string; number?: string }
export const PLATFORM_SOURCES = ['MARKETPLACE_LISTINGS', 'LAB_FACILITIES', 'IMAGING_FACILITIES', 'MEDICAL_TRAVEL_AGENCIES'] as const;
const MAX = 5000;

/**
 * Discovery is read-only; a dry run writes only the run and its items. Applying (a separate maker-checker step, launch-locked) creates mappings for exact
 * identifier matches and nothing else: no canonical record is created or merged, and no product's data is touched.
 */
@Injectable()
export class IdentityMigrationService {
  constructor(private readonly prisma: PrismaService, private readonly governance: IdentityGovernanceService, private readonly zoneReads: ZoneReads) {}

  /** What this platform already holds. Other products send their own inventory to the dry run; nothing is pulled from them. */
  async discover(u: AuthUser, source: (typeof PLATFORM_SOURCES)[number]): Promise<SourceRecord[]> {
    if (source === 'MARKETPLACE_LISTINGS') {
      assertDomain(u, 'PRACTITIONER'); assertDomain(u, 'ORGANIZATION');
      const rows = await this.zoneReads.of('Provider').findMany({ orderBy: { id: 'asc' }, take: MAX, select: { tenantId: true, clinicId: true, clinicianId: true, market: true, nameEn: true, clinicNameEn: true } });
      const out = new Map<string, SourceRecord>();
      for (const r of rows) {
        out.set(`O|${r.clinicId}`, { entityType: 'ORGANIZATION', product: 'KIORLY_CLINIC', localId: r.clinicId, market: r.market, name: r.clinicNameEn ?? undefined });
        out.set(`P|${r.clinicId}|${r.clinicianId}`, { entityType: 'PRACTITIONER', product: 'KIORLY_CLINIC', sourceOrgRef: r.tenantId ?? r.clinicId, localId: r.clinicianId, market: r.market, name: r.nameEn ?? undefined });
      }
      return [...out.values()];
    }
    if (source === 'MEDICAL_TRAVEL_AGENCIES') {
      assertDomain(u, 'ORGANIZATION');
      const rows = await this.zoneReads.of('TravelAgency').findMany({ orderBy: { id: 'asc' }, take: MAX, select: { id: true, market: true, legalName: true, licenceAuthority: true, licenceNumber: true } });
      return rows.map((r) => ({ entityType: 'ORGANIZATION', product: 'MEDICAL_TRAVEL', localId: r.id, market: r.market, name: r.legalName, authority: r.licenceAuthority, number: r.licenceNumber }));
    }
    assertDomain(u, 'FACILITY');
    if (source === 'LAB_FACILITIES') {
      const rows = await this.zoneReads.of('LabFacilityRecord').findMany({ orderBy: { id: 'asc' }, take: MAX });
      return rows.map((r) => ({ entityType: 'FACILITY', product: 'KIORLY_LAB', localId: r.labId, market: 'EG', name: r.name ?? undefined, number: r.licenceNo ?? undefined }));
    }
    const rows = await this.zoneReads.of('ImagingFacilityRecord').findMany({ orderBy: { id: 'asc' }, take: MAX });
    return rows.map((r) => ({ entityType: 'FACILITY', product: 'KIORLY_RADIOLOGY', localId: r.facilityId, market: 'EG', name: r.name, authority: r.licenceIssuer ?? undefined, number: r.licenceNo ?? undefined }));
  }

  async dryRun(u: AuthUser, source: string, records: SourceRecord[]) {
    if (!records.length || records.length > MAX) throw badRequest('MIGRATION_BATCH_SIZE', `Send between 1 and ${MAX} records`);
    for (const t of new Set(records.map((r) => r.entityType))) assertDomain(u, t);
    const index = new Map<EntityType, Awaited<ReturnType<IdentityMigrationService['indexOf']>>>();
    for (const t of new Set(records.map((r) => r.entityType))) index.set(t, await this.indexOf(t));
    const items: Array<Omit<Prisma.IdentityMigrationItemCreateManyInput, "runId" | "candidateIds"> & { candidateIds: string[] }> = [];
    for (const r of records) {
      const idx = index.get(r.entityType)!;
      const market = r.market ?? 'EG';
      const sourceOrgRef = r.sourceOrgRef ?? '';
      const mapped = await this.prisma.identityMapping.findFirst({ where: { entityType: r.entityType, product: r.product, sourceOrgRef, localId: r.localId, status: { not: 'REVOKED' } } });
      const byId = r.number && r.authority ? [...(idx.ids.get(`${market}|${r.authority}|${identifierKey(r.number)}`) ?? [])] : [];
      const byName = r.name ? [...(idx.names.get(`${market}|${nameKey(r.name)}`) ?? [])] : [];
      const [decision, candidateIds] = mapped ? ['ALREADY_MAPPED', [mapped.canonicalId]]
        : byId.length === 1 ? ['MATCH_IDENTIFIER', byId]
          : byId.length > 1 || byName.length > 1 ? ['AMBIGUOUS', byId.length > 1 ? byId : byName]
            : byName.length === 1 ? ['REVIEW_NAME', byName]
              : !r.name && !r.number ? ['INSUFFICIENT', []] : ['NEW', []];
      items.push({ entityType: r.entityType, product: r.product, sourceOrgRef, localId: r.localId, facts: JSON.parse(JSON.stringify({ market, name: r.name, authority: r.authority, number: r.number })) as Prisma.InputJsonValue, decision: decision as string, candidateIds: candidateIds as string[] });
    }
    const summary: Record<string, number> = {};
    for (const i of items) summary[i.decision] = (summary[i.decision] ?? 0) + 1;
    return this.prisma.$transaction(async (tx) => {
      const run = await tx.identityMigrationRun.create({ data: { source, summary, createdBy: u.sub } });
      await tx.identityMigrationItem.createMany({ data: items.map((i) => ({ ...i, runId: run.id })) });
      await record(tx, u, 'migration_dry_run', 'MIGRATION', run.id, summary);
      return { id: run.id, source, status: run.status, summary };
    }, { timeout: 60_000 });
  }

  async report(u: AuthUser, runId: string, decision?: string) {
    const run = await this.run(u, runId);
    const items = await this.prisma.identityMigrationItem.findMany({ where: { runId, ...(decision ? { decision } : {}) }, orderBy: { id: 'asc' }, take: MAX });
    return { ...run, items };
  }

  /** Runs whose every record kind the caller stewards. */
  async list(u: AuthUser) {
    const runs = await this.prisma.identityMigrationRun.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
    const kinds = await this.prisma.identityMigrationItem.findMany({ where: { runId: { in: runs.map((r) => r.id) } }, distinct: ['runId', 'entityType'], select: { runId: true, entityType: true } });
    return runs.filter((r) => kinds.filter((k) => k.runId === r.id).every((k) => mayManage(u, k.entityType as EntityType)));
  }

  /**
   * The dry-run report: what would happen, what is ambiguous, and which records inside the batch describe the same identifier (possible duplicates in the
   * sources themselves). Local ids and canonical ids only; names stay in the items.
   */
  async dryRunReport(u: AuthUser, runId: string) {
    const run = await this.run(u, runId);
    const items = await this.prisma.identityMigrationItem.findMany({ where: { runId }, orderBy: { id: 'asc' }, take: MAX });
    const ref = (i: (typeof items)[number]) => ({ entityType: i.entityType, product: i.product, sourceOrgRef: i.sourceOrgRef, localId: i.localId });
    const byIdentifier = new Map<string, typeof items>();
    const byEntity: Record<string, Record<string, number>> = {};
    for (const i of items) {
      const f = i.facts as { market?: string; authority?: string; number?: string };
      const row = (byEntity[i.entityType] ??= {});
      row[i.decision] = (row[i.decision] ?? 0) + 1;
      if (!f.authority || !f.number) continue;
      const key = `${i.entityType}|${f.market}|${f.authority}|${identifierKey(f.number)}`;
      byIdentifier.set(key, [...(byIdentifier.get(key) ?? []), i]);
    }
    await record(this.prisma, u, 'migration_report_read', 'MIGRATION', runId);
    return {
      runId, source: run.source, status: run.status, createdAt: run.createdAt, total: items.length, byEntity,
      plan: { mapOnApply: items.filter((i) => i.decision === 'MATCH_IDENTIFIER').length, alreadyMapped: items.filter((i) => i.decision === 'ALREADY_MAPPED').length, needsReview: items.filter((i) => ['AMBIGUOUS', 'REVIEW_NAME', 'INSUFFICIENT'].includes(i.decision)).length, notInRegistry: items.filter((i) => i.decision === 'NEW').length },
      duplicatesInSources: [...byIdentifier.values()].filter((g) => g.length > 1).map((g) => g.map(ref)),
      ambiguous: items.filter((i) => i.decision === 'AMBIGUOUS').map((i) => ({ ...ref(i), candidateIds: i.candidateIds })),
    };
  }

  async propose(u: AuthUser, runId: string, kind: 'MIGRATION_APPLY' | 'MIGRATION_ROLLBACK', reason: string, evidenceRefs: string[]) {
    const run = await this.run(u, runId);
    const wanted = kind === 'MIGRATION_APPLY' ? 'DRY_RUN' : 'APPLIED';
    if (run.status !== wanted) throw conflict('MIGRATION_RUN_STATE', `This needs a run in state ${wanted}`);
    const first = await this.prisma.identityMigrationItem.findFirst({ where: { runId } });
    return this.governance.create(u, kind, first!.entityType, { runId, entityTypes: run.entityTypes }, reason, evidenceRefs);
  }

  async approve(u: AuthUser, proposalId: string, contentHash: string) {
    const p = await this.governance.proposal(u, proposalId);
    const { entityTypes } = p.payload as { entityTypes?: EntityType[] };
    for (const t of entityTypes ?? []) assertDomain(u, t);
    if (p.kind !== 'MIGRATION_APPLY' && p.kind !== 'MIGRATION_ROLLBACK') throw badRequest('NOT_A_MIGRATION_PROPOSAL', 'Approve this on the proposals route');
    return this.governance.approve(u, proposalId, contentHash, (tx, row) => (row.kind === 'MIGRATION_APPLY' ? this.apply(tx, row) : this.rollback(tx, row)));
  }

  private async apply(tx: Tx, p: IdentityProposal) {
    if (!migrationApplyEnabled()) throw forbidden('FEATURE_DISABLED', 'Identity migration writes are not enabled on this deployment');
    const { runId } = p.payload as { runId: string };
    const claimed = await tx.identityMigrationRun.updateMany({ where: { id: runId, status: 'DRY_RUN' }, data: { status: 'APPLIED' } });
    if (!claimed.count) throw conflict('PROPOSAL_STALE', 'The run is no longer a dry run');
    const items = await tx.identityMigrationItem.findMany({ where: { runId, decision: 'MATCH_IDENTIFIER' } });
    let created = 0;
    const skipped: string[] = [];
    for (const i of items) {
      const target = await table(tx, i.entityType as EntityType).findUnique({ where: { id: i.candidateIds[0]! } });
      if (!target || target.status === 'MERGED' || target.status === 'CLOSED') { skipped.push(i.localId); continue; }
      const r = await tx.identityMapping.createMany({ data: [{ entityType: i.entityType, canonicalId: target.id, originalCanonicalId: target.id, product: i.product, sourceOrgRef: i.sourceOrgRef, localId: i.localId, migrationRunId: runId, createdBy: p.proposedBy }], skipDuplicates: true });
      if (r.count) created++; else skipped.push(i.localId);
    }
    await record(tx, { sub: p.proposedBy, roles: [] }, 'migration_applied', 'MIGRATION', runId, { created, skipped: skipped.length }, 'IdentityMappingChanged');
    return { runId, created, skipped };
  }

  private async rollback(tx: Tx, p: IdentityProposal) {
    const { runId } = p.payload as { runId: string };
    const claimed = await tx.identityMigrationRun.updateMany({ where: { id: runId, status: 'APPLIED' }, data: { status: 'ROLLED_BACK' } });
    if (!claimed.count) throw conflict('PROPOSAL_STALE', 'The run is not applied');
    const r = await tx.identityMapping.updateMany({ where: { migrationRunId: runId, status: { not: 'REVOKED' } }, data: { status: 'REVOKED', reason: `rollback of ${runId}` } });
    await record(tx, { sub: p.proposedBy, roles: [] }, 'migration_rolled_back', 'MIGRATION', runId, { revoked: r.count }, 'IdentityMappingChanged');
    return { runId, revoked: r.count };
  }

  private async run(u: AuthUser, id: string) {
    const run = await this.prisma.identityMigrationRun.findUnique({ where: { id } });
    if (!run) throw notFound('MIGRATION_RUN_NOT_FOUND', 'Migration run not found');
    const entityTypes = (await this.prisma.identityMigrationItem.findMany({ where: { runId: id }, distinct: ['entityType'], select: { entityType: true } })).map((r) => r.entityType as EntityType);
    for (const t of entityTypes) assertDomain(u, t);
    return { ...run, entityTypes };
  }

  /** Exact-identifier and exact-name lookup tables over the live canonical records. */
  private async indexOf(t: EntityType) {
    const ids = new Map<string, Set<string>>();
    const names = new Map<string, Set<string>>();
    const add = (m: Map<string, Set<string>>, k: string, id: string) => m.set(k, (m.get(k) ?? new Set()).add(id));
    const rows = await table(this.prisma, t).findMany({ where: { status: { not: 'CLOSED' } } });
    // A merged record's identifiers and names still find the survivor.
    const merged = new Map(rows.map((r) => [r.id, r.mergedIntoId]));
    const survivor = (id: string) => { let x = id; for (let hop = 0; merged.get(x) && hop < 10; hop++) x = merged.get(x)!; return x; };
    for (const r of rows) {
      const own = t === 'ORGANIZATION' ? [r.registrationAuthority, r.registrationNumber] : t === 'PRACTITIONER' || t === 'FACILITY' ? [r.licenceAuthority, r.licenceNumber] : null;
      if (own) add(ids, `${r.market}|${String(own[0])}|${identifierKey(String(own[1]))}`, survivor(r.id));
      for (const n of t === 'ORGANIZATION' ? [r.legalName, r.legalNameAr] : [r.nameEn, r.nameAr]) add(names, `${r.market}|${nameKey(String(n))}`, survivor(r.id));
    }
    for (const g of await this.zoneReads.of('IdentityRegistration').findMany({ where: { entityType: t, status: 'ACTIVE' } })) if (merged.has(g.entityId)) add(ids, `${g.market}|${g.authority}|${g.valueNorm}`, survivor(g.entityId));
    return { ids, names };
  }
}
