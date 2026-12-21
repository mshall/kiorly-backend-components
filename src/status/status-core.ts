/**
 * Component health, pure rules (Depth Master 03.3). Honesty first: a component is UP, DEGRADED or DOWN only when a probe measured it recently;
 * otherwise it is UNKNOWN. No sample, no number. A sampled-availability ratio is shown only when there are enough samples in the window to mean something.
 * The market being closed (prelaunch) is a different fact from an outage and is never folded into these states.
 */
export const STATUS_COMPONENTS = ['identity', 'bookings', 'payments', 'notifications', 'business_services', 'results'] as const;
export type StatusComponent = (typeof STATUS_COMPONENTS)[number];
export type ProbeState = 'UP' | 'DEGRADED' | 'DOWN';
export type ComponentState = 'OPERATIONAL' | 'DEGRADED' | 'OUTAGE' | 'MAINTENANCE' | 'UNKNOWN';
export type EventKind = 'INCIDENT' | 'MAINTENANCE';
export type EventImpact = 'DEGRADED' | 'OUTAGE' | 'MAINTENANCE';

/** A probe older than this is stale: the component reads UNKNOWN again rather than showing an old "up". */
export const FRESH_MS = 10 * 60_000;
/** Window and minimum sample count before any ratio may be published. */
export const WINDOW_MS = 24 * 3_600_000;
export const MIN_SAMPLES_FOR_RATIO = 12;

export interface Probe { state: ProbeState; measuredAt: Date }
export interface StatusEventRow { id: string; component: string; kind: EventKind; impact: EventImpact; status: string; titleAr: string; titleEn: string; bodyAr?: string | null; bodyEn?: string | null; startsAt: Date; endsAt?: Date | null; resolvedAt?: Date | null; published: boolean }

export interface ComponentSummary {
  component: StatusComponent;
  state: ComponentState;
  /** When the latest probe was taken, or null if the component has never been measured. */
  lastMeasuredAt: string | null;
  /** True only if the latest probe is within the freshness window. */
  fresh: boolean;
  freshnessSeconds: number | null;
  /** Share of probes that were UP in the last 24 h, or null when fewer than MIN_SAMPLES_FOR_RATIO were taken. Never estimated. */
  sampledAvailability: number | null;
  sampleCount: number;
  activeEvent: { id: string; kind: EventKind; impact: EventImpact; titleAr: string; titleEn: string; startsAt: string; endsAt: string | null } | null;
}

const isPublishedActive = (e: StatusEventRow, now: Date) =>
  e.published && !e.resolvedAt && e.startsAt.getTime() <= now.getTime() && (!e.endsAt || e.endsAt.getTime() > now.getTime());

export function summarizeComponent(component: StatusComponent, probes: Probe[], events: StatusEventRow[], now: Date): ComponentSummary {
  const windowed = probes.filter((p) => p.measuredAt.getTime() <= now.getTime() && now.getTime() - p.measuredAt.getTime() <= WINDOW_MS);
  const latest = [...probes].filter((p) => p.measuredAt.getTime() <= now.getTime()).sort((a, b) => b.measuredAt.getTime() - a.measuredAt.getTime())[0];
  const age = latest ? now.getTime() - latest.measuredAt.getTime() : null;
  const fresh = age !== null && age <= FRESH_MS;
  const active = events.filter((e) => e.component === component && isPublishedActive(e, now)).sort((a, b) => rank(b.impact) - rank(a.impact))[0] ?? null;

  let state: ComponentState = 'UNKNOWN';
  if (fresh && latest) state = latest.state === 'UP' ? 'OPERATIONAL' : latest.state === 'DEGRADED' ? 'DEGRADED' : 'OUTAGE';
  // An announced event is a human statement and always shows; it never makes a measured-worse state look better.
  if (active) {
    const declared: ComponentState = active.impact === 'MAINTENANCE' ? 'MAINTENANCE' : active.impact === 'OUTAGE' ? 'OUTAGE' : 'DEGRADED';
    if (active.impact === 'MAINTENANCE') state = 'MAINTENANCE';
    else if (state === 'UNKNOWN' || state === 'OPERATIONAL' || (state === 'DEGRADED' && declared === 'OUTAGE')) state = declared;
  }
  const ratio = windowed.length >= MIN_SAMPLES_FOR_RATIO ? Math.round((windowed.filter((p) => p.state === 'UP').length / windowed.length) * 10_000) / 100 : null;
  return {
    component, state,
    lastMeasuredAt: latest ? latest.measuredAt.toISOString() : null,
    fresh, freshnessSeconds: age === null ? null : Math.floor(age / 1000),
    sampledAvailability: ratio, sampleCount: windowed.length,
    activeEvent: active ? { id: active.id, kind: active.kind, impact: active.impact, titleAr: active.titleAr, titleEn: active.titleEn, startsAt: active.startsAt.toISOString(), endsAt: active.endsAt ? active.endsAt.toISOString() : null } : null,
  };
}
const rank = (i: EventImpact) => (i === 'OUTAGE' ? 3 : i === 'DEGRADED' ? 2 : 1);

/** Overall line: UNKNOWN unless every component was measured. Never "all operational" from partial evidence. */
export function overall(parts: ComponentSummary[]): ComponentState {
  if (parts.some((p) => p.state === 'OUTAGE')) return 'OUTAGE';
  if (parts.some((p) => p.state === 'DEGRADED')) return 'DEGRADED';
  if (parts.some((p) => p.state === 'MAINTENANCE')) return 'MAINTENANCE';
  if (parts.some((p) => p.state === 'UNKNOWN')) return 'UNKNOWN';
  return 'OPERATIONAL';
}

export function isComponent(v: unknown): v is StatusComponent { return typeof v === 'string' && (STATUS_COMPONENTS as readonly string[]).includes(v); }

/** Public history: published events from the last N days, newest first. */
export function publicHistory(events: StatusEventRow[], now: Date, days = 90) {
  const from = now.getTime() - days * 86_400_000;
  return events
    .filter((e) => e.published && e.startsAt.getTime() >= from)
    .sort((a, b) => b.startsAt.getTime() - a.startsAt.getTime())
    .map((e) => ({ id: e.id, component: e.component, kind: e.kind, impact: e.impact, status: e.status, titleAr: e.titleAr, titleEn: e.titleEn, bodyAr: e.bodyAr ?? null, bodyEn: e.bodyEn ?? null, startsAt: e.startsAt.toISOString(), endsAt: e.endsAt ? e.endsAt.toISOString() : null, resolvedAt: e.resolvedAt ? e.resolvedAt.toISOString() : null }));
}
