import type { Role } from './country-policy-core.port';

export type ApproverFunction = 'FINANCE' | 'RISK' | 'COMPLIANCE' | 'LEGAL' | 'OPS' | 'CHECKER';

/** Who is acting. `kind` is the first line of defence of "an agent never validates or approves": only HUMAN holds AUTHOR/RECORDER/APPROVER/SUSPENDER; SYSTEM performs clock-driven transitions and protective suspension. */
export interface PolicyActor {
  id: string;
  kind: 'HUMAN' | 'SYSTEM' | 'AGENT';
  /** The role name the host (Control Center) knows. Written to the audit trail; never trusted for decisions here. */
  role: string;
  functions?: readonly ApproverFunction[];
  /** The person passed a fresh step-up (MFA). Supplied by the host from the session, never from a request body. */
  mfaFresh?: boolean;
  /** Tenant isolation of the admin API: when present the actor may touch only these countries / legal entities. */
  countries?: readonly string[];
  legalEntityIds?: readonly string[];
}

export const POLICY_ACTIONS = [
  'policy.read', 'policy.propose', 'policy.approve', 'policy.schedule', 'policy.suspend', 'policy.resume', 'policy.withdraw', 'policy.rollback', 'policy.close',
  'parameter.validate', 'parameter.suspend', 'parameter.resume', 'operation.activate', 'operation.suspend', 'operation.resume', 'policy.sweep',
] as const;
export type PolicyAction = (typeof POLICY_ACTIONS)[number];
export interface PolicyActionContext { domain?: string; country?: string; legalEntityId?: string | null; productCode?: string | null; versionId?: string; operation?: string }
/** RBAC hook. The host maps Control Center roles to actions. The shipped default denies everything (fail closed). */
export interface PolicyAuthorizer { can(actor: PolicyActor, action: PolicyAction, ctx: PolicyActionContext): boolean | Promise<boolean> }
export const denyAllAuthorizer: PolicyAuthorizer = { can: () => false };
export const roleAuthorizer = (table: Readonly<Partial<Record<PolicyAction, readonly string[]>>>): PolicyAuthorizer => ({ can: (a, action) => (table[action] ?? []).includes(a.role) });

export type PolicyErrorCode =
  | 'FORBIDDEN' | 'AGENT_NOT_ALLOWED' | 'COUNTRY_UNKNOWN' | 'DOMAIN_UNKNOWN' | 'NOT_FOUND' | 'NOT_DRAFT' | 'VALUE_INVALID' | 'KEY_UNKNOWN' | 'IDEMPOTENCY_CONFLICT'
  | 'REFERENCE_INVALID' | 'GUARD_FAILED' | 'ACTION_NOT_PENDING' | 'SAME_PERSON' | 'ACTIVATION_PARAMETERS_INACTIVE';
export class CountryPolicyError extends Error {
  /** `core` carries the core's own refusal code (TRANSITION_NOT_ALLOWED, SAME_PERSON, MFA_REQUIRED, VALIDATION_MISSING, VERSION_CONFLICT ...). */
  constructor(readonly code: PolicyErrorCode, message: string, readonly core?: string) { super(`${code}${core ? `/${core}` : ''}: ${message}`); this.name = 'CountryPolicyError'; }
}

export type { Role };
