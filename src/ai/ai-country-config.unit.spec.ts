/**
 * Q-397 red-first tests: country-aware `providerConfig.ai` fields (inventory 3.9; Q-393 policy 4.2, 6.2 D5).
 * Pure parsing only: no network, no product wiring, no flag value read or written.
 */
import {
  AI_COUNTRY_POLICIES,
  AI_DAILY_CAP_MICRO_USD,
  AI_MONTHLY_CAP_MICRO_USD,
  AI_REDACTION_DEFAULTS,
  parseAiProviderConfig,
  parseProviderConfigAi,
  resolveAiRedaction,
} from './ai-public';

describe('Q-397 country-aware providerConfig.ai parsing', () => {
  it.each([
    ['EG', { cell: 'frankfurt', region: 'eu-central-1' }],
    ['AE', { cell: 'uae', region: 'me-central-1' }],
  ])('%s defaults: external false, no allowed adapters, country data residency, country redaction, no hosted default', (country, residency) => {
    const r = parseAiProviderConfig(country, {});
    expect(r.countryKnown).toBe(true);
    expect(r.country).toBe(country);
    expect(r.externalAllowed).toBe(false);
    expect(r.allowedAdapters).toEqual([]);
    expect(r.dataResidency).toEqual(residency);
    expect(r.baseUrl).toBeUndefined();
    expect(r.model).toBeUndefined();
    expect(r.secretRef).toBeUndefined();
    expect(r.redaction).toEqual(AI_REDACTION_DEFAULTS[country as 'EG' | 'AE']);
    expect(r.redactionConfigValid).toBe(true);
    expect(r.workflows).toEqual({});
    expect(r.budgetSlice).toBeUndefined();
  });

  it('ships no operator-hosted endpoint, no AE production binding, and no enabled external country (fail closed today)', () => {
    expect(AI_COUNTRY_POLICIES.EG.operatorHostedEndpoints).toEqual([]);
    expect(AI_COUNTRY_POLICIES.EG.productionBinding).toEqual({ provider: 'aws', cell: 'frankfurt', region: 'eu-central-1' });
    expect(AI_COUNTRY_POLICIES.AE.operatorHostedEndpoints).toEqual([]);
    expect(AI_COUNTRY_POLICIES.AE.productionBinding).toBeNull();
    expect(AI_MONTHLY_CAP_MICRO_USD).toBe(30_000_000);
    expect(AI_DAILY_CAP_MICRO_USD).toBe(1_000_000);
  });

  it.each(['SA', 'US', '', null, undefined, 42])('unknown country %p is not defaulted to EG or AE: no residency, no redaction, external false', (country) => {
    const r = parseAiProviderConfig(country, { externalAllowed: true, allowedAdapters: ['claude'] });
    expect(r.countryKnown).toBe(false);
    expect(r.country).toBeNull();
    expect(r.dataResidency).toBeNull();
    expect(r.redaction).toBeNull();
    expect(r.redactionConfigValid).toBe(true);
    // Parsed fields are preserved; gates refuse the unknown country before any adapter is chosen.
    expect(r.externalAllowed).toBe(true);
  });

  it('treats only the literal boolean true as externalAllowed; every other value is false', () => {
    for (const v of [undefined, null, false, 'true', 'yes', 1, {}, []]) {
      expect(parseAiProviderConfig('EG', { externalAllowed: v }).externalAllowed).toBe(false);
    }
    expect(parseAiProviderConfig('EG', { externalAllowed: true }).externalAllowed).toBe(true);
  });

  it('keeps allowedAdapters to trimmed non-empty strings only; an absent or non-array value is empty', () => {
    expect(parseAiProviderConfig('EG', { allowedAdapters: [' claude ', 'local-vllm', '', 42, 'claude', null] }).allowedAdapters).toEqual(['claude', 'local-vllm']);
    for (const v of [undefined, null, 'claude', 7, {}]) expect(parseAiProviderConfig('EG', { allowedAdapters: v }).allowedAdapters).toEqual([]);
  });

  it('keeps the existing pack fields and adds no hosted default base URL or model', () => {
    const r = parseAiProviderConfig('EG', { key: ' clinic ', enabled: false, baseUrl: ' https://ai.operator.test/v1 ', model: ' local-small ', secretRef: null, promptVersion: ' v3 ' });
    expect(r).toMatchObject({ key: 'clinic', enabled: false, baseUrl: 'https://ai.operator.test/v1', model: 'local-small', secretRef: null, promptVersion: 'v3' });
    const empty = parseAiProviderConfig('EG', null);
    expect(empty.baseUrl).toBeUndefined();
    expect(empty.model).toBeUndefined();
    expect(empty.externalAllowed).toBe(false);
  });

  it('reads the ai object from a full providerConfig.ai shape', () => {
    const full = { other: true, ai: { allowedAdapters: ['claude'], externalAllowed: true, model: 'local-small' } };
    const r = parseProviderConfigAi('EG', full);
    expect(r.allowedAdapters).toEqual(['claude']);
    expect(r.externalAllowed).toBe(true);
    expect(r.model).toBe('local-small');
    expect(parseProviderConfigAi('EG', { other: true }).allowedAdapters).toEqual([]);
    expect(parseProviderConfigAi('EG', null).externalAllowed).toBe(false);
  });

  it('a dataResidency override cannot widen or move the approved country boundary (effective value stays the country policy)', () => {
    for (const raw of ['us-east-1', { cell: 'cairo', region: 'af-north-1' }, 'Frankfurt']) {
      const r = parseAiProviderConfig('EG', { dataResidency: raw });
      expect(r.dataResidency).toEqual({ cell: 'frankfurt', region: 'eu-central-1' });
      expect(r.requestedDataResidency).toBeDefined();
    }
    const ae = parseAiProviderConfig('AE', { dataResidency: 'eu-central-1' });
    expect(ae.dataResidency).toEqual({ cell: 'uae', region: 'me-central-1' });
  });

  it('parses per-workflow model and budget overrides, ignoring malformed entries', () => {
    const r = parseAiProviderConfig('EG', {
      workflows: {
        assistant: { model: ' local-small ', budget: { monthlyMicroUsd: 5_000_000, dailyMicroUsd: 250_000 } },
        empty: {},
        bad: 'x',
        capped: { model: 'claude-haiku-5-5', budget: { monthlyMicroUsd: 30_000_001, dailyMicroUsd: 1 } },
        fractional: { model: 'm', budget: { dailyMicroUsd: 1.5 } },
      },
    });
    expect(r.workflows.assistant).toEqual({ model: 'local-small', budget: { monthlyMicroUsd: 5_000_000, dailyMicroUsd: 250_000 } });
    expect(r.workflows.empty).toEqual({});
    expect(r.workflows.bad).toBeUndefined();
    expect(r.workflows.capped).toEqual({ model: 'claude-haiku-5-5' });
    expect(r.workflows.fractional).toEqual({ model: 'm' });
  });

  it('accepts only an integer micro-USD budgetSlice within the founder USD 30 monthly / USD 1 daily caps', () => {
    const good = parseAiProviderConfig('EG', { budgetSlice: { product: 'clinic', monthlyMicroUsd: 10_000_000, dailyMicroUsd: 500_000 } });
    expect(good.budgetSlice).toEqual({ product: 'clinic', monthlyMicroUsd: 10_000_000, dailyMicroUsd: 500_000 });
    for (const budgetSlice of [
      { product: 'clinic', monthlyMicroUsd: 30_000_001, dailyMicroUsd: 1 },
      { product: 'clinic', monthlyMicroUsd: 1, dailyMicroUsd: 1_000_001 },
      { product: '', monthlyMicroUsd: 1, dailyMicroUsd: 1 },
      { product: 'clinic', monthlyMicroUsd: 1.5, dailyMicroUsd: 1 },
      { product: 'clinic', monthlyMicroUsd: -1, dailyMicroUsd: 1 },
      'clinic',
    ]) {
      expect(parseAiProviderConfig('EG', { budgetSlice }).budgetSlice).toBeUndefined();
    }
  });

  it('resolves EG and AE redaction defaults by country and returns null for an unknown country (no silent EG fallback)', () => {
    expect(resolveAiRedaction('EG', null)).toEqual(AI_REDACTION_DEFAULTS.EG);
    expect(resolveAiRedaction('AE', null)).toEqual(AI_REDACTION_DEFAULTS.AE);
    expect(AI_REDACTION_DEFAULTS.EG.nationalIdPattern).toContain('\\d{14}');
    expect(AI_REDACTION_DEFAULTS.AE.nationalIdPattern).toContain('784');
    expect(resolveAiRedaction('SA', null)).toBeNull();
    expect(resolveAiRedaction(null, {})).toBeNull();
  });

  it('merges a valid redaction override over the country defaults without removing required patterns', () => {
    const override = '\\b\\+?20\\d{10}\\b';
    const r = parseAiProviderConfig('EG', { redaction: { phonePattern: override } });
    expect(r.redactionConfigValid).toBe(true);
    expect(r.redaction!.phonePattern).toBe(override);
    expect(r.redaction!.namePattern).toBe(AI_REDACTION_DEFAULTS.EG.namePattern);
    expect(r.redaction!.nationalIdPattern).toBe(AI_REDACTION_DEFAULTS.EG.nationalIdPattern);
    expect(r.redaction!.emailPattern).toBe(AI_REDACTION_DEFAULTS.EG.emailPattern);
  });

  it.each([
    ['empty nationalIdPattern', { nationalIdPattern: '' }, 'nationalIdPattern'],
    ['null phonePattern', { phonePattern: null }, 'phonePattern'],
    ['non-string emailPattern', { emailPattern: 7 }, 'emailPattern'],
    ['non-compiling namePattern', { namePattern: '(' }, 'namePattern'],
    ['empty-string-matching namePattern', { namePattern: '.*' }, 'namePattern'],
    ['empty-string-matching lookahead', { phonePattern: '(?:)' }, 'phonePattern'],
  ])('refuses an invalid redaction override (%s) with AI_REDACTION_CONFIG_INVALID facts and no silent fallback', (_name, redaction, field) => {
    const r = parseAiProviderConfig('EG', { redaction });
    expect(r.redactionConfigValid).toBe(false);
    expect(r.invalidRedactionPatterns).toContain(field);
  });

  it('an entirely non-object redaction value is invalid rather than silently defaulted', () => {
    expect(parseAiProviderConfig('EG', { redaction: 'off' }).redactionConfigValid).toBe(false);
    expect(parseAiProviderConfig('EG', { redaction: [] }).redactionConfigValid).toBe(false);
    expect(parseAiProviderConfig('EG', { redaction: null }).redactionConfigValid).toBe(true);
  });
});
