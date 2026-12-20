import { describe, expect, it } from '@jest/globals';
import {
  assembleBillingReadSnapshot,
  BILLING_VERTICAL_SOURCES,
  billingKpiDefinitions,
  billingVerticalSource,
  projectEstimatedAggregatesFromOverview,
  summariseVerticalSor,
  unavailableSubscriptionProjection,
} from './billing-read-contracts';

describe('FIN-01 billing-read-contracts', () => {
  it('registry covers Clinic, Nursing, Pharmacy, Lab, Dental, Radiology', () => {
    const verts = BILLING_VERTICAL_SOURCES.map((s) => s.vertical).sort();
    expect(verts).toEqual(['CLINIC', 'DENTAL', 'LAB', 'NURSING', 'PHARMACY', 'RADIOLOGY']);
  });

  it('summariseVerticalSor: all six verticals have real SaaS SoR (FINAL-GAP-12 Dental)', () => {
    const rows = summariseVerticalSor();
    const by = Object.fromEntries(rows.map((r) => [r.vertical, r]));
    expect(by.CLINIC.productSor).toBe('real');
    expect(by.CLINIC.marketplaceRead).toBe('authoritative');
    expect(by.NURSING.productSor).toBe('real');
    expect(by.NURSING.marketplaceRead).toBe('authoritative');
    expect(by.PHARMACY.productSor).toBe('real');
    expect(by.PHARMACY.marketplaceRead).toBe('authoritative');
    expect(by.LAB.productSor).toBe('real');
    expect(by.LAB.marketplaceRead).toBe('authoritative');
    expect(by.DENTAL.productSor).toBe('real');
    expect(by.DENTAL.marketplaceRead).toBe('authoritative');
    expect(by.DENTAL.reasonCode).toBe('DENTAL_PARTNER_READ_UNAVAILABLE');
    expect(by.RADIOLOGY.productSor).toBe('real');
    expect(by.RADIOLOGY.marketplaceRead).toBe('authoritative');
  });

  it('unavailableSubscriptionProjection never invents zeros or fake subscription ids', () => {
    const p = unavailableSubscriptionProjection('CLINIC', new Date('2026-12-14T00:00:00Z'));
    expect(p.subscriptionId).toBeNull();
    expect(p.contractedRecurringMinor).toBeNull();
    expect(p.subscriptionStatus).toBe('UNAVAILABLE');
    expect(p.revenueKind).toBe('unavailable');
    expect(p.authority).toBe('unavailable');
    expect(p.reasonCode).toBe('CLINIC_PARTNER_READ_UNAVAILABLE');
  });

  it('projectEstimatedAggregatesFromOverview labels estimated — not authoritative contracted MRR', () => {
    const at = new Date('2026-06-01T00:00:00Z');
    const { lines, unavailable } = projectEstimatedAggregatesFromOverview({
      vertical: 'PHARMACY',
      market: 'EG',
      asOf: at,
      prices: [
        {
          edition: 'PRO',
          marketCode: 'EG',
          interval: 'MONTHLY',
          currency: 'EGP',
          amount: '250.00',
          validFrom: '2026-01-01',
          validTo: null,
          priceVersion: 3,
        },
      ],
      organisations: [{ edition: 'PRO', marketCode: 'EG', count: 4 }],
    });
    expect(lines).toHaveLength(1);
    expect(lines[0].lineEstimatedMrrMinor).toBe(100_000);
    expect(lines[0].revenueKind).toBe('contracted_estimated');
    expect(lines[0].authority).toBe('estimated');
    expect(lines[0].limitation).toMatch(/NOT authoritative/i);
    expect(unavailable.some((u) => u.field === 'subscriptions[]')).toBe(true);
  });

  it('estimated aggregate with no active price → unavailable null, not 0', () => {
    const { lines, unavailable } = projectEstimatedAggregatesFromOverview({
      vertical: 'LAB',
      market: 'EG',
      prices: [],
      organisations: [{ edition: 'PRO', marketCode: 'EG', count: 2 }],
    });
    expect(lines).toHaveLength(0);
    const slot = unavailable.find((u) => u.field === 'estimatedAggregate.PRO');
    expect(slot?.value).toBeNull();
    expect(slot?.reasonCode).toBe('NO_ACTIVE_PRICE');
  });

  it('assembleBillingReadSnapshot: guards + no fabricated zero estimated when overview missing', () => {
    const snap = assembleBillingReadSnapshot({
      market: 'EG',
      includeEstimatedAggregates: true,
      pharmacyOverview: null,
      labOverview: null,
      asOf: new Date('2026-12-14T00:00:00Z'),
    });
    expect(snap.schema).toBe('kiorly.billing-read-snapshot.v1');
    expect(snap.guards.orgCountTimesCatalogueIsNotAuthoritativeContractedMrr).toBe(true);
    expect(snap.guards.neverFabricateZeroForUnavailable).toBe(true);
    expect(snap.guards.noCompetingLedger).toBe(true);
    expect(snap.subscriptions).toEqual([]);
    expect(snap.estimatedAggregates).toEqual([]);
    expect(snap.unavailable.some((u) => u.vertical === 'PHARMACY' && u.field === 'estimatedAggregates' && u.value === null)).toBe(true);
    expect(snap.unavailable.some((u) => u.vertical === 'CLINIC' && u.field === 'mrrRecognizedMinor')).toBe(true);
    expect(snap.unavailable.some((u) => u.vertical === 'DENTAL')).toBe(true);
    expect(snap.unavailable.some((u) => u.vertical === 'RADIOLOGY')).toBe(true);
    expect(snap.unavailable.some((u) => u.vertical === 'NURSING')).toBe(true);
  });

  it('assembleBillingReadSnapshot with Pharmacy overview still keeps subscriptions empty', () => {
    const snap = assembleBillingReadSnapshot({
      market: 'EG',
      includeEstimatedAggregates: true,
      pharmacyOverview: {
        prices: [
          {
            edition: 'LITE',
            marketCode: 'EG',
            interval: 'ANNUAL',
            currency: 'EGP',
            amount: '1200.00',
            validFrom: '2026-01-01',
            validTo: null,
          },
        ],
        organisations: [{ edition: 'LITE', marketCode: 'EG', count: 3 }],
      },
      labOverview: {
        prices: [
          {
            edition: 'PRO',
            marketCode: 'EG',
            interval: 'MONTHLY',
            currency: 'EGP',
            amount: '100.00',
            validFrom: '2026-01-01',
            validTo: null,
          },
        ],
        organisations: [{ edition: 'PRO', marketCode: 'EG', count: 1 }],
      },
      asOf: new Date('2026-06-01T00:00:00Z'),
    });
    expect(snap.subscriptions).toEqual([]);
    expect(snap.estimatedAggregates.map((l) => l.vertical).sort()).toEqual(['LAB', 'PHARMACY']);
    // Pharmacy 3 × (120000/12) = 30000; Lab 1 × 10000 = 10000
    const pharmacy = snap.estimatedAggregates.find((l) => l.vertical === 'PHARMACY')!;
    const lab = snap.estimatedAggregates.find((l) => l.vertical === 'LAB')!;
    expect(pharmacy.lineEstimatedMrrMinor).toBe(30_000);
    expect(lab.lineEstimatedMrrMinor).toBe(10_000);
    expect(pharmacy.authority).toBe('estimated');
  });

  it('KPI definitions document formula, SoT, currency, period, freshness, limitations', () => {
    const kpis = billingKpiDefinitions();
    expect(kpis.length).toBeGreaterThanOrEqual(4);
    for (const k of kpis) {
      expect(k.formula.length).toBeGreaterThan(10);
      expect(k.sourceOfTruth.length).toBeGreaterThan(5);
      expect(k.currency.length).toBeGreaterThan(0);
      expect(k.period.length).toBeGreaterThan(0);
      expect(k.freshness.length).toBeGreaterThan(0);
      expect(k.limitations.length).toBeGreaterThan(5);
    }
    expect(billingVerticalSource('PHARMACY').estimatedAggregate).toBe('available');
    expect(billingVerticalSource('CLINIC').recognizedMrr).toBe('available');
  });
});
