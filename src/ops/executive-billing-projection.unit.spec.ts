import { describe, expect, it } from '@jest/globals';
import {
  amountStringToMinor, execBillingProjectionEnabled, execCsvCell, executiveMetricsToCsv,
  monthlyEquivalentMinor, pickActivePrice, projectContractedMrrFromProductSlices,
  unavailableSubscriptionMovementKpis,
} from './executive-billing-projection';

describe('executive-billing-projection', () => {
  it('kill-switch defaults OFF (safe)', () => {
    expect(execBillingProjectionEnabled({})).toBe(false);
    expect(execBillingProjectionEnabled({ CONTROL_CENTER_EXEC_BILLING_PROJECTION_ENABLED: 'true' })).toBe(true);
    expect(execBillingProjectionEnabled({ CONTROL_CENTER_EXEC_BILLING_PROJECTION_ENABLED: 'false' })).toBe(false);
  });

  it('amountStringToMinor rejects invented / malformed amounts', () => {
    expect(amountStringToMinor('100.00')).toBe(10_000);
    expect(amountStringToMinor('free')).toBeNull();
    expect(amountStringToMinor('-1')).toBeNull();
  });

  it('monthlyEquivalentMinor: annual ÷ 12 half-up', () => {
    expect(monthlyEquivalentMinor(12_000, 'MONTHLY')).toBe(12_000);
    expect(monthlyEquivalentMinor(13_300, 'ANNUAL')).toBe(Math.floor(13_300 / 12 + 0.5));
    expect(monthlyEquivalentMinor(100, 'WEEKLY')).toBeNull();
  });

  it('pickActivePrice prefers MONTHLY over ANNUAL when both active', () => {
    const at = new Date('2026-06-01T00:00:00Z');
    const p = pickActivePrice([
      { edition: 'PRO', marketCode: 'EG', interval: 'ANNUAL', currency: 'EGP', amount: '1200.00', validFrom: '2026-01-01', validTo: null },
      { edition: 'PRO', marketCode: 'EG', interval: 'MONTHLY', currency: 'EGP', amount: '100.00', validFrom: '2026-01-01', validTo: null },
    ], 'PRO', 'EG', at);
    expect(p).toEqual({ interval: 'MONTHLY', currency: 'EGP', priceMinor: 10_000 });
  });

  it('projectContractedMrrFromProductSlices: Pharmacy+Lab estimated contracted MRR; Clinic always unavailable', () => {
    const at = new Date('2026-06-01T00:00:00Z');
    const r = projectContractedMrrFromProductSlices([
      {
        product: 'PHARMACY',
        available: true,
        prices: [
          { edition: 'PRO', marketCode: 'EG', interval: 'MONTHLY', currency: 'EGP', amount: '250.00', validFrom: '2026-01-01', validTo: null },
        ],
        organisations: [{ edition: 'PRO', marketCode: 'EG', count: 4 }],
      },
      {
        product: 'LAB',
        available: true,
        prices: [
          { edition: 'LITE', marketCode: 'EG', interval: 'ANNUAL', currency: 'EGP', amount: '1200.00', validFrom: '2026-01-01', validTo: null },
        ],
        organisations: [{ edition: 'LITE', marketCode: 'EG', count: 2 }],
      },
    ], 'EG', at);
    expect(r.state).toBe('ok');
    expect(r.provenance).toBe('estimated');
    expect(r.revenueKind).toBe('contracted_estimated');
    // Pharmacy 4×25000 + Lab 2×(120000/12) = 100000 + 20000 = 120000
    expect(r.mrrMinor).toBe(120_000);
    expect(r.arrMinor).toBe(1_440_000);
    expect(r.productsUnavailable.some((p) => p.product === 'CLINIC' && p.reason === 'CLINIC_BILLING_SOR_OUT_OF_PROCESS')).toBe(true);
  });

  it('projectContractedMrrFromProductSlices: unavailable when no lines (never invents 0 MRR)', () => {
    const r = projectContractedMrrFromProductSlices([
      { product: 'PHARMACY', available: false, reason: 'PRODUCT_PRICES_NOT_CONFIGURED', prices: [], organisations: [] },
      { product: 'LAB', available: false, reason: 'PRODUCT_PRICES_NOT_CONFIGURED', prices: [], organisations: [] },
    ], 'EG');
    expect(r.state).toBe('unavailable');
    expect(r.mrrMinor).toBeNull();
    expect(r.arrMinor).toBeNull();
  });

  it('movement KPIs stay unavailable with reason codes', () => {
    const keys = unavailableSubscriptionMovementKpis().map((k) => k.key);
    expect(keys).toEqual(expect.arrayContaining([
      'subscription.activePaidCount',
      'subscription.trialCount',
      'subscription.expansionMrrMinor',
      'subscription.contractionMrrMinor',
      'subscription.churnedMrrMinor',
      'subscription.nrrPct',
      'subscription.grrPct',
    ]));
  });

  it('CSV guards formula injection', () => {
    expect(execCsvCell('=CMD()')).toBe("'=CMD()");
    expect(execCsvCell('+1+1')).toBe("'+1+1");
    const csv = executiveMetricsToCsv([
      {
        key: 'subscription.mrrMinor', product: 'business', state: 'ok', provenance: 'estimated',
        value: 100, unit: 'minor', currency: 'EGP', note: '=CMD', limitation: '+hack', revenueKind: 'contracted_estimated',
      },
    ]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain("'=CMD");
    expect(csv).toContain("'+hack");
  });
});
