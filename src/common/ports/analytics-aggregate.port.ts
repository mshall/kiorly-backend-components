/**
 * Marketplace-owned analytics aggregate read the Provider consumes instead of reading the marketplace's AnalyticsEvent table (provider handle-reads wave 3; contract
 * `analytics.event.v1`, `@kiorly/contracts` 2.3.0, openapi/kiorly-analytics-event.v1.openapi.json). Shapes are declared structurally here so the platform package does not
 * depend on an unreleased contracts version; the marketplace implementation and the contract tests keep the two aligned. The write half of the contract is the event
 * `analytics.event.recorded.v1` (outbox), not a handle command.
 */
export interface AnalyticsAggregateInput { since: string; until?: string; markets?: string[]; providerIds?: string[]; names?: string[] }
export interface AnalyticsAggregateTotal { name: string; count: number }
export interface AnalyticsAggregateGroup { name: string; careType: string | null; serviceLocation: string | null; count: number }
export interface AnalyticsAggregateAnswer { totals: AnalyticsAggregateTotal[]; groups: AnalyticsAggregateGroup[]; asOf: string }

/** One read; it returns counts only (never a row, an event key, a provider, a district or an account reference). */
export interface AnalyticsAggregatePort {
  aggregate(input: AnalyticsAggregateInput): Promise<AnalyticsAggregateAnswer>;
}

declare module './service-handles' {
  interface ServiceHandles {
    /** Served by the marketplace (it owns the analytics event rows); read by the provider liquidity dashboard. Fail closed: an unreachable marketplace is a typed 503 and the caller shows zeros flagged as degraded. */
    analyticsAggregate: AnalyticsAggregatePort;
  }
}
