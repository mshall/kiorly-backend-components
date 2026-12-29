/**
 * Q-397 shared `ai` contract types (inventory 3.1, 3.9; Q-393 policy section 7.2).
 * Pure data and refusal codes only. No network, no database, no product wiring, no flag values.
 */

export const AI_DATA_CLASSES = ['SYNTHETIC', 'NON_PERSONAL', 'PERSONAL', 'HEALTH'] as const;
export type AiDataClass = (typeof AI_DATA_CLASSES)[number];

export const AI_SUBJECT_KINDS = ['NONE', 'PATIENT', 'NON_PATIENT'] as const;
export type AiSubjectKind = (typeof AI_SUBJECT_KINDS)[number];

export const AI_ADAPTER_CLASSES = ['mock', 'fixture', 'local', 'external'] as const;
export type AiAdapterClass = (typeof AI_ADAPTER_CLASSES)[number];

export const AI_COUNTRIES = ['EG', 'AE'] as const;
export type AiCountry = (typeof AI_COUNTRIES)[number];

export interface AiSubjectRef {
  patientId?: string;
  /** True only when the server resolved the patient subject; never inferred from request text. */
  resolved?: boolean;
}

export interface AiConsentRef {
  granted?: boolean;
  tenantId?: string;
  /** The patient the AI_PROCESSING consent row was granted for; gate 11 requires it to equal subject.patientId. */
  patientId?: string;
}

export interface AiRedactionEvidence {
  /** The adapter/gateway applied mandatory redaction before sending. */
  performed?: boolean;
  /** A second redaction pass replaced nothing (D3 residual check). */
  residualClean?: boolean;
  /** False when the payload carries an image/audio/file attachment that cannot be regex-redacted. */
  attachmentRedactable?: boolean;
}

export interface AiCallContext {
  /** Required at runtime; empty/missing is refused AI_TENANT_REQUIRED. */
  tenantId: string;
  /** Resolved tenant market country (the gate compares it to the server-resolved market). */
  country: string;
  workflow: string;
  taskClass: string;
  dataClass: AiDataClass;
  /** Required for PERSONAL/HEALTH: PATIENT or NON_PATIENT. NONE only for SYNTHETIC/NON_PERSONAL. */
  subjectKind?: AiSubjectKind;
  promptId: string;
  promptVersion: string;
  requestId: string;
  actor: string;
  /** A patient identifier present on the call makes a low class inconsistent (gate 2). */
  patientId?: string | null;
  subject?: AiSubjectRef;
  consent?: AiConsentRef;
  /** eRx action key for a workflow registered as eRx (erx-ai-guard). */
  erxAction?: string;
}
/** Runtime input is untrusted: every field is optional here and validated by the gate. */
export type AiCallInput = Partial<AiCallContext>;

export interface AiAgent {
  id: string;
  purpose: string;
  tools?: string[];
  risk: 'LOW' | 'CLINICAL';
  models: string[];
  allowPhi: boolean;
  enabledTenants: string[];
  humanReview: boolean;
  /**
   * Additive E42 extension (policy 9.2). Enforced in the gate for every candidate: the call's dataClass must be listed; absent or empty is the
   * conservative default (no data class authorised -> AI_AGENT_DATA_CLASS_NOT_ALLOWED).
   */
  allowedDataClasses?: AiDataClass[];
  /** Additive E42 extension. External adapters require literal true; absent or false refuses AI_AGENT_EXTERNAL_NOT_ALLOWED. */
  allowExternal?: boolean;
}

export interface AiAdapterRegistration {
  key: string;
  /** Declared class. Missing/invalid is treated as `external` at best (policy A3), never local or mock. */
  adapterClass?: AiAdapterClass | string;
  models: readonly string[];
  /** Local operator-hosted endpoint. There is no default base URL anywhere. */
  baseUrl?: string;
  /** Only meaningful on a declared local adapter; ignored for external reach. */
  authorisedForPhi?: boolean;
}

export interface AiWorkflowRegistration {
  id: string;
  /** Existing workflow feature flag key (for example ai_assistant). */
  flagKey: string;
  allowedDataClasses: readonly AiDataClass[];
  allowedAdapters: readonly string[];
  /** True for e-prescription workflows governed by the erx-ai-guard action allowlist. */
  erx?: boolean;
}

export interface AiFlagState {
  /** Master shared AI interface flag. Absent/false holds every workflow closed. */
  aiInterface: boolean;
  /** Master external provider flag. Absent/false is AI_EXTERNAL_FLAG_OFF. */
  aiExternalProviders: boolean;
  /** Resolved workflow flag values by flag key. Absent key is OFF. */
  workflowFlags?: Readonly<Record<string, boolean>>;
}

/**
 * Reviewed records that are shipped empty today (policy 4.4, 11.5). They are module inputs for tests/future reviewed code only:
 * no environment variable, request body or admin UI sets them, and Q-397 records none of them.
 */
export interface AiPolicyRecords {
  /** founder D3 lifts, key workflow|country|dataClass */
  d3Lifts: readonly string[];
  /** countries with recorded residency legal-gate evidence */
  residencyGateCountries: readonly string[];
  /** passed Q-401 clinical evaluations, key workflow|country */
  clinicalEvalPassed: readonly string[];
  /** passed external workflow evaluations, key workflow|country */
  externalEvalPassed: readonly string[];
  /** recorded external enablement, key country|dataClass|adapterKey */
  externalEnablement: readonly string[];
}
export const EMPTY_AI_POLICY_RECORDS: AiPolicyRecords = Object.freeze({
  d3Lifts: Object.freeze([]),
  residencyGateCountries: Object.freeze([]),
  clinicalEvalPassed: Object.freeze([]),
  externalEvalPassed: Object.freeze([]),
  externalEnablement: Object.freeze([]),
}) as AiPolicyRecords;

export const AI_REASON_CODES = [
  'AI_TENANT_REQUIRED', 'AI_DATA_CLASS_REQUIRED', 'AI_DATA_CLASS_UNKNOWN', 'AI_SUBJECT_KIND_REQUIRED', 'AI_DATA_CLASS_INCONSISTENT',
  'AI_ACTION_DENIED', 'AI_ACTION_UNKNOWN',
  'AI_AGENT_UNKNOWN', 'AI_AGENT_TENANT_DISABLED', 'AI_MODEL_NOT_APPROVED', 'AI_PHI_NOT_ALLOWED', 'AI_INJECTION_DETECTED',
  'AI_AGENT_DATA_CLASS_NOT_ALLOWED', 'AI_AGENT_EXTERNAL_NOT_ALLOWED',
  'AI_COUNTRY_UNKNOWN', 'AI_COUNTRY_BINDING_MISSING', 'AI_LOCAL_ENDPOINT_NOT_ALLOWED', 'AI_LOCAL_ENDPOINT_OUT_OF_REGION',
  'AI_EXTERNAL_DATA_CLASS_FORBIDDEN', 'AI_REAL_DATA_NOT_ENABLED', 'AI_RESIDENCY_GATE_UNMET', 'AI_EVAL_GATE_REQUIRED',
  'AI_WORKFLOW_NOT_ALLOWED', 'AI_WORKFLOW_FLAG_OFF',
  'AI_EXTERNAL_DEFAULT_OFF', 'AI_ADAPTER_NOT_ALLOWED', 'AI_EXTERNAL_FLAG_OFF', 'AI_COUNTRY_EXTERNAL_NOT_PERMITTED',
  'AI_NON_PATIENT_PERSONAL_REFUSED', 'AI_SUBJECT_REQUIRED', 'PATIENT_CONSENT_AI_REQUIRED',
  'AI_REDACTION_CONFIG_INVALID', 'AI_ATTACHMENT_NOT_REDACTABLE', 'AI_REDACTION_REQUIRED', 'AI_REDACTION_INCOMPLETE',
  'AI_PROVIDER_UNKNOWN', 'AI_EGRESS_NOT_ALLOWED',
  'AI_MARKER_MISSING', 'AI_MODEL_VERSION_MISSING', 'AI_EVIDENCE_MISSING', 'AI_NOT_APPROVED', 'AI_APPROVAL_ORDER',
] as const;
export type AiReasonCode = (typeof AI_REASON_CODES)[number];

/** Static, privacy-free refusal text: ids and reason codes only, never prompt, response or patient text. */
export const AI_REFUSAL_TEXT: Readonly<Record<AiReasonCode, string>> = Object.freeze({
  AI_TENANT_REQUIRED: 'tenant id is required',
  AI_DATA_CLASS_REQUIRED: 'data class is required',
  AI_DATA_CLASS_UNKNOWN: 'data class is not in the ladder',
  AI_SUBJECT_KIND_REQUIRED: 'subject kind is required for this data class',
  AI_DATA_CLASS_INCONSISTENT: 'data class is inconsistent with the subject or identifier carried',
  AI_ACTION_DENIED: 'AI may not perform this eRx action',
  AI_ACTION_UNKNOWN: 'eRx AI action is not on the allow list',
  AI_AGENT_UNKNOWN: 'agent is not registered',
  AI_AGENT_TENANT_DISABLED: 'agent is not enabled for this tenant',
  AI_MODEL_NOT_APPROVED: 'model is not approved for this agent',
  AI_PHI_NOT_ALLOWED: 'agent may not receive patient-linked personal or health data',
  AI_INJECTION_DETECTED: 'prompt-injection pattern in input',
  AI_AGENT_DATA_CLASS_NOT_ALLOWED: 'agent is not registered for this data class',
  AI_AGENT_EXTERNAL_NOT_ALLOWED: 'agent is not allowed to use external adapters',
  AI_COUNTRY_UNKNOWN: 'country is missing, unknown, or differs from the tenant resolved market',
  AI_COUNTRY_BINDING_MISSING: 'country has no recorded production binding for a local adapter',
  AI_LOCAL_ENDPOINT_NOT_ALLOWED: 'declared local endpoint is not on the market operator-hosted allow-list',
  AI_LOCAL_ENDPOINT_OUT_OF_REGION: 'declared local endpoint is outside the market bound cell or region',
  AI_EXTERNAL_DATA_CLASS_FORBIDDEN: 'personal or health data never reaches an external adapter',
  AI_REAL_DATA_NOT_ENABLED: 'non-synthetic data has no recorded founder D3 lift for this workflow, country and class',
  AI_RESIDENCY_GATE_UNMET: 'local personal or health data has no recorded market residency-gate evidence',
  AI_EVAL_GATE_REQUIRED: 'required recorded-rubric evaluation has not passed for this workflow',
  AI_WORKFLOW_NOT_ALLOWED: 'workflow is not registered for this data class or adapter',
  AI_WORKFLOW_FLAG_OFF: 'workflow feature flag is off',
  AI_EXTERNAL_DEFAULT_OFF: 'external providers are off by default',
  AI_ADAPTER_NOT_ALLOWED: 'external adapter is not in the tenant allowed adapters',
  AI_EXTERNAL_FLAG_OFF: 'external provider flag is off',
  AI_COUNTRY_EXTERNAL_NOT_PERMITTED: 'external adapter is not recorded as enabled for this country, class and adapter',
  AI_NON_PATIENT_PERSONAL_REFUSED: 'non-patient personal data has no recorded basis and is refused',
  AI_SUBJECT_REQUIRED: 'patient subject is not resolved',
  PATIENT_CONSENT_AI_REQUIRED: 'AI_PROCESSING consent is not granted for this tenant and patient',
  AI_REDACTION_CONFIG_INVALID: 'redaction configuration is invalid',
  AI_ATTACHMENT_NOT_REDACTABLE: 'attachment cannot be redacted',
  AI_REDACTION_REQUIRED: 'mandatory redaction has not been performed',
  AI_REDACTION_INCOMPLETE: 'a second redaction pass still found an identifier',
  AI_PROVIDER_UNKNOWN: 'AI provider is not registered',
  AI_EGRESS_NOT_ALLOWED: 'redirect to a host outside the allow-list is refused',
  AI_MARKER_MISSING: 'AI-generated draft must carry aiGenerated=true',
  AI_MODEL_VERSION_MISSING: 'model id and version are required',
  AI_EVIDENCE_MISSING: 'evidence provenance is required and must be non-empty',
  AI_NOT_APPROVED: 'a verified licensed clinician must approve an AI draft',
  AI_APPROVAL_ORDER: 'approval predates the draft',
}) as Readonly<Record<AiReasonCode, string>>;

/** Raised by the post-generation eRx assertions and available to callers that prefer exceptions for guard codes. */
export class AiPolicyError extends Error {
  constructor(readonly code: AiReasonCode, message: string = AI_REFUSAL_TEXT[code]) {
    super(message);
    this.name = 'AiPolicyError';
  }
}

/** Configuration error at router/registry load (bad registration, never a request-time refusal). */
export class AiConfigError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'AiConfigError';
  }
}

export type AiCallEvaluation =
  | { allowed: true; adapterKey: string; adapterClass: AiAdapterClass; model: string; redactionRequired: boolean }
  | { allowed: false; code: AiReasonCode; gate: number };
