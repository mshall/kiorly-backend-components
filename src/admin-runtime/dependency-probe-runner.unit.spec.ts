import { describe, expect, it, jest } from '@jest/globals';
import { DependencyProbeRunner, nextProbeDelayMs, type DependencyProbe } from './dependency-probe-runner';
import { PROBE_INTERVAL_MS, PROBE_TIMEOUT_MS } from './dependency-report';

const NOW = 1_800_000_000_000;
const probe = (dependency: DependencyProbe['dependency'], run: DependencyProbe['run']): DependencyProbe => ({ dependency, source: 'peer /health/ready', run });
const runner = (probes: DependencyProbe[], over: Record<string, unknown> = {}) =>
  new DependencyProbeRunner(probes, { now: () => NOW, timeoutMs: 25, ...over });

describe('DependencyProbeRunner: bounded background probe, never inside a request', () => {
  it('uses the design constants by default', () => {
    expect(PROBE_TIMEOUT_MS).toBe(2_000);
    expect(PROBE_INTERVAL_MS).toBe(15_000);
  });

  it('starts every dependency unknown (no state before the first probe)', () => {
    const r = runner([]);
    expect(r.report().dependencies.every((d) => d.state === 'unknown')).toBe(true);
  });

  it('records an ok result with source, time and peer artifact', async () => {
    const r = runner([probe('marketplace', async () => ({ state: 'ok', completeness: 'full', peerArtifact: { role: 'marketplace', artifactId: 'sha1' } }))]);
    await r.runOnce();
    const d = r.report().dependencies.find((x) => x.dependency === 'marketplace')!;
    expect(d).toMatchObject({ state: 'ok', source: 'peer /health/ready', completeness: 'full', peerArtifact: { role: 'marketplace', artifactId: 'sha1' } });
    expect(d.lastOkAt).toBe(new Date(NOW).toISOString());
  });

  it('a throwing probe becomes unavailable and never raises', async () => {
    const r = runner([probe('provider', async () => { throw new Error('ECONNREFUSED 10.0.0.9'); })]);
    await expect(r.runOnce()).resolves.toBeUndefined();
    const d = r.report().dependencies.find((x) => x.dependency === 'provider')!;
    expect(d.state).toBe('unavailable');
    expect(JSON.stringify(d)).not.toContain('ECONNREFUSED');
  });

  it('a probe that hangs past the timeout becomes unavailable', async () => {
    const r = runner([probe('pay', () => new Promise(() => undefined))]);
    await r.runOnce();
    expect(r.report().dependencies.find((x) => x.dependency === 'pay')!.state).toBe('unavailable');
  });

  it('a probe answering an invalid state is unavailable, never ok', async () => {
    const r = runner([probe('passport', async () => ({ state: 'stale', completeness: 'full' }) as never)]);
    await r.runOnce();
    expect(r.report().dependencies.find((x) => x.dependency === 'passport')!.state).toBe('unavailable');
  });

  it('lastOkAt survives a later failure; a failure after ok is unavailable, not ok', async () => {
    let n = 0;
    let t = NOW;
    const r = runner([probe('marketplace', async () => { n++; if (n === 1) return { state: 'ok', completeness: 'full' }; throw new Error('down'); })], { now: () => t });
    await r.runOnce();
    t = NOW + 15_000;
    await r.runOnce();
    const d = r.report().dependencies.find((x) => x.dependency === 'marketplace')!;
    expect(d.state).toBe('unavailable');
    expect(d.lastOkAt).toBe(new Date(NOW).toISOString());
  });

  it('a result goes stale when the runner stops producing it (older than three intervals)', async () => {
    let t = NOW;
    const r = runner([probe('messaging', async () => ({ state: 'ok', completeness: 'full' }))], { now: () => t });
    await r.runOnce();
    t = NOW + 3 * PROBE_INTERVAL_MS + 1;
    expect(r.report().dependencies.find((x) => x.dependency === 'messaging')!.state).toBe('stale');
  });

  it('a dependency without a probe stays unknown while others are probed', async () => {
    const r = runner([probe('marketplace', async () => ({ state: 'ok', completeness: 'full' }))]);
    await r.runOnce();
    expect(r.report().dependencies.filter((d) => d.state === 'unknown')).toHaveLength(6);
  });

  it('a new runner shares nothing with the old one (no cross-restart cache)', async () => {
    const a = runner([probe('marketplace', async () => ({ state: 'ok', completeness: 'full' }))]);
    await a.runOnce();
    const b = runner([]);
    expect(b.report().dependencies.every((d) => d.state === 'unknown')).toBe(true);
  });

  it('jitters the next delay inside plus or minus 20 percent of the interval', () => {
    expect(nextProbeDelayMs(0)).toBe(Math.round(PROBE_INTERVAL_MS * 0.8));
    expect(nextProbeDelayMs(0.5)).toBe(PROBE_INTERVAL_MS);
    expect(nextProbeDelayMs(0.999999)).toBeLessThanOrEqual(Math.round(PROBE_INTERVAL_MS * 1.2));
    expect(nextProbeDelayMs(Number.NaN)).toBe(PROBE_INTERVAL_MS);
  });

  it('start schedules only after the previous round finished, stop cancels, and a start with no probes schedules nothing', async () => {
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const setTimer = jest.fn((fn: () => void, ms: number) => { const t = { fn, ms, cancelled: false }; timers.push(t); return t; });
    const clearTimer = jest.fn((h: unknown) => { (h as { cancelled: boolean }).cancelled = true; });
    const none = runner([], { setTimer, clearTimer });
    none.start();
    expect(setTimer).not.toHaveBeenCalled();

    const run = jest.fn(async () => ({ state: 'ok', completeness: 'full' }) as never);
    const r = runner([probe('marketplace', run as never)], { setTimer, clearTimer, random: () => 0.5 });
    r.start();
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(0);
    timers[0]!.fn();
    await new Promise((res) => setImmediate(res));
    expect(run).toHaveBeenCalledTimes(1);
    expect(timers).toHaveLength(2);
    expect(timers[1]!.ms).toBe(PROBE_INTERVAL_MS);
    r.stop();
    expect(timers[1]!.cancelled).toBe(true);
    timers[1]!.fn();
    await new Promise((res) => setImmediate(res));
    expect(run).toHaveBeenCalledTimes(1);
  });
});
