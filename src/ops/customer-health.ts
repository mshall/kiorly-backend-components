/**
 * D-71 — Kiorly canonical, versioned customer-health definition.
 *
 * ONE deterministic definition shared by the Customer Success Center and the Provider 360 registry.
 * Pure rules: no Nest, no Prisma, no clock reads, no randomness. Any change to a weight, threshold,
 * dimension mapping or override rule MUST publish a new CUSTOMER_HEALTH_DEFINITION_VERSION.
 *
 * Six weighted dimensions combine the existing documented indicators (control-center-customer-success.ts):
 *   adoption               20  onboarding_progress, activation_milestones, setup_signals, listing_status
 *   successful_usage       20  adoption_bookings
 *   retention              15  renewal_window, trial_window
 *   billing_health         15  subscription_readiness
 *   support_burden         15  support_load, escalations
 *   operational_reliability 15 operational_reliability
 *
 * Rules (PROPOSED_DEFAULT, recorded in Docs/CONTROL_CENTER.md):
 *  - A dimension takes the worst known status among its mapped indicators (RED > AMBER > GREEN).
 *    UNKNOWN and NOT_APPLICABLE indicators never count and never invent a status.
 *  - Known dimension statuses score GREEN = 100, AMBER = 60, RED = 0.
 *  - aggregateScore = round(Σ(weight × points) / Σ(weights of known dimensions)) (missing dimensions
 *    are excluded, not treated as zero). status = GREEN when aggregateScore >= 90, AMBER when >= 60,
 *    RED below 60; UNKNOWN when no dimension is known.
 *  - Severe override: any active severe event supplied by the caller (SAFETY: HIGH/CRITICAL Trust &
 *    Safety case linked to the organisation; RELIABILITY: active SEV1 mapped to CRITICAL or SEV2 mapped
 *    to HIGH platform incident affecting the organisation's market) forces status = RED regardless of
 *    aggregateScore / aggregateStatus. A severe RELIABILITY event also forces the
 *    operational_reliability dimension to RED. The underlying aggregateStatus / aggregateScore remain
 *    on the result for explainability.
 *
 * The service decides which source rows are active severe events (fail closed: only active rows), and
 * passes them as `severeHealthEvents` on CsOrgFacts.
 */

export const CUSTOMER_HEALTH_DEFINITION_VERSION = '2026-12-19.v1' as const;

export type CustomerHealthStatus = 'GREEN' | 'AMBER' | 'RED' | 'UNKNOWN';
export type CustomerHealthIndicatorStatus = CustomerHealthStatus | 'NOT_APPLICABLE';

export const CUSTOMER_HEALTH_DIMENSION_KEYS = [
  'adoption',
  'successful_usage',
  'retention',
  'billing_health',
  'support_burden',
  'operational_reliability',
] as const;
export type CustomerHealthDimensionKey = (typeof CUSTOMER_HEALTH_DIMENSION_KEYS)[number];

export interface CustomerHealthDimensionDefinition {
  key: CustomerHealthDimensionKey;
  label: string;
  /** Integer percentage of the overall score; the six weights sum to 100. */
  weight: number;
  indicators: readonly string[];
  rule: string;
}

export type SevereCustomerHealthEventKind = 'SAFETY' | 'RELIABILITY';
export type SevereCustomerHealthEventSeverity = 'HIGH' | 'CRITICAL';

/** An active severe event already filtered by the data source (closed/resolved rows are never passed). */
export interface SevereCustomerHealthEvent {
  ref: string;
  kind: SevereCustomerHealthEventKind;
  severity: SevereCustomerHealthEventSeverity;
}

export interface CustomerHealthIndicatorLike {
  key: string;
  status: string;
}

export const CUSTOMER_HEALTH_DEFINITION = {
  version: CUSTOMER_HEALTH_DEFINITION_VERSION,
  name: 'Kiorly canonical customer health',
  dimensions: [
    {
      key: 'adoption',
      label: 'Adoption',
      weight: 20,
      indicators: ['onboarding_progress', 'activation_milestones', 'setup_signals', 'listing_status'],
      rule: 'worst known status among onboarding_progress, activation_milestones, setup_signals and listing_status',
    },
    {
      key: 'successful_usage',
      label: 'Successful usage',
      weight: 20,
      indicators: ['adoption_bookings'],
      rule: 'successful workflows / confirmed bookings in the adoption window (adoption_bookings)',
    },
    {
      key: 'retention',
      label: 'Retention',
      weight: 15,
      indicators: ['renewal_window', 'trial_window'],
      rule: 'worst known status among renewal_window and trial_window (CS-recorded dates)',
    },
    {
      key: 'billing_health',
      label: 'Billing health',
      weight: 15,
      indicators: ['subscription_readiness'],
      rule: 'subscription_readiness fact (billing itself stays in each product: needs_domain_api)',
    },
    {
      key: 'support_burden',
      label: 'Support burden',
      weight: 15,
      indicators: ['support_load', 'escalations'],
      rule: 'worst known status among support_load and escalations',
    },
    {
      key: 'operational_reliability',
      label: 'Operational reliability',
      weight: 15,
      indicators: ['operational_reliability'],
      rule: 'inbound integration reliability in the adoption window (failed / dead events), plus severe reliability overrides',
    },
  ] as readonly CustomerHealthDimensionDefinition[],
  statusPoints: { GREEN: 100, AMBER: 60, RED: 0 } as Readonly<Record<'GREEN' | 'AMBER' | 'RED', number>>,
  thresholds: { greenAtLeast: 90, amberAtLeast: 60 },
  severeOverride: {
    kinds: ['SAFETY', 'RELIABILITY'] as readonly SevereCustomerHealthEventKind[],
    severities: ['HIGH', 'CRITICAL'] as readonly SevereCustomerHealthEventSeverity[],
    rule:
      'Any active HIGH/CRITICAL SAFETY (Trust & Safety case linked to the organisation) or RELIABILITY ' +
      '(active SEV1/SEV2 incident affecting the organisation market: SEV1 -> CRITICAL, SEV2 -> HIGH) event ' +
      'forces overall health RED regardless of the weighted aggregate. A severe RELIABILITY event also ' +
      'forces the operational_reliability dimension RED.',
  },
  missingData:
    'UNKNOWN and NOT_APPLICABLE indicators are ignored; a dimension with no known indicator is UNKNOWN and excluded; ' +
    'known weights are renormalised; no known dimension -> UNKNOWN unless a severe override applies.',
} as const;

/** Human-readable rule text for API/UI (single source of truth with the definition above). */
export function customerHealthRuleText(): string {
  return (
    `D-71 customer-health ${CUSTOMER_HEALTH_DEFINITION_VERSION}: weighted six-dimension score ` +
    `(adoption 20, successful_usage 20, retention 15, billing_health 15, support_burden 15, operational_reliability 15; ` +
    `GREEN 100 / AMBER 60 / RED 0; GREEN >= 90, AMBER >= 60, RED < 60). UNKNOWN and NOT_APPLICABLE indicators/dimensions ` +
    `are ignored and known weights renormalised; no known dimension -> UNKNOWN. Any active severe SAFETY or RELIABILITY ` +
    `event (HIGH/CRITICAL Trust & Safety case, or active SEV1/SEV2 incident in the organisation market) forces RED ` +
    `regardless of the aggregate score.`
  );
}

export interface CustomerHealthDimensionResult {
  key: CustomerHealthDimensionKey;
  label: string;
  weight: number;
  status: CustomerHealthStatus;
  /** Indicator statuses that produced this dimension (copied from the input, never invented). */
  indicators: Array<{ key: string; status: CustomerHealthIndicatorStatus }>;
}

export interface CustomerHealthResult {
  version: typeof CUSTOMER_HEALTH_DEFINITION_VERSION;
  /** Final status: aggregateStatus unless a severe override forces RED. */
  status: CustomerHealthStatus;
  /** Weighted aggregate before any severe override (for explainability). */
  aggregateStatus: CustomerHealthStatus;
  /** Rounded weighted score over known dimensions, or null when no dimension is known. */
  aggregateScore: number | null;
  dimensions: CustomerHealthDimensionResult[];
  overridden: boolean;
  /** The deterministic first active severe event that caused the override, or null. */
  override: SevereCustomerHealthEvent | null;
  /** Unique active severe events considered (after limiting to supported kinds/severities). */
  severeEventCount: number;
}

const KNOWN: readonly CustomerHealthStatus[] = ['GREEN', 'AMBER', 'RED'];
const SEVERE_KINDS: readonly string[] = ['SAFETY', 'RELIABILITY'];
const SEVERE_SEVERITIES: readonly string[] = ['HIGH', 'CRITICAL'];

const isKnown = (s: string): s is 'GREEN' | 'AMBER' | 'RED' => KNOWN.includes(s as CustomerHealthStatus);

/** Worst known status in a list of indicator statuses; UNKNOWN/NOT_APPLICABLE are ignored. */
function worstKnown(statuses: readonly string[]): CustomerHealthStatus {
  const known = statuses.filter(isKnown);
  if (!known.length) return 'UNKNOWN';
  if (known.includes('RED')) return 'RED';
  if (known.includes('AMBER')) return 'AMBER';
  return 'GREEN';
}

/**
 * Compute the canonical customer health. Pure and deterministic: the same indicators, severe events
 * and definition version always give the same result; input order does not matter.
 */
export function computeCustomerHealth(
  indicators: readonly CustomerHealthIndicatorLike[],
  severeEvents: readonly SevereCustomerHealthEvent[] = [],
): CustomerHealthResult {
  const statusOf = new Map<string, string>();
  const rank = (status: string): number => (status === 'RED' ? 3 : status === 'AMBER' ? 2 : status === 'GREEN' ? 1 : 0);
  for (const i of indicators) {
    // Duplicate keys are combined deterministically by worst known status (RED > AMBER > GREEN); UNKNOWN/NOT_APPLICABLE
    // never override a known reading. Indicators normally have unique keys.
    const prev = statusOf.get(i.key);
    if (prev === undefined || rank(i.status) > rank(prev)) statusOf.set(i.key, i.status);
  }

  // Deduplicate + order severe events so the chosen override is independent of caller order.
  const active = new Map<string, SevereCustomerHealthEvent>();
  for (const e of severeEvents) {
    if (!e || typeof e.ref !== 'string' || !e.ref) continue;
    if (!SEVERE_KINDS.includes(e.kind) || !SEVERE_SEVERITIES.includes(e.severity)) continue;
    active.set(`${e.kind}|${e.severity}|${e.ref}`, { ref: e.ref, kind: e.kind, severity: e.severity });
  }
  const sortedEvents = [...active.values()].sort(
    (a, b) =>
      SEVERE_SEVERITIES.indexOf(b.severity) - SEVERE_SEVERITIES.indexOf(a.severity) ||
      SEVERE_KINDS.indexOf(a.kind) - SEVERE_KINDS.indexOf(b.kind) ||
      a.ref.localeCompare(b.ref),
  );
  const override = sortedEvents[0] ?? null;

  const dimensions: CustomerHealthDimensionResult[] = CUSTOMER_HEALTH_DEFINITION.dimensions.map((def) => {
    const mapped = def.indicators.map((key) => {
      const status = statusOf.get(key);
      if (!status || !['GREEN', 'AMBER', 'RED', 'UNKNOWN', 'NOT_APPLICABLE'].includes(status)) {
        return { key, status: 'UNKNOWN' as CustomerHealthIndicatorStatus };
      }
      return { key, status: status as CustomerHealthIndicatorStatus };
    });
    return {
      key: def.key,
      label: def.label,
      weight: def.weight,
      status: worstKnown(mapped.map((m) => m.status)),
      indicators: mapped,
    };
  });

  const knownDims = dimensions.filter((d) => d.status !== 'UNKNOWN');
  const weightSum = knownDims.reduce((sum, d) => sum + d.weight, 0);
  const weightedPoints = knownDims.reduce((sum, d) => {
    const points = CUSTOMER_HEALTH_DEFINITION.statusPoints[d.status as 'GREEN' | 'AMBER' | 'RED'];
    return sum + d.weight * points;
  }, 0);
  const aggregateScore = weightSum > 0 ? Math.round(weightedPoints / weightSum) : null;
  const aggregateStatus: CustomerHealthStatus =
    aggregateScore === null
      ? 'UNKNOWN'
      : aggregateScore >= CUSTOMER_HEALTH_DEFINITION.thresholds.greenAtLeast
        ? 'GREEN'
        : aggregateScore >= CUSTOMER_HEALTH_DEFINITION.thresholds.amberAtLeast
          ? 'AMBER'
          : 'RED';

  const overridden = override !== null;
  const status: CustomerHealthStatus = overridden ? 'RED' : aggregateStatus;
  if (override?.kind === 'RELIABILITY') {
    const reliability = dimensions.find((d) => d.key === 'operational_reliability');
    if (reliability) reliability.status = 'RED';
  }

  return {
    version: CUSTOMER_HEALTH_DEFINITION_VERSION,
    status,
    aggregateStatus,
    aggregateScore,
    dimensions,
    overridden,
    override,
    severeEventCount: sortedEvents.length,
  };
}

/** Map an existing indicator key onto its canonical dimension (for explainability / UI grouping). */
export function customerHealthDimensionForIndicator(indicatorKey: string): CustomerHealthDimensionDefinition | null {
  for (const def of CUSTOMER_HEALTH_DEFINITION.dimensions) {
    if (def.indicators.includes(indicatorKey)) return def;
  }
  return null;
}
