/** Pure credential rules. A self-declared (SUBMITTED) credential is never valid; REVOKED and REJECTED are final. */
export const CREDENTIAL_TYPES = ['PROFESSIONAL_LICENCE', 'SPECIALTY_CERTIFICATE', 'TRAINING', 'REGISTRATION', 'FACILITY_LICENCE', 'AGENCY_LICENCE', 'WORKFORCE_QUALIFICATION', 'OPERATIONAL_CERTIFICATE'] as const;
export const CREDENTIAL_SUBJECTS = ['ACCOUNT', 'PRACTITIONER', 'ORGANIZATION', 'FACILITY'] as const;

export type CredentialStatus = 'SUBMITTED' | 'VERIFIED' | 'SUSPENDED' | 'REVOKED' | 'REJECTED';
const NEXT: Record<CredentialStatus, readonly CredentialStatus[]> = {
  SUBMITTED: ['VERIFIED', 'REJECTED'],
  VERIFIED: ['SUSPENDED', 'REVOKED'],
  SUSPENDED: ['VERIFIED', 'REVOKED'],
  REVOKED: [], REJECTED: [],
};
export const canChangeCredential = (from: string, to: CredentialStatus) => (NEXT[from as CredentialStatus] ?? []).includes(to);

export interface CredentialFact {
  type: string;
  market: string;
  status: string;
  effectiveFrom: Date;
  expiresAt: Date | null;
  verifiedAt: Date | null;
  statusChangedAt: Date;
}

export const isValidCredential = (c: CredentialFact, at: Date) => c.status === 'VERIFIED' && c.effectiveFrom <= at && (!c.expiresAt || c.expiresAt > at);

/**
 * Why one subject's credentials block consequential work at `at`. Only a type that was once decided can block: a pending submission
 * (which anyone may file) never does. After a revocation, only a credential verified later counts.
 */
export function blockingReasons(credentials: CredentialFact[], at: Date): string[] {
  const groups = new Map<string, CredentialFact[]>();
  for (const c of credentials) {
    if (c.status === 'SUBMITTED' || c.status === 'REJECTED') continue;
    const key = `${c.type}:${c.market}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const reasons: string[] = [];
  for (const [key, list] of groups) {
    const revokedAt = Math.max(0, ...list.filter((c) => c.status === 'REVOKED').map((c) => c.statusChangedAt.getTime()));
    if (list.some((c) => isValidCredential(c, at) && (c.verifiedAt?.getTime() ?? 0) > revokedAt)) continue;
    const type = key.split(':')[0];
    const why = revokedAt ? 'REVOKED' : list.some((c) => c.status === 'SUSPENDED') ? 'SUSPENDED' : 'EXPIRED';
    reasons.push(`${type}_${why}`);
  }
  return reasons.sort();
}
