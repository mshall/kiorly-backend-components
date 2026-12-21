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
