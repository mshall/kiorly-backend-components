/**
 * Bounded background probe for the dependency report (design 3.3): timeout 2 s per probe, interval 15 s, jittered, never inside a user request, a failed probe
 * never raises, and nothing is cached across a restart (a new runner starts every dependency `unknown`). The runner holds results in memory only.
 *
 * The runner does nothing until a composition supplies probes (T4b wires them); with no probes `start()` schedules nothing.
 */
import {
  PROBE_INTERVAL_MS,
  PROBE_TIMEOUT_MS,
  buildDependencyReport,
  type DependencyProbeResult,
  type DependencyReport,
  type ProbeOutcome,
  type RuntimeDependency,
} from './dependency-report';

export interface DependencyProbe {
  dependency: RuntimeDependency;
  /** Names the probe in the report, for example `peer /health/ready`. Must not contain a URL or a credential. */
  source: string;
  run(): Promise<ProbeOutcome>;
}

export interface DependencyProbeRunnerOptions {
  now?: () => number;
  timeoutMs?: number;
  intervalMs?: number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** interval * (0.8 .. 1.2). A non-finite random draw gives the plain interval. */
export function nextProbeDelayMs(random: number, intervalMs: number = PROBE_INTERVAL_MS): number {
  const r = Number.isFinite(random) ? Math.min(Math.max(random, 0), 1) : 0.5;
  return Math.round(intervalMs * (0.8 + 0.4 * r));
}

const PROBED = new Set(['ok', 'degraded', 'unavailable', 'unauthorized']);

export class DependencyProbeRunner {
  private readonly results = new Map<string, DependencyProbeResult>();
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly intervalMs: number;
  private readonly random: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private handle: unknown;
  private running = false;

  constructor(private readonly probes: readonly DependencyProbe[], opts: DependencyProbeRunnerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
    this.intervalMs = opts.intervalMs ?? PROBE_INTERVAL_MS;
    this.random = opts.random ?? Math.random;
    this.setTimer = opts.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** The last results only: this never probes. */
  report(): DependencyReport {
    return buildDependencyReport(this.results, this.now(), this.intervalMs);
  }

  /** One round: every probe once, concurrently, each bounded by the timeout. Never rejects. */
  async runOnce(): Promise<void> {
    await Promise.allSettled(this.probes.map((p) => this.probeOne(p)));
  }

  start(): void {
    if (this.running || this.probes.length === 0) return;
    this.running = true;
    this.schedule(0);
  }

  stop(): void {
    this.running = false;
    if (this.handle !== undefined) this.clearTimer(this.handle);
    this.handle = undefined;
  }

  private schedule(ms: number): void {
    this.handle = this.setTimer(() => {
      if (!this.running) return;
      void this.runOnce().finally(() => {
        if (this.running) this.schedule(nextProbeDelayMs(this.random(), this.intervalMs));
      });
    }, ms);
  }

  private async probeOne(p: DependencyProbe): Promise<void> {
    let outcome: ProbeOutcome = { state: 'unavailable', completeness: 'partial' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('probe timeout')), this.timeoutMs); });
      const got = await Promise.race([p.run(), timeout]);
      if (got && PROBED.has(got.state)) outcome = { state: got.state, completeness: got.completeness === 'full' ? 'full' : 'partial', peerArtifact: got.peerArtifact };
    } catch {
      // The detail of a failure (addresses, messages) is deliberately dropped: the report carries the state only.
    } finally {
      if (timer) clearTimeout(timer);
    }
    const at = this.now();
    const prev = this.results.get(p.dependency);
    this.results.set(p.dependency, {
      dependency: p.dependency,
      source: p.source,
      observedAt: at,
      lastOkAt: outcome.state === 'ok' ? at : prev?.lastOkAt,
      ...outcome,
    });
  }
}
