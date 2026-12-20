/**
 * Control Center Wave 2 Workstream C — governed patient account administration helpers.
 * Masked by default; no clinical 360; no unrestricted PHI. Pure functions for unit tests.
 */

/**
 * Marketplace patient-account admin only (Wave 2 C).
 * Business seats (`kiorly_support`, `business_super_admin`) are excluded — Business patient admin is needs_product_api.
 * Break-glass: platform_owner / legacy super_admin.
 */
export const PATIENT_ACCOUNT_ADMIN_ROLES = [
  'platform_owner', 'super_admin', 'marketplace_super_admin',
  'support', 'ops_admin',
] as const;

export function canAccessPatientAccountAdmin(roles: readonly string[]): boolean {
  return roles.some((r) => (PATIENT_ACCOUNT_ADMIN_ROLES as readonly string[]).includes(r));
}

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

export type AccountStatus = 'ACTIVE' | 'DELETED' | 'SUSPENDED' | 'RESTRICTED';

export function deriveAccountStatus(input: {
  deletedAt?: Date | string | null;
  activeSuspension?: boolean;
  activeWarning?: boolean;
}): AccountStatus {
  if (input.deletedAt) return 'DELETED';
  if (input.activeSuspension) return 'SUSPENDED';
  if (input.activeWarning) return 'RESTRICTED';
  return 'ACTIVE';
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

export type RestrictionSummary = {
  kind: string;
  status: string;
  endsAt: string | null;
  /** Opaque sanction id only — never free-text reason (may carry PHI). */
  sanctionId: string;
};

export function restrictionsOf(
  sanctions: ReadonlyArray<{ id: string; kind: string; status: string; endsAt?: Date | string | null }>,
  now = new Date(),
): RestrictionSummary[] {
  return sanctions
    .filter((s) => {
      if (!['ACTIVE', 'APPEALED', 'UPHELD'].includes(s.status)) return false;
      if (s.endsAt && new Date(s.endsAt) <= now) return false;
      return true;
    })
    .map((s) => ({
      kind: s.kind,
      status: s.status,
      endsAt: s.endsAt ? new Date(s.endsAt).toISOString() : null,
      sanctionId: s.id,
    }));
}

export type RecoveryFlags = {
  accountDeleted: boolean;
  hasActiveSessions: boolean;
  hasRevokedSessionsOnly: boolean;
  /** Direct CC suspend/restore is not implemented — reliability conduct/appeal owns it. */
  suspensionHooks: 'needs_domain_api';
  restorationHooks: 'needs_domain_api';
  domainNote: string;
};

export function recoveryFlagsOf(input: {
  deletedAt?: Date | string | null;
  activeSessionCount: number;
  revokedSessionCount: number;
}): RecoveryFlags {
  return {
    accountDeleted: !!input.deletedAt,
    hasActiveSessions: input.activeSessionCount > 0,
    hasRevokedSessionsOnly: input.activeSessionCount === 0 && input.revokedSessionCount > 0,
    suspensionHooks: 'needs_domain_api',
    restorationHooks: 'needs_domain_api',
    domainNote:
      'Direct Control Center suspend/restore is not exposed. Case-based flow lives on admin/reliability (conduct decide / sanction appeal-decision). A dedicated account-level suspend/restore API is needs_domain_api.',
  };
}

export type HistoryRef = { ref: string; kind: string; status: string; date: string };

/** Strip clinical / PHI fields from booking or order rows — status + opaque ref + date only. */
export function historySummaryOf(
  rows: ReadonlyArray<{ id: string; status: string; at: Date | string }>,
  kind: string,
  take = 5,
): { count: number; recent: HistoryRef[] } {
  const recent = rows.slice(0, take).map((r) => ({
    ref: r.id,
    kind,
    status: r.status,
    date: new Date(r.at).toISOString().slice(0, 10),
  }));
  return { count: rows.length, recent };
}

export type SupportCaseRef = { id: string; status: string; priority: string; ref: string | null; subject: string };

/** Support tickets linked by marketplace ref — subjects must stay non-PHI (ops policy). */
export function supportCaseRefsOf(
  tickets: ReadonlyArray<{ id: string; status: string; priority: string; ref?: string | null; subject: string }>,
): SupportCaseRef[] {
  return tickets.map((t) => ({
    id: t.id,
    status: t.status,
    priority: t.priority,
    ref: t.ref ?? null,
    subject: t.subject.slice(0, 200),
  }));
}

export type MaskedPatientAccountCard = {
  masked: true;
  clinical: false;
  accountId: string;
  accountRef: string;
  status: AccountStatus;
  market: string | null;
  displayNameMasked: string | null;
  contact: ContactVerification;
  restrictions: RestrictionSummary[];
  recovery: RecoveryFlags;
  bookings: { count: number; recent: HistoryRef[] };
  pharmacyOrders: { count: number; recent: HistoryRef[] };
  supportCases: SupportCaseRef[];
  resolvedVia: string;
};

export function buildMaskedPatientAccountCard(input: {
  accountId: string;
  accountRef: string;
  market?: string | null;
  nameEn?: string | null;
  nameAr?: string | null;
  phone?: string | null;
  email?: string | null;
  deletedAt?: Date | string | null;
  sanctions: ReadonlyArray<{ id: string; kind: string; status: string; endsAt?: Date | string | null }>;
  activeSessionCount: number;
  revokedSessionCount: number;
  bookings: ReadonlyArray<{ id: string; status: string; at: Date | string }>;
  pharmacyOrders: ReadonlyArray<{ id: string; status: string; at: Date | string }>;
  supportTickets: ReadonlyArray<{ id: string; status: string; priority: string; ref?: string | null; subject: string }>;
  resolvedVia: string;
  now?: Date;
}): MaskedPatientAccountCard {
  const now = input.now ?? new Date();
  const restrictions = restrictionsOf(input.sanctions, now);
  const activeSuspension = restrictions.some((r) => r.kind === 'SUSPENSION');
  const activeWarning = restrictions.some((r) => r.kind === 'WARNING');
  return {
    masked: true,
    clinical: false,
    accountId: input.accountId,
    accountRef: input.accountRef,
    status: deriveAccountStatus({ deletedAt: input.deletedAt, activeSuspension, activeWarning }),
    market: input.market ?? null,
    displayNameMasked: maskDisplayName(input.nameEn || input.nameAr),
    contact: contactVerificationOf({ phone: input.phone, email: input.email }),
    restrictions,
    recovery: recoveryFlagsOf({
      deletedAt: input.deletedAt,
      activeSessionCount: input.activeSessionCount,
      revokedSessionCount: input.revokedSessionCount,
    }),
    bookings: historySummaryOf(input.bookings, 'booking'),
    pharmacyOrders: historySummaryOf(input.pharmacyOrders, 'pharmacy_order'),
    supportCases: supportCaseRefsOf(input.supportTickets),
    resolvedVia: input.resolvedVia,
  };
}

/** Reject patient identifiers that must never be accepted as lookup keys. */
export function isForbiddenPatientLookupKey(raw: string): boolean {
  const s = raw.trim();
  if (!s) return true;
  // Digits-only phones / national ids
  if (/^\+?\d{8,15}$/.test(s.replace(/[\s()-]/g, ''))) return true;
  // Email
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return true;
  // Likely free-text name (spaces, Arabic letters, no opaque prefix)
  if (/\s/.test(s) && !/^(kx_|pay_|acct_)/i.test(s)) return true;
  return false;
}

export function assertPatientLookupRef(raw: string): string {
  const ref = String(raw ?? '').trim();
  if (isForbiddenPatientLookupKey(ref)) {
    throw Object.assign(new Error('REF_FORBIDDEN'), { code: 'REF_FORBIDDEN' });
  }
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(ref)) {
    throw Object.assign(new Error('REF_INVALID'), { code: 'REF_INVALID' });
  }
  return ref;
}
