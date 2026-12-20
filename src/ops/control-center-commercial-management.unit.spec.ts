import {
  COM_PANELS,
  comCapabilities,
  commercialManagementDenial,
  commercialManagementEnabled,
  denyMarketplaceCommercialMutation,
  dentalPlanPriceStatus,
} from './control-center-commercial-management';

describe('COM-01..15 Commercial Management pure helpers', () => {
  it('COM-AT catalogue lists COM-01..15 in order without a competing catalogue', () => {
    expect(COM_PANELS).toHaveLength(15);
    expect(COM_PANELS.map((p) => p.comId)).toEqual([
      'COM-01', 'COM-02', 'COM-03', 'COM-04', 'COM-05', 'COM-06', 'COM-07', 'COM-08',
      'COM-09', 'COM-10', 'COM-11', 'COM-12', 'COM-13', 'COM-14', 'COM-15',
    ]);
    expect(COM_PANELS.every((p) => p.binds.length > 0)).toBe(true);
  });

  it('COM-AT15 Dental surfaces NO_ACTIVE_PRICE until founder publishes (no invented Egypt amounts)', () => {
    const s = dentalPlanPriceStatus({ marketCode: 'EG', configured: false, prices: [] });
    expect(s).toMatchObject({
      product: 'DENTAL',
      marketCode: 'EG',
      priceStatus: 'NO_ACTIVE_PRICE',
      reasonCode: 'NO_ACTIVE_PRICE',
      activePriceCount: 0,
      configured: false,
      editions: ['LITE', 'DENTAL_PRO'],
    });
    expect(s.messageEn).toMatch(/NO_ACTIVE_PRICE/);
    expect(s.messageEn.toLowerCase()).not.toMatch(/\d+\s*egp/);
    expect(COM_PANELS.find((p) => p.comId === 'COM-15')?.binds.some((b) => b.includes('/api/v1/marketplace/v1/plans'))).toBe(true);
  });

  it('Dental SET only when an in-force price row exists', () => {
    const s = dentalPlanPriceStatus({
      marketCode: 'EG',
      configured: true,
      prices: [{ marketCode: 'EG', validFrom: '2020-01-01T00:00:00Z', validTo: null }],
      now: new Date('2026-12-14T00:00:00Z'),
    });
    expect(s.priceStatus).toBe('SET');
    expect(s.activePriceCount).toBe(1);
  });

  it('COM-AT deny unauthorized marketplace mutation', () => {
    expect(denyMarketplaceCommercialMutation(['marketplace_super_admin'])).toMatchObject({
      code: 'FORBIDDEN_WORKSPACE',
    });
    expect(denyMarketplaceCommercialMutation(['business_super_admin'])).toBeNull();
    expect(denyMarketplaceCommercialMutation(['marketplace_super_admin', 'super_admin'])).toBeNull();
    expect(comCapabilities(['marketplace_super_admin'])).toMatchObject({
      canPropose: false,
      marketplaceMutationDenied: true,
    });
    expect(comCapabilities(['ops_admin']).canPropose).toBe(true);
  });

  it('flag defaults OFF when env absent; explicit true enables (R10-25)', () => {
    expect(commercialManagementEnabled({})).toBe(false);
    expect(commercialManagementDenial({})).toMatchObject({
      code: 'FEATURE_DISABLED',
      key: 'CONTROL_CENTER_COMMERCIAL_MANAGEMENT_ENABLED',
      scope: 'env',
    });
    expect(commercialManagementDenial({ CONTROL_CENTER_COMMERCIAL_MANAGEMENT_ENABLED: 'false' })).toMatchObject({
      code: 'FEATURE_DISABLED',
      key: 'CONTROL_CENTER_COMMERCIAL_MANAGEMENT_ENABLED',
      scope: 'env',
    });
    for (const v of ['true', '1', 'on', ' TRUE ']) {
      expect(commercialManagementEnabled({ CONTROL_CENTER_COMMERCIAL_MANAGEMENT_ENABLED: v })).toBe(true);
      expect(commercialManagementDenial({ CONTROL_CENTER_COMMERCIAL_MANAGEMENT_ENABLED: v })).toBeNull();
    }
    expect(commercialManagementEnabled({ CONTROL_CENTER_COMMERCIAL_MANAGEMENT_ENABLED: 'yes' })).toBe(false);
  });
});
