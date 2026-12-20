import { FRESH_MS, MIN_SAMPLES_FOR_RATIO, overall, publicHistory, STATUS_COMPONENTS, summarizeComponent, type Probe, type StatusEventRow } from './status-core';

const now = new Date('2026-12-12T12:00:00Z');
const ago = (ms: number) => new Date(now.getTime() - ms);
const ev = (o: Partial<StatusEventRow> = {}): StatusEventRow => ({ id: 'e1', component: 'payments', kind: 'INCIDENT', impact: 'DEGRADED', status: 'INVESTIGATING', titleAr: 'تأخر', titleEn: 'Delay', startsAt: ago(60_000), published: true, ...o });

describe('component health (T20)', () => {
  it('a component nobody measured is UNKNOWN with no number, never operational', () => {
    const s = summarizeComponent('identity', [], [], now);
    expect(s).toMatchObject({ state: 'UNKNOWN', lastMeasuredAt: null, fresh: false, freshnessSeconds: null, sampledAvailability: null, sampleCount: 0 });
  });
  it('a fresh UP probe is operational and carries its age', () => {
    const s = summarizeComponent('bookings', [{ state: 'UP', measuredAt: ago(30_000) }], [], now);
    expect(s).toMatchObject({ state: 'OPERATIONAL', fresh: true, freshnessSeconds: 30 });
  });
  it('a stale probe goes back to UNKNOWN but keeps its timestamp', () => {
    const s = summarizeComponent('bookings', [{ state: 'UP', measuredAt: ago(FRESH_MS + 1000) }], [], now);
    expect(s.state).toBe('UNKNOWN');
    expect(s.fresh).toBe(false);
    expect(s.lastMeasuredAt).toBe(ago(FRESH_MS + 1000).toISOString());
  });
  it('maps DEGRADED and DOWN probes', () => {
    expect(summarizeComponent('results', [{ state: 'DEGRADED', measuredAt: ago(1000) }], [], now).state).toBe('DEGRADED');
    expect(summarizeComponent('results', [{ state: 'DOWN', measuredAt: ago(1000) }], [], now).state).toBe('OUTAGE');
  });
  it('publishes a ratio only with enough samples; never invents uptime from a few', () => {
    const few: Probe[] = Array.from({ length: MIN_SAMPLES_FOR_RATIO - 1 }, (_, i) => ({ state: 'UP', measuredAt: ago(i * 60_000) }));
    expect(summarizeComponent('payments', few, [], now).sampledAvailability).toBeNull();
    const enough: Probe[] = Array.from({ length: MIN_SAMPLES_FOR_RATIO }, (_, i) => ({ state: i === 3 ? 'DOWN' : 'UP', measuredAt: ago(i * 60_000) }));
    expect(summarizeComponent('payments', enough, [], now).sampledAvailability).toBe(91.67);
  });
  it('ignores probes outside the 24 h window and probes from the future', () => {
    const s = summarizeComponent('payments', [{ state: 'UP', measuredAt: ago(25 * 3_600_000) }, { state: 'UP', measuredAt: new Date(now.getTime() + 5000) }], [], now);
    expect(s.sampleCount).toBe(0);
    expect(s.state).toBe('UNKNOWN');
  });
  it('an announced incident shows even when nothing was measured; an unpublished or resolved one does not', () => {
    expect(summarizeComponent('payments', [], [ev()], now).state).toBe('DEGRADED');
    expect(summarizeComponent('payments', [], [ev({ published: false })], now).state).toBe('UNKNOWN');
    expect(summarizeComponent('payments', [], [ev({ resolvedAt: ago(1000) })], now).state).toBe('UNKNOWN');
    expect(summarizeComponent('identity', [], [ev()], now).state).toBe('UNKNOWN'); // other component
  });
  it('an announcement never makes a measured outage look milder', () => {
    expect(summarizeComponent('payments', [{ state: 'DOWN', measuredAt: ago(1000) }], [ev({ impact: 'DEGRADED' })], now).state).toBe('OUTAGE');
    expect(summarizeComponent('payments', [{ state: 'UP', measuredAt: ago(1000) }], [ev({ impact: 'OUTAGE' })], now).state).toBe('OUTAGE');
  });
  it('maintenance is its own state, only inside its window', () => {
    const m = ev({ kind: 'MAINTENANCE', impact: 'MAINTENANCE', startsAt: ago(1000), endsAt: new Date(now.getTime() + 60_000) });
    expect(summarizeComponent('payments', [{ state: 'UP', measuredAt: ago(1000) }], [m], now).state).toBe('MAINTENANCE');
    expect(summarizeComponent('payments', [{ state: 'UP', measuredAt: ago(1000) }], [{ ...m, startsAt: new Date(now.getTime() + 1000) }], now).state).toBe('OPERATIONAL');
  });
  it('overall is UNKNOWN until every component is measured', () => {
    const up = (c: (typeof STATUS_COMPONENTS)[number]) => summarizeComponent(c, [{ state: 'UP', measuredAt: ago(1000) }], [], now);
    const parts = STATUS_COMPONENTS.map(up);
    expect(overall(parts)).toBe('OPERATIONAL');
    expect(overall([...parts.slice(1), summarizeComponent('identity', [], [], now)])).toBe('UNKNOWN');
    expect(overall([...parts.slice(1), summarizeComponent('identity', [{ state: 'DOWN', measuredAt: ago(1) }], [], now)])).toBe('OUTAGE');
  });
  it('public history lists only published events from the last 90 days, newest first', () => {
    const h = publicHistory([ev({ id: 'a', startsAt: ago(10 * 86_400_000) }), ev({ id: 'b', startsAt: ago(1 * 86_400_000) }), ev({ id: 'c', published: false }), ev({ id: 'd', startsAt: ago(120 * 86_400_000) })], now);
    expect(h.map((e) => e.id)).toEqual(['b', 'a']);
  });
});
