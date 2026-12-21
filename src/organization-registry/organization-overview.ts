/**
 * Organization overview: pure helpers. Product participation is linked ONLY through exact identity mappings (canonical id -> product-local id) that a steward
 * created; never by name, phone or e-mail. Nothing here grants access or changes a record.
 */

/** Kiorly products whose tenants connect to the marketplace through partner onboarding (PartnerConnection.kind, orgRef = the product's own id). */
export const PARTNER_KIND_OF_PRODUCT: Readonly<Record<string, string>> = {
  KIORLY_CLINIC: 'CLINIC', KIORLY_NURSE: 'NURSE', KIORLY_PHARMACY: 'PHARMACY', KIORLY_LAB: 'LAB', KIORLY_RADIOLOGY: 'RADIOLOGY', KIORLY_DENTAL: 'DENTAL',
};

/** Products that bill their own tenants (subscription system of record outside this service). */
export const SUBSCRIPTION_PRODUCTS = ['KIORLY_CLINIC', 'KIORLY_NURSE', 'KIORLY_DENTAL', 'KIORLY_PHARMACY', 'KIORLY_LAB', 'KIORLY_RADIOLOGY'] as const;

export interface MappingRef { id: string; entityType: string; canonicalId: string; product: string; localId: string; sourceOrgRef: string; status: string }
export interface PartnerRef { id: string; kind: string; orgRef: string; status: string; market: string; approvedAt: Date | null; liveAt: Date | null }

export const countBy = <T>(rows: readonly T[], key: (r: T) => string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const r of rows) { const k = key(r); out[k] = (out[k] ?? 0) + 1; }
  return out;
};

/** Mappings a partner connection could hang off: ACTIVE ones of a product that has a partner kind. A suspended or revoked mapping links nothing. */
export const partnerLookups = (mappings: readonly MappingRef[]): Array<{ mappingId: string; product: string; kind: string; orgRef: string }> =>
  mappings.flatMap((m) => {
    const kind = PARTNER_KIND_OF_PRODUCT[m.product];
    return m.status === 'ACTIVE' && kind ? [{ mappingId: m.id, product: m.product, kind, orgRef: m.localId }] : [];
  });

export type ParticipationState = 'LIVE' | 'IN_ONBOARDING' | 'PAUSED' | 'REJECTED' | 'NOT_CONNECTED';

export function participationState(status: string | null | undefined): ParticipationState {
  if (!status) return 'NOT_CONNECTED';
  if (status === 'LIVE') return 'LIVE';
  if (status === 'PAUSED') return 'PAUSED';
  if (status === 'REJECTED') return 'REJECTED';
  return 'IN_ONBOARDING';
}

/** Maker-checker evidence of the record itself: verified by someone other than its creator. */
export function verificationOf(org: { status: string; createdBy: string; verifiedBy?: string | null }) {
  const verified = org.status === 'VERIFIED' && !!org.verifiedBy;
  return { status: org.status, verified, makerChecker: verified ? org.verifiedBy !== org.createdBy : null };
}

/** The subscription section is honest about ownership: each Kiorly product keeps its own billing; the overview lists which mapped tenants to look up there. */
export function subscriptionSection(mappings: readonly MappingRef[]) {
  const tenants = mappings
    .filter((m) => m.status === 'ACTIVE' && (SUBSCRIPTION_PRODUCTS as readonly string[]).includes(m.product))
    .map((m) => ({ product: m.product, localId: m.localId }));
  return { state: 'needs_domain_api' as const, owner: 'product', tenants };
}

/** WS5 facility registry depth: licence expiry buckets from existing RegistryFacility.licenceValidTo (no new SoR). */
export type FacilityLicenceBucket = 'valid' | 'expiring_30d' | 'expired' | 'missing';

export function facilityLicenceBucket(
  licenceValidTo: Date | string | null | undefined,
  now = new Date(),
  soonMs = 30 * 24 * 60 * 60_000,
): FacilityLicenceBucket {
  if (licenceValidTo == null || licenceValidTo === '') return 'missing';
  const t = licenceValidTo instanceof Date ? licenceValidTo.getTime() : new Date(licenceValidTo).getTime();
  if (!Number.isFinite(t)) return 'missing';
  if (t <= now.getTime()) return 'expired';
  if (t - now.getTime() <= soonMs) return 'expiring_30d';
  return 'valid';
}

export function facilityLicenceHealth(
  facilities: readonly { id: string; status: string; licenceValidTo?: Date | string | null }[],
  now = new Date(),
) {
  const byBucket: Record<FacilityLicenceBucket, number> = {
    valid: 0,
    expiring_30d: 0,
    expired: 0,
    missing: 0,
  };
  for (const f of facilities) {
    byBucket[facilityLicenceBucket(f.licenceValidTo, now)] += 1;
  }
  return {
    total: facilities.length,
    byStatus: countBy(facilities, (f) => f.status),
    licence: byBucket,
    attention: byBucket.expired + byBucket.expiring_30d + byBucket.missing,
  };
}
