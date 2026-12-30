/**
 * Q-715 (AH-C2-P12-19-AUDIT-DEAD / OUTBOX-PURGE / PURGE-ROW-MERGE, founder batch 30 Dec): pure audit durability policy contract —
 * failure classification, audit delivery decision (an audit event is NEVER DEAD/discarded: retry with capped jittered backoff, then
 * QUARANTINED and outstanding), bounded attempt cap, age alert, day-seal refusal on pending/DEAD/quarantined, operator recovery plan
 * and idempotent replay reset, retention/archival policy with purge disabled until an explicitly approved policy exists (no default or
 * statutory period invented), and separation of the authoritative audit record from temporary delivery metadata. Synthetic fixtures only;
 * no DB, no network, no flag, no schema/migration, nothing deleted, no version bump.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NonRetryableOutboxError, OutboxCancelledError, retryDelayMs } from '../outbox/outbox-public';
import * as auditPublic from './audit-outbox-public';
import {
  AUDIT_DURABILITY_DEFAULTS, ageAlertForAudit, auditDaySealDecision, auditPurgeAllowed, auditRecoveryPlan,
  classifyAuditFailure, nextAuditDelivery, replayAuditRow, separateAuditRecord, validateAuditRetentionPolicy,
  type AuditRetentionPolicy,
} from './audit-durability-policy';

type Row = Record<string, any>;
const CANARY = 'CANARY-PAYLOAD-Q715-DO-NOT-ECHO-3317';
const NOW = new Date('2026-12-30T12:00:00.000Z');
const iso = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();
const throws = (fn: () => unknown) => {
  try { fn(); } catch (e) { return { e: e as Error, msg: String((e as Error)?.message ?? '') }; }
  throw new Error('expected a refusal, call resolved');
};

describe('Q-715 audit durability policy: leaf registration and exports', () => {
  it('declares bounded defaults (attempt cap, backoff cap, operational age thresholds) and is exported from the audit-outbox barrel', () => {
    expect(AUDIT_DURABILITY_DEFAULTS).toEqual({ attemptCap: 8, backoffCapMs: 300_000, ageWarnMs: 900_000, ageCriticalMs: 3_600_000 });
    const pub = auditPublic as unknown as Row;
    for (const name of ['classifyAuditFailure', 'nextAuditDelivery', 'auditDaySealDecision', 'ageAlertForAudit', 'auditRecoveryPlan', 'replayAuditRow', 'validateAuditRetentionPolicy', 'auditPurgeAllowed', 'separateAuditRecord', 'AUDIT_DURABILITY_DEFAULTS']) {
      expect(pub[name]).toBeDefined();
    }
    const own = JSON.parse(readFileSync(join(process.cwd(), 'own.json'), 'utf8'));
    expect(own.files).toContain('audit-outbox/audit-durability-policy.ts');
    expect(own.files).toContain('audit-outbox/audit-durability-policy.unit.spec.ts');
  });
});

describe('Q-715 classifyAuditFailure: classification without echo', () => {
  it('maps non-retryable, cancelled, HTTP 4xx, HTTP 5xx/429, port failures and unknown errors to fixed classes/reason codes', () => {
    expect(classifyAuditFailure(new NonRetryableOutboxError('BAD_PAYLOAD'))).toEqual({ class: 'NON_RETRYABLE', reason: 'BAD_PAYLOAD' });
    expect(classifyAuditFailure(new NonRetryableOutboxError('bad payload with spaces'))).toEqual({ class: 'NON_RETRYABLE', reason: 'NON_RETRYABLE' });
    expect(classifyAuditFailure(new OutboxCancelledError('ROUTER_CLAIMED'))).toEqual({ class: 'CANCELLED', reason: 'ROUTER_CLAIMED' });
    expect(classifyAuditFailure({ status: 400 })).toEqual({ class: 'NON_RETRYABLE', reason: 'HTTP_400' });
    expect(classifyAuditFailure({ statusCode: 422 })).toEqual({ class: 'NON_RETRYABLE', reason: 'HTTP_422' });
    expect(classifyAuditFailure({ status: 429 })).toEqual({ class: 'RETRYABLE', reason: 'HTTP_429' });
    expect(classifyAuditFailure({ status: 408 })).toEqual({ class: 'RETRYABLE', reason: 'HTTP_408' });
    expect(classifyAuditFailure({ status: 425 })).toEqual({ class: 'RETRYABLE', reason: 'HTTP_425' });
    expect(classifyAuditFailure({ status: 409, code: 'REQUEST_IN_FLIGHT' })).toEqual({ class: 'RETRYABLE', reason: 'HTTP_409' });
    expect(classifyAuditFailure({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' })).toEqual({ class: 'NON_RETRYABLE', reason: 'HTTP_409' });
    expect(classifyAuditFailure({ status: 409 })).toEqual({ class: 'NON_RETRYABLE', reason: 'HTTP_409' });
    expect(classifyAuditFailure({ status: 503 })).toEqual({ class: 'RETRYABLE', reason: 'HTTP_503' });
    expect(classifyAuditFailure({ code: 'PORT_TIMEOUT' })).toEqual({ class: 'RETRYABLE', reason: 'PORT_TIMEOUT' });
    expect(classifyAuditFailure({ name: 'PortUnavailableError', code: 'PORT_5XX' })).toEqual({ class: 'RETRYABLE', reason: 'PORT_5XX' });
    expect(classifyAuditFailure(new Error('raw failure'))).toEqual({ class: 'RETRYABLE', reason: 'UNKNOWN_ERROR' });
    expect(classifyAuditFailure(null)).toEqual({ class: 'RETRYABLE', reason: 'UNKNOWN_ERROR' });
    expect(classifyAuditFailure('string failure')).toEqual({ class: 'RETRYABLE', reason: 'UNKNOWN_ERROR' });
  });

  it('never echoes an error message or payload value into a reason code, and survives hostile getters', () => {
    for (const e of [new Error(CANARY), { status: 400, message: CANARY }, new NonRetryableOutboxError(`${CANARY} x`), { get code(): never { throw new Error(CANARY); } }, { get status(): never { throw new Error(CANARY); } }]) {
      const r = classifyAuditFailure(e);
      expect(r.reason).not.toContain(CANARY);
      expect(r.class).toMatch(/^(RETRYABLE|NON_RETRYABLE|CANCELLED)$/);
    }
  });
});

describe('Q-715 nextAuditDelivery: audit events retry with capped jittered backoff, then QUARANTINE — never DEAD', () => {
  it('retryable failure below the cap schedules the same capped jittered backoff as the outbox retry policy (deterministic rng)', () => {
    for (const rngVal of [0, 0.25, 0.5, 0.999999]) {
      for (const attempts of [1, 2, 3, 6]) {
        const r = nextAuditDelivery({ attempts, failure: new Error('net'), now: NOW, rng: () => rngVal });
        const want = retryDelayMs({ attemptCap: 8, backoffCapMs: 300_000 }, attempts, true, () => rngVal);
        expect(r).toEqual({ action: 'RETRY', attempts, reason: 'RETRYABLE', delayMs: want, nextAttemptAt: new Date(NOW.getTime() + want).toISOString() });
        if (r.action === 'RETRY') expect(r.delayMs).toBeLessThanOrEqual(300_000);
      }
    }
  });

  it('the backoff cap is honoured and configurable', () => {
    const r = nextAuditDelivery({ attempts: 30, failure: new Error('net'), now: NOW, attemptCap: 100, backoffCapMs: 10_000, rng: () => 1 });
    expect(r).toMatchObject({ action: 'RETRY', delayMs: 10_000, nextAttemptAt: new Date(NOW.getTime() + 10_000).toISOString() });
  });

  it('attempt cap, non-retryable and cancelled all become QUARANTINE (outstanding), never DEAD and never dropped', () => {
    const exhausted = nextAuditDelivery({ attempts: 8, failure: new Error('net'), now: NOW });
    expect(exhausted).toEqual({ action: 'QUARANTINE', attempts: 8, reason: 'ATTEMPTS_EXHAUSTED' });
    expect(nextAuditDelivery({ attempts: 1, failure: new NonRetryableOutboxError('BAD_PAYLOAD'), now: NOW })).toEqual({ action: 'QUARANTINE', attempts: 1, reason: 'BAD_PAYLOAD' });
    expect(nextAuditDelivery({ attempts: 1, failure: new OutboxCancelledError('ROUTER_CLAIMED'), now: NOW })).toEqual({ action: 'QUARANTINE', attempts: 1, reason: 'ROUTER_CLAIMED' });
    for (const r of [exhausted, nextAuditDelivery({ attempts: 2, failure: new NonRetryableOutboxError('X'), now: NOW })]) {
      expect(JSON.stringify(r)).not.toContain('DEAD'); // the audit policy never discards: the state word is QUARANTINE
      expect(r.action).not.toBe('DEAD');
    }
    expect(nextAuditDelivery({ attempts: 2, failure: new Error(CANARY), now: NOW, attemptCap: 2 })).toEqual({ action: 'QUARANTINE', attempts: 2, reason: 'ATTEMPTS_EXHAUSTED' });
  });

  it('validates attempts, now and caps fail-closed with fixed messages', () => {
    for (const bad of [{ attempts: 0 }, { attempts: -1 }, { attempts: 1.5 }, { attempts: NaN }, { attempts: '1' }]) {
      const r = throws(() => nextAuditDelivery({ ...bad, now: NOW } as never));
      expect(r.msg).not.toContain(CANARY);
    }
    expect(throws(() => nextAuditDelivery({ attempts: 1, now: new Date('invalid') })).e).toBeInstanceOf(Error);
    expect(throws(() => nextAuditDelivery({ attempts: 1, now: NOW, attemptCap: 0 })).e).toBeInstanceOf(Error);
    expect(throws(() => nextAuditDelivery({ attempts: 1, now: NOW, backoffCapMs: -1 })).e).toBeInstanceOf(Error);
  });
});

describe('Q-715 auditDaySealDecision: an unresolved, DEAD or QUARANTINED audit event blocks a complete day seal', () => {
  it('seals only at zero outstanding; any pending, DEAD or quarantined event refuses with exact reasons', () => {
    expect(auditDaySealDecision({ pending: 0 })).toEqual({ verdict: 'SEAL', reasons: [], outstanding: 0 });
    expect(auditDaySealDecision({ pending: 0, dead: 0, quarantined: 0 })).toEqual({ verdict: 'SEAL', reasons: [], outstanding: 0 });
    expect(auditDaySealDecision({ pending: 1 })).toEqual({ verdict: 'REFUSE', reasons: ['PENDING_DRAIN'], outstanding: 1 });
    expect(auditDaySealDecision({ pending: 2, dead: 1 })).toEqual({ verdict: 'REFUSE', reasons: ['PENDING_DRAIN', 'DEAD_OUTSTANDING'], outstanding: 2 });
    expect(auditDaySealDecision({ pending: 1, quarantined: 1 })).toEqual({ verdict: 'REFUSE', reasons: ['QUARANTINED_OUTSTANDING'], outstanding: 1 });
    expect(auditDaySealDecision({ pending: 1, dead: 1 })).toEqual({ verdict: 'REFUSE', reasons: ['DEAD_OUTSTANDING'], outstanding: 1 });
    expect(auditDaySealDecision({ pending: 3, dead: 1, quarantined: 1 })).toEqual({ verdict: 'REFUSE', reasons: ['PENDING_DRAIN', 'DEAD_OUTSTANDING', 'QUARANTINED_OUTSTANDING'], outstanding: 3 });
  });

  it('fails closed on unusable counts (never seals on malformed state)', () => {
    for (const bad of [{ pending: -1 }, { pending: 1.5 }, { pending: NaN }, { pending: 1, dead: 2 }, { pending: 1, quarantined: 2 }, { pending: 1, dead: -1 }, { pending: '1' }, {}]) {
      const r = throws(() => auditDaySealDecision(bad as never));
      expect(r.e).toBeInstanceOf(Error);
      expect(r.msg).not.toContain(CANARY);
    }
  });
});

describe('Q-715 ageAlertForAudit: age alert for outstanding audit events', () => {
  it('OK when nothing is pending; WARN/CRITICAL at the operational age thresholds; dead/quarantined escalate to at least WARN', () => {
    expect(ageAlertForAudit({ pending: 0, oldest: null }, NOW)).toEqual({ level: 'OK', oldestAgeMs: null, reasons: [] });
    expect(ageAlertForAudit({ pending: 1, oldest: iso(300_000) }, NOW)).toEqual({ level: 'OK', oldestAgeMs: 300_000, reasons: [] });
    expect(ageAlertForAudit({ pending: 1, oldest: iso(900_000) }, NOW)).toEqual({ level: 'WARN', oldestAgeMs: 900_000, reasons: ['OLDEST_AGE_WARN'] });
    expect(ageAlertForAudit({ pending: 1, oldest: iso(3_600_000) }, NOW)).toEqual({ level: 'CRITICAL', oldestAgeMs: 3_600_000, reasons: ['OLDEST_AGE_CRITICAL'] });
    expect(ageAlertForAudit({ pending: 1, oldest: iso(1_000), dead: 1 }, NOW)).toEqual({ level: 'WARN', oldestAgeMs: 1_000, reasons: ['DEAD_OUTSTANDING'] });
    expect(ageAlertForAudit({ pending: 1, oldest: iso(1_000), quarantined: 1 }, NOW)).toEqual({ level: 'WARN', oldestAgeMs: 1_000, reasons: ['QUARANTINED_OUTSTANDING'] });
    expect(ageAlertForAudit({ pending: 2, oldest: iso(1_000), dead: 1, quarantined: 1 }, NOW)).toEqual({ level: 'WARN', oldestAgeMs: 1_000, reasons: ['DEAD_OUTSTANDING', 'QUARANTINED_OUTSTANDING'] });
    expect(ageAlertForAudit({ pending: 1, oldest: iso(900_000), dead: 1 }, NOW)).toEqual({ level: 'WARN', oldestAgeMs: 900_000, reasons: ['OLDEST_AGE_WARN', 'DEAD_OUTSTANDING'] });
  });

  it('a pending state with an unknown, unusable or future oldest timestamp is CRITICAL (never silent OK); thresholds configurable', () => {
    expect(ageAlertForAudit({ pending: 1, oldest: null }, NOW)).toEqual({ level: 'CRITICAL', oldestAgeMs: null, reasons: ['OLDEST_UNKNOWN'] });
    expect(ageAlertForAudit({ pending: 1, oldest: 'not-a-date' }, NOW)).toEqual({ level: 'CRITICAL', oldestAgeMs: null, reasons: ['OLDEST_UNKNOWN'] });
    expect(ageAlertForAudit({ pending: 1, oldest: new Date(NOW.getTime() + 60_000).toISOString() }, NOW)).toEqual({ level: 'CRITICAL', oldestAgeMs: 0, reasons: ['OLDEST_IN_FUTURE'] });
    expect(ageAlertForAudit({ pending: 1, oldest: iso(10_000) }, NOW, { warnMs: 5_000, criticalMs: 20_000 })).toEqual({ level: 'WARN', oldestAgeMs: 10_000, reasons: ['OLDEST_AGE_WARN'] });
    expect(ageAlertForAudit({ pending: 1, oldest: iso(20_000) }, NOW, { warnMs: 5_000, criticalMs: 20_000 })).toEqual({ level: 'CRITICAL', oldestAgeMs: 20_000, reasons: ['OLDEST_AGE_CRITICAL'] });
    for (const bad of [{ pending: -1, oldest: null }, { pending: 1, oldest: 'x', dead: 2 }]) expect(throws(() => ageAlertForAudit(bad as never, NOW)).e).toBeInstanceOf(Error);
    expect(throws(() => ageAlertForAudit({ pending: 1, oldest: iso(1) }, new Date('bad'))).e).toBeInstanceOf(Error);
    expect(throws(() => ageAlertForAudit({ pending: 1, oldest: iso(1) }, NOW, { warnMs: 0, criticalMs: 1 })).e).toBeInstanceOf(Error);
    expect(throws(() => ageAlertForAudit({ pending: 1, oldest: iso(1) }, NOW, { warnMs: 10, criticalMs: 5 })).e).toBeInstanceOf(Error);
  });
});

describe('Q-715 operator recovery workflow: plans are fail-closed and replay reset is idempotent', () => {
  it('DEAD / quarantined events need an operator (REPLAY + QUARANTINE_REVIEW); relay-owned and SENT rows need none; unknown status never gets NONE', () => {
    for (const row of [{ status: 'DEAD', attempts: 8 }, { status: 'QUARANTINED', attempts: 2 }, { status: 'FAILED', attempts: 2, quarantined: true }]) {
      const p = auditRecoveryPlan(row);
      expect(p).toEqual({ allowed: ['REPLAY', 'QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['OUTSTANDING_EVENT', row.status === 'DEAD' ? 'DEAD_ROW' : 'QUARANTINED_ROW'] });
    }
    expect(auditRecoveryPlan({ status: 'PENDING', attempts: 0 })).toEqual({ allowed: ['NONE'], requiresOperator: false, reasons: ['RELAY_OWNS_RETRY'] });
    expect(auditRecoveryPlan({ status: 'FAILED', attempts: 2 })).toEqual({ allowed: ['NONE'], requiresOperator: false, reasons: ['RELAY_OWNS_RETRY'] });
    expect(auditRecoveryPlan({ status: 'SENT', attempts: 1 })).toEqual({ allowed: ['NONE'], requiresOperator: false, reasons: ['ALREADY_SENT'] });
    // IR non-blocking: a contradictory SENT + quarantined row goes to review only (never NONE, never REPLAY)
    expect(auditRecoveryPlan({ status: 'SENT', attempts: 1, quarantined: true })).toEqual({ allowed: ['QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['INCONSISTENT_ROW'] });
    expect(auditRecoveryPlan({ status: 'BROKEN', attempts: 1 })).toEqual({ allowed: ['QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['UNKNOWN_STATUS'] });
    expect(throws(() => auditRecoveryPlan({ status: '', attempts: 0 })).e).toBeInstanceOf(Error);
    expect(throws(() => auditRecoveryPlan({ status: 'DEAD', attempts: -1 })).e).toBeInstanceOf(Error);
  });

  it('replayAuditRow resets only an outstanding row to PENDING/attempts 0/quarantined false, due now, idempotently; non-outstanding and bad clock refuse', () => {
    const dead = { status: 'DEAD', attempts: 8 };
    const a = replayAuditRow(dead, NOW);
    expect(a).toEqual({ ok: true, reset: { status: 'PENDING', attempts: 0, nextAttemptAt: NOW.toISOString(), quarantined: false } });
    expect(replayAuditRow(dead, NOW)).toEqual(a);
    expect(dead).toEqual({ status: 'DEAD', attempts: 8 }); // pure: input never mutated
    expect(replayAuditRow({ status: 'QUARANTINED', attempts: 3 }, NOW)).toMatchObject({ ok: true });
    expect(replayAuditRow({ status: 'PENDING', attempts: 1 }, NOW)).toEqual({ ok: false, reason: 'ROW_NOT_OUTSTANDING' });
    expect(replayAuditRow({ status: 'SENT', attempts: 1 }, NOW)).toEqual({ ok: false, reason: 'ROW_NOT_OUTSTANDING' });
    expect(replayAuditRow({ status: 'SENT', attempts: 1, quarantined: true }, NOW)).toEqual({ ok: false, reason: 'ROW_NOT_OUTSTANDING' });
    expect(replayAuditRow({ status: 'BROKEN', attempts: 1 }, NOW)).toEqual({ ok: false, reason: 'ROW_NOT_OUTSTANDING' });
    expect(replayAuditRow(dead, new Date('bad'))).toEqual({ ok: false, reason: 'INVALID_NOW' });
  });
});

describe('Q-715 retention and archival policy: no purge until an explicitly approved policy exists, no statutory period invented', () => {
  const archive: Row = {
    mode: 'ARCHIVE_ONLY',
    archival: { target: 'audit-archive-synthetic', encryption: 'REQUIRED', accessControl: 'OWNER_ONLY', auditable: true },
    minimisation: { deliveryPayloadSeparate: true },
  };
  const purge: Row = { ...archive, mode: 'PURGE_APPROVED', approvedBy: 'synthetic-approver', approvedAt: '2026-12-30T00:00:00.000Z', authorityRef: 'synthetic-approval-ref-1', retentionDays: 30, legalHold: false };

  it('archive-only policy is valid and purge stays disabled by default (absent policy also refused)', () => {
    expect(validateAuditRetentionPolicy(archive)).toEqual({ ok: true, policy: archive });
    expect(auditPurgeAllowed(archive, NOW)).toEqual({ allowed: false, reason: 'ARCHIVE_ONLY' });
    expect(auditPurgeAllowed(undefined, NOW)).toEqual({ allowed: false, reason: 'POLICY_INVALID' });
    expect(auditPurgeAllowed({}, NOW)).toEqual({ allowed: false, reason: 'POLICY_INVALID' });
    expect(auditPurgeAllowed(purge, NOW)).toEqual({ allowed: true, reason: 'PURGE_APPROVED' });
    expect(auditPurgeAllowed({ ...purge, legalHold: true }, NOW)).toEqual({ allowed: false, reason: 'LEGAL_HOLD' });
  });

  it('purge requires all approval fields and an explicit positive retentionDays (no default invented)', () => {
    for (const missing of ['approvedBy', 'approvedAt', 'authorityRef', 'retentionDays', 'legalHold']) {
      const p: Row = { ...purge }; delete p[missing];
      const v = validateAuditRetentionPolicy(p);
      expect(v.ok).toBe(false);
      expect(auditPurgeAllowed(p, NOW)).toEqual({ allowed: false, reason: 'POLICY_INVALID' });
    }
    for (const bad of [{ retentionDays: 0 }, { retentionDays: -1 }, { retentionDays: 1.5 }, { retentionDays: '30' }, { approvedBy: '   ' }, { approvedAt: '2026-12-30T00:00:00Z' }, { authorityRef: 7 }, { legalHold: 'no' }]) {
      expect(validateAuditRetentionPolicy({ ...purge, ...bad }).ok).toBe(false);
    }
    const v = validateAuditRetentionPolicy(purge);
    expect(v.ok).toBe(true);
    if (v.ok) expect((v.policy as AuditRetentionPolicy).retentionDays).toBe(30);
  });

  it('IR B1: a not-yet-approved policy never allows a purge; the gate takes the owner clock and requires a valid one', () => {
    expect(auditPurgeAllowed(purge, NOW)).toEqual({ allowed: true, reason: 'PURGE_APPROVED' });
    expect(auditPurgeAllowed(purge, new Date('2026-12-30T00:00:00.000Z'))).toEqual({ allowed: true, reason: 'PURGE_APPROVED' });
    expect(auditPurgeAllowed(purge, new Date('2026-12-29T23:59:59.999Z'))).toEqual({ allowed: false, reason: 'NOT_YET_APPROVED' });
    expect(auditPurgeAllowed({ ...purge, approvedAt: '2099-01-01T00:00:00.000Z' }, NOW)).toEqual({ allowed: false, reason: 'NOT_YET_APPROVED' });
    for (const clock of [undefined, null, '2026-12-30T12:00:00.000Z', new Date('not-a-date'), 0, {}]) {
      expect(auditPurgeAllowed(purge, clock as never)).toEqual({ allowed: false, reason: 'POLICY_INVALID' });
    }
  });

  it('IR B2: purge requires an explicit legalHold:false; an omitted hold fails closed and a stated hold refuses', () => {
    const omitted: Row = { ...purge }; delete omitted.legalHold;
    expect(validateAuditRetentionPolicy(omitted).ok).toBe(false);
    expect(auditPurgeAllowed(omitted, NOW)).toEqual({ allowed: false, reason: 'POLICY_INVALID' });
    expect(auditPurgeAllowed({ ...purge, legalHold: true }, NOW)).toEqual({ allowed: false, reason: 'LEGAL_HOLD' });
    expect(auditPurgeAllowed({ ...purge, legalHold: 'no' }, NOW)).toEqual({ allowed: false, reason: 'POLICY_INVALID' });
    expect(auditPurgeAllowed({ ...purge, legalHold: null }, NOW)).toEqual({ allowed: false, reason: 'POLICY_INVALID' });
    expect(auditPurgeAllowed(purge, NOW)).toEqual({ allowed: true, reason: 'PURGE_APPROVED' });
    expect(auditPurgeAllowed({ ...archive, approvedAt: '2099-01-01T00:00:00.000Z' }, NOW)).toEqual({ allowed: false, reason: 'ARCHIVE_ONLY' });
  });

  it('archival and minimisation requirements are mandatory; unknown keys/values fail closed with fixed errors (no echo)', () => {
    const bads: Row[] = [
      { ...archive, archival: undefined },
      { ...archive, archival: { ...archive.archival, encryption: 'OPTIONAL' } },
      { ...archive, archival: { ...archive.archival, accessControl: 'ANY' } },
      { ...archive, archival: { ...archive.archival, auditable: false } },
      { ...archive, archival: { ...archive.archival, target: '  ' } },
      { ...archive, minimisation: undefined },
      { ...archive, minimisation: { deliveryPayloadSeparate: false } },
      { ...archive, extra: 1 },
      { ...archive, archival: { ...archive.archival, extra: 1 } },
      { ...archive, minimisation: { ...archive.minimisation, extra: 1 } },
      { ...archive, mode: 'PURGE_WHENEVER' },
      { ...archive, retentionDays: 0 },
      { ...archive, approvedBy: CANARY, approvedAt: 'not-a-date' },
      { ...archive, approvedBy: CANARY, authorityRef: 7 },
    ];
    for (const b of bads) {
      const v = validateAuditRetentionPolicy(b);
      expect(v.ok).toBe(false);
      if (!v.ok) for (const e of v.errors) { expect(typeof e).toBe('string'); expect(e).not.toContain(CANARY); }
    }
    expect(validateAuditRetentionPolicy({ ...archive, mode: 'ARCHIVE_ONLY' }).ok).toBe(true); // no retentionDays needed when nothing is purged
    expect(validateAuditRetentionPolicy({ ...archive, mode: 'ARCHIVE_ONLY', retentionDays: 30 }).ok).toBe(true);
  });
});

describe('Q-715 separateAuditRecord: authoritative audit record vs temporary delivery metadata', () => {
  const record = { id: 'aud_1', type: 'xdb.audit.recorded.v1', createdAt: '2026-12-30T10:00:00.000Z', data: { v: 1, row: { action: 'X' } }, delivery: { target: 'DB:platform', attempts: 2, leasedUntil: null, lastError: 'PORT_TIMEOUT' } };

  it('splits the two concerns into exact, fresh objects; delivery metadata never leaks into the authoritative record and data is untouched', () => {
    const out = separateAuditRecord(record);
    expect(out).toEqual({ authoritative: { id: 'aud_1', type: 'xdb.audit.recorded.v1', createdAt: '2026-12-30T10:00:00.000Z', data: { v: 1, row: { action: 'X' } } }, delivery: { target: 'DB:platform', attempts: 2, leasedUntil: null, lastError: 'PORT_TIMEOUT' } });
    expect(Object.keys(out.authoritative).sort()).toEqual(['createdAt', 'data', 'id', 'type']);
    expect(Object.keys(out.delivery).sort()).toEqual(['attempts', 'lastError', 'leasedUntil', 'target']);
    expect(out.authoritative).not.toHaveProperty('delivery'); expect(out.authoritative).not.toHaveProperty('target'); expect(out.authoritative).not.toHaveProperty('attempts');
    expect(out.delivery).not.toHaveProperty('data'); expect(out.delivery).not.toHaveProperty('createdAt');
    expect(record.data).toEqual({ v: 1, row: { action: 'X' } });
    expect(out.authoritative.data).not.toBe(record.data);
    const noDelivery = separateAuditRecord({ ...record, delivery: { target: 'DB:platform', attempts: 0, leasedUntil: null, lastError: null } });
    expect(noDelivery.delivery).toEqual({ target: 'DB:platform', attempts: 0, leasedUntil: null, lastError: null });
  });

  it('closed keys and value bounds fail closed with fixed messages that never echo payload values', () => {
    const bads: unknown[] = [
      null, {}, { ...record, extra: 1 }, { ...record, id: '' }, { ...record, id: 7 }, { ...record, type: '   ' }, { ...record, createdAt: '2026-12-30T10:00:00Z' }, { ...record, data: [] }, { ...record, data: null },
      { ...record, delivery: undefined }, { ...record, delivery: { target: 'DB:platform', attempts: 2 } }, { ...record, delivery: { target: 'DB:platform', attempts: 2, leasedUntil: null } },
      { ...record, delivery: { ...record.delivery, extra: 1 } }, { ...record, delivery: { ...record.delivery, target: '' } }, { ...record, delivery: { ...record.delivery, attempts: -1 } }, { ...record, delivery: { ...record.delivery, attempts: 1.5 } },
      { ...record, delivery: { ...record.delivery, leasedUntil: 'not-a-date' } }, { ...record, delivery: { ...record.delivery, lastError: 7 } }, { ...record, delivery: { ...record.delivery, lastError: 'x'.repeat(501) } },
    ];
    for (const b of bads) {
      const r = throws(() => separateAuditRecord(b));
      expect(r.e).toBeInstanceOf(Error);
      expect(r.msg).not.toContain(CANARY);
    }
  });

  it('IR non-blocking: data follows the stored JSON row semantics; non-JSON payloads fail with a fixed message, never a raw error', () => {
    // JSON round-trip is the authoritative record storage semantics: undefined members are dropped and NaN normalises to null.
    expect(separateAuditRecord({ ...record, data: { a: NaN, b: undefined } }).authoritative.data).toEqual({ a: null });
    const cyclic: Row = { v: 1 }; cyclic.self = cyclic;
    for (const data of [{ big: BigInt(1) }, cyclic]) {
      const r = throws(() => separateAuditRecord({ ...record, data }));
      expect(r.msg).toBe('separateAuditRecord: data must be JSON-serialisable');
      expect(r.msg).not.toContain(CANARY);
    }
  });
});
