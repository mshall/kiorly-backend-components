/**
 * Control Center healthcare data protection (MP-P0-07 / Scenario H).
 * Control Plane ≠ Data Plane: Global / platform admins must not obtain unrestricted
 * clinical healthcare data through admin APIs. Pure helpers for service-layer deny +
 * response allow-lists (no jwt-auth.guard changes; no clinical 360 dashboard).
 *
 * Overlap with Wave 2 patient-account admin (#150): that PR already ships masked
 * account cards (`masked: true`, `clinical: false`). This module adds the shared
 * classification / allow-list / explicit clinical-read deny used by Scenario H tests
 * and by any future admin patient views.
 */

import { forbidden, notFound } from '../common/errors';

/** Field classes for admin patient / support responses. */
export type ClinicalFieldClass = 'ACCOUNT_OK' | 'MASKED_CONTACT' | 'CLINICAL_DENIED';

/**
 * Top-level keys permitted on Control Center admin patient / support lookup cards.
 * Account status, masked contact, booking/order refs OK; clinical notes/results/attachments DENIED.
 */
export const ADMIN_PATIENT_ACCOUNT_ALLOWLIST = [
  'masked',
  'clinical',
  'accountId',
  'accountRef',
  'status',
  'market',
  'displayNameMasked',
  'contact',
  'restrictions',
  'recovery',
  'bookings',
  'pharmacyOrders',
  'supportCases',
  'resolvedVia',
  // Masked support lookup card (status + opaque ref only)
  'ref',
  'kind',
  'channel',
  'date',
  'amountMinor',
  'currency',
  'providerType',
  'partnerKind',
] as const;

export type AdminPatientAccountAllowKey = (typeof ADMIN_PATIENT_ACCOUNT_ALLOWLIST)[number];

const ACCOUNT_OK = new Set<string>(ADMIN_PATIENT_ACCOUNT_ALLOWLIST);

/** Nested keys allowed under contact / history / restriction summaries. */
const NESTED_ACCOUNT_OK = new Set([
  'phonePresent',
  'emailPresent',
  'phoneMasked',
  'emailMasked',
  'phoneVerified',
  'emailVerified',
  'kind',
  'status',
  'endsAt',
  'sanctionId',
  'accountDeleted',
  'hasActiveSessions',
  'hasRevokedSessionsOnly',
  'suspensionHooks',
  'restorationHooks',
  'domainNote',
  'count',
  'recent',
  'ref',
  'date',
  'id',
  'priority',
  'subject',
]);

/**
 * Keys that are clinical / unrestricted PHI and must never appear on CC admin responses.
 * Includes raw contact identifiers (unmasked) and clinical content.
 */
export const CLINICAL_DENIED_FIELD_KEYS = [
  'soap',
  'clinicalNote',
  'clinicalNotes',
  'clinical',
  'notes',
  'diagnosis',
  'diagnoses',
  'prescription',
  'prescriptions',
  'rxItems',
  'labResult',
  'labResults',
  'results',
  'report',
  'reportUrl',
  'attachment',
  'attachments',
  'chart',
  'encounter',
  'encounters',
  'encounterId',
  'imagingReport',
  'radiologyReport',
  'radiology',
  'payload',
  'payloadEnc',
  'content',
  'phi',
  'phone',
  'email',
  'nameEn',
  'nameAr',
  'nationalId',
  'national_id',
  'dob',
  'dateOfBirth',
  'mrn',
  'kupid',
] as const;

const CLINICAL_DENIED = new Set<string>(
  CLINICAL_DENIED_FIELD_KEYS.filter((k) => k !== 'clinical'), // top-level `clinical: false` flag is ACCOUNT_OK
);

/**
 * Clinical record kinds that Control Center must never serve as a Data Plane.
 * Inventory (main @ dc17404): no encounter/prescription/lab-result/radiology-report
 * content routes exist under `admin/internal/*`. Explicit deny endpoints + this
 * classifier close Scenario H for Global admins without clinical purpose.
 */
export const CLINICAL_ADMIN_READ_KINDS = [
  'encounter',
  'prescription',
  'lab_result',
  'radiology_report',
  'clinical_attachment',
  'clinical_note',
] as const;

export type ClinicalAdminReadKind = (typeof CLINICAL_ADMIN_READ_KINDS)[number];

/** Attested clinical purposes — Control Center never grants these by default. */
export const CONTROL_CENTER_CLINICAL_PURPOSES = [] as const;

export function isClinicalAdminReadKind(kind: string): kind is ClinicalAdminReadKind {
  return (CLINICAL_ADMIN_READ_KINDS as readonly string[]).includes(kind);
}

export function classifyAdminPatientField(key: string): ClinicalFieldClass {
  if (CLINICAL_DENIED.has(key)) return 'CLINICAL_DENIED';
  if (key === 'phoneMasked' || key === 'emailMasked' || key === 'displayNameMasked') return 'MASKED_CONTACT';
  if (ACCOUNT_OK.has(key) || NESTED_ACCOUNT_OK.has(key)) return 'ACCOUNT_OK';
  // Unknown keys are denied by default (fail closed for admin patient views).
  return 'CLINICAL_DENIED';
}

/** True when `purpose` is an attested clinical purpose Control Center recognizes (none today). */
export function hasAttestedClinicalPurpose(purpose: string | null | undefined): boolean {
  if (!purpose) return false;
  return (CONTROL_CENTER_CLINICAL_PURPOSES as readonly string[]).includes(purpose);
}

/**
 * Global / platform / marketplace supers without attested clinical purpose cannot
 * open unrestricted clinical records through Control Center admin APIs.
 */
export function isGlobalAdminWithoutClinicalPurpose(
  roles: readonly string[],
  purpose?: string | null,
): boolean {
  if (hasAttestedClinicalPurpose(purpose)) return false;
  return roles.some((r) =>
    ['platform_owner', 'super_admin', 'marketplace_super_admin', 'business_super_admin', 'ops_admin', 'support'].includes(r),
  );
}

/**
 * Strip clinical / raw-PHI keys from an admin response object (shallow + one nested level).
 * Does not invent a clinical 360 — only an allow-list filter.
 */
export function stripClinicalFieldsFromAdminResponse(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (classifyAdminPatientField(k) === 'CLINICAL_DENIED') continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const nested: Record<string, unknown> = {};
      for (const [nk, nv] of Object.entries(v as Record<string, unknown>)) {
        if (classifyAdminPatientField(nk) === 'CLINICAL_DENIED') continue;
        nested[nk] = nv;
      }
      out[k] = nested;
      continue;
    }
    if (Array.isArray(v)) {
      out[k] = v.map((item) => {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const nested: Record<string, unknown> = {};
          for (const [nk, nv] of Object.entries(item as Record<string, unknown>)) {
            if (classifyAdminPatientField(nk) === 'CLINICAL_DENIED') continue;
            nested[nk] = nv;
          }
          return nested;
        }
        return item;
      });
      continue;
    }
    out[k] = v;
  }
  return out;
}

/** Recursively collect keys classified as CLINICAL_DENIED (skips the boolean `clinical` flag). */
export function findDeniedClinicalKeys(value: unknown, path = ''): string[] {
  if (value == null || typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => findDeniedClinicalKeys(item, `${path}[${i}]`));
  }
  const hits: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const here = path ? `${path}.${k}` : k;
    // Top-level `clinical: false` is the allow-list marker from patient-admin cards — not content.
    if (k === 'clinical' && (v === false || v === true)) {
      continue;
    }
    if (CLINICAL_DENIED.has(k) || (k !== 'clinical' && classifyAdminPatientField(k) === 'CLINICAL_DENIED' && !ACCOUNT_OK.has(k) && !NESTED_ACCOUNT_OK.has(k))) {
      // Only flag known clinical keys, or unknown keys at top-level of a card we already filtered.
      if (CLINICAL_DENIED.has(k)) hits.push(here);
    }
    hits.push(...findDeniedClinicalKeys(v, here));
  }
  return hits;
}

export function assertAdminPatientResponseHasNoClinical(card: unknown): void {
  const hits = findDeniedClinicalKeys(card);
  if (hits.length) {
    throw forbidden('FORBIDDEN_CLINICAL_DATA', 'Admin patient responses must not include clinical fields', {
      deniedKeys: hits.slice(0, 20),
    });
  }
}

/**
 * Explicit denial for clinical record reads under Control Center admin APIs.
 * Prefer 403 (authorization) so callers learn the Data Plane is closed; use 404
 * when the kind is unknown so we do not advertise a catalogue of clinical surfaces.
 */
export function denyUnrestrictedClinicalAdminRead(input: {
  roles: readonly string[];
  purpose?: string | null;
  kind: string;
  /** When true, unknown kinds → 404 instead of 403. */
  hideUnknown?: boolean;
}): never {
  const kind = String(input.kind ?? '').trim().toLowerCase();
  if (!isClinicalAdminReadKind(kind)) {
    if (input.hideUnknown) {
      throw notFound('CLINICAL_ROUTE_NOT_FOUND', 'No such clinical Control Center route');
    }
    throw forbidden('FORBIDDEN_CLINICAL_DATA', 'Clinical records are not available through Control Center admin APIs', {
      kind,
    });
  }

  // Even break-glass platform_owner: Control Center is not a clinical Data Plane.
  // Attested clinical purpose is reserved for product SoR apps — empty allow-list here.
  if (hasAttestedClinicalPurpose(input.purpose)) {
    throw forbidden('FORBIDDEN_CLINICAL_DATA', 'Clinical purpose is not served by Control Center; use the owning product SoR', {
      kind,
    });
  }

  if (isGlobalAdminWithoutClinicalPurpose(input.roles, input.purpose) || input.roles.length === 0) {
    throw forbidden('FORBIDDEN_CLINICAL_DATA', 'Unrestricted clinical healthcare data is denied for Control Center admin callers', {
      kind,
      codeHint: 'SCENARIO_H',
    });
  }

  // Any other admin caller: still deny (fail closed).
  throw forbidden('FORBIDDEN_CLINICAL_DATA', 'Unrestricted clinical healthcare data is denied for Control Center admin callers', {
    kind,
    codeHint: 'SCENARIO_H',
  });
}

/** Map HTTP path suffixes to clinical kinds for inventory / Scenario H fixtures. */
export function clinicalKindFromAdminPath(path: string): ClinicalAdminReadKind | null {
  const p = path.replace(/^\//, '').toLowerCase();
  if (/encounter/.test(p)) return 'encounter';
  if (/prescription|\/rx\b|e-?rx/.test(p)) return 'prescription';
  if (/lab[-_/]?result|lab[-_/]?report/.test(p)) return 'lab_result';
  if (/radiolog|imaging[-_/]?report/.test(p)) return 'radiology_report';
  if (/attachment|document/.test(p) && /clinical|patient|chart|encounter/.test(p)) return 'clinical_attachment';
  if (/clinical[-_/]?note|soap/.test(p)) return 'clinical_note';
  return null;
}

/**
 * Inventory snapshot for docs / Scenario H: clinical content routes under admin/internal.
 * Empty ⇒ no Data Plane leak today; deny endpoints still exist for explicit H fixtures.
 */
export function inventoryClinicalAdminInternalRoutes(): {
  underAdminInternal: readonly string[];
  note: string;
} {
  return {
    underAdminInternal: [],
    note:
      'As of main tip dc17404 / Wave-1 clinical-deny: no encounter, prescription content, lab result payload, or radiology report routes exist under admin/internal. Patient vault and product SoRs remain the clinical Data Plane. Explicit Control Center clinical/* routes always 403 FORBIDDEN_CLINICAL_DATA.',
  };
}
