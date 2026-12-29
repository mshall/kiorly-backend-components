/**
 * Q-591 red-first regression tests for kimi's CHANGES_REQUESTED on BC PR 251 at 77a4b0b4:
 * B1 agent allowedDataClasses / allowExternal enforcement (false/true/absent), B2 prototype-chain taskClass lookup,
 * N1 workflow parse / registry validation, N2 consent-patient binding, N3 redaction pattern length cap.
 * Synthetic fixtures only; pure and synchronous; no network.
 */
import {
  AI_COUNTRY_POLICIES,
  AI_REFUSAL_TEXT,
  AI_REASON_CODES,
  EMPTY_AI_POLICY_RECORDS,
  E42AgentRegistry,
  ModelRouter,
  aiEvalKey,
  countryExternalKey,
  d3LiftKey,
  evaluateAiCall,
  parseAiProviderConfig,
  type AiAdapterRegistration,
  type AiAgent,
  type AiCallInput,
  type AiCountryPolicies,
  type AiFlagState,
  type AiPolicyRecords,
  type AiRedactionEvidence,
  type AiWorkflowRegistration,
} from './ai-public';

const ALL_CLASSES = ['SYNTHETIC', 'NON_PERSONAL', 'PERSONAL', 'HEALTH'] as const;

const BASE_AGENT: AiAgent = {
  id: 'assistant',
  purpose: 'Synthetic Q-591 regression assistant',
  risk: 'LOW',
  models: ['local-small', 'claude-haiku-5-5', 'mock-deterministic'],
  allowPhi: true,
  enabledTenants: ['tenant-a'],
  humanReview: false,
  allowedDataClasses: [...ALL_CLASSES],
  allowExternal: true,
};

const ADAPTERS: AiAdapterRegistration[] = [
  { key: 'local-vllm', adapterClass: 'local', models: ['local-small'], baseUrl: 'https://ai.operator.test/v1', authorisedForPhi: true },
  { key: 'claude', adapterClass: 'external', models: ['claude-haiku-5-5'] },
  { key: 'mock', adapterClass: 'mock', models: ['mock-deterministic'] },
];

const POLICIES: AiCountryPolicies = {
  EG: { ...AI_COUNTRY_POLICIES.EG, operatorHostedEndpoints: [{ baseUrl: 'https://ai.operator.test/v1', cell: 'frankfurt', region: 'eu-central-1' }] },
  AE: { ...AI_COUNTRY_POLICIES.AE, operatorHostedEndpoints: [] },
};

const ALL_ON: AiFlagState = { aiInterface: true, aiExternalProviders: true, workflowFlags: { ai_assistant: true } };
const EMPTY = EMPTY_AI_POLICY_RECORDS;
const records = (over: Partial<AiPolicyRecords> = {}): AiPolicyRecords => ({ ...EMPTY, ...over });
const healthRecords = (): AiPolicyRecords =>
  records({
    d3Lifts: [d3LiftKey('assistant', 'EG', 'HEALTH'), d3LiftKey('assistant', 'EG', 'PERSONAL')],
    residencyGateCountries: ['EG'],
    clinicalEvalPassed: [aiEvalKey('assistant', 'EG')],
    externalEvalPassed: [aiEvalKey('assistant', 'EG')],
  });
const externalRecords = (): AiPolicyRecords =>
  records({ externalEnablement: [countryExternalKey('EG', 'SYNTHETIC', 'claude')], externalEvalPassed: [aiEvalKey('assistant', 'EG')] });

const agents = (over: Partial<AiAgent> = {}): E42AgentRegistry => {
  const r = new E42AgentRegistry();
  r.register({ ...BASE_AGENT, ...over });
  return r;
};

const INTERNAL_WORKFLOW: AiWorkflowRegistration = { id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: [...ALL_CLASSES], allowedAdapters: ['local-vllm', 'mock'] };
const EXTERNAL_WORKFLOW: AiWorkflowRegistration = { id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC', 'NON_PERSONAL'], allowedAdapters: ['claude'] };

const CTX: AiCallInput = {
  tenantId: 'tenant-a',
  country: 'EG',
  workflow: 'assistant',
  taskClass: 'CHAT',
  dataClass: 'SYNTHETIC',
  subjectKind: 'NONE',
  promptId: 'assistant.system',
  promptVersion: '1',
  requestId: 'req-1',
  actor: 'user-1',
  patientId: null,
};
const HEALTH_CTX: AiCallInput = {
  ...CTX,
  dataClass: 'HEALTH',
  subjectKind: 'PATIENT',
  patientId: 'pat_test_1',
  subject: { patientId: 'pat_test_1', resolved: true },
  consent: { granted: true, tenantId: 'tenant-a', patientId: 'pat_test_1' },
};

interface EvalOverrides {
  ctx?: AiCallInput;
  agent?: E42AgentRegistry;
  adapterKey?: string;
  model?: string;
  workflows?: AiWorkflowRegistration[];
  records?: AiPolicyRecords;
  redaction?: AiRedactionEvidence;
}
const evaluate = (o: EvalOverrides = {}) =>
  evaluateAiCall(
    {
      context: o.ctx ?? CTX,
      agentId: 'assistant',
      adapterKey: o.adapterKey ?? 'local-vllm',
      model: o.model ?? 'local-small',
      input: '',
      resolvedTenantMarket: 'EG',
      redaction: o.redaction,
    },
    {
      registries: { agents: o.agent ?? agents(), adapters: ADAPTERS, workflows: o.workflows ?? [INTERNAL_WORKFLOW] },
      config: parseAiProviderConfig('EG', { baseUrl: 'https://ai.operator.test/v1', allowedAdapters: ['local-vllm', 'claude', 'mock'], externalAllowed: false }),
      flags: ALL_ON,
      records: o.records ?? EMPTY,
      countryPolicies: POLICIES,
    },
  );

const evaluateExternal = (agent: E42AgentRegistry, redaction: AiRedactionEvidence = { performed: true, residualClean: true }) =>
  evaluateAiCall(
    {
      context: CTX,
      agentId: 'assistant',
      adapterKey: 'claude',
      model: 'claude-haiku-5-5',
      input: '',
      resolvedTenantMarket: 'EG',
      redaction,
    },
    {
      registries: { agents: agent, adapters: ADAPTERS, workflows: [EXTERNAL_WORKFLOW] },
      config: parseAiProviderConfig('EG', { externalAllowed: true, allowedAdapters: ['claude'] }),
      flags: ALL_ON,
      records: externalRecords(),
      countryPolicies: POLICIES,
    },
  );

const routerEnv = (over: Partial<{ records: AiPolicyRecords; providerConfigAi: unknown }> = {}) => ({
  providerConfigAi: over.providerConfigAi ?? { externalAllowed: true, allowedAdapters: ['claude', 'local-vllm', 'mock'], baseUrl: 'https://ai.operator.test/v1', model: 'local-small' },
  resolvedTenantMarket: 'EG',
  flags: ALL_ON,
  records: over.records ?? externalRecords(),
  countryPolicies: POLICIES,
  redaction: { performed: true, residualClean: true } as AiRedactionEvidence,
});

describe('Q-591 B1: agent allowedDataClasses is enforced at gate 4 for direct evaluateAiCall', () => {
  it('refuses HEALTH when the agent declares allowedDataClasses without HEALTH', () => {
    const r = evaluate({ ctx: HEALTH_CTX, agent: agents({ allowedDataClasses: ['SYNTHETIC'] }), records: healthRecords() });
    expect(r).toMatchObject({ allowed: false, code: 'AI_AGENT_DATA_CLASS_NOT_ALLOWED', gate: 4 });
  });

  it('allows HEALTH when the agent explicitly declares HEALTH and all other gates pass', () => {
    const r = evaluate({ ctx: HEALTH_CTX, agent: agents({ allowedDataClasses: ['SYNTHETIC', 'HEALTH'] }), records: healthRecords() });
    expect(r).toMatchObject({ allowed: true, adapterKey: 'local-vllm', adapterClass: 'local' });
  });

  it('fails closed when allowedDataClasses is absent or empty (conservative default: no class authorised)', () => {
    for (const allowedDataClasses of [undefined, []] as const) {
      const r = evaluate({ ctx: HEALTH_CTX, agent: agents({ allowedDataClasses: allowedDataClasses as never }), records: healthRecords() });
      expect(r).toMatchObject({ allowed: false, code: 'AI_AGENT_DATA_CLASS_NOT_ALLOWED', gate: 4 });
    }
    const synthetic = evaluate({ agent: agents({ allowedDataClasses: undefined as never }) });
    expect(synthetic).toMatchObject({ allowed: false, code: 'AI_AGENT_DATA_CLASS_NOT_ALLOWED', gate: 4 });
  });

  it('has a stable additive code and privacy-free refusal text for the data-class restriction', () => {
    expect(AI_REASON_CODES).toContain('AI_AGENT_DATA_CLASS_NOT_ALLOWED');
    expect(AI_REFUSAL_TEXT.AI_AGENT_DATA_CLASS_NOT_ALLOWED).toMatch(/data class/i);
  });
});

describe('Q-591 B1: agent allowExternal requires literal true for external adapters at gate 10', () => {
  it('refuses allowExternal false on an otherwise fully enabled external SYNTHETIC call', () => {
    const r = evaluateExternal(agents({ allowExternal: false }));
    expect(r).toMatchObject({ allowed: false, code: 'AI_AGENT_EXTERNAL_NOT_ALLOWED', gate: 10 });
  });

  it('fails closed when allowExternal is absent (conservative default: no external)', () => {
    const r = evaluateExternal(agents({ allowExternal: undefined as never }));
    expect(r).toMatchObject({ allowed: false, code: 'AI_AGENT_EXTERNAL_NOT_ALLOWED', gate: 10 });
  });

  it('allows the external call only with allowExternal literal true and all other gates passing', () => {
    const r = evaluateExternal(agents({ allowExternal: true }));
    expect(r).toMatchObject({ allowed: true, adapterKey: 'claude', adapterClass: 'external', redactionRequired: true });
  });

  it('does not affect a local SYNTHETIC call when allowExternal is false', () => {
    const r = evaluate({ agent: agents({ allowExternal: false }) });
    expect(r).toMatchObject({ allowed: true, adapterKey: 'local-vllm', adapterClass: 'local' });
  });

  it('the gate 7 hard ceiling still wins for external HEALTH even when allowExternal is false/absent', () => {
    for (const allowExternal of [false, undefined] as const) {
      const r = evaluate({
        ctx: HEALTH_CTX,
        agent: agents({ allowExternal: allowExternal as never, allowedDataClasses: [...ALL_CLASSES] }),
        adapterKey: 'claude',
        model: 'claude-haiku-5-5',
        workflows: [{ id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC', 'HEALTH'], allowedAdapters: ['claude'] }],
        records: { ...healthRecords(), externalEnablement: [countryExternalKey('EG', 'HEALTH', 'claude')] },
        redaction: { performed: true, residualClean: true },
      });
      expect(r).toMatchObject({ allowed: false, code: 'AI_EXTERNAL_DATA_CLASS_FORBIDDEN', gate: 7 });
    }
  });

  it('has a stable additive code and privacy-free refusal text for the external restriction', () => {
    expect(AI_REASON_CODES).toContain('AI_AGENT_EXTERNAL_NOT_ALLOWED');
    expect(AI_REFUSAL_TEXT.AI_AGENT_EXTERNAL_NOT_ALLOWED).toMatch(/external/i);
  });
});

describe('Q-591 B1: ModelRouter enforces both agent restrictions on every candidate', () => {
  it('kimi probe 1: allowExternal false refuses the external claude candidate instead of returning allowed external', () => {
    const router = new ModelRouter(
      {
        agents: agents({ allowExternal: false }),
        adapters: ADAPTERS,
        workflows: [EXTERNAL_WORKFLOW],
        taskClassCandidates: { CHAT: [{ adapterKey: 'claude', model: 'claude-haiku-5-5' }] },
      },
      routerEnv(),
    );
    const decision = router.route({ agentId: 'assistant', context: CTX });
    expect(decision).toMatchObject({ allowed: false, code: 'AI_AGENT_EXTERNAL_NOT_ALLOWED', gate: 10 });
    if (!decision.allowed) {
      expect(decision.attempts).toMatchObject([{ adapterKey: 'claude', adapterClass: 'external', allowed: false, code: 'AI_AGENT_EXTERNAL_NOT_ALLOWED', gate: 10 }]);
    }
  });

  it('kimi probe 2: allowedDataClasses [SYNTHETIC] refuses the HEALTH local-vllm candidate', () => {
    const router = new ModelRouter(
      {
        agents: agents({ allowedDataClasses: ['SYNTHETIC'] }),
        adapters: ADAPTERS,
        workflows: [INTERNAL_WORKFLOW],
        taskClassCandidates: { CHAT: [{ adapterKey: 'local-vllm', model: 'local-small' }] },
      },
      routerEnv({ records: healthRecords(), providerConfigAi: { allowedAdapters: ['local-vllm'], baseUrl: 'https://ai.operator.test/v1' } }),
    );
    const decision = router.route({ agentId: 'assistant', context: HEALTH_CTX });
    expect(decision).toMatchObject({ allowed: false, code: 'AI_AGENT_DATA_CLASS_NOT_ALLOWED', gate: 4 });
    if (!decision.allowed) {
      expect(decision.attempts).toMatchObject([{ adapterKey: 'local-vllm', allowed: false, code: 'AI_AGENT_DATA_CLASS_NOT_ALLOWED', gate: 4 }]);
    }
  });

  it('a router with explicit allowExternal true and all classes authorised keeps the healthy external/local controls allowed', () => {
    const router = new ModelRouter(
      {
        agents: agents(),
        adapters: ADAPTERS,
        workflows: [EXTERNAL_WORKFLOW],
        taskClassCandidates: { CHAT: [{ adapterKey: 'claude', model: 'claude-haiku-5-5' }] },
      },
      routerEnv(),
    );
    expect(router.route({ agentId: 'assistant', context: CTX })).toMatchObject({ allowed: true, adapterKey: 'claude', adapterClass: 'external' });
  });
});

describe('Q-591 B2: prototype-chain taskClass names are refused, never thrown', () => {
  const router = new ModelRouter(
    {
      agents: agents(),
      adapters: ADAPTERS,
      workflows: [INTERNAL_WORKFLOW],
      taskClassCandidates: { CHAT: [{ adapterKey: 'local-vllm', model: 'local-small' }] },
    },
    routerEnv({ providerConfigAi: { allowedAdapters: ['local-vllm'], baseUrl: 'https://ai.operator.test/v1' } }),
  );

  it.each(['constructor', 'hasOwnProperty', 'toString', 'valueOf', '__proto__', 'prototype'])('taskClass %p returns AI_WORKFLOW_NOT_ALLOWED (gate 1, no attempts) without throwing', (taskClass) => {
    let decision: ReturnType<ModelRouter['route']> | undefined;
    expect(() => { decision = router.route({ agentId: 'assistant', context: { ...CTX, taskClass } }); }).not.toThrow();
    expect(decision).toMatchObject({ allowed: false, code: 'AI_WORKFLOW_NOT_ALLOWED', gate: 1 });
    if (decision && !decision.allowed) expect(decision.attempts).toEqual([]);
  });
});

describe('Q-591 N1: workflow parsing and agent registry validation are prototype-safe and fail closed', () => {
  it('a JSON own __proto__/constructor workflow key neither pollutes nor mutates the parsed prototype; real entries still parse', () => {
    const raw = JSON.parse('{"workflows":{"__proto__":{"model":"polluted-model"},"constructor":{"model":"ctor-model"},"app":{"model":"local-small"}}}');
    const r = parseAiProviderConfig('EG', raw);
    expect(Object.getPrototypeOf(r.workflows)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).model).toBeUndefined();
    expect(({} as Record<string, unknown>)['polluted-model']).toBeUndefined();
    expect(r.workflows.app).toEqual({ model: 'local-small' });
  });

  it('E42AgentRegistry.register refuses invalid allowedDataClasses, non-boolean allowExternal and empty ids', () => {
    const register = (a: Partial<AiAgent>) => () => agents(a);
    expect(register({ id: '' })).toThrow();
    expect(register({ allowedDataClasses: ['ANONYMOUS'] as never })).toThrow();
    expect(register({ allowedDataClasses: 'SYNTHETIC' as never })).toThrow();
    expect(register({ allowExternal: 'yes' as never })).toThrow();
    // Valid optional states still register; enforcement happens in the gate.
    expect(register({ allowedDataClasses: undefined, allowExternal: undefined })).not.toThrow();
  });
});

describe('Q-591 N2: AI_PROCESSING consent is bound to the resolved patient subject', () => {
  it('a consent row for a different patientId is refused PATIENT_CONSENT_AI_REQUIRED', () => {
    const r = evaluate({
      ctx: { ...HEALTH_CTX, consent: { granted: true, tenantId: 'tenant-a', patientId: 'pat_test_2' } },
      agent: agents(),
      records: healthRecords(),
    });
    expect(r).toMatchObject({ allowed: false, code: 'PATIENT_CONSENT_AI_REQUIRED', gate: 11 });
  });

  it('a consent record without a patientId binding is refused PATIENT_CONSENT_AI_REQUIRED', () => {
    const r = evaluate({
      ctx: { ...HEALTH_CTX, consent: { granted: true, tenantId: 'tenant-a' } },
      agent: agents(),
      records: healthRecords(),
    });
    expect(r).toMatchObject({ allowed: false, code: 'PATIENT_CONSENT_AI_REQUIRED', gate: 11 });
  });
});

describe('Q-591 N3: redaction override regex length is capped', () => {
  it('refuses a redaction override pattern longer than 512 characters as AI_REDACTION_CONFIG_INVALID facts', () => {
    const longPattern = 'a'.repeat(513);
    const r = parseAiProviderConfig('EG', { redaction: { namePattern: longPattern } });
    expect(r.redactionConfigValid).toBe(false);
    expect(r.invalidRedactionPatterns).toContain('namePattern');
    expect(parseAiProviderConfig('EG', { redaction: { namePattern: 'a'.repeat(512) } }).redactionConfigValid).toBe(true);
  });
});
