/**
 * Pure display masks for a patient's contact and name (moved verbatim from `ops/control-center-patient-admin.ts` by AH-C2 P12-11b-bc so the `patient-identity` owner op `maskedAccountCard`
 * and the Control Center share ONE implementation without a new module cycle; the ops file re-exports them, so every import path keeps working). No imports.
 */
/** Mask phone for ops display — never return the full number. */
export function maskPhoneAdmin(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const p = phone.trim();
  if (!p) return null;
  return p.length > 6 ? `${p.slice(0, 4)}****${p.slice(-3)}` : '***';
}

/** Mask email for ops display. */
export function maskEmailAdmin(email: string | null | undefined): string | null {
  if (!email) return null;
  const e = email.trim();
  if (!e) return null;
  const [u, d] = e.split('@');
  if (!d) return '***';
  return `${(u || '?').slice(0, 1)}***@${d}`;
}

/** First token only + masked remainder — never a full legal name. */
export function maskDisplayName(name: string | null | undefined): string | null {
  if (!name) return null;
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1) return `${parts[0].slice(0, 1)}***`;
  return `${parts[0]} ${parts.slice(1).map((w) => `${w.slice(0, 1)}•••`).join(' ')}`;
}

export type ContactVerification = {
  phonePresent: boolean;
  emailPresent: boolean;
  phoneMasked: string | null;
  emailMasked: string | null;
  /** Presence only — marketplace has no separate verified-phone flag on PatientProfile. */
  phoneVerified: 'unknown' | 'present' | 'absent';
  emailVerified: 'unknown' | 'present' | 'absent';
};

export function contactVerificationOf(profile: {
  phone?: string | null;
  email?: string | null;
}): ContactVerification {
  const phonePresent = !!profile.phone?.trim();
  const emailPresent = !!profile.email?.trim();
  return {
    phonePresent,
    emailPresent,
    phoneMasked: maskPhoneAdmin(profile.phone),
    emailMasked: maskEmailAdmin(profile.email),
    phoneVerified: phonePresent ? 'present' : 'absent',
    emailVerified: emailPresent ? 'present' : 'absent',
  };
}
