/** Synthetic registry facts so that a clinician, facility and procedure combination is eligible. */
export interface SurgicalRegistryCtx { prisma: any }

export async function seedEligibility(c: SurgicalRegistryCtx, clinicians: string[], facilities: string[], procedureIds: string[], market = 'EG') {
  for (const id of facilities) {
    await c.prisma.registryFacility.upsert({ where: { id }, update: {}, create: { id, market, kind: 'HOSPITAL', nameEn: `Synthetic ${id}`, nameAr: 'منشأة تجريبية', licenceAuthority: 'SYN', licenceNumber: id, procedureCapabilities: procedureIds, status: 'VERIFIED', createdBy: 'seed', verifiedBy: 'seed2' } });
  }
  for (const sub of clinicians) {
    const p = await c.prisma.registryPractitioner.upsert({ where: { accountSub: sub }, update: {}, create: { accountSub: sub, market, nameEn: `Synthetic ${sub}`, nameAr: 'طبيب تجريبي', specialty: 'ORTHOPAEDICS', licenceAuthority: 'SYN', licenceNumber: sub, status: 'VERIFIED', createdBy: 'seed', verifiedBy: 'seed2' } });
    for (const facilityId of facilities) {
      const a = await c.prisma.registryAffiliation.create({ data: { practitionerId: p.id, facilityId, status: 'ACTIVE', requestedBy: 'seed', decidedBy: 'seed2' } });
      for (const procedureId of procedureIds) await c.prisma.registryPrivilege.create({ data: { affiliationId: a.id, procedureId, grantedBy: 'seed2', evidenceRef: 'syn' } });
    }
  }
}
