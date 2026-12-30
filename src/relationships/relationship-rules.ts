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

// ── Q-809: CLINICAL writer-side binding for `restrictions.familyScope` ──────────────────────────────────────────────────────
/**
 * The F2 reader (`delegationDecision`, `relationship-owner-decision-ops.ts`) is fail-closed on malformed rows, but a writer could
 * still persist `restrictions.familyScope: ['CLINICAL']` on a row whose type/permissions cannot carry clinical access. This rule
 * closes the writer side on BOTH paths that store a `restrictions` block (`RelationshipsService.request` and
 * `IdentityLifecycleService.carryOver`):
 *   - `familyScope` must be an array of strings from `PAY | SCHEDULE | CLINICAL` (a non-array, non-string entry or unknown value is
 *     refused, never silently dropped);
 *   - `CLINICAL` is stored only when the relationship type permits `PRACTISE`, the row itself carries `PRACTISE` and
 *     `restrictions.purposes` contains `CARE`. `DELEGATED_ACCESS` allows only `VIEW_ORG`/`SCHEDULE`, so a delegation can never be
 *     written with `CLINICAL` — the F2 clinical grant therefore cannot be produced from a client-supplied JSON block.
 * Rows created before this rule are not rewritten; `carryOver` sanitizes a legacy block (strips CLINICAL, keeps PAY/SCHEDULE and
 * every other key) so it cannot propagate into a new row.
 */
export const FAMILY_SCOPES = ['PAY', 'SCHEDULE', 'CLINICAL'] as const;
export type FamilyScope = (typeof FAMILY_SCOPES)[number];
/** The permission that makes a row clinical: it must be allowed by the type rule AND carried by the row, with a CARE purpose. */
export const CLINICAL_FAMILY_PERMISSION: Permission = 'PRACTISE';
export type FamilyScopeWriteError = 'RELATIONSHIP_FAMILY_SCOPE_INVALID' | 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED';

function restrictionsObject(restrictions: unknown): Record<string, unknown> | null {
  return restrictions && typeof restrictions === 'object' && !Array.isArray(restrictions) ? (restrictions as Record<string, unknown>) : null;
}
function clinicalScopeAllowed(type: string, permissions: readonly string[], obj: Record<string, unknown>): boolean {
  if (!typeRule(type)?.permissions.includes(CLINICAL_FAMILY_PERMISSION)) return false;
  if (!permissions.includes(CLINICAL_FAMILY_PERMISSION)) return false;
  const purposes = obj.purposes;
  return Array.isArray(purposes) && purposes.includes('CARE');
}
/** Validates a request's `familyScope` before any write. Returns null when the block may be stored as-is. */
export function familyScopeWriteError(type: string, permissions: readonly string[], restrictions: unknown): FamilyScopeWriteError | null {
  const obj = restrictionsObject(restrictions);
  if (!obj || !Object.prototype.hasOwnProperty.call(obj, 'familyScope')) return null;
  const familyScope = obj.familyScope;
  if (!Array.isArray(familyScope) || familyScope.some((v) => typeof v !== 'string' || !(FAMILY_SCOPES as readonly string[]).includes(v))) return 'RELATIONSHIP_FAMILY_SCOPE_INVALID';
  if (familyScope.includes('CLINICAL') && !clinicalScopeAllowed(type, permissions, obj)) return 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED';
  return null;
}
/**
 * Sanitizes a carried legacy block before `carryOver` proposes a new row: drops unknown/non-string `familyScope` entries and a
 * disallowed `CLINICAL`, removes the key when nothing valid remains, and leaves every other restriction key untouched.
 */
export function stripDisallowedFamilyScope(type: string, permissions: readonly string[], restrictions: unknown): unknown {
  const obj = restrictionsObject(restrictions);
  if (!obj || !Object.prototype.hasOwnProperty.call(obj, 'familyScope')) return restrictions;
  const raw = obj.familyScope;
  const list = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string' && (FAMILY_SCOPES as readonly string[]).includes(v)) : [];
  const keep = list.filter((v) => v !== 'CLINICAL' || clinicalScopeAllowed(type, permissions, obj));
  const out: Record<string, unknown> = { ...obj };
  if (keep.length) out.familyScope = keep;
  else delete out.familyScope;
  return out;
}
