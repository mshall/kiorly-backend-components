/**
 * Marketplace-owned analytics event recorder, the WRITE half of contract `analytics.event.v1` (`@kiorly/contracts` 2.3.0, event `analytics.event.recorded.v1`, W418). The provider emits one
 * outbox row per tracked action; its relay hands the row to this handle over the signed `service-handle-marketplace` port, and the marketplace stores one row per `eventKey`. Shapes are
 * declared structurally (as for `AnalyticsAggregatePort`) so the platform package does not depend on a contracts version; the marketplace implementation and the contract tests keep them aligned.
 *
 * The event carries the closed classified set only (an action name from a closed list, a market, a time, bounded tokens, a district slug, a care type, a visit location): no patient or account
 * reference and no free text. The owner validates it again and refuses anything outside the set with a typed 400.
 */
export interface AnalyticsRecordInput {
  eventKey: string; action: string; market: string; occurredAt: string;
  specialtyCode?: string; providerId?: string; code?: string; district?: string; careType?: string; serviceLocation?: string;
}
/** RECORDED = a new row; DUPLICATE = this `eventKey` was already stored (a replay, nothing changed); DISABLED = the owner's kill switch is off, the event was acknowledged and not stored. */
export interface AnalyticsRecordAnswer { outcome: 'RECORDED' | 'DUPLICATE' | 'DISABLED' }

/** One keyed write. Idempotent by `eventKey`: the same key always yields one stored row, whatever the delivery order or count. */
export interface AnalyticsRecorderPort {
  record(event: AnalyticsRecordInput): Promise<AnalyticsRecordAnswer>;
}

declare module './service-handles' {
  interface ServiceHandles {
    /** Served by the marketplace (it owns the analytics event rows); called by the provider outbox relay. Strict: an unreachable marketplace is a typed 503 and the outbox retries with backoff (dead after 8 attempts, replayable). */
    analyticsRecorder: AnalyticsRecorderPort;
  }
}
