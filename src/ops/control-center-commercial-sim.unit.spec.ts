import { describe, expect, it } from '@jest/globals';
import {
  freezeSimInput,
  simulateCommercial,
  simulateMarketplace,
  simulateSaas,
} from './control-center-commercial-sim';
import { computeCommissionMinor, mxAmountMinor, parseRate } from '../commissions/commission-math-public';

describe('Control Center commercial simulation (Workstream D)', () => {
  it('SaaS: plan + seats + addon + annual → monthly MRR with trial proration', () => {
    // 12000 annual plan + 2 overage seats × 500 + 300 addon = 13300 / year → MRR half-up 1108
    const r = simulateSaas({
      currency: 'EGP',
      planPriceMinor: 12_000,
      interval: 'ANNUAL',
      includedSeats: 1,
      seatCount: 3,
      extraSeatPriceMinor: 500,
      addonPriceMinor: 300,
      trialDays: 10,
      tenantCount: 2,
      currentMrrMinor: 500,
    });
    expect(r.currency).toBe('EGP');
    expect(r.seatOverageMinor).toBe(1_000); // 2 × 500
    expect(r.perTenantPeriodMinor).toBe(13_300);
    expect(r.grossMrrMinor).toBe(Math.floor((13_300 * 2) / 12 + 0.5)); // 2217
    // recognized = gross × 20/30
    expect(r.recognizedMrrMinor).toBe(Math.floor((r.grossMrrMinor * 20) / 30 + 0.5));
    expect(r.deltaMrrMinor).toBe(r.recognizedMrrMinor - 500);
    expect(r.assumptions.some((a) => a.includes('SIMULATED'))).toBe(true);
  });

  it('Marketplace: volume × ATV × COM-2 percent/min/max — not SaaS MRR', () => {
    const atv = 10_000;
    const bps = 1_000; // 10%
    const expectedPer = computeCommissionMinor(atv, parseRate({ feeType: 'PERCENT', percentBps: bps, minMinor: 500, maxMinor: 2_000 }));
    expect(expectedPer).toBe(1_000); // 10% of 10000, within min/max

    const r = simulateMarketplace({
      currency: 'EGP',
      bookingsPerMonth: 80,
      ordersPerMonth: 20,
      averageTicketMinor: atv,
      feeType: 'PERCENT',
      percentBps: bps,
      minMinor: 500,
      maxMinor: 2_000,
      cancellationRateBps: 1_000, // 10% cancel → 90 completed
      refundRateBps: 500, // 5% reverse
    });
    expect(r.volumeCount).toBe(100);
    expect(r.completedCount).toBe(90);
    expect(r.completedGmvMinor).toBe(90 * atv);
    expect(r.commissionEngine).toBe('COM2_RATE');
    expect(r.commissionPerCompletedMinor).toBe(expectedPer);
    expect(r.accruedCommissionMinor).toBe(expectedPer * 90);
    expect(r.refundReverseMinor).toBe(Math.floor((r.accruedCommissionMinor * 500) / 10_000 + 0.5));
    expect(r.netCommissionMinor).toBe(r.accruedCommissionMinor - r.refundReverseMinor);
    // Must not equal anything derived from a fabricated SaaS MRR.
    expect(r.assumptions.some((a) => /not SaaS MRR/i.test(a))).toBe(true);
  });

  it('Marketplace: FLAT fee and marketplace-rule engine (percent + cap) reuse engines', () => {
    const flat = simulateMarketplace({
      bookingsPerMonth: 10,
      averageTicketMinor: 50_000,
      feeType: 'FLAT',
      flatMinor: 250,
      cancellationRateBps: 0,
      refundRateBps: 0,
    });
    expect(flat.commissionPerCompletedMinor).toBe(250);
    expect(flat.netCommissionMinor).toBe(2_500);

    const cap = 1_500;
    const mxPer = mxAmountMinor(20_000, 1_500, cap); // 15% of 20000 = 3000 → cap 1500
    expect(mxPer).toBe(1_500);
    const mx = simulateMarketplace({
      bookingsPerMonth: 4,
      averageTicketMinor: 20_000,
      marketplacePercentBps: 1_500,
      marketplaceCapMinor: cap,
    });
    expect(mx.commissionEngine).toBe('MARKETPLACE_RULE');
    expect(mx.commissionPerCompletedMinor).toBe(mxPer);
    expect(mx.netCommissionMinor).toBe(mxPer * 4);
  });

  it('Ecosystem: SaaS + marketplace labelled; platform take excludes GMV', () => {
    const out = simulateCommercial({
      currency: 'EGP',
      saas: {
        planPriceMinor: 5_000,
        interval: 'MONTHLY',
        tenantCount: 3,
        trialDays: 0,
        currentMrrMinor: 10_000,
      },
      marketplace: {
        bookingsPerMonth: 50,
        averageTicketMinor: 2_000,
        feeType: 'PERCENT',
        percentBps: 500,
        cancellationRateBps: 0,
        refundRateBps: 0,
      },
    });
    expect(out.mode).toBe('SIMULATED');
    expect(out.currency).toBe('EGP');
    expect(out.saas.recognizedMrrMinor).toBe(15_000);
    expect(out.marketplace.netCommissionMinor).toBe(computeCommissionMinor(2_000, parseRate({ feeType: 'PERCENT', percentBps: 500 })) * 50);
    expect(out.ecosystem.combinedPlatformTakeMinor).toBe(
      out.saas.recognizedMrrMinor + out.marketplace.netCommissionMinor,
    );
    expect(out.ecosystem.marketplaceCompletedGmvMinor).toBe(50 * 2_000);
    expect(out.ecosystem.combinedPlatformTakeMinor).not.toBe(out.ecosystem.marketplaceCompletedGmvMinor);
    expect(out.deltaMrrMinor).toBe(5_000);
    expect(out.estimatedCommissionMinor).toBe(out.marketplace.netCommissionMinor);
    expect(out.assumptions.some((a) => /never feeds marketplace/i.test(a))).toBe(true);
  });

  it('does not mutate the input object (invariant)', () => {
    const input = freezeSimInput({
      currency: 'EGP',
      saas: { planPriceMinor: 1000, seatCount: 2, includedSeats: 1, extraSeatPriceMinor: 100, trialDays: 0 },
      marketplace: { bookingsPerMonth: 5, averageTicketMinor: 800, percentBps: 1000 },
    });
    const before = JSON.stringify(input);
    const a = simulateCommercial(input);
    const b = simulateCommercial(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(a).toEqual(b);
    expect(a.mode).toBe('SIMULATED');
  });

  it('legacy flat fields: MRR delta without inventing commission from MRR×bookings', () => {
    const r = simulateCommercial({
      currentMrrMinor: 1_000,
      proposedMrrMinor: 1_500,
      commissionBps: 500,
      bookingsPerMonth: 10,
    });
    expect(r.mode).toBe('SIMULATED');
    expect(r.deltaMrrMinor).toBe(500);
    // Without ATV, marketplace GMV/commission stay 0 — never multiply bookings × MRR.
    expect(r.marketplace.averageTicketMinor).toBe(0);
    expect(r.estimatedCommissionMinor).toBe(0);
    expect(r.notes.some((n) => /SIMULATED/i.test(n))).toBe(true);
  });
});
