/**
 * Q-715 slice 2 (AH-C2-P12-19-AUDIT-DEAD, founder batch 30 Dec: options B+C): ONE shared audit-delivery decision used by every outbox writer.
 * Synthetic data only; no DB, no network. Red-first: `outbox-audit-delivery.ts` does not exist on the slice-1 base.
 */
import { AUDIT_RECORDED_EVENT } from '../common/audit-events';
import { NonRetryableOutboxError, OutboxCancelledError, retryDelayMs } from './outbox-retry-policy';
import {
  AUDIT_DELIVERY_DEFAULTS,
  AUDIT_OUTBOX_TYPE,
  OUTBOX_DEAD_STATUSES,
  classifyAuditFailure,
  decideOutboxFailure,
  isAuditOutboxType,
  nextAuditDelivery,
} from './outbox-audit-delivery';
import { AUDIT_DURABILITY_DEFAULTS, auditDaySealDecision, nextAuditDelivery as policyNextAuditDelivery } from '../audit-outbox/audit-durability-policy';
import { classifyAuditFailure as publicClassifyAuditFailure, nextAuditDelivery as publicNextAuditDelivery } from '../audit-outbox/audit-outbox-public';

const NOW = new Date('2027-03-10T10:00:00.000Z');
const audit = (over: Record<string, unknown> = {}) => ({ type: AUDIT_OUTBOX_TYPE, attempts: 1, failure: new Error('down'), now: NOW, attemptCap: 8, backoffCapMs: 300_000, generic: { dead: true, delayMs: 12_345 }, ...over });

describe('Q-715 slice 2: audit outbox type and the dead-status visibility set', () => {
  it('the audit outbox event type is the one shared literal xdb.audit.recorded.v1 (no forked constant)', () => {
    expect(AUDIT_OUTBOX_TYPE).toBe('xdb.audit.recorded.v1');
    expect(AUDIT_OUTBOX_TYPE).toBe(AUDIT_RECORDED_EVENT);
    expect(isAuditOutboxType(AUDIT_RECORDED_EVENT)).toBe(true);
    for (const t of ['xdb.audit.recorded.v2', 'audit.recorded', 'xdb.audit', '', undefined, null, 7, {}, 'xdb.audit.recorded.v1 ']) expect(isAuditOutboxType(t)).toBe(false);
  });

  it('DEAD-inclusive visibility set is exactly DEAD + QUARANTINED (quarantined rows never become invisible)', () => {
    expect([...OUTBOX_DEAD_STATUSES].sort()).toEqual(['DEAD', 'QUARANTINED']);
  });
});

describe('Q-715 slice 2: decideOutboxFailure — audit events are NEVER DEAD', () => {
  it('audit retryable failure before the cap: FAILED with the capped-jitter backoff (never DEAD), even when the generic rule said dead', () => {
    const rng = () => 0.25;
    const d = decideOutboxFailure(audit({ attempts: 3, rng, generic: { dead: true, delayMs: 0 } }));
    expect(d).toMatchObject({ audit: true, status: 'FAILED', dead: false, quarantined: false, reason: null });
    expect(d.delayMs).toBeGreaterThan(0);
    // same backoff as the policy decision with the same inputs and the same rng (single policy, no fork)
    const expected = nextAuditDelivery({ attempts: 3, failure: new Error('down'), now: NOW, attemptCap: 8, backoffCapMs: 300_000, rng: () => 0.25 });
    expect(d.delayMs).toBe(expected.action === 'RETRY' ? expected.delayMs : -1);
  });

  it('audit at/over the attempt cap: QUARANTINED (outstanding, operator-visible), zero backoff, reason ATTEMPTS_EXHAUSTED', () => {
    for (const attempts of [8, 9, 50]) {
      const d = decideOutboxFailure(audit({ attempts }));
      expect(d).toEqual({ audit: true, status: 'QUARANTINED', dead: false, quarantined: true, delayMs: 0, reason: 'ATTEMPTS_EXHAUSTED' });
    }
  });

  it('audit non-retryable / cancelled / 4xx failures quarantine at once; 429, 5xx and PORT_* codes keep retrying', () => {
    const q1 = decideOutboxFailure(audit({ attempts: 1, failure: new NonRetryableOutboxError('DIRECT_SEND_STALE') }));
    expect(q1).toMatchObject({ status: 'QUARANTINED', quarantined: true, dead: false, delayMs: 0, reason: 'DIRECT_SEND_STALE' });
    const q2 = decideOutboxFailure(audit({ attempts: 1, failure: new OutboxCancelledError('ROUTER_CLAIMED') }));
    expect(q2).toMatchObject({ status: 'QUARANTINED', quarantined: true, dead: false, delayMs: 0, reason: 'ROUTER_CLAIMED' });
    const q3 = decideOutboxFailure(audit({ attempts: 2, failure: { status: 400, code: 'BAD' } }));
    expect(q3).toMatchObject({ status: 'QUARANTINED', reason: 'HTTP_400' });
    for (const failure of [{ status: 429 }, { status: 503 }, { code: 'PORT_TIMEOUT' }, new Error('unknown')]) {
      const d = decideOutboxFailure(audit({ attempts: 2, failure }));
      expect(d).toMatchObject({ status: 'FAILED', dead: false, quarantined: false });
      expect(d.delayMs).toBeGreaterThan(0);
    }
  });

  it('for every attempt count 1..20 and for every failure class the audit status is FAILED or QUARANTINED — never DEAD', () => {
    const failures: unknown[] = [new Error('x'), new NonRetryableOutboxError('NOPE'), new OutboxCancelledError('C'), { status: 400 }, { status: 429 }, { status: 500 }, { code: 'PORT_5XX' }];
    for (let attempts = 1; attempts <= 20; attempts++) {
      for (const failure of failures) {
        const d = decideOutboxFailure(audit({ attempts, failure }));
        expect(['FAILED', 'QUARANTINED']).toContain(d.status);
        expect(d.status).not.toBe('DEAD');
        expect(d.dead).toBe(false);
      }
    }
  });

  it('audit jitter: the same attempt can produce different delays across rng values, all within the capped window; delay grows then caps', () => {
    const at = (rng: () => number, attempts: number) => decideOutboxFailure(audit({ attempts, rng })).delayMs;
    const low = at(() => 0, 1); const high = at(() => 0.999999, 1);
    expect(low).toBeGreaterThan(0);
    expect(high).toBeGreaterThanOrEqual(low);
    expect(high).toBeLessThanOrEqual(300_000);
    const d8 = at(() => 0.5, 7);
    expect(d8).toBeLessThanOrEqual(300_000);
    // equal jitter: half fixed + half random; a mid rng gives exactly half the capped backoff at the cap
    expect(at(() => 0.5, 1)).toBe(at(() => 0.5, 1));
    const capDelay = at(() => 0.5, 7);
    expect(capDelay).toBeGreaterThan(at(() => 0.5, 1));
  });

  it('non-audit types are passed through unchanged: DEAD stays DEAD, generic delay is kept, audit is false', () => {
    const dead = decideOutboxFailure({ type: 'order.created', attempts: 8, failure: new Error('x'), now: NOW, attemptCap: 8, backoffCapMs: 300_000, generic: { dead: true, delayMs: 12_345 } });
    expect(dead).toEqual({ audit: false, status: 'DEAD', dead: true, quarantined: false, delayMs: 12_345, reason: null });
    const retry = decideOutboxFailure({ type: 'comms.inbound_relay', attempts: 1, failure: new Error('x'), now: NOW, attemptCap: 8, backoffCapMs: 300_000, generic: { dead: false, delayMs: 2_000 } });
    expect(retry).toEqual({ audit: false, status: 'FAILED', dead: false, quarantined: false, delayMs: 2_000, reason: null });
    // a non-audit type at attempts=1 with generic dead=false never consults the audit policy, even with a NonRetryable error value
    expect(decideOutboxFailure({ type: 'xdb.thing.changed', attempts: 1, failure: new NonRetryableOutboxError('X'), now: NOW, attemptCap: 8, backoffCapMs: 300_000, generic: { dead: false, delayMs: 5 } }).status).toBe('FAILED');
  });

  it('rejects an unusable decision input loudly (never silently defaults)', () => {
    expect(() => decideOutboxFailure(undefined as never)).toThrow(/required/);
    expect(() => decideOutboxFailure(audit({ attempts: 0 }))).toThrow(/attempts/);
    expect(() => decideOutboxFailure(audit({ now: new Date('bad') }))).toThrow(/now/);
  });
});

describe('Q-715 slice 2: slice-1 audit policy exports are unchanged (same functions, same defaults)', () => {
  it('audit-durability-policy re-exports the same classifier/decision and keeps attemptCap 8 + backoff 300000 + age thresholds', () => {
    expect(classifyAuditFailure).toBe(publicClassifyAuditFailure);
    expect(nextAuditDelivery).toBe(publicNextAuditDelivery);
    expect(policyNextAuditDelivery).toBe(nextAuditDelivery);
    expect(AUDIT_DELIVERY_DEFAULTS).toEqual({ attemptCap: 8, backoffCapMs: 300_000 });
    expect(AUDIT_DURABILITY_DEFAULTS).toEqual({ attemptCap: 8, backoffCapMs: 300_000, ageWarnMs: 900_000, ageCriticalMs: 3_600_000 });
  });

  it('slice-1 seal refusal already treats a quarantined outstanding event as a refusal; dead bucket refuses too', () => {
    expect(auditDaySealDecision({ pending: 1, quarantined: 1 })).toEqual({ verdict: 'REFUSE', reasons: ['QUARANTINED_OUTSTANDING'], outstanding: 1 });
    expect(auditDaySealDecision({ pending: 1, dead: 1 })).toEqual({ verdict: 'REFUSE', reasons: ['DEAD_OUTSTANDING'], outstanding: 1 });
    expect(auditDaySealDecision({ pending: 0 })).toEqual({ verdict: 'SEAL', reasons: [], outstanding: 0 });
  });

  it('retryDelayMs is the one backoff implementation used by the audit policy (equal jitter, capped)', () => {
    expect(nextAuditDelivery({ attempts: 2, failure: new Error('x'), now: NOW, rng: () => 0.25 })).toEqual({
      action: 'RETRY', attempts: 2, reason: 'RETRYABLE', delayMs: retryDelayMs({ attemptCap: 8, backoffCapMs: 300_000 }, 2, true, () => 0.25),
      nextAttemptAt: new Date(NOW.getTime() + retryDelayMs({ attemptCap: 8, backoffCapMs: 300_000 }, 2, true, () => 0.25)).toISOString(),
    });
  });
});
