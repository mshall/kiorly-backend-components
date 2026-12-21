import { PassportSdkError } from './errors';
import { OPERATIONS, type OperationId, type Persona } from './operations';

/**
 * Server-derived trusted context. The ONLY way to obtain one is `deriveTrustedContext` with an authenticator the server owns.
 * Request bodies and headers from the SDK are never a source of actor, organisation, branch, persona or subject.
 */
declare const trusted: unique symbol;
export interface TrustedContext { readonly [trusted]: true; readonly actorId: string; readonly orgRef: string; readonly branchRef: string | null; readonly persona: Persona; readonly sessionId: string; readonly derivedAt: number }
export interface AuthenticatedSession { actorId: string; orgRef: string; branchRef?: string | null; persona: Persona; sessionId: string; mfaFresh?: boolean }
export const FORBIDDEN_CLIENT_KEYS = ['actorId', 'actor', 'orgRef', 'organizationId', 'organisationId', 'tenantId', 'branchRef', 'branchId', 'persona', 'role', 'roles', 'permissions', 'visibleOperations', 'isAdmin', 'sessionId', 'userId'] as const;

export function deriveTrustedContext(s: AuthenticatedSession | null | undefined, nowMs: number): TrustedContext {
  if (!s || !s.actorId || !s.orgRef || !s.sessionId) throw new PassportSdkError('UNAUTHENTICATED');
  return Object.freeze({ actorId: s.actorId, orgRef: s.orgRef, branchRef: s.branchRef ?? null, persona: s.persona, sessionId: s.sessionId, derivedAt: nowMs }) as unknown as TrustedContext;
}
/** Reject any attempt by the caller to state authority. Walks nested objects. */
export function rejectClientAuthority(body: unknown, path = ''): void {
  if (!body || typeof body !== 'object') return;
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if ((FORBIDDEN_CLIENT_KEYS as readonly string[]).includes(k)) throw new PassportSdkError('CLIENT_AUTHORITY_REJECTED', { details: { field: `${path}${k}` } });
    rejectClientAuthority(v, `${path}${k}.`);
  }
}
/** What a UI MAY show for the persona. Advisory only: hiding is a convenience, enforcement is `authorizeOperation` on the server. */
export const visibleOperationsHint = (persona: Persona): OperationId[] => (Object.values(OPERATIONS).filter((o) => o.defaultPersonas.includes(persona)).map((o) => o.id));

/** Operations that disclose patient data and so always pass the consent engine (the others create requests, receive none). */
export const CONSENT_GATED: readonly OperationId[] = ['releaseDocument', 'launchPortal'];

export interface PolicyPort {
  /** Persona may run the operation in this product (the product's own matrix; default is the SDK hint). */
  personaAllowed(ctx: TrustedContext, op: OperationId): boolean;
  /** Consent engine decision for operations that touch patient data (server-side, never cached across epochs). */
  consent?(ctx: TrustedContext, op: OperationId, subjectRef: string, input: Record<string, unknown>): 'ALLOW' | 'NO_GRANT' | 'REVOKED' | 'NOT_FOUND';
}
export const defaultPolicy: PolicyPort = { personaAllowed: (ctx, op) => OPERATIONS[op].defaultPersonas.includes(ctx.persona) };
export function authorizeOperation(ctx: TrustedContext, op: OperationId, subjectRef: string | undefined, policy: PolicyPort = defaultPolicy, input: Record<string, unknown> = {}): void {
  if (!policy.personaAllowed(ctx, op)) throw new PassportSdkError('FORBIDDEN');
  if (subjectRef && policy.consent && CONSENT_GATED.includes(op)) {
    const d = policy.consent(ctx, op, subjectRef, input);
    if (d === 'NOT_FOUND') throw new PassportSdkError('NOT_FOUND');
    if (d === 'NO_GRANT') throw new PassportSdkError('CONSENT_REQUIRED');
    if (d === 'REVOKED') throw new PassportSdkError('CONSENT_REVOKED');
  }
}
