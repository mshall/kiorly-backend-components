import { Inject, Injectable, Optional } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { cfg } from '../common/config';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { PROVIDER_REGISTRY, type ProviderRegistryPort } from '../common/ports/provider-registry.port';
import { assertDomain } from './identity-access';
import { load, record, table, type Db } from './identity-store';
import type { EntityType } from './identity.types';
import { identifierKey } from './normalize';
import { PROVIDER_OWNED_ACCESS, type ProviderOwnedAccess } from '../common/ports/owner-reads.port';
import { OWNER_ACCESS_FLOW, runOwnerAccessTx, type OwnerAccessFlow } from '../service-ports/service-ports-public';

async function unique<T>(code: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if ((e as { code?: string }).code === 'P2002') throw conflict(code, 'A matching record already exists; review it instead of creating another');
    throw e;
  }
}

/** The canonical indexes. Relationships, memberships, credentials and privileges are not decided here: an index entry grants nothing. */
@Injectable()
export class OrganizationRegistryService {
  constructor(private readonly prisma: PrismaService, @Inject(PROVIDER_OWNED_ACCESS) private readonly providerAccess: ProviderOwnedAccess, @Inject(PROVIDER_REGISTRY) private readonly providers: ProviderRegistryPort, @Optional() @Inject(OWNER_ACCESS_FLOW) private readonly ownerFlow?: OwnerAccessFlow) {}

  async createOrganization(u: AuthUser, input: { market: string; classifications: string[]; legalName: string; legalNameAr: string; tradingNames?: string[]; registrationAuthority: string; registrationNumber: string }) {
    assertDomain(u, 'ORGANIZATION');
    return unique('ORGANIZATION_ALREADY_REGISTERED', () => runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
      const row = await this.providerAccess.masterOrganization(tx).create({ data: { ...input, createdBy: u.sub } });
      await record(tx, u, 'organization_created', 'ORGANIZATION', row.id, {}, 'IdentityCreated');
      return row;
    }));
  }

  async createBranch(u: AuthUser, input: { organizationId: string; facilityId?: string; market: string; nameEn: string; nameAr: string; timezone?: string; address?: string }) {
    assertDomain(u, 'BRANCH');
    return runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
      await this.live(tx, 'ORGANIZATION', input.organizationId);
      if (input.facilityId) await this.live(tx, 'FACILITY', input.facilityId);
      const row = await this.providerAccess.registryBranch(tx).create({ data: { ...input, createdBy: u.sub } });
      await record(tx, u, 'branch_created', 'BRANCH', row.id, { organizationId: input.organizationId }, 'IdentityCreated');
      return row;
    });
  }

  async createWorkforce(u: AuthUser, input: { market: string; nameEn: string; nameAr: string; category: string; accountSub?: string }) {
    assertDomain(u, 'WORKFORCE');
    return unique('WORKFORCE_ALREADY_REGISTERED', () => this.prisma.$transaction(async (tx) => {
      const row = await tx.workforceIdentity.create({ data: { ...input, createdBy: u.sub } });
      await record(tx, u, 'workforce_created', 'WORKFORCE', row.id, {}, 'IdentityCreated');
      return row;
    }));
  }

  async createUnit(u: AuthUser, organizationId: string, input: { kind: 'DEPARTMENT' | 'COST_CENTER'; code: string; nameEn: string; nameAr: string; parentId?: string; branchId?: string }) {
    assertDomain(u, 'ORGANIZATION');
    return unique('UNIT_CODE_IN_USE', () => runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
      await this.live(tx, 'ORGANIZATION', organizationId);
      // A parent or branch of another organization would leak structure across legal entities.
      if (input.parentId && !(await tx.identityOrgUnit.findFirst({ where: { id: input.parentId, organizationId, kind: input.kind, active: true } }))) throw badRequest('UNIT_PARENT_INVALID', 'The parent must be an active unit of the same kind in this organization');
      if (input.branchId && !(await this.providerAccess.registryBranch(tx).findFirst({ where: { id: input.branchId, organizationId } }))) throw badRequest('UNIT_BRANCH_INVALID', 'The branch belongs to another organization');
      const row = await tx.identityOrgUnit.create({ data: { ...input, organizationId, createdBy: u.sub } });
      await record(tx, u, 'unit_created', 'ORGANIZATION', organizationId, { unitId: row.id, kind: row.kind }, 'IdentityCorrected');
      return row;
    }));
  }

  async deactivateUnit(u: AuthUser, unitId: string, reason: string) {
    assertDomain(u, 'ORGANIZATION');
    return this.prisma.$transaction(async (tx) => {
      const unit = await tx.identityOrgUnit.findUnique({ where: { id: unitId } });
      if (!unit) throw notFound('UNIT_NOT_FOUND', 'Unit not found');
      if (await tx.identityOrgUnit.count({ where: { parentId: unitId, active: true } })) throw conflict('UNIT_HAS_CHILDREN', 'Deactivate the units under it first');
      const row = await tx.identityOrgUnit.update({ where: { id: unitId }, data: { active: false } });
      await record(tx, u, 'unit_deactivated', 'ORGANIZATION', unit.organizationId, { unitId, reason }, 'IdentityCorrected');
      return row;
    });
  }

  /** Practitioner and facility records are verified and suspended by the provider registry; the other three here. Verifier is never the creator. */
  async setStatus(u: AuthUser, t: EntityType, id: string, status: 'VERIFIED' | 'SUSPENDED' | 'CLOSED', reason: string) {
    assertDomain(u, t);
    if (t === 'PRACTITIONER' || t === 'FACILITY') {
      if (status === 'CLOSED') throw badRequest('STATUS_NOT_SUPPORTED', 'Suspend the registry record instead');
      return this.providers.setStatus(u, t === 'PRACTITIONER' ? 'practitioner' : 'facility', id, status, reason);
    }
    return this.prisma.$transaction(async (tx) => {
      const row = await load(tx, t, id);
      if (row.status === 'MERGED') throw conflict('REGISTRY_RECORD_MERGED', 'This record was merged into another; use the surviving record');
      if (status === 'VERIFIED' && row.createdBy === u.sub) throw forbidden('MAKER_CHECKER_SAME_PRINCIPAL', 'The person who registered a record cannot verify it');
      const next = await table(tx, t).update({ where: { id }, data: { status, ...(status === 'VERIFIED' ? { verifiedBy: u.sub } : {}) } });
      await record(tx, u, `${t.toLowerCase()}_${status.toLowerCase()}`, t, id, { from: row.status, reason }, 'IdentityVerified');
      return next;
    });
  }

  async addRegistration(u: AuthUser, input: { entityType: EntityType; entityId: string; market: string; authority: string; scheme: string; value: string; validTo?: string }) {
    assertDomain(u, input.entityType);
    const valueNorm = identifierKey(input.value);
    if (!valueNorm) throw badRequest('IDENTIFIER_EMPTY', 'The identifier has no letters or digits');
    return unique('IDENTIFIER_IN_USE', () => runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
      await this.live(tx, input.entityType, input.entityId);
      const row = await this.providerAccess.identityRegistration(tx).create({ data: { ...input, validTo: input.validTo ? new Date(input.validTo) : null, valueNorm, createdBy: u.sub } });
      await record(tx, u, 'registration_added', input.entityType, input.entityId, { authority: input.authority, scheme: input.scheme }, 'IdentityCorrected');
      return row;
    }));
  }

  async revokeRegistration(u: AuthUser, id: string, reason: string) {
    const r = await this.providerAccess.identityRegistration().findUnique({ where: { id } });
    if (!r) throw notFound('IDENTIFIER_NOT_FOUND', 'Identifier not found');
    assertDomain(u, r.entityType as EntityType);
    return runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
      const row = await this.providerAccess.identityRegistration(tx).update({ where: { id }, data: { status: 'REVOKED' } });
      await record(tx, u, 'registration_revoked', r.entityType, r.entityId, { registrationId: id, reason }, 'IdentityCorrected');
      return row;
    });
  }

  async mapLocal(u: AuthUser, input: { entityType: EntityType; canonicalId: string; product: string; sourceOrgRef?: string; localId: string }) {
    assertDomain(u, input.entityType);
    return unique('MAPPING_ALREADY_EXISTS', () => this.prisma.$transaction(async (tx) => {
      await this.live(tx, input.entityType, input.canonicalId);
      const row = await tx.identityMapping.create({ data: { ...input, originalCanonicalId: input.canonicalId, createdBy: u.sub } });
      await record(tx, u, 'mapping_created', input.entityType, input.canonicalId, { product: input.product, mappingId: row.id }, 'IdentityMappingChanged');
      return row;
    }));
  }

  async setMappingStatus(u: AuthUser, id: string, status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED', reason: string) {
    const m = await this.prisma.identityMapping.findUnique({ where: { id } });
    if (!m) throw notFound('MAPPING_NOT_FOUND', 'Mapping not found');
    assertDomain(u, m.entityType as EntityType);
    return this.prisma.$transaction(async (tx) => {
      // REVOKED is terminal: a late or replayed request cannot bring a revoked mapping back.
      const changed = await tx.identityMapping.updateMany({ where: { id, status: { not: 'REVOKED' } }, data: { status, reason } });
      if (!changed.count) throw conflict('MAPPING_REVOKED', 'A revoked mapping stays revoked; create a new one');
      await record(tx, u, `mapping_${status.toLowerCase()}`, m.entityType, m.canonicalId, { mappingId: id, reason }, 'IdentityMappingChanged');
      return tx.identityMapping.findUniqueOrThrow({ where: { id } });
    });
  }

  /** Follow merge tombstones to the surviving record. For other server modules; it returns an id and nothing else. */
  async canonicalId(t: EntityType, id: string, db: Db = this.prisma): Promise<string> {
    let row = await load(db, t, id);
    for (let hop = 0; row.mergedIntoId && hop < 10; hop++) row = await load(db, t, row.mergedIntoId);
    return row.id;
  }

  /** The canonical id behind a product-local id, or null. Only ACTIVE mappings answer: a suspended or revoked one authorizes nothing. */
  async resolveMapping(t: EntityType, product: string, localId: string, sourceOrgRef = ''): Promise<string | null> {
    const m = await this.prisma.identityMapping.findFirst({ where: { entityType: t, product, sourceOrgRef, localId, status: 'ACTIVE' } });
    return m ? this.canonicalId(t, m.canonicalId) : null;
  }

  /** Steward view of one record: its identifiers, mappings and merge lineage. Reads are audited. */
  async detail(u: AuthUser, t: EntityType, id: string) {
    assertDomain(u, t);
    const row = await load(this.prisma, t, id);
    const [registrations, mappings, merges, previousNames] = await Promise.all([
      this.providerAccess.identityRegistration().findMany({ where: { entityType: t, entityId: id } }),
      this.prisma.identityMapping.findMany({ where: { entityType: t, OR: [{ canonicalId: id }, { originalCanonicalId: id }] } }),
      this.prisma.identityMergeRecord.findMany({ where: { entityType: t, OR: [{ sourceId: id }, { targetId: id }] }, orderBy: { createdAt: 'asc' } }),
      t === 'ORGANIZATION' ? this.prisma.masterOrganizationName.findMany({ where: { organizationId: id } }) : Promise.resolve([]),
    ]);
    // Owners, operators and representatives are relationships; they are shown here and decided in the relationship registry.
    const control = t === 'ORGANIZATION' || t === 'FACILITY'
      ? await this.prisma.identityRelationship.findMany({
        where: { targetKind: t, targetId: id, type: { in: ['OWNS', 'OPERATES', 'REPRESENTS'] } },
        select: { id: true, type: true, sourceKind: true, sourceId: true, status: true, validFrom: true, validTo: true, evidenceRef: true }, orderBy: { createdAt: 'asc' },
      })
      : [];
    const disputes = await this.prisma.identityDispute.findMany({ where: { entityType: t, entityId: id }, orderBy: { createdAt: 'asc' } });
    // A survivor also shows the units of the records merged into it; they stay attached to their own legal record so an unmerge needs nothing moved.
    const units = t === 'ORGANIZATION'
      ? await this.prisma.identityOrgUnit.findMany({ where: { organizationId: { in: [id, ...merges.filter((m) => m.targetId === id && !m.undoneAt).map((m) => m.sourceId)] } }, orderBy: [{ kind: 'asc' }, { code: 'asc' }] })
      : [];
    await record(this.prisma, u, 'record_read', t, id);
    return { entityType: t, record: row, registrations, mappings, merges, previousNames, control, disputes, units };
  }

  /** Resolution by exact identifier only: no name search, no listing, a minimal answer. */
  async resolveByIdentifier(u: AuthUser, t: EntityType, market: string, authority: string, value: string) {
    assertDomain(u, t);
    const valueNorm = identifierKey(value);
    const matches = await this.holders(t, market, authority, valueNorm);
    await record(this.prisma, u, 'resolved_by_identifier', t, matches[0]?.id ?? '', { matches: matches.length });
    return { matches };
  }

  /** The surviving records holding exactly this identifier, whether on the record itself or registered against it. */
  private async holders(t: EntityType, market: string, authority: string, valueNorm: string) {
    const ids = (await this.providerAccess.identityRegistration().findMany({ where: { entityType: t, market, authority, valueNorm, status: 'ACTIVE' } })).map((r) => r.entityId);
    for (const r of await this.sameBucket(t, market, authority, valueNorm)) if (identifierKey(r.number) === valueNorm) ids.push(r.id);
    const rows = await Promise.all([...new Set(ids)].map(async (id) => { const row = await load(this.prisma, t, await this.canonicalId(t, id)); return { id: row.id, status: row.status }; }));
    return [...new Map(rows.map((m) => [m.id, m])).values()];
  }

  /**
   * Records of one authority whose number could equal this one, read through the expression index (migration identity_identifier_index) so a lookup never
   * loads a whole authority. The bucket is coarser than identifierKey(); the caller makes the exact comparison.
   */
  private sameBucket(t: EntityType, market: string, authority: string, valueNorm: string): Promise<Array<{ id: string; number: string }>> {
    if (t === 'ORGANIZATION') return this.prisma.$queryRaw`SELECT "id", "registrationNumber" AS "number" FROM "MasterOrganization" WHERE "market" = ${market} AND "registrationAuthority" = ${authority} AND kx_identifier_bucket("registrationNumber") = kx_identifier_bucket(${valueNorm})`;
    if (t === 'PRACTITIONER') return this.prisma.$queryRaw`SELECT "id", "licenceNumber" AS "number" FROM "RegistryPractitioner" WHERE "market" = ${market} AND "licenceAuthority" = ${authority} AND kx_identifier_bucket("licenceNumber") = kx_identifier_bucket(${valueNorm})`;
    if (t === 'FACILITY') return this.prisma.$queryRaw`SELECT "id", "licenceNumber" AS "number" FROM "RegistryFacility" WHERE "market" = ${market} AND "licenceAuthority" = ${authority} AND kx_identifier_bucket("licenceNumber") = kx_identifier_bucket(${valueNorm})`;
    return Promise.resolve([]);
  }

  /**
   * The product resolver (contracts identity-mapping v1): exact (market, authority, number) or the Passport account subject, never a name, phone or e-mail.
   * It only suggests; nothing is written or linked.
   */
  async matchForProduct(product: string, r: { kind: 'PRACTITIONER' | 'ORGANIZATION' | 'FACILITY' | 'BRANCH'; market: string; licences: Array<{ authority: string; number: string }>; account?: { issuer: string; subject: string } }) {
    const found = new Map<string, { canonicalId: string; status: string; matchedBy: 'LICENCE' | 'ACCOUNT' }>();
    for (const l of r.licences) {
      const valueNorm = identifierKey(l.number);
      if (!valueNorm) continue;
      for (const m of await this.holders(r.kind, r.market, l.authority, valueNorm)) if (m.status !== 'CLOSED') found.set(m.id, { canonicalId: m.id, status: m.status, matchedBy: 'LICENCE' });
    }
    // A subject means something only for our own identity provider.
    if (r.kind === 'PRACTITIONER' && r.account && r.account.issuer === cfg().oidcIssuer) {
      const p = await this.providerAccess.registryPractitioner().findUnique({ where: { accountSub: r.account.subject } });
      if (p && !found.has(p.id)) found.set(p.id, { canonicalId: p.id, status: p.status, matchedBy: 'ACCOUNT' });
    }
    const matches = [...found.values()];
    await record(this.prisma, { sub: `product:${product}`, roles: [] }, 'product_resolve', r.kind, matches[0]?.canonicalId ?? '', { matches: matches.length });
    return { matches };
  }

  private async live(db: Db, t: EntityType, id: string) {
    const row = await load(db, t, id);
    if (row.status === 'MERGED' || row.status === 'CLOSED') throw conflict('REGISTRY_RECORD_MERGED', 'This record is merged or closed; use the surviving record');
    return row;
  }
}
