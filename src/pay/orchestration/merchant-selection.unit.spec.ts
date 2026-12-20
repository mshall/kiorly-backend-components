import { merchantChoice, selectMerchant, validateControlPlane } from './control-plane';
import type { Merchant, PayControlPlaneDoc } from './types';

/** Gap (final report, multi-tenant row): an organisation with several merchants got 422 MERCHANT_AMBIGUOUS. The control plane now selects, or the product chooses from the merchants offered. */
const m = (id: string, operatingModel: Merchant['operatingModel'], o: Partial<Merchant> = {}): Merchant => ({ id, tenantRef: 'org_1', product: 'kiorly-clinic', country: 'EG', operatingModel, status: 'ACTIVE', kybStatus: 'APPROVED', accounts: [{ providerAccountId: 'acct_1', status: 'ACTIVE' }], ...o });
const doc = (merchants: Merchant[], merchantSelection?: PayControlPlaneDoc['merchantSelection']): PayControlPlaneDoc => ({
  schemaVersion: 1, legalEntities: [{ id: 'le_eg', name: 'E', country: 'EG' }] as never, providers: [{ id: 'p', adapter: 'synthetic', adapterVersion: '1.0.0', displayName: 'S' }] as never,
  providerAccounts: [{ id: 'acct_1', providerId: 'p', environment: 'SIMULATED', lifecycle: 'ACTIVE', countries: ['EG'], currencies: ['EGP'], operatingModels: ['MARKETPLACE', 'STANDALONE', 'SAAS'], ownership: 'PLATFORM', capabilities: [] }] as never,
  merchants, countryProfiles: [], routing: { label: 'x', defaultStrategy: 'PRIORITY', rules: [] }, overrides: [], restrictions: [], ...(merchantSelection ? { merchantSelection } : {}),
});
const Q = { product: 'kiorly-clinic', tenantRef: 'org_1' };
const pick = (s: ReturnType<typeof selectMerchant>) => ('merchant' in s ? `${s.merchant.id}:${s.selectedBy}` : 'choiceRequired' in s ? `CHOICE:${s.candidates.map((x) => x.id).join(',')}` : 'NONE');

describe('merchant selection (control plane, pure)', () => {
  const two = [m('m_sa', 'STANDALONE'), m('m_mp', 'MARKETPLACE')];
  it('one ACTIVE merchant is used; an explicit merchantId always wins; no merchant answers none', () => {
    expect(pick(selectMerchant(doc([m('m_sa', 'STANDALONE'), m('m_off', 'MARKETPLACE', { status: 'SUSPENDED' })]), Q))).toBe('m_sa:ONLY_MERCHANT');
    expect(pick(selectMerchant(doc(two), { ...Q, merchantId: 'm_mp' }))).toBe('m_mp:EXPLICIT');
    expect(pick(selectMerchant(doc([]), Q))).toBe('NONE');
    expect(pick(selectMerchant(doc(two), { ...Q, tenantRef: 'org_2' }))).toBe('NONE');
  });
  it('several merchants and no rule: the merchant marked isDefault wins; without one the product must choose (never a guess)', () => {
    expect(pick(selectMerchant(doc(two), Q))).toBe('CHOICE:m_sa,m_mp');
    expect(pick(selectMerchant(doc([m('m_sa', 'STANDALONE'), m('m_mp', 'MARKETPLACE', { isDefault: true })]), Q))).toBe('m_mp:DEFAULT_MERCHANT');
    expect(pick(selectMerchant(doc([m('m_sa', 'STANDALONE', { isDefault: true }), m('m_mp', 'MARKETPLACE', { isDefault: true, status: 'SUSPENDED' })]), Q))).toBe('m_sa:ONLY_MERCHANT');
  });
  it('the most specific rule decides: tenant over product over country over global; PREFER_OPERATING_MODEL takes the first model with exactly one merchant', () => {
    const rules: PayControlPlaneDoc['merchantSelection'] = [
      { strategy: 'REQUIRE_CHOICE' },
      { scope: { product: 'kiorly-clinic' }, strategy: 'PREFER_OPERATING_MODEL', preferOperatingModels: ['STANDALONE', 'MARKETPLACE'] },
      { scope: { tenantRef: 'org_9', product: 'kiorly-clinic' }, strategy: 'DEFAULT_MERCHANT', merchantId: 'm_9' },
    ];
    expect(pick(selectMerchant(doc(two, rules), Q))).toBe('m_sa:OPERATING_MODEL');
    expect(pick(selectMerchant(doc(two, rules), { ...Q, product: 'kiorly-clinic' }))).toBe('m_sa:OPERATING_MODEL');
    expect(pick(selectMerchant(doc([m('m_a', 'MARKETPLACE'), m('m_b', 'MARKETPLACE')], [{ strategy: 'PREFER_OPERATING_MODEL', preferOperatingModels: ['MARKETPLACE'] }]), Q))).toBe('CHOICE:m_a,m_b'); // two of that model: no guess
    const tenantRule: PayControlPlaneDoc['merchantSelection'] = [...rules, { scope: { tenantRef: 'org_1', product: 'kiorly-clinic' }, strategy: 'DEFAULT_MERCHANT', merchantId: 'm_mp' }];
    expect(pick(selectMerchant(doc(two, tenantRule), Q))).toBe('m_mp:DEFAULT_MERCHANT');
    expect(pick(selectMerchant(doc(two, [{ strategy: 'REQUIRE_CHOICE' }]), Q))).toBe('CHOICE:m_sa,m_mp');
    expect(pick(selectMerchant(doc([...two.map((x) => ({ ...x, isDefault: x.id === 'm_mp' }))], [{ strategy: 'REQUIRE_CHOICE' }]), Q))).toBe('CHOICE:m_sa,m_mp'); // an explicit REQUIRE_CHOICE rule beats the flag
    expect(pick(selectMerchant(doc(two, [{ scope: { country: 'SA' }, strategy: 'PREFER_OPERATING_MODEL', preferOperatingModels: ['MARKETPLACE'] }]), Q))).toBe('CHOICE:m_sa,m_mp'); // another country's rule does not apply
    expect(pick(selectMerchant(doc(two, [{ scope: { country: 'EG' }, strategy: 'PREFER_OPERATING_MODEL', preferOperatingModels: ['MARKETPLACE'] }]), Q))).toBe('m_mp:OPERATING_MODEL');
  });
  it('the choice a product sees carries no provider name or account', () => {
    expect(merchantChoice(m('m_sa', 'STANDALONE', { displayName: { en: 'Clinic own account', ar: 'حساب العيادة' }, legalEntityId: 'le_eg' }))).toEqual({ merchantId: 'm_sa', operatingModel: 'STANDALONE', country: 'EG', legalEntityId: 'le_eg', displayName: { en: 'Clinic own account', ar: 'حساب العيادة' }, isDefault: false });
  });
  it('validation: one default per organisation and product, a named merchant only inside its own tenant scope, known strategies and models', () => {
    const errs = validateControlPlane(doc([m('m_sa', 'STANDALONE', { isDefault: true }), m('m_mp', 'MARKETPLACE', { isDefault: true, displayName: { en: '', ar: 'x' } })], [
      { strategy: 'DEFAULT_MERCHANT', merchantId: 'm_sa' },
      { scope: { tenantRef: 'org_2' }, strategy: 'DEFAULT_MERCHANT', merchantId: 'm_sa' },
      { strategy: 'PREFER_OPERATING_MODEL', preferOperatingModels: ['BARTER' as never] },
      { strategy: 'GUESS' as never },
      { scope: { merchantId: 'm_sa' } as never, strategy: 'REQUIRE_CHOICE' },
    ]));
    for (const want of ['/merchants/1/isDefault', '/merchants/1/displayName', '/merchantSelection/0/merchantId needs a scope', '/merchantSelection/1/merchantId needs a scope', '/merchantSelection/2/preferOperatingModels', '/merchantSelection/3/strategy', '/merchantSelection/4/scope/merchantId']) expect(errs.join('\n')).toContain(want);
    expect(validateControlPlane(doc(two.map((x) => ({ ...x, isDefault: x.id === 'm_sa' })), [{ scope: { tenantRef: 'org_1', product: 'kiorly-clinic' }, strategy: 'DEFAULT_MERCHANT', merchantId: 'm_mp' }])).filter((e) => /merchant/i.test(e))).toEqual([]);
  });
});
