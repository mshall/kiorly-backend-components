/**
 * D-71 — canonical versioned customer-health definition: weighted six-dimension aggregate,
 * severe SAFETY / RELIABILITY override, missing-data handling and determinism.
 */
import { describe, expect, it } from '@jest/globals';
import {
  CUSTOMER_HEALTH_DEFINITION,
  CUSTOMER_HEALTH_DEFINITION_VERSION,
  computeCustomerHealth,
  customerHealthDimensionForIndicator,
  customerHealthRuleText,
  type CustomerHealthIndicatorLike,
  type SevereCustomerHealthEvent,
} from './customer-health';
import { INDICATOR_KEYS } from './control-center-customer-success';

const DIMS = CUSTOMER_HEALTH_DEFINITION.dimensions;
const allGreen = (): CustomerHealthIndicatorLike[] =>
  DIMS.flatMap((d) => d.indicators.map((key) => ({ key, status: 'GREEN' as const })));
const setStatus = (
  indicators: CustomerHealthIndicatorLike[],
  key: string,
  status: CustomerHealthIndicatorLike['status'],
): CustomerHealthIndicatorLike[] => indicators.map((i) => (i.key === key ? { ...i, status } : i));

describe('D-71 canonical customer health definition', () => {
  it('is one versioned definition: six weighted dimensions sum to 100 and map every documented indicator', () => {
    expect(CUSTOMER_HEALTH_DEFINITION_VERSION).toBe('2026-12-19.v1');
    expect(CUSTOMER_HEALTH_DEFINITION.version).toBe(CUSTOMER_HEALTH_DEFINITION_VERSION);
    expect(DIMS.map((d) => d.key)).toEqual([
      'adoption', 'successful_usage', 'retention', 'billing_health', 'support_burden', 'operational_reliability',
    ]);
    expect(DIMS.reduce((sum, d) => sum + d.weight, 0)).toBe(100);
    for (const d of DIMS) {
      expect(d.weight).toBeGreaterThan(0);
      expect(d.rule.length).toBeGreaterThan(10);
      for (const key of d.indicators) expect(INDICATOR_KEYS).toContain(key);
    }
    const mapped = DIMS.flatMap((d) => d.indicators);
    expect([...mapped].sort()).toEqual([...INDICATOR_KEYS].sort());

    expect(customerHealthDimensionForIndicator('onboarding_progress')?.key).toBe('adoption');
    expect(customerHealthDimensionForIndicator('adoption_bookings')?.key).toBe('successful_usage');
    expect(customerHealthDimensionForIndicator('renewal_window')?.key).toBe('retention');
    expect(customerHealthDimensionForIndicator('subscription_readiness')?.key).toBe('billing_health');
    expect(customerHealthDimensionForIndicator('support_load')?.key).toBe('support_burden');
    expect(customerHealthDimensionForIndicator('operational_reliability')?.key).toBe('operational_reliability');
    expect(customerHealthRuleText()).toContain(CUSTOMER_HEALTH_DEFINITION_VERSION);
    expect(customerHealthRuleText()).toMatch(/severe/i);
  });

  it('healthy aggregate: every dimension GREEN gives GREEN with score 100 and no override', () => {
    const result = computeCustomerHealth(allGreen());
    expect(result.version).toBe(CUSTOMER_HEALTH_DEFINITION_VERSION);
    expect(result.status).toBe('GREEN');
    expect(result.aggregateStatus).toBe('GREEN');
    expect(result.aggregateScore).toBe(100);
    expect(result.overridden).toBe(false);
    expect(result.override).toBeNull();
    expect(result.severeEventCount).toBe(0);
    expect(result.dimensions.map((d) => d.status)).toEqual(['GREEN', 'GREEN', 'GREEN', 'GREEN', 'GREEN', 'GREEN']);
  });

  it('combines the six dimensions with weights: one AMBER stays healthy, RED dimensions pull the aggregate down, low scores are RED', () => {
    // support_burden (15): worst indicator AMBER -> 100 - 15*0.4 = 94 -> GREEN.
    const supportAmber = setStatus(allGreen(), 'support_load', 'AMBER');
    const r1 = computeCustomerHealth(supportAmber);
    expect(r1.aggregateScore).toBe(94);
    expect(r1.status).toBe('GREEN');
    expect(r1.dimensions.find((d) => d.key === 'support_burden')?.status).toBe('AMBER');

    // adoption (20) RED -> 80 -> AMBER.
    const adoptionRed = setStatus(allGreen(), 'onboarding_progress', 'RED');
    const r2 = computeCustomerHealth(adoptionRed);
    expect(r2.aggregateScore).toBe(80);
    expect(r2.status).toBe('AMBER');
    expect(r2.overridden).toBe(false);

    // retention (15) RED too -> 65 -> AMBER.
    const r3 = computeCustomerHealth(setStatus(adoptionRed, 'renewal_window', 'RED'));
    expect(r3.aggregateScore).toBe(65);
    expect(r3.status).toBe('AMBER');

    // successful_usage (20) RED as well -> 45 -> RED, still without an override.
    const r4 = computeCustomerHealth(setStatus(setStatus(adoptionRed, 'renewal_window', 'RED'), 'adoption_bookings', 'RED'));
    expect(r4.aggregateScore).toBe(45);
    expect(r4.status).toBe('RED');
    expect(r4.aggregateStatus).toBe('RED');
    expect(r4.overridden).toBe(false);
  });

  it('missing data: UNKNOWN and NOT_APPLICABLE never invent a status; known weights are renormalised; no data -> UNKNOWN', () => {
    const onlySupportAmber: CustomerHealthIndicatorLike[] = [
      { key: 'support_load', status: 'AMBER' },
      { key: 'escalations', status: 'UNKNOWN' },
      { key: 'onboarding_progress', status: 'NOT_APPLICABLE' },
      { key: 'adoption_bookings', status: 'UNKNOWN' },
    ];
    const r = computeCustomerHealth(onlySupportAmber);
    expect(r.dimensions.find((d) => d.key === 'support_burden')?.status).toBe('AMBER');
    expect(r.dimensions.find((d) => d.key === 'adoption')?.status).toBe('UNKNOWN');
    expect(r.dimensions.filter((d) => d.status !== 'UNKNOWN')).toHaveLength(1);
    expect(r.aggregateScore).toBe(60); // renormalised over support_burden only (60), not diluted by missing dimensions
    expect(r.aggregateStatus).toBe('AMBER');
    expect(r.status).toBe('AMBER');

    const none = computeCustomerHealth([
      { key: 'onboarding_progress', status: 'UNKNOWN' },
      { key: 'adoption_bookings', status: 'NOT_APPLICABLE' },
      { key: 'operational_reliability', status: 'UNKNOWN' },
    ]);
    expect(none.status).toBe('UNKNOWN');
    expect(none.aggregateStatus).toBe('UNKNOWN');
    expect(none.aggregateScore).toBeNull();
    expect(none.overridden).toBe(false);
  });

  it('severe SAFETY override forces RED even when the aggregate is healthy (100 / GREEN)', () => {
    const safety: SevereCustomerHealthEvent = { ref: 'case_1', kind: 'SAFETY', severity: 'CRITICAL' };
    const r = computeCustomerHealth(allGreen(), [safety]);
    expect(r.status).toBe('RED');
    expect(r.overridden).toBe(true);
    expect(r.override).toEqual(safety);
    expect(r.severeEventCount).toBe(1);
    expect(r.aggregateStatus).toBe('GREEN');
    expect(r.aggregateScore).toBe(100);
    // SAFETY has no dimension of its own: it overrides the overall status only.
    expect(r.dimensions.find((d) => d.key === 'operational_reliability')?.status).toBe('GREEN');
  });

  it('severe RELIABILITY override forces RED and the operational_reliability dimension RED', () => {
    const reliability: SevereCustomerHealthEvent = { ref: 'inc_1', kind: 'RELIABILITY', severity: 'HIGH' };
    const r = computeCustomerHealth(allGreen(), [reliability]);
    expect(r.status).toBe('RED');
    expect(r.overridden).toBe(true);
    expect(r.override).toEqual(reliability);
    expect(r.aggregateStatus).toBe('GREEN');
    expect(r.aggregateScore).toBe(100);
    expect(r.dimensions.find((d) => d.key === 'operational_reliability')?.status).toBe('RED');

    // A severe event with no usable indicator data still overrides UNKNOWN -> RED.
    const noData = computeCustomerHealth([], [reliability]);
    expect(noData.aggregateStatus).toBe('UNKNOWN');
    expect(noData.aggregateScore).toBeNull();
    expect(noData.status).toBe('RED');
    expect(noData.overridden).toBe(true);
  });

  it('only supported severe kinds/severities override; non-severe events are ignored deterministically', () => {
    const ignored = [
      { ref: 'low', kind: 'SAFETY', severity: 'LOW' },
      { ref: 'medium', kind: 'RELIABILITY', severity: 'MEDIUM' },
      { ref: '', kind: 'SAFETY', severity: 'CRITICAL' },
    ] as unknown as SevereCustomerHealthEvent[];
    const r = computeCustomerHealth(allGreen(), ignored);
    expect(r.status).toBe('GREEN');
    expect(r.overridden).toBe(false);
    expect(r.severeEventCount).toBe(0);
  });

  it('is deterministic and order-independent; the most severe event is reported as the override', () => {
    const events: SevereCustomerHealthEvent[] = [
      { ref: 'b', kind: 'RELIABILITY', severity: 'HIGH' },
      { ref: 'a', kind: 'SAFETY', severity: 'CRITICAL' },
      { ref: 'a', kind: 'SAFETY', severity: 'CRITICAL' },
    ];
    const forward = computeCustomerHealth(allGreen(), events);
    const reversed = computeCustomerHealth([...allGreen()].reverse(), [...events].reverse());
    expect(reversed).toEqual(forward);
    expect(forward.override).toEqual({ ref: 'a', kind: 'SAFETY', severity: 'CRITICAL' });
    expect(forward.severeEventCount).toBe(2); // deduplicated
    expect(computeCustomerHealth(allGreen(), events)).toEqual(computeCustomerHealth(allGreen(), events));
  });
});
