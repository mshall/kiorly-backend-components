/**
 * Q-718 (AH-C2 P12-12 F2 + F4) owner-side relationship decisions and scoped reviewer projection. Pure rules over minimal Prisma
 * delegates, so the relationship tables stay in the owner database and only derived answers cross the `patient-identity` port.
 *
 * F2 `delegationDecision`: a closed, purpose- and scope-specific decision about one `DELEGATED_ACCESS` delegation (delegate account `sub`
 * acting for `principalSub`). A row counts only when it is principal-initiated (`requestedSide === 'TARGET'`) and carries at least one
 * permission the `DELEGATED_ACCESS` type allows (`VIEW_ORG`/`SCHEDULE`); a delegate-requested row (`SOURCE`) or an empty `permissions: []`
 * row never becomes an authoritative decision (delegate-initiated rows answer `DELEGATION_NOT_PRINCIPAL_INITIATED`). `restrictions.familyScope` is
 * validated at request time as a shape + closed-set list: a non-array, a non-string entry or any value outside `DELEGATION_SCOPES` fails the
 * row closed (`DELEGATION_INVALID`), so an unrecognised scope value can never be silently skipped into a grant. The writer-side binding of
 * CLINICAL to the `DELEGATED_ACCESS` type's permissions (the type allows only `VIEW_ORG`/`SCHEDULE`) remains a declared clinical-safety
 * follow-up. It answers an acting decision only: `{ allowed, principalSub, scope, purpose, validTo? }`. No relationship
 * row, permissions, evidence reference, raw `restrictions` block, counterpart list or record id ever crosses, and a denied decision never
 * carries an expiry date. `CLINICAL` is never inferred from `PAY`/`SCHEDULE`, is granted only when explicitly listed in
 * `restrictions.familyScope`, and is decidable only for the `CARE` purpose. A row's optional `restrictions.purposes` narrows the
 * purposes it may be used for; a delegation without a usable future `validTo` (expiry is required for `DELEGATED_ACCESS`) fails closed.
 * Expired, not-yet-valid, revoked, terminated, suspended, pending and malformed rows each get a fixed reason code.
 *
 * F4 `relationshipReviewerProjection`: the scoped relationship-row projection for the legal/reviewer fields (`evidenceRef`,
 * `agreementRef`, `reason`, `requestedBy`, `requestedSide`, `decidedBy`, `decidedAt`, `suspendedBy`, `version` plus the 14-column base
 * set). It is available only to an active owner-side identity reviewer: an ACTIVE, not-offboarded `InternalStaffMember` linked to `sub`
 * whose roles include an owner identity role, or a live ACTIVE `ControlCenterRoleDelegation` to `sub` for an identity steward role
 * (break-glass roles cannot be delegated, and the delegation must be global and unscoped). An existing staff record that is offboarded or
 * inactive is refused outright and never falls through to the delegation branch. The role check happens BEFORE the relationship read and an unauthorised caller gets exactly
 * the same `{ found: false }` answer as an unknown id, so the operation is not an existence oracle. `market`, `createdAt` and `updatedAt`
 * never cross. The projected `restrictions` is mapped to the two known keys only: `purposes` is a closed allow-list (`ADMIN|CARE|FINANCE|OPERATIONS`,
 * at most `DELEGATION_PURPOSE_MAX_COUNT` = 4 de-duplicated values, each at most `DELEGATION_PURPOSE_MAX_LENGTH` = 16 characters; free text, unknown,
 * wrong-case, over-long and over-count entries are dropped) and `familyScope` is filtered to the closed `DELEGATION_SCOPES` set; unknown keys and
 * unknown/non-string values are dropped and an empty result is `null`. The free-text legal fields (`reason`, `evidenceRef`, `agreementRef`,
 * `requestedBy`, `decidedBy`, `suspendedBy`) are staff-only by contract and are returned only to an authorised reviewer; their redaction/closed value
 * sets remain the declared Q-810 follow-up pending privacy-counsel input (see Clinic `_docs/governance/Q810_F4_FREE_TEXT_LEGAL_FIELDS_PRIVACY_ANALYSIS_2026-12-30.md`),
 * and the consumer flag stays off until then. The `purposes` allow-list here is the Q-810 technical part that ships earlier (reduces exposure only).
 *
 * Q-811 audit (P3/S7/P6): the port wiring writes ONE append-only owner AuditLog row per F2 decision and per F4 reviewer read through the optional
 * audit callback. `actor` is `svc:<verified port caller>` (`svc:local` when no caller); metadata carries domain-separated sha256 digests
 * (`subjectDigest`, `initiatorDigest`, `relationshipDigest`), an enumerated `outcome` (ALLOWED|DENIED|FOUND|NOT_FOUND|UNAUTHORISED|UNAVAILABLE)
 * and an enumerated `reasonCode` only — no free text, raw id, row content or legal field. The recorded human initiator is the authenticated human
 * identity in the closed input (`principalSub` for F2; reviewer `sub` for F4); the closed input carries no separate initiator field. An audit write
 * failure fails closed (no answer). Retention rule: docs/AUDIT_OUTBOX.md (Q-811 section). The ops stay pure when the callback is omitted (unit tests).
 *
 * Fail closed: invalid input is refused 400 `INVALID_INPUT` before any read; a source failure, a throwing getter or a revoked Proxy
 * becomes the fixed 503 `RELATIONSHIP_OWNER_READ_UNAVAILABLE` with no cause or value echo. Synthetic data only in tests; no schema,
 * migration, flag, deploy or consumer wiring in this slice.
 */
import { createHash } from 'node:crypto';
import { ApiError, badRequest } from '../common/errors';

export const DELEGATION_SCOPES = ['PAY', 'SCHEDULE', 'CLINICAL'] as const;
export type DelegationScope = (typeof DELEGATION_SCOPES)[number];
/** Permissions a `DELEGATED_ACCESS` row may carry (same set as its type rule in relationships/relationship-rules.ts; pinned by a unit test). */
export const DELEGATION_PERMISSIONS = ['VIEW_ORG', 'SCHEDULE'] as const;
/** Purpose vocabulary of the owner decision (same closed set as `PURPOSES` in relationships/relationship-rules.ts; a unit test pins the equality). */
export const DELEGATION_PURPOSES = ['ADMIN', 'CARE', 'FINANCE', 'OPERATIONS'] as const;
export type DelegationPurpose = (typeof DELEGATION_PURPOSES)[number];
/** Q-810 (technical part): bounds of the F4-projected `restrictions.purposes` allow-list (closed set; at most the four values, 16 chars max each). */
export const DELEGATION_PURPOSE_MAX_LENGTH = 16;
export const DELEGATION_PURPOSE_MAX_COUNT = 4;

/** Owner identity roles (same set as `IDENTITY_ROLES` in organization-registry/identity-access.ts; a unit test pins the equality). */
export const RELATIONSHIP_REVIEWER_ROLES = ['super_admin', 'identity_provider_steward', 'identity_org_steward', 'identity_workforce_steward'] as const;
/** A role delegation cannot grant break-glass roles (see enterprise-ops createDelegation ROLE_NOT_DELEGATABLE). */
export const RELATIONSHIP_REVIEWER_DELEGABLE_ROLES = ['identity_provider_steward', 'identity_org_steward', 'identity_workforce_steward'] as const;

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const DELEGATION_ROW_TAKE = 100;
const READ_UNAVAILABLE = 'RELATIONSHIP_OWNER_READ_UNAVAILABLE';
const ROW_UNAVAILABLE = 'Relationship owner read is unavailable';

export const RELATIONSHIP_AUDIT_ACTIONS = {
  delegationDecision: 'identity.delegation_decision',
  relationshipReviewerProjection: 'identity.relationship_reviewer_read',
} as const;
export const RELATIONSHIP_AUDIT_RESOURCE = 'IdentityRelationship';
export const RELATIONSHIP_AUDIT_ACTOR_PREFIX = 'svc:';
export type RelationshipAuditOutcome = 'ALLOWED' | 'DENIED' | 'FOUND' | 'NOT_FOUND' | 'UNAUTHORISED' | 'UNAVAILABLE';
export interface RelationshipAuditEvent {
  op: keyof typeof RELATIONSHIP_AUDIT_ACTIONS;
  outcome: RelationshipAuditOutcome;
  reasonCode?: string;
  subjectId?: string;
  initiatorId?: string;
  relationshipId?: string;
}
/** Q-811 audit sink supplied by the port wiring (one append-only AuditLog row: actor, digests, enumerated outcome; no free text). */
export type RelationshipAudit = (event: RelationshipAuditEvent) => Promise<void>;
/** Domain-separated sha256 for an id that appears in an audit row; raw ids never enter the audit row. */
export function relationshipAuditDigest(kind: 'subject' | 'initiator' | 'relationship', id: string): string {
  return createHash('sha256').update(`${kind}\n${id}`).digest('hex');
}
/** An audit failure on an already-failing path never masks the original fixed 503. */
async function auditQuiet(audit: RelationshipAudit | undefined, event: RelationshipAuditEvent): Promise<void> {
  if (!audit) return;
  try { await audit(event); } catch { /* original failure is rethrown by the caller */ }
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hasText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

/** Source failures fail closed with a fixed 503 code and no cause (never echoes a row, subject or database message). */
async function fromSource<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { if (e instanceof ApiError) throw e; throw new ApiError(503, READ_UNAVAILABLE, ROW_UNAVAILABLE); }
}
/** Any hostile row getter/Proxy read error after the source resolves becomes the same fixed 503. */
function guardRow<T>(fn: () => T): T {
  try { return fn(); } catch (e) { if (e instanceof ApiError) throw e; throw new ApiError(503, READ_UNAVAILABLE, ROW_UNAVAILABLE); }
}

function dateOf(v: unknown): Date | null {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v : null;
  if (typeof v === 'string' || typeof v === 'number') { const d = new Date(v); return Number.isFinite(d.getTime()) ? d : null; }
  return null;
}

// ── F2: delegation and clinical-scope decision ──────────────────────────────────────────────────────────────────────────────

export interface DelegationDecisionInput { sub: string; principalSub: string; scope: DelegationScope; purpose: DelegationPurpose }
export interface DelegationDecisionAnswer {
  allowed: boolean;
  principalSub: string;
  scope: DelegationScope;
  purpose: DelegationPurpose;
  reasonCodes: string[];
  /** ISO instant; present only when the decision is allowed (the latest end of a live grant of the requested scope). */
  validTo?: string;
}
export interface DelegationDecisionDelegate {
  findMany(args: { where: Record<string, unknown>; select: Record<string, boolean>; take: number; orderBy: Array<Record<string, unknown>> }): Promise<Array<Record<string, unknown>>>;
}

function delegationInput(raw: unknown): DelegationDecisionInput {
  try {
    if (!isPlain(raw)) throw badRequest('INVALID_INPUT', 'input must be a plain object');
    const o = raw;
    let keys: string[]; let sub: unknown; let principalSub: unknown; let scope: unknown; let purpose: unknown;
    try { keys = Object.keys(o); sub = o.sub; principalSub = o.principalSub; scope = o.scope; purpose = o.purpose; } catch { throw badRequest('INVALID_INPUT', 'input is not readable'); }
    if (keys.length !== 4 || !['sub', 'principalSub', 'scope', 'purpose'].every((k) => keys.includes(k))) throw badRequest('INVALID_INPUT', 'input keys must be exactly sub, principalSub, scope and purpose');
    if (!hasText(sub, 128) || !SAFE_ID.test(sub)) throw badRequest('INVALID_INPUT', 'sub is invalid');
    if (!hasText(principalSub, 128) || !SAFE_ID.test(principalSub)) throw badRequest('INVALID_INPUT', 'principalSub is invalid');
    if (typeof scope !== 'string' || !(DELEGATION_SCOPES as readonly string[]).includes(scope)) throw badRequest('INVALID_INPUT', 'scope is invalid');
    if (typeof purpose !== 'string' || !(DELEGATION_PURPOSES as readonly string[]).includes(purpose)) throw badRequest('INVALID_INPUT', 'purpose is invalid');
    return { sub, principalSub, scope: scope as DelegationScope, purpose: purpose as DelegationPurpose };
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw badRequest('INVALID_INPUT', 'input is invalid');
  }
}

type RestrictionView = { ok: true; scopes: DelegationScope[]; purposes: string[] | null } | { ok: false };

/** Reads only the two known restriction keys; unknown scope/purpose strings are ignored (never grant), malformed shapes fail closed. */
function restrictionsOf(raw: unknown): RestrictionView {
  if (raw === null || raw === undefined) return { ok: true, scopes: [], purposes: null };
  if (!isPlain(raw)) return { ok: false };
  const familyRaw = raw.familyScope;
  const scopes: DelegationScope[] = [];
  if (familyRaw !== undefined) {
    if (!Array.isArray(familyRaw)) return { ok: false };
    for (let i = 0; i < familyRaw.length; i += 1) {
      const v = familyRaw[i];
      if (typeof v !== 'string') return { ok: false };
      // Fail closed on an unknown scope value (H4 follow-up tightening): a row carrying a scope this reader does not know is invalid, not
      // silently narrowed to its recognised entries.
      if (!(DELEGATION_SCOPES as readonly string[]).includes(v)) return { ok: false };
      if (!scopes.includes(v as DelegationScope)) scopes.push(v as DelegationScope);
    }
  }
  const purposesRaw = raw.purposes;
  let purposes: string[] | null = null;
  if (purposesRaw !== undefined) {
    if (!Array.isArray(purposesRaw)) return { ok: false };
    const list: string[] = [];
    for (let i = 0; i < purposesRaw.length; i += 1) {
      const v = purposesRaw[i];
      if (typeof v !== 'string') return { ok: false };
      list.push(v);
    }
    purposes = list;
  }
  return { ok: true, scopes, purposes };
}

type RowVerdict =
  | { kind: 'grant'; validToMs: number }
  | { kind: 'live-denied'; scopePresent: boolean; purposeAllowed: boolean }
  | { kind: 'dead'; reason: string };

const DEAD_PRECEDENCE = ['DELEGATION_EXPIRY_INVALID', 'DELEGATION_NOT_YET_VALID', 'DELEGATION_EXPIRED', 'DELEGATION_REVOKED', 'DELEGATION_SUSPENDED', 'DELEGATION_NOT_ACTIVE', 'DELEGATION_NOT_PRINCIPAL_INITIATED', 'DELEGATION_INVALID'];

function authentic(row: Record<string, unknown>, input: DelegationDecisionInput): boolean {
  return row.type === 'DELEGATED_ACCESS' && row.sourceKind === 'ACCOUNT' && row.sourceId === input.sub && row.targetKind === 'ACCOUNT' && row.targetId === input.principalSub;
}

/** A delegation row must carry at least one permission its type allows (an empty `permissions: []` row grants nothing and is refused). */
function delegablePermissions(v: unknown): boolean {
  if (!Array.isArray(v) || v.length === 0) return false;
  let allowed = false;
  for (let i = 0; i < v.length; i += 1) {
    const p = v[i];
    if (typeof p !== 'string') return false;
    if ((DELEGATION_PERMISSIONS as readonly string[]).includes(p)) allowed = true;
  }
  return allowed;
}

function verdictOf(row: Record<string, unknown>, input: DelegationDecisionInput, nowMs: number): RowVerdict {
  const status = row.status;
  if (status !== 'ACTIVE') {
    if (status === 'SUSPENDED') return { kind: 'dead', reason: 'DELEGATION_SUSPENDED' };
    if (status === 'REVOKED' || status === 'TERMINATED') return { kind: 'dead', reason: 'DELEGATION_REVOKED' };
    if (status === 'PENDING_COUNTERPARTY' || status === 'UNDER_VERIFICATION') return { kind: 'dead', reason: 'DELEGATION_NOT_ACTIVE' };
    return { kind: 'dead', reason: 'DELEGATION_INVALID' };
  }
  const validFrom = dateOf(row.validFrom);
  if (!validFrom) return { kind: 'dead', reason: 'DELEGATION_INVALID' };
  if (validFrom.getTime() > nowMs) return { kind: 'dead', reason: 'DELEGATION_NOT_YET_VALID' };
  const validTo = dateOf(row.validTo);
  if (!validTo) return { kind: 'dead', reason: 'DELEGATION_EXPIRY_INVALID' };
  if (validTo.getTime() <= nowMs) return { kind: 'dead', reason: 'DELEGATION_EXPIRED' };
  // Least privilege: the row must carry a delegable permission and must be principal-initiated (`requestedSide === 'TARGET'`), so a
  // delegate-requested row (source side) or an operations-entered row never becomes an authoritative clinical/PAY/SCHEDULE decision.
  if (!delegablePermissions(row.permissions)) return { kind: 'dead', reason: 'DELEGATION_INVALID' };
  if (row.requestedSide !== 'TARGET') {
    if (row.requestedSide === 'SOURCE' || row.requestedSide === 'BOTH' || row.requestedSide === 'OPS') return { kind: 'dead', reason: 'DELEGATION_NOT_PRINCIPAL_INITIATED' };
    return { kind: 'dead', reason: 'DELEGATION_INVALID' };
  }
  const restrictions = restrictionsOf(row.restrictions);
  if (!restrictions.ok) return { kind: 'dead', reason: 'DELEGATION_INVALID' };
  // CLINICAL is only decidable for CARE; a row's explicit purpose restriction applies to every scope.
  const clinicalPurpose = input.scope === 'CLINICAL' && input.purpose !== 'CARE';
  const rowPurposeOk = restrictions.purposes === null || restrictions.purposes.length === 0 || restrictions.purposes.includes(input.purpose);
  const purposeAllowed = !clinicalPurpose && rowPurposeOk;
  const scopePresent = restrictions.scopes.includes(input.scope);
  if (purposeAllowed && scopePresent) return { kind: 'grant', validToMs: validTo.getTime() };
  return { kind: 'live-denied', scopePresent, purposeAllowed };
}

/**
 * `patient-identity.delegationDecision` — see the file header (F2). Self-delegation is refused without a read; a non-authentic row
 * returned by a delegate that ignores `where` is ignored and never becomes a grant.
 */
export async function delegationDecision(db: DelegationDecisionDelegate, raw: unknown, now: Date, audit?: RelationshipAudit): Promise<DelegationDecisionAnswer> {
  const input = delegationInput(raw);
  const nowMs = now.getTime();
  const deny = (reason: string): DelegationDecisionAnswer => ({ allowed: false, principalSub: input.principalSub, scope: input.scope, purpose: input.purpose, reasonCodes: [reason] });
  const event = (outcome: RelationshipAuditOutcome, reasonCode?: string): RelationshipAuditEvent => ({
    op: 'delegationDecision', outcome, ...(reasonCode ? { reasonCode } : {}), subjectId: input.sub, initiatorId: input.principalSub,
  });
  let answer: DelegationDecisionAnswer;
  try {
    if (input.sub === input.principalSub) answer = deny('NOT_DELEGATED');
    else {
      const rows = await fromSource(() => db.findMany({
        where: { type: 'DELEGATED_ACCESS', sourceKind: 'ACCOUNT', sourceId: input.sub, targetKind: 'ACCOUNT', targetId: input.principalSub },
        select: { type: true, sourceKind: true, sourceId: true, targetKind: true, targetId: true, status: true, validFrom: true, validTo: true, permissions: true, requestedSide: true, restrictions: true },
        // ACTIVE rows first, longest expiry first, rows without a usable expiry last: old dead rows can never push a live row past `take`.
        orderBy: [{ status: 'asc' }, { validTo: { sort: 'desc', nulls: 'last' } }],
        take: DELEGATION_ROW_TAKE,
      }));
      answer = guardRow(() => {
        if (!Array.isArray(rows)) throw new ApiError(503, READ_UNAVAILABLE, ROW_UNAVAILABLE);
        let authenticRows = 0;
        let maxGrantMs = -Infinity;
        let liveDenied = false;
        let scopeButPurposeDenied = false;
        let scopeMissingLive = false;
        const dead = new Set<string>();
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i];
          if (!isPlain(row)) continue;
          if (!authentic(row, input)) continue;
          authenticRows += 1;
          const v = verdictOf(row, input, nowMs);
          if (v.kind === 'grant') { if (v.validToMs > maxGrantMs) maxGrantMs = v.validToMs; }
          else if (v.kind === 'live-denied') {
            liveDenied = true;
            if (v.scopePresent && !v.purposeAllowed) scopeButPurposeDenied = true;
            if (!v.scopePresent && v.purposeAllowed) scopeMissingLive = true;
          } else dead.add(v.reason);
        }
        if (maxGrantMs > -Infinity) {
          return { allowed: true, principalSub: input.principalSub, scope: input.scope, purpose: input.purpose, reasonCodes: ['DELEGATED_SCOPE'], validTo: new Date(maxGrantMs).toISOString() };
        }
        if (liveDenied) return deny(scopeButPurposeDenied ? 'PURPOSE_NOT_PERMITTED' : 'SCOPE_NOT_GRANTED');
        if (authenticRows === 0) return deny('NOT_DELEGATED');
        const reason = DEAD_PRECEDENCE.find((c) => dead.has(c)) ?? 'DELEGATION_INVALID';
        // scopeMissingLive is only reachable with a live row, which always yields liveDenied above; kept explicit for completeness.
        return deny(scopeMissingLive ? 'SCOPE_NOT_GRANTED' : reason);
      });
    }
  } catch (e) {
    await auditQuiet(audit, event('UNAVAILABLE'));
    throw e;
  }
  if (audit) await audit(event(answer.allowed ? 'ALLOWED' : 'DENIED', answer.reasonCodes[0]));
  return answer;
}

// ── F4: scoped relationship-row projection for legal/reviewer fields ────────────────────────────────────────────────────────

export const RELATIONSHIP_REVIEWER_PROJECTION_FIELDS = [
  'id', 'type', 'sourceKind', 'sourceId', 'targetKind', 'targetId', 'branchId', 'allBranches', 'permissions', 'restrictions',
  'status', 'validFrom', 'validTo', 'evidenceRef', 'agreementRef', 'reason', 'requestedBy', 'requestedSide', 'decidedBy', 'decidedAt',
  'suspendedBy', 'version',
] as const;

export interface RelationshipReviewerProjection {
  id: string;
  type: string;
  sourceKind: string;
  sourceId: string;
  targetKind: string;
  targetId: string;
  branchId: string | null;
  allBranches: boolean;
  permissions: string[];
  restrictions: Record<string, unknown> | null;
  status: string;
  validFrom: string;
  validTo: string | null;
  evidenceRef: string | null;
  agreementRef: string | null;
  reason: string | null;
  requestedBy: string | null;
  requestedSide: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  suspendedBy: string | null;
  version: number;
}
export interface RelationshipReviewerProjectionAnswer {
  found: boolean;
  projection?: RelationshipReviewerProjection;
  reasonCodes: string[];
}
export interface RelationshipReviewerDelegate {
  identityRelationship: { findUnique(args: { where: { id: string }; select: Record<string, boolean> }): Promise<Record<string, unknown> | null> };
  internalStaffMember: { findFirst(args: { where: Record<string, unknown>; select: { roles: true; status: true; offboardedAt: true } }): Promise<{ roles?: unknown; status?: unknown; offboardedAt?: unknown } | null> };
  controlCenterRoleDelegation: { findFirst(args: { where: Record<string, unknown>; select: { id: true; productScope: true; countries: true; verticals: true; organizations: true; tenants: true } }): Promise<{ id?: unknown; productScope?: unknown; countries?: unknown; verticals?: unknown; organizations?: unknown; tenants?: unknown } | null> };
}

function reviewerInput(raw: unknown): { sub: string; relationshipId: string } {
  try {
    if (!isPlain(raw)) throw badRequest('INVALID_INPUT', 'input must be a plain object');
    const o = raw;
    let keys: string[]; let sub: unknown; let relationshipId: unknown;
    try { keys = Object.keys(o); sub = o.sub; relationshipId = o.relationshipId; } catch { throw badRequest('INVALID_INPUT', 'input is not readable'); }
    if (keys.length !== 2 || !keys.includes('sub') || !keys.includes('relationshipId')) throw badRequest('INVALID_INPUT', 'input keys must be exactly sub and relationshipId');
    if (!hasText(sub, 128) || !SAFE_ID.test(sub)) throw badRequest('INVALID_INPUT', 'sub is invalid');
    if (typeof relationshipId !== 'string' || !SAFE_ID.test(relationshipId)) throw badRequest('INVALID_INPUT', 'relationshipId is invalid');
    return { sub, relationshipId };
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw badRequest('INVALID_INPUT', 'input is invalid');
  }
}

const notAvailable = (): RelationshipReviewerProjectionAnswer => ({ found: false, reasonCodes: ['RELATIONSHIP_NOT_AVAILABLE'] });
const textOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const dateIsoOrNull = (v: unknown): string | null => { const d = dateOf(v); return d ? d.toISOString() : null; };

const emptyList = (v: unknown): boolean => v === undefined || v === null || (Array.isArray(v) && v.length === 0);

/**
 * Role check at the owner, BEFORE any relationship read. An ACTIVE, not-offboarded staff member with an owner identity role, or a
 * live ACTIVE identity-steward role delegation that is GLOBAL and UNSCOPED (`productScope === 'global'`, empty countries/verticals/
 * organizations/tenants — a scoped delegation does not cover the global relationship registry, so it is refused, fail closed).
 * An existing staff record that is not active (offboarded or inactive) NEVER passes through the delegation branch: delegation cannot
 * revive a departed reviewer's access.
 */
async function isIdentityReviewer(db: RelationshipReviewerDelegate, sub: string, now: Date): Promise<boolean> {
  const staff = await fromSource(() => db.internalStaffMember.findFirst({ where: { passportSub: sub }, select: { roles: true, status: true, offboardedAt: true } }));
  if (staff) {
    const active = guardRow(() => staff.status === 'ACTIVE' && staff.offboardedAt === null);
    const roles = guardRow(() => (active && Array.isArray(staff.roles) ? staff.roles : []));
    if (roles.some((r) => typeof r === 'string' && (RELATIONSHIP_REVIEWER_ROLES as readonly string[]).includes(r))) return true;
    // A staff record exists but is offboarded/inactive (or lacks a reviewer role): an offboarded/inactive staff member is refused
    // outright. An active staff member without a reviewer role may still hold a delegated steward role (checked below).
    if (!active) return false;
  }
  const delegation = await fromSource(() => db.controlCenterRoleDelegation.findFirst({
    where: { delegateSub: sub, role: { in: [...RELATIONSHIP_REVIEWER_DELEGABLE_ROLES] }, status: 'ACTIVE', revokedAt: null, effectiveFrom: { lte: now }, effectiveUntil: { gt: now }, productScope: 'global' },
    select: { id: true, productScope: true, countries: true, verticals: true, organizations: true, tenants: true },
  }));
  return guardRow(() => !!delegation && typeof delegation.id === 'string' && delegation.id.length > 0
    && delegation.productScope === 'global' && emptyList(delegation.countries) && emptyList(delegation.verticals) && emptyList(delegation.organizations) && emptyList(delegation.tenants));
}

/** Privacy projection of the free-JSON `restrictions` column: only the two known keys cross; unknown keys/values are dropped. */
function projectRestrictions(raw: unknown): { familyScope?: string[]; purposes?: string[] } | null {
  if (!isPlain(raw)) return null;
  const out: { familyScope?: string[]; purposes?: string[] } = {};
  if (Array.isArray(raw.familyScope)) {
    const list = raw.familyScope.filter((v): v is string => typeof v === 'string' && (DELEGATION_SCOPES as readonly string[]).includes(v));
    if (list.length) out.familyScope = [...new Set(list)];
  }
  if (Array.isArray(raw.purposes)) {
    // Q-810 technical part: only the closed purpose vocabulary crosses; bounded length and count, de-duplicated, row order.
    const list: string[] = [];
    for (let i = 0; i < raw.purposes.length && list.length < DELEGATION_PURPOSE_MAX_COUNT; i += 1) {
      const v = raw.purposes[i];
      if (typeof v !== 'string' || v.length > DELEGATION_PURPOSE_MAX_LENGTH || !(DELEGATION_PURPOSES as readonly string[]).includes(v) || list.includes(v)) continue;
      list.push(v);
    }
    if (list.length) out.purposes = list;
  }
  return Object.keys(out).length ? out : null;
}

function projectRow(row: Record<string, unknown> | null | undefined, relationshipId: string): RelationshipReviewerProjection | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  if (r.id !== relationshipId) return null;
  if (!hasText(r.type, 64) || !hasText(r.status, 64)) return null;
  if (!hasText(r.sourceKind, 32) || !hasText(r.sourceId, 128) || !hasText(r.targetKind, 32) || !hasText(r.targetId, 128)) return null;
  if (typeof r.allBranches !== 'boolean') return null;
  const validFrom = dateOf(r.validFrom);
  if (!validFrom) return null;
  if (typeof r.version !== 'number' || !Number.isFinite(r.version)) return null;
  const permissions: string[] = [];
  if (r.permissions !== undefined && r.permissions !== null) {
    if (!Array.isArray(r.permissions)) return null;
    for (let i = 0; i < r.permissions.length; i += 1) { const p = r.permissions[i]; if (typeof p !== 'string') return null; permissions.push(p); }
  }
  return {
    id: relationshipId,
    type: r.type,
    sourceKind: r.sourceKind,
    sourceId: r.sourceId,
    targetKind: r.targetKind,
    targetId: r.targetId,
    branchId: textOrNull(r.branchId),
    allBranches: r.allBranches,
    permissions,
    restrictions: projectRestrictions(r.restrictions),
    status: r.status,
    validFrom: validFrom.toISOString(),
    validTo: dateIsoOrNull(r.validTo),
    evidenceRef: textOrNull(r.evidenceRef),
    agreementRef: textOrNull(r.agreementRef),
    reason: textOrNull(r.reason),
    requestedBy: textOrNull(r.requestedBy),
    requestedSide: textOrNull(r.requestedSide),
    decidedBy: textOrNull(r.decidedBy),
    decidedAt: dateIsoOrNull(r.decidedAt),
    suspendedBy: textOrNull(r.suspendedBy),
    version: r.version,
  };
}

/**
 * `patient-identity.relationshipReviewerProjection` — see the file header (F4). Authorisation is decided before the relationship is read;
 * an unauthorised caller and an unknown id answer identically. Only the fixed 22-field projection leaves the owner.
 */
export async function relationshipReviewerProjection(db: RelationshipReviewerDelegate, raw: unknown, now: Date, audit?: RelationshipAudit): Promise<RelationshipReviewerProjectionAnswer> {
  const input = reviewerInput(raw);
  const event = (outcome: RelationshipAuditOutcome, subjectId?: string): RelationshipAuditEvent => ({
    op: 'relationshipReviewerProjection', outcome, initiatorId: input.sub, relationshipId: input.relationshipId, ...(subjectId ? { subjectId } : {}),
  });
  let authorised: boolean;
  try { authorised = await isIdentityReviewer(db, input.sub, now); } catch (e) { await auditQuiet(audit, event('UNAVAILABLE')); throw e; }
  if (!authorised) { if (audit) await audit(event('UNAUTHORISED')); return notAvailable(); }
  let projection: RelationshipReviewerProjection | null;
  try {
    const row = await fromSource(() => db.identityRelationship.findUnique({ where: { id: input.relationshipId }, select: Object.fromEntries(RELATIONSHIP_REVIEWER_PROJECTION_FIELDS.map((f) => [f, true])) }));
    projection = guardRow(() => projectRow(row, input.relationshipId));
  } catch (e) { await auditQuiet(audit, event('UNAVAILABLE')); throw e; }
  if (!projection) { if (audit) await audit(event('NOT_FOUND')); return notAvailable(); }
  if (audit) await audit(event('FOUND', projection.sourceId));
  return { found: true, projection, reasonCodes: ['REVIEWER_PROJECTION'] };
}
