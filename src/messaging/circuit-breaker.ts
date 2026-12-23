import type { Clock } from './throttle';

/**
 * Per-provider circuit breaker (W64). Pure, injectable clock. States: CLOSED (normal) -> OPEN (fail fast, skip this provider) -> HALF_OPEN (after `openMs`, let a
 * limited number of probe sends through; one success closes, one failure re-opens) -> CLOSED.
 *
 * Opens when `failureThreshold` provider-level failures happen inside `windowMs`, or `consecutiveFailures` in a row. Only PROVIDER-level failures count (timeout,
 * network, 5xx, our credential refused); a rejected recipient or a bad payload says nothing about the provider's health (callers pass `providerLevel`).
 * Default: DISABLED (`enabled: false`), so wiring the breaker in changes nothing until configuration turns it on. Conservative suggested values: 5 failures / 60 s, open 30 s, 1 probe.
 */
export interface BreakerConfig { enabled?: boolean; failureThreshold?: number; windowMs?: number; consecutiveFailures?: number; openMs?: number; halfOpenProbes?: number }
export const BREAKER_DEFAULTS: Required<BreakerConfig> = { enabled: false, failureThreshold: 5, windowMs: 60_000, consecutiveFailures: 0, openMs: 30_000, halfOpenProbes: 1 };
export type BreakerState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export class CircuitBreaker {
  private readonly cfg: Required<BreakerConfig>;
  private failures: number[] = [];
  private streak = 0;
  private openedAt = 0;
  private probes = 0;
  private opened = false;
  constructor(cfg: BreakerConfig = {}, private readonly now: Clock = Date.now) { this.cfg = { ...BREAKER_DEFAULTS, ...cfg }; }

  get state(): BreakerState {
    if (!this.cfg.enabled || !this.opened) return 'CLOSED';
    return this.now() - this.openedAt >= this.cfg.openMs ? 'HALF_OPEN' : 'OPEN';
  }
  /** Milliseconds until a probe is allowed (0 unless OPEN). */
  retryInMs(): number { return this.state === 'OPEN' ? Math.max(0, this.openedAt + this.cfg.openMs - this.now()) : 0; }

  /** Ask before sending. CLOSED: yes. OPEN: no. HALF_OPEN: yes while probe slots remain (the slot is taken here). */
  allow(): boolean {
    const s = this.state;
    if (s === 'CLOSED') return true;
    if (s === 'OPEN') return false;
    if (this.probes >= this.cfg.halfOpenProbes) return false;
    this.probes++; return true;
  }
  success(): void { this.streak = 0; this.failures = []; this.opened = false; this.probes = 0; }
  /** `providerLevel` false (bad recipient, bad payload) is ignored: it is not a health signal. */
  failure(providerLevel = true): void {
    if (!this.cfg.enabled || !providerLevel) return;
    const t = this.now();
    if (this.state === 'HALF_OPEN') { this.trip(t); return; }
    this.failures = this.failures.filter((x) => x > t - this.cfg.windowMs); this.failures.push(t); this.streak++;
    if (this.failures.length >= this.cfg.failureThreshold || (this.cfg.consecutiveFailures > 0 && this.streak >= this.cfg.consecutiveFailures)) this.trip(t);
  }
  private trip(t: number) { this.opened = true; this.openedAt = t; this.probes = 0; this.failures = []; this.streak = 0; }
}

/** One breaker per provider key (for example `SMS:aggregator-a`), created on demand with the shared configuration. */
export class BreakerRegistry {
  private readonly map = new Map<string, CircuitBreaker>();
  constructor(private readonly cfg: BreakerConfig = {}, private readonly now: Clock = Date.now) {}
  for(key: string): CircuitBreaker { let b = this.map.get(key); if (!b) { b = new CircuitBreaker(this.cfg, this.now); this.map.set(key, b); } return b; }
  snapshot(): Record<string, BreakerState> { return Object.fromEntries([...this.map].map(([k, b]) => [k, b.state])); }
}
