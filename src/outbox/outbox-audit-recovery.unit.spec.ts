import {
  AUDIT_DURABILITY_DEFAULTS, AUDIT_RECOVERY_DEFAULT_TAKE, AUDIT_RECOVERY_MAX_TAKE,
  ageAlertForAudit, auditAgeAlertRead, auditRecoveryPlan, auditRecoveryRead, parseAuditRecoveryTake, replayAuditRow,
  type AuditDrainSnapshotLike,
} from './outbox-audit-recovery';
import * as policy from '../audit-outbox/audit-durability-policy';
import * as outbox from './outbox-public';
import * as auditPublic from '../audit-outbox/audit-outbox-public';

const NOW = new Date('2026-12-30T04:00:00.000Z');
const at = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();
const snapshot = (state: { pending: number; dead: number; oldest: string | null }): AuditDrainSnapshotLike => ({ ok: true, state });
const row = (over: Record<string, unknown> = {}) => ({
  id: 'ev1', status: 'QUARANTINED', attempts: 1, createdAt: new Date('2026-12-30T00:00:00.000Z'), nextAttemptAt: null, ...over,
});

describe('Q-715 slice 3: the age-alert and operator-recovery policy is shared through the outbox kernel leaf', () => {
  it('AUDIT_DURABILITY_DEFAULTS keeps its exact shape and the audit-outbox policy re-exports the SAME functions (no fork)', () => {
    expect(AUDIT_DURABILITY_DEFAULTS).toEqual({ attemptCap: 8, backoffCapMs: 300_000, ageWarnMs: 900_000, ageCriticalMs: 3_600_000 });
    expect(policy.AUDIT_DURABILITY_DEFAULTS).toEqual(AUDIT_DURABILITY_DEFAULTS);
    expect(policy.ageAlertForAudit).toBe(ageAlertForAudit);
    expect(policy.auditRecoveryPlan).toBe(auditRecoveryPlan);
    expect(policy.replayAuditRow).toBe(replayAuditRow);
    expect(outbox.ageAlertForAudit).toBe(ageAlertForAudit);
    expect(outbox.auditRecoveryPlan).toBe(auditRecoveryPlan);
    expect(outbox.auditAgeAlertRead).toBe(auditAgeAlertRead);
    expect(outbox.auditRecoveryRead).toBe(auditRecoveryRead);
    expect(outbox.parseAuditRecoveryTake).toBe(parseAuditRecoveryTake);
    expect(auditPublic.ageAlertForAudit).toBe(ageAlertForAudit);
    expect(auditPublic.auditRecoveryPlan).toBe(auditRecoveryPlan);
    expect(auditPublic.auditAgeAlertRead).toBe(auditAgeAlertRead);
    expect(auditPublic.auditRecoveryRead).toBe(auditRecoveryRead);
  });

  it('the moved policy functions behave exactly as before (seal state checks, recovery plan, idempotent replay reset)', () => {
    expect(ageAlertForAudit({ pending: 0, oldest: null }, NOW)).toEqual({ level: 'OK', oldestAgeMs: null, reasons: [] });
    expect(ageAlertForAudit({ pending: 2, dead: 1, oldest: at(60_000) }, NOW)).toEqual({ level: 'WARN', oldestAgeMs: 60_000, reasons: ['DEAD_OUTSTANDING'] });
    expect(auditRecoveryPlan({ status: 'SENT', attempts: 1, quarantined: true })).toEqual({ allowed: ['QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['INCONSISTENT_ROW'] });
    expect(auditRecoveryPlan({ status: 'PENDING', attempts: 1 })).toEqual({ allowed: ['NONE'], requiresOperator: false, reasons: ['RELAY_OWNS_RETRY'] });
    expect(replayAuditRow({ status: 'QUARANTINED', attempts: 8, quarantined: true }, NOW)).toEqual({ ok: true, reset: { status: 'PENDING', attempts: 0, nextAttemptAt: NOW.toISOString(), quarantined: false } });
    expect(replayAuditRow({ status: 'SENT', attempts: 1 }, NOW)).toEqual({ ok: false, reason: 'ROW_NOT_OUTSTANDING' });
  });
});

describe('Q-715 slice 3: auditAgeAlertRead (fail closed, never a silent OK)', () => {
  it('empty drain is OK; a healthy warning and a critical oldest age use the policy thresholds', () => {
    const ok = auditAgeAlertRead(snapshot({ pending: 0, dead: 0, oldest: null }), NOW);
    expect(ok).toMatchObject({ level: 'OK', oldestAgeMs: null, reasons: [], thresholds: { warnMs: 900_000, criticalMs: 3_600_000 }, drain: { pending: 0, dead: 0, oldest: null }, unavailableProducers: [], checkedAt: NOW.toISOString() });
    expect(auditAgeAlertRead(snapshot({ pending: 1, dead: 0, oldest: at(900_000) }), NOW)).toMatchObject({ level: 'WARN', oldestAgeMs: 900_000, reasons: ['OLDEST_AGE_WARN'] });
    expect(auditAgeAlertRead(snapshot({ pending: 1, dead: 0, oldest: at(3_600_000) }), NOW)).toMatchObject({ level: 'CRITICAL', oldestAgeMs: 3_600_000, reasons: ['OLDEST_AGE_CRITICAL'] });
  });

  it('outstanding dead/quarantined rows escalate to at least WARN even when the oldest is young', () => {
    expect(auditAgeAlertRead(snapshot({ pending: 1, dead: 1, oldest: at(1_000) }), NOW)).toMatchObject({ level: 'WARN', reasons: ['DEAD_OUTSTANDING'] });
    expect(auditAgeAlertRead(snapshot({ pending: 1, dead: 0, oldest: at(1_000) }), new Date(NOW.getTime()))).toMatchObject({ level: 'OK' });
  });

  it('unknown oldest with pending work is CRITICAL; a future oldest is CRITICAL; custom thresholds are honoured', () => {
    expect(auditAgeAlertRead(snapshot({ pending: 2, dead: 0, oldest: null }), NOW)).toMatchObject({ level: 'CRITICAL', oldestAgeMs: null, reasons: ['OLDEST_UNKNOWN'] });
    expect(auditAgeAlertRead(snapshot({ pending: 1, dead: 0, oldest: new Date(NOW.getTime() + 5_000).toISOString() }), NOW)).toMatchObject({ level: 'CRITICAL', oldestAgeMs: 0, reasons: ['OLDEST_IN_FUTURE'] });
    expect(auditAgeAlertRead(snapshot({ pending: 1, dead: 0, oldest: at(5_000) }), NOW, { warnMs: 4_000, criticalMs: 4_500 })).toMatchObject({ level: 'CRITICAL', reasons: ['OLDEST_AGE_CRITICAL'], thresholds: { warnMs: 4_000, criticalMs: 4_500 } });
  });

  it('an unavailable producer snapshot is CRITICAL DRAIN_UNAVAILABLE with the producer names, never OK', () => {
    const r = auditAgeAlertRead({ ok: false, unavailable: ['marketplace', 'clinic'] }, NOW);
    expect(r).toMatchObject({ level: 'CRITICAL', oldestAgeMs: null, reasons: ['DRAIN_UNAVAILABLE'], drain: null, unavailableProducers: ['marketplace', 'clinic'], checkedAt: NOW.toISOString() });
    expect(r.thresholds).toEqual({ warnMs: 900_000, criticalMs: 3_600_000 });
  });

  it('an absent or unusable snapshot/state fails closed to CRITICAL DRAIN_UNAVAILABLE and never echoes input garbage', () => {
    for (const bad of [null, undefined, {} as never, { ok: 'yes' } as never, { ok: true, state: { pending: -1, dead: 0, oldest: null } } as never,
      { ok: true, state: { pending: 2, dead: 3, oldest: null } } as never, { ok: true, state: { pending: 1, dead: 0, oldest: 'not-a-date' } } as never,
      { ok: false, unavailable: 'boo' } as never]) {
      const r = auditAgeAlertRead(bad as never, NOW);
      expect(r.level).toBe('CRITICAL');
      expect(r.reasons).toEqual(['DRAIN_UNAVAILABLE']);
      expect(r.drain).toBeNull();
    }
    const badNames = auditAgeAlertRead({ ok: false, unavailable: [42, '', 'ok-producer', { x: 1 }] as never }, NOW);
    expect(badNames.unavailableProducers).toEqual(['ok-producer']);
  });

  it('invalid now or thresholds throw (programming error, not a silent OK)', () => {
    expect(() => auditAgeAlertRead(snapshot({ pending: 0, dead: 0, oldest: null }), new Date('nope'))).toThrow(/now/);
    expect(() => auditAgeAlertRead(snapshot({ pending: 0, dead: 0, oldest: null }), NOW, { warnMs: 0, criticalMs: 1 })).toThrow(/threshold/);
    expect(() => auditAgeAlertRead(snapshot({ pending: 0, dead: 0, oldest: null }), NOW, { warnMs: 10, criticalMs: 5 })).toThrow(/threshold/);
  });

  it('returns a fresh drain copy (no mutation of the snapshot) and the exact policy level/reasons', () => {
    const s = { ok: true as const, state: { pending: 3, dead: 1, oldest: at(120_000) } };
    const r = auditAgeAlertRead(s, NOW);
    expect(r.drain).toEqual({ pending: 3, dead: 1, oldest: at(120_000) });
    expect(r.drain).not.toBe(s.state);
    expect(r).toMatchObject({ level: 'WARN', reasons: ['DEAD_OUTSTANDING'] });
  });
});

describe('Q-715 slice 3: auditRecoveryRead (operator recovery plan per outstanding audit row)', () => {
  it('maps DEAD and QUARANTINED rows to operator plans (REPLAY + QUARANTINE_REVIEW) with ISO timestamps and a summary', () => {
    const r = auditRecoveryRead([
      row({ id: 'dead1', status: 'DEAD', attempts: 8, nextAttemptAt: new Date('2026-12-30T01:00:00.000Z') }),
      row({ id: 'q1', status: 'QUARANTINED', attempts: 1, nextAttemptAt: null }),
    ]);
    expect(r.items).toEqual([
      { id: 'dead1', status: 'DEAD', attempts: 8, quarantined: false, createdAt: '2026-12-30T00:00:00.000Z', nextAttemptAt: '2026-12-30T01:00:00.000Z', plan: { allowed: ['REPLAY', 'QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['OUTSTANDING_EVENT', 'DEAD_ROW'] } },
      { id: 'q1', status: 'QUARANTINED', attempts: 1, quarantined: true, createdAt: '2026-12-30T00:00:00.000Z', nextAttemptAt: null, plan: { allowed: ['REPLAY', 'QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['OUTSTANDING_EVENT', 'QUARANTINED_ROW'] } },
    ]);
    expect(r.summary).toEqual({ total: 2, operatorRequired: 2, replayable: 2, reviewOnly: 0 });
  });

  it('a contradictory SENT+quarantined row is review-only, never replayable; relay-owned rows need no operator', () => {
    const r = auditRecoveryRead([
      row({ id: 'odd', status: 'SENT', quarantined: true }),
      row({ id: 'pending', status: 'PENDING', attempts: 1 }),
      row({ id: 'failed', status: 'FAILED', attempts: 2 }),
    ]);
    expect(r.items.map((i) => i.plan)).toEqual([
      { allowed: ['QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['INCONSISTENT_ROW'] },
      { allowed: ['NONE'], requiresOperator: false, reasons: ['RELAY_OWNS_RETRY'] },
      { allowed: ['NONE'], requiresOperator: false, reasons: ['RELAY_OWNS_RETRY'] },
    ]);
    expect(r.summary).toEqual({ total: 3, operatorRequired: 1, replayable: 0, reviewOnly: 1 });
  });

  it('an empty list is an empty read with zero counts', () => {
    expect(auditRecoveryRead([])).toEqual({ items: [], summary: { total: 0, operatorRequired: 0, replayable: 0, reviewOnly: 0 } });
  });

  it('fails closed on unusable rows and never echoes their values', () => {
    for (const bad of [null, 'x', {} as never, [null], [row({ id: '' })], [row({ status: '' })], [row({ attempts: -1 })], [row({ attempts: 1.5 })], [row({ attempts: '1' })],
      [row({ createdAt: 'not-a-date' })], [row({ nextAttemptAt: 'not-a-date' })], [row({ quarantined: 'yes' })], [row({ id: 'x'.repeat(200) })]]) {
      expect(() => auditRecoveryRead(bad as never)).toThrow(/auditRecoveryRead:/);
    }
    try { auditRecoveryRead([row({ id: 'SECRET-VALUE-ECHO', status: '' })]); } catch (e) { expect(String(e)).not.toContain('SECRET-VALUE-ECHO'); }
  });
});

describe('Q-715 slice 3: parseAuditRecoveryTake (bounded read)', () => {
  it('defaults to 100 and accepts 1..200 as a decimal string or integer', () => {
    expect(AUDIT_RECOVERY_DEFAULT_TAKE).toBe(100);
    expect(AUDIT_RECOVERY_MAX_TAKE).toBe(200);
    expect(parseAuditRecoveryTake(undefined)).toBe(100);
    expect(parseAuditRecoveryTake('')).toBe(100);
    expect(parseAuditRecoveryTake('1')).toBe(1);
    expect(parseAuditRecoveryTake(' 200 ')).toBe(200);
    expect(parseAuditRecoveryTake(50)).toBe(50);
    expect(parseAuditRecoveryTake(200)).toBe(200);
  });

  it('refuses zero, negative, fractional, over-max and non-numeric values with a fixed message', () => {
    for (const bad of ['0', '-1', '201', '1000', '1.5', 'abc', '10a', '01', [10], { take: 10 }, 0, -2, 2.5, 201, Number.NaN, Infinity]) {
      expect(() => parseAuditRecoveryTake(bad as never)).toThrow(/take must be an integer between 1 and 200/);
    }
  });
});
