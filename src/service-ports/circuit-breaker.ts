/** Per-port circuit breaker: opens after `threshold` consecutive transient failures, half-opens after `resetMs` (one probe), closes on success. */
export class CircuitBreaker {
  private failures = 0;
  private openedAt = 0;
  private probing = false;
  constructor(private readonly threshold = 5, private readonly resetMs = 15_000, private readonly now: () => number = Date.now) {}
  get state(): 'closed' | 'open' | 'half-open' {
    if (this.failures < this.threshold) return 'closed';
    return this.now() - this.openedAt >= this.resetMs ? 'half-open' : 'open';
  }
  /** true when a call may go out now (a half-open breaker lets exactly one probe through) */
  allow(): boolean {
    const s = this.state;
    if (s === 'closed') return true;
    if (s === 'half-open' && !this.probing) { this.probing = true; return true; }
    return false;
  }
  success() { this.failures = 0; this.probing = false; }
  failure() { this.failures++; this.probing = false; if (this.failures >= this.threshold) this.openedAt = this.now(); }
}
