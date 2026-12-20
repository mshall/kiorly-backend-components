import { Injectable, Logger, Inject } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { PROVIDER_OWNED_ACCESS, type ProviderOwnedAccess } from '../common/ports/owner-reads.port';

/** The Clinic consent purpose that governs Kiorly receiving the patient's records (Clinic consent-policy.constants CONSENT_PURPOSE_MARKETPLACE). */
export const KIORLY_SHARING_PURPOSES: ReadonlySet<string> = new Set(['MARKETPLACE_SHARING']);

export type IdentityLinkOutcome = 'APPLIED' | 'IGNORED';
interface Env { tenantId?: string; occurredAt?: string; data?: Record<string, any> }

/**
 * G-P1-07: the Clinic identity events Kiorly genuinely needs. A Kiorly account reaches a Clinic patient only through KiorlyPatientLink, and every relay
 * (records, eRx, lab, imaging, wallet, continuity) reads links in status LINKED only. So:
 *  - PatientIdentityMerged re-points the merged patient's links to the survivor (link awareness), never across two Kiorly accounts (MERGE_REVIEW instead);
 *  - PatientConsentRevoked / PatientConsentGranted for MARKETPLACE_SHARING switch a link between LINKED and CONSENT_REVOKED (consent awareness),
 *    ordered by the event's occurredAt so a late, older event never undoes a newer decision.
 * Scope: only links of clinics owned by the event's organisation (Provider.tenantId). Stored: opaque ids and codes only (audit metadata), never identity details.
 */
@Injectable()
export class IdentityLinkEventsService {
  private readonly log = new Logger('identity-links');
  constructor(private readonly prisma: PrismaService, @Inject(PROVIDER_OWNED_ACCESS) private readonly providerAccess: ProviderOwnedAccess, private readonly zoneReads: ZoneReads) {}

  /** The Kiorly clinic ids of a Clinic organisation (Provider.tenantId): every consent or identity event is scoped to them. */
  async clinicsOfTenant(tenantId?: string): Promise<string[]> { return this.clinicsOf(tenantId); }
  private async clinicsOf(tenantId?: string): Promise<string[]> {
    if (!tenantId) return [];
    return [...new Set((await this.zoneReads.of('Provider').findMany({ where: { tenantId }, select: { clinicId: true } })).map((p) => p.clinicId))];
  }
  private at(env: Env): Date { const d = new Date(env.occurredAt ?? ''); return Number.isNaN(d.getTime()) ? new Date() : d; }
  private audit(action: string, linkId: string, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({ data: { actor: 'kiorly', action, resource: 'KiorlyPatientLink', resourceId: linkId, metadata: metadata as any } });
  }

  async onMerged(env: Env): Promise<IdentityLinkOutcome> {
    const d = env.data ?? {}; const tenantId = env.tenantId ?? d.tenantId;
    const survivor = String(d.survivorPatientId ?? ''); const mergedId = String(d.mergedPatientId ?? '');
    if (!survivor || !mergedId || survivor === mergedId) return 'IGNORED';
    const clinics = await this.clinicsOf(tenantId);
    if (!clinics.length) return 'IGNORED'; // not an organisation Kiorly lists: nothing of ours can be affected
    const links = await this.providerAccess.kiorlyPatientLink().findMany({ where: { kiorlyPatientId: mergedId, clinicId: { in: clinics } } });
    if (!links.length) return 'IGNORED';
    for (const l of links) {
      const survivors = await this.providerAccess.kiorlyPatientLink().findMany({ where: { kiorlyPatientId: survivor, clinicId: l.clinicId } });
      const same = survivors.find((s) => s.sub === l.sub && s.dependantId === l.dependantId);
      const other = survivors.find((s) => s.sub !== l.sub || s.dependantId !== l.dependantId);
      if (other) { // two Kiorly accounts now point at one Clinic person: never decided by a machine
        await this.providerAccess.kiorlyPatientLink().update({ where: { id: l.id }, data: { status: 'MERGE_REVIEW', statusChangedAt: this.at(env) } });
        await this.audit('identity.link_merge_review', l.id, { mergeId: d.mergeId, clinicId: l.clinicId });
        this.log.warn(`merge ${d.mergeId}: survivor already linked to another account; link ${l.id} parked for review`);
      } else if (same) {
        await this.providerAccess.kiorlyPatientLink().delete({ where: { id: l.id } });
        await this.audit('identity.link_merged', same.id, { mergeId: d.mergeId, clinicId: l.clinicId, removedLink: l.id });
      } else {
        await this.providerAccess.kiorlyPatientLink().update({ where: { id: l.id }, data: { kiorlyPatientId: survivor } });
        await this.audit('identity.link_merged', l.id, { mergeId: d.mergeId, clinicId: l.clinicId });
      }
    }
    return 'APPLIED';
  }

  async onConsent(type: 'PatientConsentRevoked' | 'PatientConsentGranted', env: Env): Promise<IdentityLinkOutcome> {
    const d = env.data ?? {};
    if (!KIORLY_SHARING_PURPOSES.has(String(d.purposeCode ?? ''))) return 'IGNORED';
    const clinics = await this.clinicsOf(env.tenantId ?? d.tenantId);
    if (!clinics.length || !d.patientId) return 'IGNORED';
    const at = this.at(env);
    const newer = { OR: [{ statusChangedAt: null }, { statusChangedAt: { lt: at } }] };
    const where = { kiorlyPatientId: String(d.patientId), clinicId: { in: clinics }, ...newer };
    const r = type === 'PatientConsentRevoked'
      ? await this.providerAccess.kiorlyPatientLink().updateMany({ where: { ...where, status: { in: ['LINKED', 'CONSENT_REVOKED'] } }, data: { status: 'CONSENT_REVOKED', statusChangedAt: at } })
      : await this.providerAccess.kiorlyPatientLink().updateMany({ where: { ...where, status: 'CONSENT_REVOKED' }, data: { status: 'LINKED', statusChangedAt: at } }); // never re-opens STALE, CONFLICT_REVIEW or MERGE_REVIEW
    if (!r.count) return 'IGNORED';
    await this.prisma.auditLog.create({ data: { actor: 'kiorly', action: type === 'PatientConsentRevoked' ? 'identity.link_consent_revoked' : 'identity.link_consent_granted', resource: 'KiorlyPatientLink', resourceId: String(d.consentId ?? ''), metadata: { links: r.count, purposeCode: d.purposeCode } } });
    return 'APPLIED';
  }
}
