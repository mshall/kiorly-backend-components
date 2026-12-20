/**
 * CC-SUP-005: organization ↔ tenant relationship for Control Center tickets.
 *
 * The marketplace keeps no tenant column on MasterOrganization; the organization registry links a canonical
 * organization to product-local records through ACTIVE `IdentityMapping` rows (entityType ORGANIZATION). A
 * Kiorly tenant belongs to an organization when such a mapping names it directly (localId or sourceOrgRef =
 * tenant id), or names one of the clinics listed under that tenant (Provider.tenantId → Provider.clinicId).
 * Suspended / revoked mappings link nothing.
 */
import type { PrismaService } from '../prisma/prisma.service';
import type { ZoneReads } from '../prisma/zone-reads';

type OwnershipDb = Pick<PrismaService, 'identityMapping'>;

export async function tenantBelongsToOrganization(db: OwnershipDb, zoneReads: ZoneReads, organizationId: string, tenantId: string): Promise<boolean> {
  const base = { entityType: 'ORGANIZATION', canonicalId: organizationId, status: 'ACTIVE' };
  const direct = await db.identityMapping.findFirst({
    where: { ...base, OR: [{ localId: tenantId }, { sourceOrgRef: tenantId }] },
    select: { id: true },
  });
  if (direct) return true;
  const clinics = await zoneReads.of('Provider').findMany({ where: { tenantId }, select: { clinicId: true }, distinct: ['clinicId'], take: 500 });
  if (!clinics.length) return false;
  const viaClinic = await db.identityMapping.findFirst({
    where: { ...base, localId: { in: clinics.map((c) => c.clinicId) } },
    select: { id: true },
  });
  return !!viaClinic;
}
