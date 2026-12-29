/**
 * Q-397 pure pre-call AI gate (Q-393 policy section 7.1, gates 1-12, first failing gate supplies the code).
 * Gate 13 (transport egress redirect) is the Q-396 adapter's job and gate 14 (budget reservation) is Q-395's; both are adjacent and not re-implemented here.
 * No network, no database, no text in refusals. Every hop / failover candidate / resume must call this again with the current class and context.
 */
import {
  AI_DATA_CLASSES,
  AI_REFUSAL_TEXT,
  EMPTY_AI_POLICY_RECORDS,
  type AiAdapterClass,
  type AiAdapterRegistration,
  type AiCallContext,
  type AiCallEvaluation,
  type AiCallInput,
  type AiDataClass,
  type AiFlagState,
  type AiPolicyRecords,
  type AiReasonCode,
  type AiRedactionEvidence,
  type AiWorkflowRegistration,
} from './ai-types';
import { aiCountryCode } from './ai-redaction';
import { AI_COUNTRY_POLICIES, aiCountryDefinition, type AiCountryPolicies, type AiProviderConfig } from './ai-country-policy';
import { E42_REASON_CODES, authorizeE42, type E42AgentRegistry } from './ai-e42';
import { checkErxAiAction } from './ai-erx';

export interface AiRegistries {
  agents: E42AgentRegistry;
  adapters: readonly AiAdapterRegistration[];
  workflows: readonly AiWorkflowRegistration[];
}

export interface AiPolicyEnvironment {
  registries: AiRegistries;
  config: AiProviderConfig;
  flags: AiFlagState;
  /** Defaults to EMPTY_AI_POLICY_RECORDS (shipped empty). */
  records?: Partial<AiPolicyRecords>;
  /** Defaults to the shipped AI_COUNTRY_POLICIES (empty operator allow-lists, no AE binding). */
  countryPolicies?: AiCountryPolicies;
}

export interface EvaluateAiCallInput {
  context: AiCallInput;
  agentId: string;
  adapterKey: string;
  model: string;
  /** User/prompt text screened by the E42 injection check; never echoed in a refusal. */
  input?: string;
  /** Server-resolved tenant market (never taken from the request body). */
  resolvedTenantMarket?: string | null;
  redaction?: AiRedactionEvidence;
}

export const d3LiftKey = (workflow: string, country: string, dataClass: AiDataClass): string => `${workflow}|${country}|${dataClass}`;
export const countryExternalKey = (country: string, dataClass: AiDataClass, adapterKey: string): string => `${country}|${dataClass}|${adapterKey}`;
export const aiEvalKey = (workflow: string, country: string): string => `${workflow}|${country}`;

const refused = (code: AiReasonCode, gate: number): AiCallEvaluation => ({ allowed: false, code, gate });

const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;

/** Unknown or invalid declared classes are external at best (policy A3); a declared local is kept local and checked at gate 6. */
export function normalizeAdapterClass(raw: unknown): AiAdapterClass {
  return raw === 'mock' || raw === 'fixture' || raw === 'local' || raw === 'external' ? raw : 'external';
}

export function findWorkflow(workflows: readonly AiWorkflowRegistration[], id: unknown): AiWorkflowRegistration | undefined {
  return typeof id === 'string' && id ? workflows.find((w) => w.id === id) : undefined;
}

export function findAdapter(adapters: readonly AiAdapterRegistration[], key: unknown): AiAdapterRegistration | undefined {
  return typeof key === 'string' && key ? adapters.find((a) => a.key === key) : undefined;
}

const normalizeUrl = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().replace(/\/+$/, '');
  return s || null;
};

const hasKey = (list: readonly string[] | undefined, key: string): boolean => Array.isArray(list) && list.includes(key);

/**
 * Evaluate gates 1-12 for ONE candidate adapter/model. First failing gate wins. `allowed` carries only the adapter identity and whether
 * the caller must perform mandatory redaction (D1); no payload is sent here.
 */
export function evaluateAiCall(input: EvaluateAiCallInput, env: AiPolicyEnvironment): AiCallEvaluation {
  const c: AiCallInput = input.context ?? {};
  const reg = env.registries;
  const rec: Partial<AiPolicyRecords> = env.records ?? EMPTY_AI_POLICY_RECORDS;
  const flags = env.flags ?? ({} as AiFlagState);

  // Gate 1: context, class, subject kind, workflow registered, adapter key known.
  if (!nonEmpty(c.tenantId)) return refused('AI_TENANT_REQUIRED', 1);
  const tenantId = c.tenantId as string;
  const rawClass = c.dataClass;
  if (rawClass === undefined || rawClass === null || (typeof rawClass === 'string' && rawClass.trim() === '')) return refused('AI_DATA_CLASS_REQUIRED', 1);
  if (typeof rawClass !== 'string' || !(AI_DATA_CLASSES as readonly string[]).includes(rawClass)) return refused('AI_DATA_CLASS_UNKNOWN', 1);
  const dataClass = rawClass as AiDataClass;
  const subjectKind = typeof c.subjectKind === 'string' ? c.subjectKind : undefined;
  if ((dataClass === 'PERSONAL' || dataClass === 'HEALTH') && subjectKind !== 'PATIENT' && subjectKind !== 'NON_PATIENT') {
    return refused('AI_SUBJECT_KIND_REQUIRED', 1);
  }
  const workflow = findWorkflow(reg.workflows, c.workflow);
  if (!workflow) return refused('AI_WORKFLOW_NOT_ALLOWED', 1);
  const adapter = findAdapter(reg.adapters, input.adapterKey);
  if (!adapter) return refused('AI_PROVIDER_UNKNOWN', 1);
  const adapterClass = normalizeAdapterClass(adapter.adapterClass);

  // Gate 2: class consistency.
  const carriesPatientId = nonEmpty(c.patientId) || nonEmpty(c.subject?.patientId);
  if ((dataClass === 'SYNTHETIC' || dataClass === 'NON_PERSONAL') && (carriesPatientId || subjectKind === 'PATIENT')) {
    return refused('AI_DATA_CLASS_INCONSISTENT', 2);
  }

  // Gate 3: eRx AI action guard (pre-call; post-generation marker/approval are assertDraft* helpers).
  if (workflow.erx) {
    const action = checkErxAiAction(c.erxAction);
    if (!action.allowed) return refused(action.code as AiReasonCode, 3);
  }

  // Gate 4: E42 authorize rules, then the adapter's supported model list.
  const containsPhi = (dataClass === 'PERSONAL' || dataClass === 'HEALTH') && subjectKind === 'PATIENT';
  const verdict = authorizeE42(reg.agents, {
    agentId: input.agentId,
    tenantId,
    model: input.model,
    input: typeof input.input === 'string' ? input.input : '',
    containsPhi,
  });
  if (!verdict.ok) return refused(E42_REASON_CODES[verdict.reason], 4);
  if (!Array.isArray(adapter.models) || !adapter.models.includes(input.model)) return refused('AI_MODEL_NOT_APPROVED', 4);
  // Additive E42 agent restrictions (policy 9.2), enforced here in the gate so direct evaluateAiCall and ModelRouter candidates share one path.
  // Conservative defaults: absent/empty allowedDataClasses authorises no class; absent/false allowExternal authorises no external adapter.
  const agent = reg.agents.get(input.agentId);
  if (!agent) return refused('AI_AGENT_UNKNOWN', 4);
  const allowedAgentClasses = Array.isArray(agent.allowedDataClasses) ? agent.allowedDataClasses : [];
  if (!allowedAgentClasses.includes(dataClass)) return refused('AI_AGENT_DATA_CLASS_NOT_ALLOWED', 4);

  // Gate 5: country must be EG/AE and equal the server-resolved tenant market for any non-mock/fixture adapter;
  // a declared local adapter additionally requires a production binding for the market.
  const ctxCountry = aiCountryCode(c.country);
  const marketCountry = aiCountryCode(input.resolvedTenantMarket);
  const country: string = ctxCountry ?? (typeof c.country === 'string' ? c.country.trim().toUpperCase() : '');
  const policies = env.countryPolicies ?? AI_COUNTRY_POLICIES;
  if (adapterClass !== 'mock' && adapterClass !== 'fixture') {
    if (!ctxCountry || !marketCountry || ctxCountry !== marketCountry) return refused('AI_COUNTRY_UNKNOWN', 5);
    if (adapterClass === 'local') {
      const def = aiCountryDefinition(ctxCountry, policies);
      if (!def || !def.productionBinding) return refused('AI_COUNTRY_BINDING_MISSING', 5);
    }
  }

  // Gate 6: adapter classification; a declared local mismatch refuses and is never silently reclassified external.
  if (adapterClass === 'local') {
    const def = ctxCountry ? aiCountryDefinition(ctxCountry, policies) : null;
    const binding = def?.productionBinding ?? null;
    const url = normalizeUrl(adapter.baseUrl);
    const listed = url ? def?.operatorHostedEndpoints.find((e) => normalizeUrl(e.baseUrl) === url) : undefined;
    if (!listed) return refused('AI_LOCAL_ENDPOINT_NOT_ALLOWED', 6);
    if (!binding || listed.region !== binding.region || listed.cell !== binding.cell) return refused('AI_LOCAL_ENDPOINT_OUT_OF_REGION', 6);
  }

  // Gate 7: hard class ceiling, before workflow class/adapter set, flags, config and redaction.
  if (adapterClass === 'external' && (dataClass === 'PERSONAL' || dataClass === 'HEALTH')) return refused('AI_EXTERNAL_DATA_CLASS_FORBIDDEN', 7);

  // Gate 8: real-data gate (founder D3 + country residency evidence + clinical evaluation).
  if (dataClass !== 'SYNTHETIC') {
    if (!hasKey(rec.d3Lifts, d3LiftKey(workflow.id, country, dataClass))) return refused('AI_REAL_DATA_NOT_ENABLED', 8);
    if ((dataClass === 'PERSONAL' || dataClass === 'HEALTH') && adapterClass === 'local' && !hasKey(rec.residencyGateCountries, country)) {
      return refused('AI_RESIDENCY_GATE_UNMET', 8);
    }
    if (dataClass === 'HEALTH' && !hasKey(rec.clinicalEvalPassed, aiEvalKey(workflow.id, country))) return refused('AI_EVAL_GATE_REQUIRED', 8);
  }

  // Gate 9: workflow registration set and feature flags (master interface flag + the workflow's own flag).
  if (!Array.isArray(workflow.allowedDataClasses) || !workflow.allowedDataClasses.includes(dataClass)) return refused('AI_WORKFLOW_NOT_ALLOWED', 9);
  if (!Array.isArray(workflow.allowedAdapters) || !workflow.allowedAdapters.includes(input.adapterKey)) return refused('AI_WORKFLOW_NOT_ALLOWED', 9);
  if (flags.aiInterface !== true || flags.workflowFlags?.[workflow.flagKey] !== true) return refused('AI_WORKFLOW_FLAG_OFF', 9);

  // Gate 10: external enablement, default false. Agent-level permission is checked first: an agent without literal allowExternal === true never reaches
  // an external adapter, whatever the tenant config or records say (policy 9.2 conservative default).
  if (adapterClass === 'external') {
    if (agent.allowExternal !== true) return refused('AI_AGENT_EXTERNAL_NOT_ALLOWED', 10);
    if (env.config.externalAllowed !== true) return refused('AI_EXTERNAL_DEFAULT_OFF', 10);
    if (!hasKey(env.config.allowedAdapters, input.adapterKey)) return refused('AI_ADAPTER_NOT_ALLOWED', 10);
    if (flags.aiExternalProviders !== true) return refused('AI_EXTERNAL_FLAG_OFF', 10);
    if (!hasKey(rec.externalEnablement, countryExternalKey(country, dataClass, input.adapterKey))) return refused('AI_COUNTRY_EXTERNAL_NOT_PERMITTED', 10);
    if (!hasKey(rec.externalEvalPassed, aiEvalKey(workflow.id, country))) return refused('AI_EVAL_GATE_REQUIRED', 10);
  }

  // Gate 11: consent and subject for PERSONAL/HEALTH on every adapter.
  if (dataClass === 'PERSONAL' || dataClass === 'HEALTH') {
    if (subjectKind === 'NON_PATIENT') return refused('AI_NON_PATIENT_PERSONAL_REFUSED', 11);
    const subj = c.subject;
    if (subj?.resolved !== true || !nonEmpty(subj?.patientId)) return refused('AI_SUBJECT_REQUIRED', 11);
    const consent = c.consent;
    // Consent must be granted for this tenant AND bound to the resolved patient; a missing patientId on the consent record is refused.
    if (!consent || consent.granted !== true || consent.tenantId !== tenantId || consent.patientId !== subj.patientId) {
      return refused('PATIENT_CONSENT_AI_REQUIRED', 11);
    }
  }

  // Gate 12: mandatory redaction precondition (external always; local without authorisedForPhi true).
  const redactionRequired = adapterClass === 'external' || (adapterClass === 'local' && adapter.authorisedForPhi !== true);
  if (redactionRequired) {
    if (env.config.redactionConfigValid === false) return refused('AI_REDACTION_CONFIG_INVALID', 12);
    if (input.redaction?.attachmentRedactable === false) return refused('AI_ATTACHMENT_NOT_REDACTABLE', 12);
    if (input.redaction?.performed !== true) return refused('AI_REDACTION_REQUIRED', 12);
    if (input.redaction?.residualClean !== true) return refused('AI_REDACTION_INCOMPLETE', 12);
  }

  return { allowed: true, adapterKey: input.adapterKey, adapterClass, model: input.model, redactionRequired };
}

/** Static refusal text by code (safe to show to an operator; never contains prompt/response text). */
export const aiRefusalText = (code: AiReasonCode): string => AI_REFUSAL_TEXT[code];

