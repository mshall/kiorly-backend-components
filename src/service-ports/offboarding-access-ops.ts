import { createHash } from 'node:crypto';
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
 * `OFFBOARDING_RECONCILIATION_FAILED` and `{ remaining }`. That 409 is `cacheable: false`: it is a retryable state, so the idempotency
 * layer releases the key and the same key runs the command again instead of replaying the stale refusal. A completed call (or the
 * same outcome for the same scope) is deduplicated atomically by a deterministic audit id.
 *
 * Audit trail: one append-only `AuditLog` row per outcome and departure scope. The scope digest is the sha256 of the sorted subject
 * pairs and target ids, and the audit id is `offb_<outcome>_<hash(transitionId + scopeDigest)>`, so (a) reusing a transitionId for a
 * different subject scope is audited separately, (b) a residual 409 writes an `UNRECONCILED` row, (c) a failure part-way writes a
 * `PARTIAL_FAILURE` row with the counts this attempt applied, and (d) the retry writes its own `COMPLETED` row — retries never erase
 * or hide an earlier revocation. Concurrent calls with the same outcome/scope race on one deterministic id: the database unique key
 * makes exactly one row and a `P2002` is treated as already recorded. `metadata` holds `outcome`, `scopeDigest`, the four counts and,
 * for an unreconciled attempt, `remaining`; it never contains a subject id or payload.
 *
 * Blast radius (declared for the clinical-safety, security and privacy review): for every ACCOUNT subject pair, leaving one
 * organisation revokes ALL auth sessions, device tokens and unredeemed issued passport tokens of that account, including the person's
 * own patient-side use (device push stops until the device registers again), even when `relationshipsRevoked` is 0. The account can
 * sign in again immediately, and JIT grants, role delegations and token role claims are untouched: `reconciled: true` covers the four
 * tables named in `remaining` only, and both answers carry `reconciledScope: OFFBOARDING_RECONCILED_SCOPE` so the covered set is explicit
 * at every consumer (H3 specialist review: nothing outside those four tables, including JIT grants, role delegations and token role claims,
 * is asserted to be reconciled). Provider-owned affiliations and Marketplace-owned acting contexts/consent stay in the
 * provider/Marketplace transition flow. A stateless access token whose AuthSession row was never created cannot be identified by sid
 * at the owner. Callers must run this command only for a genuine departure.
 */
export const OFFBOARDING_AUDIT_ACTION = 'identity.offboarding_access_revoked';
export const OFFBOARDING_AUDIT_RESOURCE = 'IdentityOffboarding';
export const OFFBOARDING_AUDIT_ACTOR = 'system:offboarding';
export const OFFBOARDING_AUDIT_OUTCOMES = ['COMPLETED', 'UNRECONCILED', 'PARTIAL_FAILURE'] as const;
export type OffboardingAuditOutcome = (typeof OFFBOARDING_AUDIT_OUTCOMES)[number];
/** The exact table set `reconciled: true` covers (H3). JIT grants, role delegations and token role claims are NOT reconciled here. */
export const OFFBOARDING_RECONCILED_SCOPE = ['RELATIONSHIPS', 'SESSIONS', 'PASSPORT_TOKENS', 'DEVICE_TOKENS'] as const;

/** Same fixed predicate as the unchanged `revokeOffboardingRelationships` store (a parity test compares them). */
export const OFFBOARDING_RELATIONSHIP_STATUSES = ['ACTIVE', 'SUSPENDED', 'PENDING_COUNTERPARTY', 'UNDER_VERIFICATION'] as const;
export const OFFBOARDING_RELATIONSHIP_TYPES = ['EMPLOYED_BY', 'WORKS_AT', 'MEMBER_OF', 'CONTRACTS_WITH', 'DELEGATED_ACCESS'] as const;

export interface OffboardingRemaining { relationships: number; sessions: number; tokens: number; deviceTokens: number }
export interface OffboardingRevokeCounts { relationshipsRevoked: number; sessionsRevoked: number; tokensRevoked: number; deviceTokensRevoked: number }
export interface OffboardingRevokeAccessAnswer extends OffboardingRevokeCounts {
  transitionId: string;
  reconciled: boolean;
  /** The four tables `reconciled` covers; nothing outside this set is claimed. */
  reconciledScope: (typeof OFFBOARDING_RECONCILED_SCOPE)[number][];
  reasonCodes: string[];
}
export interface OffboardingReconciliationAnswer {
  reconciled: boolean;
  /** The four tables `reconciled` covers; nothing outside this set is claimed. */
  reconciledScope: (typeof OFFBOARDING_RECONCILED_SCOPE)[number][];
  remaining: OffboardingRemaining;
  reasonCodes: string[];
}
interface UpdateCount { count: number }
export interface OffboardingAccessDelegate {
  identityRelationship: { updateMany(args: Record<string, unknown>): Promise<UpdateCount>; count(args: Record<string, unknown>): Promise<number> };
  authSession: { updateMany(args: Record<string, unknown>): Promise<UpdateCount>; count(args: Record<string, unknown>): Promise<number> };
  passportTokenIssue: { updateMany(args: Record<string, unknown>): Promise<UpdateCount>; count(args: Record<string, unknown>): Promise<number> };
  deviceToken: { updateMany(args: Record<string, unknown>): Promise<UpdateCount>; count(args: Record<string, unknown>): Promise<number> };
  /** Append-only audit log. The deterministic `id` makes dedupe atomic: a duplicate attempt raises P2002 and is ignored. */
  auditLog: { create(args: Record<string, unknown>): Promise<unknown> };
}

const unavailable = () => new PortError(503, 'OFFBOARDING_ACCESS_UNAVAILABLE', 'Offboarding access operation is unavailable');
/** Source failures become one fixed 503 with no cause; our own contract refusals (400/409) pass through unchanged. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { if (e instanceof PortError) throw e; throw unavailable(); }
}
/** The unchanged existing revoke validator, with hostile getters/Proxies folded into the same 400 INVALID_INPUT. */
function revokeInputOf(raw: unknown): OffboardingRevokeInput {
  try { return validateOffboardingRevokeInput(raw); } catch (e) { if (e instanceof PortError) throw e; throw new PortError(400, 'INVALID_INPUT', 'input is not readable'); }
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

/** sha256 over the sorted departure scope: the same transitionId for another scope gets another audit row. */
export function offboardingScopeDigest(input: Scope): string {
  const pairs = [...input.subjectPairs].map((p) => `${p.sourceKind}:${p.sourceId}`).sort();
  const targets = [...input.targetIds].sort();
  return createHash('sha256').update(JSON.stringify({ subjectPairs: pairs, targetIds: targets })).digest('hex').slice(0, 32);
}
/** Deterministic audit id per (transitionId, scope, outcome): one row per attempt outcome, atomic against concurrent retries. */
export function offboardingAuditId(transitionId: string, scopeDigest: string, outcome: OffboardingAuditOutcome): string {
  return `offb_${outcome.toLowerCase()}_${createHash('sha256').update(`${transitionId}\n${scopeDigest}`).digest('hex').slice(0, 24)}`;
}

interface AuditAttempt { transitionId: string; scopeDigest: string; outcome: OffboardingAuditOutcome; counts: OffboardingRevokeCounts; remaining?: OffboardingRemaining }
/** Writes one audit row; a P2002 from the deterministic id means this outcome/scope is already recorded (atomic dedupe). */
async function writeAudit(db: OffboardingAccessDelegate, a: AuditAttempt): Promise<void> {
  const id = offboardingAuditId(a.transitionId, a.scopeDigest, a.outcome);
  try {
    await db.auditLog.create({
      data: {
        id,
        actor: OFFBOARDING_AUDIT_ACTOR,
        action: OFFBOARDING_AUDIT_ACTION,
        resource: OFFBOARDING_AUDIT_RESOURCE,
        resourceId: a.transitionId,
        metadata: { outcome: a.outcome, scopeDigest: a.scopeDigest, ...a.counts, ...(a.remaining ? { remaining: a.remaining } : {}) },
      },
    });
  } catch (e) {
    if ((e as { code?: string }).code === 'P2002') return;
    throw e;
  }
}

/**
 * `patient-identity.offboardingRevokeAccess` — ordered revoke-first command; see the file header. Input is the unchanged closed
 * `offboardingRevokeRelationships` contract (`transitionId`, 1..4 `subjectPairs`, 1..200 `targetIds`, strict UTC `nowIso`).
 */
export async function revokeOffboardingAccess(db: OffboardingAccessDelegate, raw: unknown): Promise<OffboardingRevokeAccessAnswer> {
  const input = revokeInputOf(raw);
  const now = new Date(input.nowIso);
  const accountSubs = accountSubsOf(input);
  const relWhere = relationshipWhere(input);
  const scopeDigest = offboardingScopeDigest(input);
  const counts: OffboardingRevokeCounts = { relationshipsRevoked: 0, sessionsRevoked: 0, tokensRevoked: 0, deviceTokensRevoked: 0 };
  try {
    // 1. Relationships FIRST, through the unchanged existing store function and its exact predicate.
    counts.relationshipsRevoked = (await revokeOffboardingRelationships(db as never, input)).count;
    if (accountSubs.length) {
      // 2. Auth sessions: the JWT guard rejects a revoked sid, so every established bearer token stops working on its next request.
      counts.sessionsRevoked = (await db.authSession.updateMany({ where: { sub: { in: accountSubs }, revokedAt: null }, data: { revokedAt: now } })).count;
      // 3. Issued, unredeemed passport tokens of the departing account(s).
      counts.tokensRevoked = (await db.passportTokenIssue.updateMany({ where: { subjectSub: { in: accountSubs }, status: 'ISSUED', revokedAt: null }, data: { status: 'REVOKED', revokedAt: now } })).count;
      // 4. Device tokens of the departing account(s).
      counts.deviceTokensRevoked = (await db.deviceToken.updateMany({ where: { sub: { in: accountSubs }, revokedAt: null }, data: { revokedAt: now } })).count;
    }
    // 5. Reconciliation over every table touched above; any residual live access fails closed.
    const remaining = await readRemaining(db, relWhere, accountSubs);
    if (residual(remaining)) {
      // Record the unreconciled attempt (best effort: the 409 still fails closed if the audit write fails).
      try { await writeAudit(db, { transitionId: input.transitionId, scopeDigest, outcome: 'UNRECONCILED', counts, remaining }); } catch { /* the 409 below is the fail-closed answer */ }
      throw new PortError(409, 'OFFBOARDING_RECONCILIATION_FAILED', 'Access revocation is not reconciled', { remaining }, undefined, false);
    }
    await writeAudit(db, { transitionId: input.transitionId, scopeDigest, outcome: 'COMPLETED', counts });
    return { transitionId: input.transitionId, ...counts, reconciled: true, reconciledScope: [...OFFBOARDING_RECONCILED_SCOPE], reasonCodes: ['RECONCILED'] };
  } catch (e) {
    if (e instanceof PortError && e.code === 'OFFBOARDING_RECONCILIATION_FAILED') throw e;
    // Mid-way failure (or a failure writing the completion audit): record the counts this attempt applied, then fail closed.
    try { await writeAudit(db, { transitionId: input.transitionId, scopeDigest, outcome: 'PARTIAL_FAILURE', counts }); } catch { /* never hides the fixed 503 */ }
    if (e instanceof PortError) throw e;
    throw unavailable();
  }
}

/**
 * `patient-identity.offboardingReconciliation` — read-only residual-access check over the same scope and predicates as the command.
 * Answers `{ reconciled, reconciledScope, remaining, reasonCodes }`; writes nothing and never reveals a subject value.
 */
export async function reconcileOffboardingAccess(db: OffboardingAccessDelegate, raw: unknown): Promise<OffboardingReconciliationAnswer> {
  const input: OffboardingReconcileInput = validateOffboardingReconcileInput(raw);
  const accountSubs = accountSubsOf(input);
  const relWhere = relationshipWhere(input);
  return guarded(async () => {
    const remaining = await readRemaining(db, relWhere, accountSubs);
    const reconciled = !residual(remaining);
    return { reconciled, reconciledScope: [...OFFBOARDING_RECONCILED_SCOPE], remaining, reasonCodes: [reconciled ? 'RECONCILED' : 'RESIDUAL_ACCESS_REMAINS'] };
  });
}
