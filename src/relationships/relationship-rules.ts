/**
 * Pure rules of the relationship registry: which types exist, who may be on each side, who must agree, and what is live.
 * Affiliations and clinical privileges are NOT here: provider-registry owns them.
 */
export const ENTITY_KINDS = ['ACCOUNT', 'PRACTITIONER', 'ORGANIZATION', 'FACILITY', 'BRANCH', 'PRODUCT'] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export const PERMISSIONS = ['VIEW_ORG', 'MANAGE_RELATIONSHIPS', 'MANAGE_STAFF', 'SCHEDULE', 'PRACTISE', 'VIEW_FINANCE', 'COORDINATE_CASES'] as const;
export type Permission = (typeof PERMISSIONS)[number];
/** What a delegate may exercise on another account's behalf. Never management or finance. */
export const DELEGABLE: readonly Permission[] = ['VIEW_ORG', 'SCHEDULE'];
export const PURPOSES = ['ADMIN', 'CARE', 'FINANCE', 'OPERATIONS'] as const;
export type Purpose = (typeof PURPOSES)[number];

export interface TypeRule {
  source: readonly EntityKind[];
  target: readonly EntityKind[];
  /** COUNTERPARTY: the side that did not ask must agree. OPS: platform operations verify evidence (never the requester). */
  approval: 'COUNTERPARTY' | 'OPS';
  /** Permissions this type may carry; nothing else can be granted through it. */
  permissions: readonly Permission[];
  evidenceRequired?: boolean;
  agreementRequired?: boolean;
  expiryRequired?: boolean;
}

export const RELATIONSHIP_TYPES = {
  OWNS: { source: ['ACCOUNT', 'PRACTITIONER', 'ORGANIZATION'], target: ['ORGANIZATION', 'FACILITY'], approval: 'OPS', permissions: PERMISSIONS.filter((p) => p !== 'PRACTISE'), evidenceRequired: true },
  OPERATES: { source: ['ORGANIZATION'], target: ['FACILITY', 'BRANCH'], approval: 'OPS', permissions: [], evidenceRequired: true },
  REPRESENTS: { source: ['ACCOUNT'], target: ['ORGANIZATION'], approval: 'OPS', permissions: ['VIEW_ORG', 'MANAGE_RELATIONSHIPS', 'MANAGE_STAFF'], evidenceRequired: true },
  MEMBER_OF: { source: ['ACCOUNT'], target: ['ORGANIZATION'], approval: 'COUNTERPARTY', permissions: PERMISSIONS.filter((p) => p !== 'PRACTISE') },
  EMPLOYED_BY: { source: ['ACCOUNT', 'PRACTITIONER'], target: ['ORGANIZATION'], approval: 'COUNTERPARTY', permissions: PERMISSIONS },
  WORKS_AT: { source: ['ACCOUNT', 'PRACTITIONER'], target: ['FACILITY', 'BRANCH'], approval: 'COUNTERPARTY', permissions: ['VIEW_ORG', 'SCHEDULE', 'PRACTISE'] },
  CONTRACTS_WITH: { source: ['PRACTITIONER', 'ORGANIZATION'], target: ['ORGANIZATION'], approval: 'COUNTERPARTY', permissions: ['SCHEDULE', 'PRACTISE', 'COORDINATE_CASES'], agreementRequired: true },
  COORDINATES_WITH: { source: ['ORGANIZATION'], target: ['ORGANIZATION'], approval: 'COUNTERPARTY', permissions: ['COORDINATE_CASES'] },
  SUBSCRIBES_TO: { source: ['ORGANIZATION'], target: ['PRODUCT'], approval: 'OPS', permissions: [] },
  DELEGATED_ACCESS: { source: ['ACCOUNT'], target: ['ACCOUNT'], approval: 'COUNTERPARTY', permissions: ['VIEW_ORG', 'SCHEDULE'], expiryRequired: true },
} as const satisfies Record<string, TypeRule>;
export type RelationshipType = keyof typeof RELATIONSHIP_TYPES;
export const typeRule = (t: string): TypeRule | undefined => (RELATIONSHIP_TYPES as Record<string, TypeRule>)[t];

export type Status = 'PENDING_COUNTERPARTY' | 'UNDER_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'REJECTED' | 'REVOKED' | 'TERMINATED';
export const OPEN_STATUSES: Status[] = ['PENDING_COUNTERPARTY', 'UNDER_VERIFICATION', 'ACTIVE', 'SUSPENDED'];
const NEXT: Record<Status, readonly Status[]> = {
  PENDING_COUNTERPARTY: ['ACTIVE', 'REJECTED', 'TERMINATED'],
  UNDER_VERIFICATION: ['ACTIVE', 'REJECTED', 'TERMINATED'],
  ACTIVE: ['SUSPENDED', 'REVOKED', 'TERMINATED'],
  SUSPENDED: ['ACTIVE', 'REVOKED', 'TERMINATED'],
  // Terminal: a revoked or ended relationship never comes back; a new one is requested and approved again.
  REJECTED: [], REVOKED: [], TERMINATED: [],
};
export const canMove = (from: string, to: Status) => (NEXT[from as Status] ?? []).includes(to);

export const EXPIRING_WINDOW_MS = 30 * 86400_000;
export interface Timed { status: string; validFrom: Date; validTo: Date | null }
export const isLive = (r: Timed, at: Date) => r.status === 'ACTIVE' && r.validFrom <= at && (!r.validTo || r.validTo > at);
/** EXPIRED and EXPIRING are read from the dates, so no job has to run for a lapsed relationship to stop working. */
export function effectiveStatus(r: Timed, at: Date): string {
  if (r.validTo && r.validTo <= at && (OPEN_STATUSES as string[]).includes(r.status)) return 'EXPIRED';
  if (r.status === 'ACTIVE' && r.validTo && r.validTo.getTime() - at.getTime() <= EXPIRING_WINDOW_MS) return 'EXPIRING';
  return r.status;
}

// ── Q-809: CLINICAL is never storable in `restrictions.familyScope` (founder ruling 2026-12-30) ─────────────────────────────
/**
 * A relationship must never automatically grant access to another person's clinical records. `familyScope` therefore may hold
 * `PAY` and `SCHEDULE` only; `CLINICAL` is REJECTED on every relationship type (EMPLOYED_BY, WORKS_AT, CONTRACTS_WITH,
 * DELEGATED_ACCESS and the rest) with `RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED`, whatever the permissions or purposes say. It is
 * never silently dropped and never silently broadened on the request path. The reader-side fail-closed check (PR 271) is unchanged.
 * Clinical access to a patient record is decided by the clinical-access owner (consent, care relationship), not by this registry.
 *   - `request()` calls `familyScopeWriteError` before any write (server side, in the service).
 *   - `carryOver()` copies a legacy row into a NEW record: it strips a legacy `CLINICAL` (and any malformed entry) from the NEW
 *     record only, and the caller writes an auditable correction. Historical rows are never rewritten or deleted.
 */
export const FAMILY_SCOPES = ['PAY', 'SCHEDULE'] as const;
export type FamilyScope = (typeof FAMILY_SCOPES)[number];
/** Upper bound on a `familyScope` list; a longer list is malformed (the vocabulary has two values). */
export const FAMILY_SCOPE_MAX_ENTRIES = 16;
export type FamilyScopeWriteError = 'RELATIONSHIP_FAMILY_SCOPE_INVALID' | 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED';

function restrictionsObject(restrictions: unknown): Record<string, unknown> | null {
  return restrictions && typeof restrictions === 'object' && !Array.isArray(restrictions) ? (restrictions as Record<string, unknown>) : null;
}
/** True for `CLINICAL` and its cheap spellings: case, whitespace or zero-width characters, compatibility forms (NFKC). */
export function isClinicalLike(v: unknown): boolean {
  if (typeof v !== 'string' || v.length > 64) return false;
  return v.normalize('NFKC').replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '').toUpperCase() === 'CLINICAL';
}
/** Validates a request's `familyScope` before any write. Returns null when the block may be stored as-is. */
export function familyScopeWriteError(_type: string, _permissions: readonly string[], restrictions: unknown): FamilyScopeWriteError | null {
  const obj = restrictionsObject(restrictions);
  if (!obj || !Object.prototype.hasOwnProperty.call(obj, 'familyScope')) return null;
  const familyScope = obj.familyScope;
  if (isClinicalLike(familyScope)) return 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED';
  if (!Array.isArray(familyScope) || familyScope.length > FAMILY_SCOPE_MAX_ENTRIES || familyScope.some((v) => typeof v !== 'string')) return 'RELATIONSHIP_FAMILY_SCOPE_INVALID';
  if (familyScope.some(isClinicalLike)) return 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED';
  if (familyScope.some((v) => !(FAMILY_SCOPES as readonly string[]).includes(v))) return 'RELATIONSHIP_FAMILY_SCOPE_INVALID';
  return null;
}
export interface FamilyScopeCarry {
  restrictions: unknown;
  /** True when a `CLINICAL` entry was removed from the NEW record. */
  clinicalRemoved: boolean;
  /** Number of other malformed or unknown entries removed from the NEW record. */
  invalidRemoved: number;
}
/**
 * Sanitizes a carried legacy block for the NEW record `carryOver` proposes: removes `CLINICAL` (and unknown/non-string entries),
 * removes the `familyScope` key when nothing valid remains, leaves every other key untouched, never mutates its input.
 * The caller records an auditable correction when anything was removed.
 */
export function carryOverFamilyScope(restrictions: unknown): FamilyScopeCarry {
  const obj = restrictionsObject(restrictions);
  if (!obj || !Object.prototype.hasOwnProperty.call(obj, 'familyScope')) return { restrictions, clinicalRemoved: false, invalidRemoved: 0 };
  const raw = obj.familyScope;
  const list: unknown[] = Array.isArray(raw) ? raw : [raw];
  const keep = new Set<string>();
  let clinicalRemoved = false;
  let invalidRemoved = 0;
  for (const v of list.slice(0, 1024)) {
    if (isClinicalLike(v)) clinicalRemoved = true;
    else if (typeof v === 'string' && (FAMILY_SCOPES as readonly string[]).includes(v)) keep.add(v);
    else invalidRemoved += 1;
  }
  if (list.length > 1024) invalidRemoved += list.length - 1024;
  const out: Record<string, unknown> = { ...obj };
  if (keep.size) out.familyScope = [...keep];
  else delete out.familyScope;
  return { restrictions: out, clinicalRemoved, invalidRemoved };
}
/** Same name as the first Q-809 slice: the sanitized block only. */
export function stripDisallowedFamilyScope(_type: string, _permissions: readonly string[], restrictions: unknown): unknown {
  return carryOverFamilyScope(restrictions).restrictions;
}
