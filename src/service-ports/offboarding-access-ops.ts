import { PortError } from './port-contract';
import { validateOffboardingRevokeInput, type OffboardingRevokeInput } from './offboarding-revoke-contract';
import { validateOffboardingReconcileInput, type OffboardingReconcileInput } from './offboarding-access-contract';
import { revokeOffboardingRelationships } from './offboarding-relationship-store';

/**
 * Q-718 (AH-C2 P12-12 F3) owner-side revoke-first, fail-closed offboarding for the PLATFORM-owned access of a departing practitioner.
 * Additive on `patient-identity`: the existing `offboardingRevokeRelationships` command, contract and store are UNCHANGED and are reused
 * verbatim as step 1 here.
 *
 * Order is part of the contract: (1) relationships — the existing store predicate — then (2) every auth session of the departing
 * account(s), which invalidates every established bearer token on its next request (the JWT guard rejects a revoked `sid`), then
 * (3) unredeemed issued passport tokens, then (4) device tokens, then (5) reconciliation of all four tables. Earlier steps are not
 * rolled back when a later step fails: revocation only shrinks access, every step is idempotent on its own predicate, and a retry with
 * the same `transitionId` continues from the current state. Residual live access after reconciliation fails closed with 409
 * `OFFBOARDING_RECONCILIATION_FAILED` and `{ remaining }`; no consumer may treat the departure as effective unless the answer has
 * `reconciled: true`. One append-only audit row is written per `transitionId` (`IdentityOffboarding`, action
 * `identity.offboarding_access_revoked`).
 *
 * Scope: PLATFORM-owned access tables of the owner. Provider-owned affiliations and Marketplace-owned acting contexts/consent remain in
 * the provider/Marketplace transition flow and are not touched here. A stateless access token whose AuthSession row was never created
 * cannot be identified by sid at the owner; that residual is declared for the security review and needs an auth/IdP change, not this
 * owner command.
 */
export const OFFBOARDING_AUDIT_ACTION = 'identity.offboarding_access_revoked';
export const OFFBOARDING_AUDIT_RESOURCE = 'IdentityOffboarding';
export const OFFBOARDING_AUDIT_ACTOR = 'system:offboarding';

/** Same fixed predicate as the unchanged `revokeOffboardingRelationships` store (a parity test compares them). */
export const OFFBOARDING_RELATIONSHIP_STATUSES = ['ACTIVE', 'SUSPENDED', 'PENDING_COUNTERPARTY', 'UNDER_VERIFICATION'] as const;
export const OFFBOARDING_RELATIONSHIP_TYPES = ['EMPLOYED_BY', 'WORKS_AT', 'MEMBER_OF', 'CONTRACTS_WITH', 'DELEGATED_ACCESS'] as const;

export interface OffboardingRemaining { relationships: number; sessions: number; tokens: number; deviceTokens: number }
export interface OffboardingRevokeAccessAnswer {
  transitionId: string;
  relationshipsRevoked: number;
  sessionsRevoked: number;
  tokensRevoked: number;
  deviceTokensRevoked: number;
  reconciled: boolean;
  reasonCodes: string[];
}
export interface OffboardingReconciliationAnswer {
  reconciled: boolean;
  remaining: OffboardingRemaining;
  reasonCodes: string[];
}
interface UpdateCount { count: number }
export interface OffboardingAccessDelegate {
  identityRelationship: { updateMany(args: Record<string, unknown>): Promise<UpdateCount>; count(args: Record<string, unknown>): Promise<number> };
  authSession: { updateMany(args: Record<string, unknown>): Promise<UpdateCount>; count(args: Record<string, unknown>): Promise<number> };
  passportTokenIssue: { updateMany(args: Record<string, unknown>): Promise<UpdateCount>; count(args: Record<string, unknown>): Promise<number> };
  deviceToken: { updateMany(args: Record<string, unknown>): Promise<UpdateCount>; count(args: Record<string, unknown>): Promise<number> };
  auditLog: { findFirst(args: Record<string, unknown>): Promise<{ id?: unknown } | null>; create(args: Record<string, unknown>): Promise<unknown> };
}

const unavailable = () => new PortError(503, 'OFFBOARDING_ACCESS_UNAVAILABLE', 'Offboarding access operation is unavailable');
/** Source failures become one fixed 503 with no cause; our own contract refusals (400/409) pass through unchanged. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { if (e instanceof PortError) throw e; throw unavailable(); }
}

type Scope = Pick<OffboardingRevokeInput, 'subjectPairs' | 'targetIds'>;
function relationshipWhere(input: Scope): Record<string, unknown> {
  return {
    OR: input.subjectPairs.map((s) => ({ sourceKind: s.sourceKind, sourceId: s.sourceId })),
    targetId: { in: [...input.targetIds] },
    status: { in: [...OFFBOARDING_RELATIONSHIP_STATUSES] },
    type: { in: [...OFFBOARDING_RELATIONSHIP_TYPES] },
  };
}
function accountSubsOf(input: Scope): string[] {
  return [...new Set(input.subjectPairs.filter((p) => p.sourceKind === 'ACCOUNT').map((p) => p.sourceId))];
}

async function readRemaining(db: OffboardingAccessDelegate, relWhere: Record<string, unknown>, accountSubs: string[]): Promise<OffboardingRemaining> {
  const relationships = await db.identityRelationship.count({ where: relWhere });
  if (!accountSubs.length) return { relationships, sessions: 0, tokens: 0, deviceTokens: 0 };
  const sessions = await db.authSession.count({ where: { sub: { in: accountSubs }, revokedAt: null } });
  const tokens = await db.passportTokenIssue.count({ where: { subjectSub: { in: accountSubs }, status: 'ISSUED', revokedAt: null } });
  const deviceTokens = await db.deviceToken.count({ where: { sub: { in: accountSubs }, revokedAt: null } });
  return { relationships, sessions, tokens, deviceTokens };
}
const residual = (r: OffboardingRemaining): boolean => r.relationships > 0 || r.sessions > 0 || r.tokens > 0 || r.deviceTokens > 0;

/**
 * `patient-identity.offboardingRevokeAccess` — ordered revoke-first command; see the file header. Input is the unchanged closed
 * `offboardingRevokeRelationships` contract (`transitionId`, 1..4 `subjectPairs`, 1..200 `targetIds`, strict UTC `nowIso`).
 */
export async function revokeOffboardingAccess(db: OffboardingAccessDelegate, raw: unknown): Promise<OffboardingRevokeAccessAnswer> {
  const input = validateOffboardingRevokeInput(raw);
  const now = new Date(input.nowIso);
  const accountSubs = accountSubsOf(input);
  const relWhere = relationshipWhere(input);
  return guarded(async () => {
    // 1. Relationships FIRST, through the unchanged existing store function and its exact predicate.
    const rel = await revokeOffboardingRelationships(db as never, input);
    let sessionsRevoked = 0, tokensRevoked = 0, deviceTokensRevoked = 0;
    if (accountSubs.length) {
      // 2. Auth sessions: the JWT guard rejects a revoked sid, so every established bearer token stops working on its next request.
      sessionsRevoked = (await db.authSession.updateMany({ where: { sub: { in: accountSubs }, revokedAt: null }, data: { revokedAt: now } })).count;
      // 3. Issued, unredeemed passport tokens of the departing account(s).
      tokensRevoked = (await db.passportTokenIssue.updateMany({ where: { subjectSub: { in: accountSubs }, status: 'ISSUED', revokedAt: null }, data: { status: 'REVOKED', revokedAt: now } })).count;
      // 4. Device tokens of the departing account(s).
      deviceTokensRevoked = (await db.deviceToken.updateMany({ where: { sub: { in: accountSubs }, revokedAt: null }, data: { revokedAt: now } })).count;
    }
    // 5. Reconciliation over every table touched above; any residual live access fails closed.
    const remaining = await readRemaining(db, relWhere, accountSubs);
    if (residual(remaining)) throw new PortError(409, 'OFFBOARDING_RECONCILIATION_FAILED', 'Access revocation is not reconciled', { remaining });
    // One append-only audit row per transitionId (a retry after a completed call writes none).
    const existing = await db.auditLog.findFirst({ where: { action: OFFBOARDING_AUDIT_ACTION, resource: OFFBOARDING_AUDIT_RESOURCE, resourceId: input.transitionId }, select: { id: true } });
    if (!existing) {
      await db.auditLog.create({
        data: {
          actor: OFFBOARDING_AUDIT_ACTOR,
          action: OFFBOARDING_AUDIT_ACTION,
          resource: OFFBOARDING_AUDIT_RESOURCE,
          resourceId: input.transitionId,
          metadata: { relationshipsRevoked: rel.count, sessionsRevoked, tokensRevoked, deviceTokensRevoked },
        },
      });
    }
    return { transitionId: input.transitionId, relationshipsRevoked: rel.count, sessionsRevoked, tokensRevoked, deviceTokensRevoked, reconciled: true, reasonCodes: ['RECONCILED'] };
  });
}

/**
 * `patient-identity.offboardingReconciliation` — read-only residual-access check over the same scope and predicates as the command.
 * Answers `{ reconciled, remaining, reasonCodes }`; writes nothing and never reveals a subject value.
 */
export async function reconcileOffboardingAccess(db: OffboardingAccessDelegate, raw: unknown): Promise<OffboardingReconciliationAnswer> {
  const input: OffboardingReconcileInput = validateOffboardingReconcileInput(raw);
  const accountSubs = accountSubsOf(input);
  const relWhere = relationshipWhere(input);
  return guarded(async () => {
    const remaining = await readRemaining(db, relWhere, accountSubs);
    const reconciled = !residual(remaining);
    return { reconciled, remaining, reasonCodes: [reconciled ? 'RECONCILED' : 'RESIDUAL_ACCESS_REMAINS'] };
  });
}
