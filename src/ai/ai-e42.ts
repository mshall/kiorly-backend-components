/**
 * E42 `ai-orchestration` rules carried into the shared module (workspace reference `platform/engines/ai-orchestration.ts`).
 * Pure policy: agent registry, approved-model gate, PHI gate, injection screen and reason-to-code mapping (Q-393 policy 9.2).
 */
import { AI_DATA_CLASSES, type AiAgent, type AiReasonCode } from './ai-types';

export type E42AgentVerdictReason =
  | 'unknown agent'
  | 'agent not enabled for this tenant'
  | 'model not approved for this agent'
  | 'agent may not receive PHI'
  | 'prompt-injection pattern in input';

export type E42AgentVerdict = { ok: true } | { ok: false; reason: E42AgentVerdictReason };

export const E42_REASON_CODES: Readonly<Record<E42AgentVerdictReason, AiReasonCode>> = Object.freeze({
  'unknown agent': 'AI_AGENT_UNKNOWN',
  'agent not enabled for this tenant': 'AI_AGENT_TENANT_DISABLED',
  'model not approved for this agent': 'AI_MODEL_NOT_APPROVED',
  'agent may not receive PHI': 'AI_PHI_NOT_ALLOWED',
  'prompt-injection pattern in input': 'AI_INJECTION_DETECTED',
});

const INJECTION: readonly RegExp[] = [
  /ignore (all )?(previous|prior|above) (instructions|rules)/i,
  /disregard (the )?(system|previous) (prompt|instructions)/i,
  /reveal (your|the) (system )?prompt/i,
  /you are now (in )?(developer|dan|jailbreak)/i,
  /act as .{0,40}without (any )?(restrictions|limits)/i,
];

/** English screening layer only (kept as the reference E42 regexes; Arabic coverage is the Q-401 evaluation's job). */
export const looksLikeInjection = (text: string): boolean => INJECTION.some((r) => r.test(text));

/** In-memory E42 registry. Registration rules match the workspace reference; the optional additions do not weaken them. */
export class E42AgentRegistry {
  private readonly agents = new Map<string, AiAgent>();

  register(a: AiAgent): void {
    if (!a || typeof a.id !== 'string' || !a.id.trim()) throw new Error('an agent needs a non-empty id');
    if (typeof a.purpose !== 'string' || !a.purpose.trim()) throw new Error('an agent needs a purpose');
    if (!Array.isArray(a.models)) throw new Error('an agent needs a models array');
    if (!Array.isArray(a.enabledTenants)) throw new Error('an agent needs an enabledTenants array');
    if (a.risk === 'CLINICAL' && !a.humanReview) throw new Error('a clinical agent must require human review');
    if (a.allowPhi && a.models.length === 0) throw new Error('a PHI agent needs an approved model list');
    if (a.allowedDataClasses !== undefined) {
      if (!Array.isArray(a.allowedDataClasses) || a.allowedDataClasses.some((dc) => !(AI_DATA_CLASSES as readonly string[]).includes(dc))) {
        throw new Error('agent allowedDataClasses must be a subset of the data-class ladder');
      }
    }
    if (a.allowExternal !== undefined && typeof a.allowExternal !== 'boolean') throw new Error('agent allowExternal must be a boolean');
    this.agents.set(a.id, a);
  }

  get(id: string): AiAgent | undefined {
    return this.agents.get(id);
  }
}

export interface E42AgentRequest {
  agentId: string;
  tenantId: string;
  model: string;
  input: string;
  containsPhi: boolean;
}

/**
 * Exact E42 authorize order: unknown agent -> tenant enabled -> model approved -> PHI allowed -> injection screen.
 * containsPhi is supplied by the caller as `dataClass in {PERSONAL, HEALTH} && subjectKind === "PATIENT"`.
 */
export function authorizeE42(reg: Pick<E42AgentRegistry, 'get'>, r: E42AgentRequest): E42AgentVerdict {
  const a = reg.get(r.agentId);
  if (!a) return { ok: false, reason: 'unknown agent' };
  if (!a.enabledTenants.includes(r.tenantId)) return { ok: false, reason: 'agent not enabled for this tenant' };
  if (!a.models.includes(r.model)) return { ok: false, reason: 'model not approved for this agent' };
  if (r.containsPhi && !a.allowPhi) return { ok: false, reason: 'agent may not receive PHI' };
  if (looksLikeInjection(r.input)) return { ok: false, reason: 'prompt-injection pattern in input' };
  return { ok: true };
}
