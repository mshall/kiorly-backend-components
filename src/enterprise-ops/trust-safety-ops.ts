/**
 * CLOSE-031 OPS-07 Trust & Safety case helpers (pure).
 */
export const TRUST_SAFETY_SUBJECTS = ['PARTNER_ORG', 'PROVIDER', 'LISTING', 'PRACTITIONER', 'REVIEW', 'PATIENT_ACCOUNT'] as const;

export function trustSafetySlaDue(severity: string, now = new Date()): Date {
  const s = severity.toUpperCase();
  const hours = s === 'CRITICAL' ? 4 : s === 'HIGH' ? 24 : s === 'LOW' ? 168 : 72;
  return new Date(now.getTime() + hours * 3_600_000);
}