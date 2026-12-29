/**
 * Q-397 ModelRouter: task class -> ordered candidates (local first, then the Claude/external tier, then the deterministic mock/fixture fallback).
 * Every candidate is evaluated through the full pure pre-call gate; an external candidate on PERSONAL/HEALTH is a hard refusal (failover is not a bypass).
 * Pure and synchronous: no network, no database, no flag values, no product wiring.
 */
import {
  AiConfigError,
  type AiAdapterClass,
  type AiAdapterRegistration,
  type AiCallInput,
  type AiFlagState,
  type AiPolicyRecords,
  type AiReasonCode,
  type AiRedactionEvidence,
  type AiWorkflowRegistration,
} from './ai-types';
import { parseAiProviderConfig, type AiCountryPolicies } from './ai-country-policy';
import { evaluateAiCall, findAdapter, normalizeAdapterClass } from './ai-policy';
import type { E42AgentRegistry } from './ai-e42';

export interface RouterCandidate {
  adapterKey: string;
  model: string;
}

export interface AiRouterRegistration {
  agents: E42AgentRegistry;
  adapters: readonly AiAdapterRegistration[];
  workflows: readonly AiWorkflowRegistration[];
  /** taskClass -> ordered candidate list; normalized at load to local -> external -> mock/fixture. */
  taskClassCandidates: Readonly<Record<string, readonly RouterCandidate[]>>;
}

export interface AiRouterEnvironment {
  /** Raw `providerConfig.ai` for this tenant's resolved market. Absent/empty is "no adapter configured", never a hosted default. */
  providerConfigAi?: unknown;
  /** Server-resolved tenant market. Never taken from the request body. */
  resolvedTenantMarket: string | null;
  flags: AiFlagState;
  records?: Partial<AiPolicyRecords>;
  countryPolicies?: AiCountryPolicies;
  redaction?: AiRedactionEvidence;
}

export interface AiRouteInput {
  agentId: string;
  context: AiCallInput;
  /** User/prompt text screened by E42 for prompt injection; never echoed in a refusal. */
  input?: string;
  redaction?: AiRedactionEvidence;
}

export interface AiCandidateAttempt {
  adapterKey: string;
  adapterClass: AiAdapterClass;
  model: string;
  allowed: boolean;
  code?: AiReasonCode;
  gate?: number;
}

export type AiRouteDecision =
  | { allowed: true; adapterKey: string; adapterClass: AiAdapterClass; model: string; taskClass: string; redactionRequired: boolean; attempts: AiCandidateAttempt[] }
  | { allowed: false; code: AiReasonCode; gate: number; attempts: AiCandidateAttempt[] };

/** local first (0), then the Claude/external tier (1), then the deterministic mock/fixture fallback (2). */
const candidateRank = (adapters: readonly AiAdapterRegistration[], candidate: RouterCandidate): number => {
  const adapter = findAdapter(adapters, candidate.adapterKey);
  const cls = normalizeAdapterClass(adapter?.adapterClass);
  return cls === 'local' ? 0 : cls === 'mock' || cls === 'fixture' ? 2 : 1;
};

export class ModelRouter {
  readonly taskClassCandidates: Readonly<Record<string, readonly RouterCandidate[]>>;
  private readonly registration: AiRouterRegistration;
  private readonly env: AiRouterEnvironment;

  constructor(registration: AiRouterRegistration, env: AiRouterEnvironment) {
    this.registration = registration;
    this.env = env;
    this.validateWorkflowRegistrations();
    // Null-prototype map: taskClass names such as `constructor` or `hasOwnProperty` can never resolve an inherited member.
    const normalized: Record<string, readonly RouterCandidate[]> = Object.create(null) as Record<string, readonly RouterCandidate[]>;
    for (const [taskClass, list] of Object.entries(registration.taskClassCandidates ?? {})) {
      if (!Array.isArray(list)) throw new AiConfigError('AI_ROUTER_CANDIDATES_INVALID', `taskClass ${taskClass} candidates must be an array`);
      for (const c of list) {
        if (!c || typeof c.adapterKey !== 'string' || !c.adapterKey.trim() || typeof c.model !== 'string' || !c.model.trim()) {
          throw new AiConfigError('AI_ROUTER_CANDIDATE_INVALID', `taskClass ${taskClass} has an invalid candidate`);
        }
      }
      // Stable order: registration order is kept inside the same adapter class rank.
      const ordered = list
        .map((c, i) => ({ c: { adapterKey: c.adapterKey.trim(), model: c.model.trim() }, i }))
        .sort((a, b) => candidateRank(registration.adapters, a.c) - candidateRank(registration.adapters, b.c) || a.i - b.i)
        .map((x) => x.c);
      normalized[taskClass] = Object.freeze(ordered);
    }
    this.taskClassCandidates = Object.freeze(normalized);
  }

  /** Policy H8/gate 7: a workflow registration pairing PERSONAL or HEALTH with an external adapter is rejected at registry load. */
  private validateWorkflowRegistrations(): void {
    const seen = new Set<string>();
    for (const w of this.registration.workflows ?? []) {
      if (!w || typeof w.id !== 'string' || !w.id) throw new AiConfigError('AI_WORKFLOW_REGISTRATION_INVALID', 'workflow registration needs an id');
      if (seen.has(w.id)) throw new AiConfigError('AI_WORKFLOW_REGISTRATION_DUPLICATE', `workflow ${w.id} is registered more than once`);
      seen.add(w.id);
      const sensitive = (w.allowedDataClasses ?? []).some((dc) => dc === 'PERSONAL' || dc === 'HEALTH');
      if (!sensitive) continue;
      for (const adapterKey of w.allowedAdapters ?? []) {
        const adapter = findAdapter(this.registration.adapters, adapterKey);
        if (adapter && normalizeAdapterClass(adapter.adapterClass) === 'external') {
          throw new AiConfigError('AI_WORKFLOW_EXTERNAL_CLASS_FORBIDDEN', `workflow ${w.id} pairs PERSONAL/HEALTH with external adapter ${adapterKey}`);
        }
      }
    }
  }

  route(input: AiRouteInput): AiRouteDecision {
    const context: AiCallInput = input.context ?? {};
    const taskClass = typeof context.taskClass === 'string' ? context.taskClass : '';
    const candidates =
      taskClass && Object.prototype.hasOwnProperty.call(this.taskClassCandidates, taskClass) ? this.taskClassCandidates[taskClass] : undefined;
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { allowed: false, code: 'AI_WORKFLOW_NOT_ALLOWED', gate: 1, attempts: [] };
    }

    const reg = this.registration;
    const env = this.env;
    const config = parseAiProviderConfig(env.resolvedTenantMarket, env.providerConfigAi);
    const redaction = input.redaction ?? env.redaction;
    const attempts: AiCandidateAttempt[] = [];

    for (const candidate of candidates) {
      const adapter = findAdapter(reg.adapters, candidate.adapterKey);
      const adapterClass = normalizeAdapterClass(adapter?.adapterClass);
      const result = evaluateAiCall(
        {
          context,
          agentId: input.agentId,
          adapterKey: candidate.adapterKey,
          model: candidate.model,
          input: input.input ?? '',
          resolvedTenantMarket: env.resolvedTenantMarket,
          redaction,
        },
        {
          registries: { agents: reg.agents, adapters: reg.adapters, workflows: reg.workflows },
          config,
          flags: env.flags,
          records: env.records,
          countryPolicies: env.countryPolicies,
        },
      );

      if (result.allowed) {
        attempts.push({ adapterKey: candidate.adapterKey, adapterClass: result.adapterClass, model: candidate.model, allowed: true });
        return {
          allowed: true,
          adapterKey: candidate.adapterKey,
          adapterClass: result.adapterClass,
          model: candidate.model,
          taskClass,
          redactionRequired: result.redactionRequired,
          attempts,
        };
      }

      attempts.push({ adapterKey: candidate.adapterKey, adapterClass, model: candidate.model, allowed: false, code: result.code, gate: result.gate });

      // Hard data-class ceiling: never try a fallback after an external candidate was refused for PERSONAL/HEALTH.
      if (result.code === 'AI_EXTERNAL_DATA_CLASS_FORBIDDEN') {
        return { allowed: false, code: result.code, gate: result.gate, attempts };
      }
    }

    const primary = attempts[0];
    return { allowed: false, code: primary.code as AiReasonCode, gate: primary.gate as number, attempts };
  }
}
