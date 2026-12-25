/**
 * The port to the shared pure core `policy-governance` (kiorly-workspace PR 617, `platform/engines/policy-governance.ts`, W493 CP-U1).
 * This package never re-implements the lifecycle, the guards or the evaluator: it calls the core through `PolicyCore`. The type shapes below are a structural mirror of the core's
 * exported types so the store compiles before PR 617 is merged and re-vendored; when `@kiorly/engines` exports the module, replace this file's types with `import type` from it and
 * `loadPolicyCore()` with the one-line engines import (see `docs` in the PR description). No core code is copied here.
 */
export type PolicyState = 'DRAFT' | 'PENDING_VALIDATION' | 'VALIDATED' | 'APPROVED' | 'SCHEDULED' | 'ACTIVE' | 'SUSPENDED' | 'EXPIRED' | 'SUPERSEDED';
export type ParameterKind = 'STRUCTURAL' | 'COMMERCIAL' | 'LEGAL' | 'ACCOUNTING' | 'COMPLIANCE';
export type ValidatorKind = 'COUNSEL' | 'ACCOUNTANT' | 'COMPLIANCE';
export type Role = 'AUTHOR' | 'RECORDER' | 'APPROVER' | 'SUSPENDER' | 'SYSTEM';
export type EventName = 'SUBMIT' | 'RECORD_VALIDATED' | 'RETURN' | 'APPROVE' | 'SCHEDULE' | 'ACTIVATE' | 'VALIDATION_LAPSED' | 'SUSPEND' | 'RESUME' | 'SUPERSEDE' | 'EXPIRE' | 'WITHDRAW';
export type ParamEventName = 'SUSPEND_PARAMETER' | 'RESUME_PARAMETER';

export interface ParameterDef { key: string; kind: ParameterKind; validate?: (value: unknown) => boolean }
export type OperationClass = 'GATED' | 'ALWAYS_AVAILABLE' | 'NOT_OFFERED';
export interface OperationDef { id: string; technicalEvidence?: string; class: OperationClass; keys: readonly string[]; requiresActivation?: boolean; statutory?: boolean; minScope?: 'COUNTRY' | 'LEGAL_ENTITY' }
export interface Registry { countries: readonly string[]; parameters: Readonly<Record<string, ParameterDef>>; operations: Readonly<Record<string, OperationDef>> }

export interface ParameterEntry { key: string; value: unknown | null }
export interface PolicyVersion { id: string; setId: string; versionNo: number; country: string; effectiveFrom: string; effectiveTo?: string; reviewDueAt?: string; params: readonly ParameterEntry[]; makerId: string }
export interface PolicyEvent { seq: number; event: EventName | ParamEventName; from: PolicyState; to: PolicyState; at: string; actorId: string; role: Role; reasonCode?: string; parameterKey?: string; prevHash: string; hash: string }
export interface ValidationRecord { id: string; versionId: string; validatorKind: ValidatorKind; validatorRef: string; country: string; keys: readonly string[]; outcome: 'VALIDATED' | 'REJECTED'; validFrom: string; validUntil?: string; documentRefs: readonly string[]; recordedBy: string; recordedAt: string; revokedAt?: string; revokedBy?: string }
export interface Approval { versionId: string; approverId: string; mfaFresh: boolean; ticketNo: string; at: string }
export interface VersionBundle { version: PolicyVersion; events: readonly PolicyEvent[]; records: readonly ValidationRecord[]; approvals?: readonly Approval[] }
export interface PolicySet { setId: string; domain: string; country: string; legalEntityId?: string; productCode?: string; providerClass?: string; versions: readonly VersionBundle[] }
export interface ActivationWindow { operation: string; country: string; legalEntityId?: string; productCode?: string; from: string; to?: string }

export interface TransitionRequest {
  event: EventName | ParamEventName; actorId: string; role: Role; now: string; reasonCode?: string; mfaFresh?: boolean; ticketNo?: string; secondApproverId?: string; secondMfaFresh?: boolean; parameterKey?: string;
  others?: readonly VersionBundle[]; successor?: VersionBundle;
}
export type TransitionResult = { ok: true; events: PolicyEvent[]; transition?: string } | { ok: false; code: string };
export type SnapshotState = 'FRESH' | 'STALE_WITHIN_BOUND' | 'STALE_EXPIRED' | 'COLD';
export interface EvaluationContext { operation: string; country: string; legalEntityId?: string; productCode?: string; providerClass?: string; asOf: string; snapshot?: SnapshotState; deployed?: 'YES' | 'NO' | 'UNKNOWN' }
export type Tri = 'YES' | 'NO' | 'NOT_REQUIRED' | 'UNKNOWN';
export interface PolicyEvaluation {
  evaluationId: string; operation: string; country: string; asOf: string;
  decision: 'ALLOWED' | 'BLOCKED' | 'ALWAYS_AVAILABLE' | 'NOT_OFFERED'; activation: string;
  values: Record<string, { value: unknown; kind: ParameterKind; versionId: string }>;
  policyVersions: { setId: string; versionId: string; versionNo: number; stateAtAsOf: PolicyState }[];
  reasonCodes: string[]; failClosedReason?: string; missing: string[];
  readiness: { technicallyImplemented: Tri; deployed: Tri; professionallyValidated: Tri; commerciallyActivated: Tri };
  reportLabel: 'INTERNAL_MANAGEMENT' | 'STATUTORY';
}

export interface PolicyCore {
  readonly REQUIRED_VALIDATOR: Readonly<Record<ParameterKind, ValidatorKind | null>>;
  readonly GENESIS: string;
  transition(reg: Registry, b: VersionBundle, req: TransitionRequest): TransitionResult;
  evaluate(reg: Registry, sets: readonly PolicySet[], activations: readonly ActivationWindow[], c: EvaluationContext): PolicyEvaluation;
  effectiveStateAt(reg: Registry, b: VersionBundle, t: string): PolicyState;
  stateAt(events: readonly PolicyEvent[], t: string): PolicyState;
  verifyEventChain(events: readonly PolicyEvent[]): number | null;
  contentHash(v: PolicyVersion): string;
  recordValidAt(r: ValidationRecord, t: string): boolean;
}

/**
 * The single place the core is obtained. Order: (1) `@kiorly/engines` export `policyGovernance` once PR 617 is merged and re-vendored; (2) `KIORLY_POLICY_GOVERNANCE_PATH`, an absolute path to
 * `policy-governance.ts` of a checkout of the PR branch (local development and CI before the merge). With neither, it THROWS at boot: a store without its lifecycle core must not start (fail closed).
 */
export function loadPolicyCore(): PolicyCore {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const req: (id: string) => any = eval('require');
  try { const e = req('@kiorly/engines'); if (e?.policyGovernance?.transition) return e.policyGovernance as PolicyCore; } catch { /* not exported yet */ }
  const p = process.env.KIORLY_POLICY_GOVERNANCE_PATH;
  if (p) { const m = req(p); const core = (m.default ?? m) as PolicyCore; const g = (req(p.replace(/policy-governance\.ts$/, 'audit-chain.ts')) as { GENESIS: string }).GENESIS; return { ...core, GENESIS: core.GENESIS ?? g, REQUIRED_VALIDATOR: core.REQUIRED_VALIDATOR }; }
  throw new Error('policy-governance core not available: export it from @kiorly/engines (PR 617) or set KIORLY_POLICY_GOVERNANCE_PATH');
}
