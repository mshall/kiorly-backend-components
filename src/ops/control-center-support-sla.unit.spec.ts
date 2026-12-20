import { describe, expect, it } from '@jest/globals';
import {
  SUPPORT_SLA_DUE_MS,
  normalizeSupportPriority,
  supportAgeBucket,
  supportDueAt,
  supportSlaSummary,
} from './control-center-support-sla';

describe('Control Center support SLA depth (WS5)', () => {
  const t0 = new Date('2026-12-14T08:00:00.000Z');

  it('maps priority to documented due windows', () => {
    expect(normalizeSupportPriority('high')).toBe('HIGH');
    expect(normalizeSupportPriority('weird')).toBe('NORMAL');
    expect(supportDueAt(t0, 'HIGH').toISOString()).toBe('2026-12-14T12:00:00.000Z');
    expect(supportDueAt(t0, 'NORMAL').getTime() - t0.getTime()).toBe(SUPPORT_SLA_DUE_MS.NORMAL);
    expect(supportDueAt(t0, 'LOW').getTime() - t0.getTime()).toBe(SUPPORT_SLA_DUE_MS.LOW);
  });

  it('supportSlaSummary classifies breached / at_risk / on_track', () => {
    const now = new Date('2026-12-14T12:30:00.000Z'); // 4.5h after t0
    const rows = [
      { createdAt: t0, priority: 'HIGH' }, // due 12:00 → breached
      { createdAt: new Date('2026-12-14T11:45:00.000Z'), priority: 'HIGH' }, // due 15:45 → on track
      { createdAt: new Date('2026-12-14T08:00:00.000Z'), priority: 'NORMAL' }, // due +24h → on track
    ];
    const s = supportSlaSummary(rows, now);
    expect(s.breached).toBe(1);
    expect(s.state).toBe('BREACHED');
    expect(s.nextDueAt).toBeTruthy();
  });

  it('at-risk within 1h of due', () => {
    const created = new Date('2026-12-14T08:00:00.000Z');
    const now = new Date('2026-12-14T11:30:00.000Z'); // HIGH due at 12:00
    const s = supportSlaSummary([{ createdAt: created, priority: 'HIGH' }], now);
    expect(s.state).toBe('AT_RISK');
    expect(s.atRisk).toBe(1);
    expect(s.breached).toBe(0);
  });

  it('age buckets for list depth', () => {
    const now = new Date('2026-12-15T08:00:00.000Z'); // 24h later
    expect(supportAgeBucket(t0, 'NORMAL', now)).toBe('stale');
    expect(supportAgeBucket(t0, 'HIGH', new Date('2026-12-14T13:00:00.000Z'))).toBe('critical');
    expect(supportAgeBucket(t0, 'LOW', new Date('2026-12-14T09:00:00.000Z'))).toBe('fresh');
  });
});
