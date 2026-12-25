/**
 * The port to the shared pure core `policy-governance` (`@kiorly/engines` 1.2.0 = kiorly-workspace merge f7266dcc, `platform/engines/policy-governance.ts`, W493 CP-U1 + W513 fixes).
 * This package never re-implements the lifecycle, the guards or the evaluator: it calls the core through `PolicyCore`. The type shapes below are a structural mirror of the core's exported types
 * (the engines package is an optional peer, so its types are not imported here). `loadPolicyCore()` refuses a core that is older than 1.2.0 (no `windowEnd`): a store without the window-close and
 * per-key shadow rules must not start. No core code is copied here.
 */
export type PolicyState = 'DRAFT' | 'PENDING_VALIDATION' | 'VALIDATED' | 'APPROVED' | 'SCHEDULED' | 'ACTIVE' | 'SUSPENDED' | 'EXPIRED' | 'SUPERSEDED';
export type ParameterKind = 'STRUCTURAL' | 'COMMERCIAL' | 'LEGAL' | 'ACCOUNTING' | 'COMPLIANCE';
export type ValidatorKind = 'COUNSEL' | 'ACCOUNTANT' | 'COMPLIANCE';
export type Role = 'AUTHOR' | 'RECORDER' | 'APPROVER' | 'SUSPENDER' | 'SYSTEM';
export type EventName = 'SUBMIT' | 'RECORD_VALIDATED' | 'RETURN' | 'APPROVE' | 'SCHEDULE' | 'ACTIVATE' | 'VALIDATION_LAPSED' | 'SUSPEND' | 'RESUME' | 'SUPERSEDE' | 'EXPIRE' | 'WITHDRAW';
export type ParamEventName = 'SUSPEND_PARAMETER' | 'RESUME_PARAMETER';
/** Core 1.2.0: ends the window of an ACTIVE or SUSPENDED version early, without a state change. */
export type WindowEventName = 'CLOSE_WINDOW';

export interface ParameterDef { key: string; kind: ParameterKind; validate?: (value: unknown) => boolean }
export type OperationClass = 'GATED' | 'ALWAYS_AVAILABLE' | 'NOT_OFFERED';
export interface OperationDef { id: string; technicalEvidence?: string; class: OperationClass; keys: readonly string[]; requiresActivation?: boolean; statutory?: boolean; minScope?: 'COUNTRY' | 'LEGAL_ENTITY' }
export interface Registry { countries: readonly string[]; parameters: Readonly<Record<string, ParameterDef>>; operations: Readonly<Record<string, OperationDef>> }

export interface ParameterEntry { key: string; value: unknown | null }
export interface PolicyVersion { id: string; setId: string; versionNo: number; country: string; effectiveFrom: string; effectiveTo?: string; reviewDueAt?: string; params: readonly ParameterEntry[]; makerId: string }
export interface PolicyEvent { seq: number; event: EventName | ParamEventName | WindowEventName; from: PolicyState; to: PolicyState; at: string; actorId: string; role: Role; reasonCode?: string; parameterKey?: string; closesAt?: string; prevHash: string; hash: string }
export interface ValidationRecord { id: string; versionId: string; validatorKind: ValidatorKind; validatorRef: string; country: string; keys: readonly string[]; outcome: 'VALIDATED' | 'REJECTED'; validFrom: string; validUntil?: string; documentRefs: readonly string[]; recordedBy: string; recordedAt: string; revokedAt?: string; revokedBy?: string }
export interface Approval { versionId: string; approverId: string; mfaFresh: boolean; ticketNo: string; at: string }
export interface VersionBundle { version: PolicyVersion; events: readonly PolicyEvent[]; records: readonly ValidationRecord[]; approvals?: readonly Approval[] }
export interface PolicySet { setId: string; domain: string; country: string; legalEntityId?: string; productCode?: string; providerClass?: string; versions: readonly VersionBundle[] }
export interface ActivationWindow { operation: string; country: string; legalEntityId?: string; productCode?: string; from: string; to?: string }

export interface TransitionRequest {
  event: EventName | ParamEventName | WindowEventName; actorId: string; role: Role; now: string; reasonCode?: string; mfaFresh?: boolean; ticketNo?: string; secondApproverId?: string; secondMfaFresh?: boolean; parameterKey?: string; closesAt?: string;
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
  transition(reg: Registry, b: VersionBundle, req: TransitionRequest): TransitionResult;
  evaluate(reg: Registry, sets: readonly PolicySet[], activations: readonly ActivationWindow[], c: EvaluationContext): PolicyEvaluation;
  effectiveStateAt(reg: Registry, b: VersionBundle, t: string): PolicyState;
  /** The end of the version's window: its own `effectiveTo` shortened by every CLOSE_WINDOW in the log; `undefined` = open-ended. */
  windowEnd(b: VersionBundle): string | undefined;
  stateAt(events: readonly PolicyEvent[], t: string): PolicyState;
  verifyEventChain(events: readonly PolicyEvent[]): number | null;
  contentHash(v: PolicyVersion): string;
  recordValidAt(r: ValidationRecord, t: string): boolean;
}

const CORE_FUNCTIONS = ['transition', 'evaluate', 'effectiveStateAt', 'stateAt', 'windowEnd', 'verifyEventChain', 'contentHash', 'recordValidAt'] as const;
/** Fail closed on a core that lacks anything this store relies on (an engines package older than 1.2.0 has no `windowEnd`). Returns the same object. */
export function assertPolicyCore(core: unknown): PolicyCore {
  const c = core as Partial<Record<string, unknown>> | null | undefined;
  const missing = c ? CORE_FUNCTIONS.filter((k) => typeof c[k] !== 'function') : [...CORE_FUNCTIONS];
  if (!c || missing.length > 0 || typeof c.REQUIRED_VALIDATOR !== 'object' || c.REQUIRED_VALIDATOR === null) throw new Error(`policy-governance core is too old or incomplete (needs @kiorly/engines >= 1.2.0): ${[...missing, ...(typeof c?.REQUIRED_VALIDATOR === 'object' && c.REQUIRED_VALIDATOR !== null ? [] : ['REQUIRED_VALIDATOR'])].join(', ')}`);
  return core as PolicyCore;
}

/**
 * The single place the core is obtained. Order: (1) `@kiorly/engines` export `policyGovernance` (1.2.0, workspace pin f7266dcc); (2) `KIORLY_POLICY_GOVERNANCE_PATH`, an absolute path to
 * `policy-governance.ts` of a workspace checkout (local development only). A core that fails `assertPolicyCore` is never used; with none usable it THROWS at boot (fail closed).
 */
export function loadPolicyCore(): PolicyCore {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const req: (id: string) => any = eval('require');
  let stale: unknown;
  try { const e = req('@kiorly/engines'); if (e?.policyGovernance?.transition) { try { return assertPolicyCore(e.policyGovernance); } catch (err) { stale = err; } } } catch { /* not installed */ }
  const p = process.env.KIORLY_POLICY_GOVERNANCE_PATH;
  if (p) { const m = req(p); return assertPolicyCore(m.default ?? m); }
  if (stale) throw stale;
  throw new Error('policy-governance core not available: install @kiorly/engines >= 1.2.0 or set KIORLY_POLICY_GOVERNANCE_PATH');
}
