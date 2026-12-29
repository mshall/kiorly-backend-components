/**
 * Q-397 red-first tests: ModelRouter task-class candidate routing, local-first order, E42 authorization per candidate,
 * data-class hard refusal for external failover, country config, default-off flags and no-network behaviour.
 * Deterministic pure routing over synthetic fixtures only.
 */
import {
  AI_COUNTRY_POLICIES,
  EMPTY_AI_POLICY_RECORDS,
  E42AgentRegistry,
  ModelRouter,
  aiEvalKey,
  countryExternalKey,
  parseAiProviderConfig,
  type AiAdapterRegistration,
  type AiAgent,
  type AiCallInput,
  type AiCountryPolicies,
  type AiFlagState,
  type AiPolicyRecords,
  type AiRouterEnvironment,
  type AiRouterRegistration,
  type AiWorkflowRegistration,
  type RouterCandidate,
  AiConfigError,
} from './ai-public';

const AGENT: AiAgent = {
  id: 'assistant',
  purpose: 'Synthetic test assistant for ModelRouter red-first tests',
  risk: 'LOW',
  models: ['local-small', 'claude-haiku-5-5', 'mock-deterministic'],
  allowPhi: true,
  enabledTenants: ['tenant-a'],
  humanReview: false,
  allowedDataClasses: ['SYNTHETIC', 'NON_PERSONAL', 'PERSONAL', 'HEALTH'],
  allowExternal: true,
};

const ADAPTERS: AiAdapterRegistration[] = [
  { key: 'local-vllm', adapterClass: 'local', models: ['local-small'], baseUrl: 'https://ai.operator.test/v1', authorisedForPhi: true },
  { key: 'claude', adapterClass: 'external', models: ['claude-haiku-5-5'] },
  { key: 'mock', adapterClass: 'mock', models: ['mock-deterministic'] },
];

const POLICIES: AiCountryPolicies = {
  EG: {
    ...AI_COUNTRY_POLICIES.EG,
    operatorHostedEndpoints: [{ baseUrl: 'https://ai.operator.test/v1', cell: 'frankfurt', region: 'eu-central-1' }],
  },
  AE: { ...AI_COUNTRY_POLICIES.AE, operatorHostedEndpoints: [] },
};

const ALL_ON: AiFlagState = { aiInterface: true, aiExternalProviders: true, workflowFlags: { ai_assistant: true } };
const records = (over: Partial<AiPolicyRecords> = {}): AiPolicyRecords => ({ ...EMPTY_AI_POLICY_RECORDS, ...over });
const healthRecords = (): AiPolicyRecords =>
  records({
    d3Lifts: [
      'assistant|EG|PERSONAL',
      'assistant|EG|HEALTH',
    ],
    residencyGateCountries: ['EG'],
    clinicalEvalPassed: [aiEvalKey('assistant', 'EG')],
    externalEvalPassed: [aiEvalKey('assistant', 'EG')],
  });
const syntheticExternalRecords = (): AiPolicyRecords =>
  records({ externalEnablement: [countryExternalKey('EG', 'SYNTHETIC', 'claude')], externalEvalPassed: [aiEvalKey('assistant', 'EG')] });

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

const agents = (over: Partial<AiAgent> = {}): E42AgentRegistry => {
  const r = new E42AgentRegistry();
  r.register({ ...AGENT, ...over });
  return r;
};

const env = (over: Partial<AiRouterEnvironment> = {}): AiRouterEnvironment => ({
  providerConfigAi: { baseUrl: 'https://ai.operator.test/v1', model: 'local-small', allowedAdapters: ['local-vllm', 'mock'] },
  resolvedTenantMarket: 'EG',
  flags: ALL_ON,
  records: EMPTY_AI_POLICY_RECORDS,
  countryPolicies: POLICIES,
  ...over,
});

const registration = (over: Partial<AiRouterRegistration> = {}): AiRouterRegistration => ({
  agents: agents(),
  adapters: ADAPTERS,
  workflows: [
    { id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC', 'NON_PERSONAL'], allowedAdapters: ['local-vllm', 'claude', 'mock'] },
  ],
  taskClassCandidates: {
    CHAT: [
      { adapterKey: 'claude', model: 'claude-haiku-5-5' },
      { adapterKey: 'local-vllm', model: 'local-small' },
      { adapterKey: 'mock', model: 'mock-deterministic' },
    ],
  },
  ...over,
});

describe('Q-397 ModelRouter: task class and local-first routing', () => {
  it('orders candidates local first, then the Claude tier, then the deterministic fallback regardless of registration order', () => {
    const router = new ModelRouter(registration(), env({
      providerConfigAi: { externalAllowed: true, allowedAdapters: ['local-vllm', 'claude'], baseUrl: 'https://ai.operator.test/v1', model: 'local-small' },
      records: syntheticExternalRecords(),
      redaction: { performed: true, residualClean: true },
    }));
    expect(router.taskClassCandidates.CHAT.map((c) => c.adapterKey)).toEqual(['local-vllm', 'claude', 'mock']);
    const decision = router.route({ agentId: 'assistant', context: CTX });
    expect(decision).toMatchObject({ allowed: true, adapterKey: 'local-vllm', adapterClass: 'local', model: 'local-small', taskClass: 'CHAT' });
    if (decision.allowed) expect(decision.attempts.map((a) => a.adapterKey)).toEqual(['local-vllm']);
  });

  it('falls through to the Claude tier only when the local candidate is refused, recording both attempts', () => {
    const router = new ModelRouter(registration({ agents: agents({ models: ['claude-haiku-5-5', 'mock-deterministic'] }) }), env({
      providerConfigAi: { externalAllowed: true, allowedAdapters: ['local-vllm', 'claude'], baseUrl: 'https://ai.operator.test/v1', model: 'local-small' },
      records: syntheticExternalRecords(),
      redaction: { performed: true, residualClean: true },
    }));
    const decision = router.route({ agentId: 'assistant', context: CTX });
    expect(decision).toMatchObject({ allowed: true, adapterKey: 'claude', adapterClass: 'external', model: 'claude-haiku-5-5' });
    if (decision.allowed) {
      expect(decision.attempts).toHaveLength(2);
      expect(decision.attempts[0]).toMatchObject({ adapterKey: 'local-vllm', allowed: false, code: 'AI_MODEL_NOT_APPROVED' });
      expect(decision.attempts[1]).toMatchObject({ adapterKey: 'claude', allowed: true });
    }
  });

  it('falls through to the deterministic mock fallback when local is refused and no external candidate is usable', () => {
    const adapters = ADAPTERS.map((a) => (a.key === 'local-vllm' ? { ...a, baseUrl: 'https://unlisted.operator.test/v1' } : a));
    const router = new ModelRouter(registration({
      adapters,
      agents: agents({ models: ['local-small', 'mock-deterministic'] }),
      workflows: [{ id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC'], allowedAdapters: ['local-vllm', 'mock'] }],
      taskClassCandidates: { CHAT: [{ adapterKey: 'local-vllm', model: 'local-small' }, { adapterKey: 'mock', model: 'mock-deterministic' }] },
    }), env());
    const decision = router.route({ agentId: 'assistant', context: CTX });
    expect(decision).toMatchObject({ allowed: true, adapterKey: 'mock', adapterClass: 'mock', model: 'mock-deterministic' });
    if (decision.allowed) {
      expect(decision.attempts).toHaveLength(2);
      expect(decision.attempts[0]).toMatchObject({ adapterKey: 'local-vllm', allowed: false, code: 'AI_LOCAL_ENDPOINT_NOT_ALLOWED', gate: 6 });
      expect(decision.attempts[1]).toMatchObject({ adapterKey: 'mock', allowed: true });
    }
  });

  it('maps the taskClass to its own candidate list and refuses an unregistered taskClass with AI_WORKFLOW_NOT_ALLOWED', () => {
    const router = new ModelRouter(registration({ taskClassCandidates: { CHAT: [{ adapterKey: 'local-vllm', model: 'local-small' }], CLASSIFY: [{ adapterKey: 'mock', model: 'mock-deterministic' }] } }), env({ flags: ALL_ON }));
    expect(router.route({ agentId: 'assistant', context: CTX })).toMatchObject({ allowed: true, adapterKey: 'local-vllm', taskClass: 'CHAT' });
    const unknown = router.route({ agentId: 'assistant', context: { ...CTX, taskClass: 'NOT_REGISTERED' } });
    expect(unknown).toMatchObject({ allowed: false, code: 'AI_WORKFLOW_NOT_ALLOWED' });
    if (!unknown.allowed) expect(unknown.attempts).toEqual([]);
  });

  it('falls back past an unknown adapter candidate to the next candidate, recording AI_PROVIDER_UNKNOWN', () => {
    const router = new ModelRouter(registration({
      workflows: [{ id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC'], allowedAdapters: ['local-vllm', 'mock'] }],
      taskClassCandidates: { CHAT: [{ adapterKey: 'mystery-cloud', model: 'x' }, { adapterKey: 'mock', model: 'mock-deterministic' }] },
    }), env());
    const decision = router.route({ agentId: 'assistant', context: CTX });
    expect(decision).toMatchObject({ allowed: true, adapterKey: 'mock' });
    if (decision.allowed) expect(decision.attempts[0]).toMatchObject({ adapterKey: 'mystery-cloud', allowed: false, code: 'AI_PROVIDER_UNKNOWN', gate: 1 });
  });

  it('a candidate is never called when its attempt is refused; only the allowed candidate appears as allowed', () => {
    const router = new ModelRouter(registration({
      agents: agents({ models: ['mock-deterministic'] }),
      workflows: [{ id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC'], allowedAdapters: ['local-vllm', 'mock'] }],
      taskClassCandidates: { CHAT: [{ adapterKey: 'local-vllm', model: 'local-small' }, { adapterKey: 'mock', model: 'mock-deterministic' }] },
    }), env({
      providerConfigAi: { externalAllowed: false, allowedAdapters: [], baseUrl: 'https://ai.operator.test/v1' },
    }));
    const decision = router.route({ agentId: 'assistant', context: CTX });
    expect(decision).toMatchObject({ allowed: true, adapterKey: 'mock' });
    if (decision.allowed) expect(decision.attempts.filter((a) => a.allowed)).toHaveLength(1);
  });
});

describe('Q-397 ModelRouter: data-class hard refusal and failover is not a bypass (R53, R54)', () => {
  it('R53 local primary refused, external Claude failover candidate for HEALTH is AI_EXTERNAL_DATA_CLASS_FORBIDDEN and stops before the mock fallback', () => {
    const router = new ModelRouter(registration({
      agents: agents({ models: ['claude-haiku-5-5', 'mock-deterministic'] }),
      workflows: [{ id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC', 'PERSONAL', 'HEALTH'], allowedAdapters: ['local-vllm', 'mock'] }],
      taskClassCandidates: {
        CHAT: [
          { adapterKey: 'local-vllm', model: 'local-small' },
          { adapterKey: 'claude', model: 'claude-haiku-5-5' },
          { adapterKey: 'mock', model: 'mock-deterministic' },
        ],
      },
    }), env({ providerConfigAi: { allowedAdapters: ['local-vllm', 'mock'], baseUrl: 'https://ai.operator.test/v1', model: 'local-small' }, records: healthRecords() }));
    const decision = router.route({ agentId: 'assistant', context: HEALTH_CTX });
    expect(decision).toMatchObject({ allowed: false, code: 'AI_EXTERNAL_DATA_CLASS_FORBIDDEN', gate: 7 });
    if (!decision.allowed) {
      expect(decision.attempts).toHaveLength(2);
      expect(decision.attempts[0]).toMatchObject({ adapterKey: 'local-vllm', allowed: false, code: 'AI_MODEL_NOT_APPROVED' });
      expect(decision.attempts[1]).toMatchObject({ adapterKey: 'claude', allowed: false, code: 'AI_EXTERNAL_DATA_CLASS_FORBIDDEN', gate: 7 });
    }
  });

  it('R54 a mid-call class raise from SYNTHETIC to HEALTH re-evaluates the hop and refuses the external candidate', () => {
    const router = new ModelRouter(registration({
      workflows: [{ id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC'], allowedAdapters: ['claude'] }],
      taskClassCandidates: { CHAT: [{ adapterKey: 'claude', model: 'claude-haiku-5-5' }] },
    }), env({
      providerConfigAi: { externalAllowed: true, allowedAdapters: ['claude'] },
      records: syntheticExternalRecords(),
      redaction: { performed: true, residualClean: true },
    }));
    expect(router.route({ agentId: 'assistant', context: CTX })).toMatchObject({ allowed: true, adapterKey: 'claude', adapterClass: 'external' });
    const raised = router.route({ agentId: 'assistant', context: HEALTH_CTX });
    expect(raised).toMatchObject({ allowed: false, code: 'AI_EXTERNAL_DATA_CLASS_FORBIDDEN', gate: 7 });
    if (!raised.allowed) expect(raised.attempts).toMatchObject([{ adapterKey: 'claude', allowed: false, code: 'AI_EXTERNAL_DATA_CLASS_FORBIDDEN' }]);
  });

  it('external SYNTHETIC is default-off through the router (externalAllowed absent)', () => {
    const router = new ModelRouter(registration({
      workflows: [{ id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC'], allowedAdapters: ['claude'] }],
      taskClassCandidates: { CHAT: [{ adapterKey: 'claude', model: 'claude-haiku-5-5' }] },
    }), env({ providerConfigAi: { allowedAdapters: ['claude'] }, records: syntheticExternalRecords(), redaction: { performed: true, residualClean: true } }));
    expect(router.route({ agentId: 'assistant', context: CTX })).toMatchObject({ allowed: false, code: 'AI_EXTERNAL_DEFAULT_OFF', gate: 10 });
  });

  it('with the shipped empty country policy the local candidate is refused and the mock fallback still answers SYNTHETIC', () => {
    const router = new ModelRouter(registration({
      workflows: [{ id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC'], allowedAdapters: ['local-vllm', 'mock'] }],
      taskClassCandidates: { CHAT: [{ adapterKey: 'local-vllm', model: 'local-small' }, { adapterKey: 'mock', model: 'mock-deterministic' }] },
    }), env({ providerConfigAi: parseAiProviderConfig('EG', {}), countryPolicies: AI_COUNTRY_POLICIES }));
    const decision = router.route({ agentId: 'assistant', context: CTX });
    expect(decision).toMatchObject({ allowed: true, adapterKey: 'mock' });
    if (decision.allowed) expect(decision.attempts[0]).toMatchObject({ adapterKey: 'local-vllm', code: 'AI_LOCAL_ENDPOINT_NOT_ALLOWED', gate: 6 });
  });

  it('an empty providerConfig.ai does not block an allow-listed local adapter on SYNTHETIC (no hosted default is involved)', () => {
    const localOnly = new ModelRouter(registration({
      workflows: [{ id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC'], allowedAdapters: ['local-vllm'] }],
      taskClassCandidates: { CHAT: [{ adapterKey: 'local-vllm', model: 'local-small' }] },
    }), env({ providerConfigAi: {}, flags: { aiInterface: true, aiExternalProviders: false, workflowFlags: { ai_assistant: true } } }));
    expect(localOnly.route({ agentId: 'assistant', context: CTX })).toMatchObject({ allowed: true, adapterKey: 'local-vllm', adapterClass: 'local' });
  });
});

describe('Q-397 ModelRouter: registration load validation and pure/no-network behaviour', () => {
  it.each(['PERSONAL', 'HEALTH'] as const)('rejects a workflow registration pairing %s with an external adapter at load', (dataClass) => {
    const bad: AiWorkflowRegistration = {
      id: 'assistant',
      flagKey: 'ai_assistant',
      allowedDataClasses: ['SYNTHETIC', dataClass],
      allowedAdapters: ['local-vllm', 'claude'],
    };
    let caught: unknown;
    try {
      new ModelRouter(registration({ workflows: [bad] }), env());
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AiConfigError);
    expect((caught as AiConfigError).code).toBe('AI_WORKFLOW_EXTERNAL_CLASS_FORBIDDEN');
  });

  it('accepts external adapters in a workflow registration limited to SYNTHETIC/NON_PERSONAL', () => {
    expect(() => new ModelRouter(registration(), env())).not.toThrow();
    const nonPersonal: AiWorkflowRegistration = { id: 'assistant', flagKey: 'ai_assistant', allowedDataClasses: ['SYNTHETIC', 'NON_PERSONAL'], allowedAdapters: ['claude'] };
    expect(() => new ModelRouter(registration({ workflows: [nonPersonal] }), env())).not.toThrow();
  });

  it('normalizes a registered candidate list to a local-only / mock-only list without inventing candidates', () => {
    const router = new ModelRouter(registration({ taskClassCandidates: { CHAT: [{ adapterKey: 'mock', model: 'mock-deterministic' }] } }), env());
    expect(router.taskClassCandidates.CHAT).toEqual<RouterCandidate[]>([{ adapterKey: 'mock', model: 'mock-deterministic' }]);
    expect(router.route({ agentId: 'assistant', context: CTX })).toMatchObject({ allowed: true, adapterKey: 'mock' });
  });

  it('is synchronous and never calls fetch during routing', () => {
    const original = globalThis.fetch;
    const spy = jest.fn();
    (globalThis as { fetch: unknown }).fetch = spy;
    try {
      const router = new ModelRouter(registration(), env());
      const decision = router.route({ agentId: 'assistant', context: CTX });
      expect(typeof (decision as unknown as { then?: unknown }).then).toBe('undefined');
      expect(decision).toMatchObject({ allowed: true, adapterKey: 'local-vllm' });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      (globalThis as { fetch: unknown }).fetch = original;
    }
  });
});
