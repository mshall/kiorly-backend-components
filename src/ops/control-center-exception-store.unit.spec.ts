import { effectiveState, planTransition, type StoredException } from './control-center-exception-store';

const NOW = new Date('2026-12-17T10:00:00.000Z');
const rec = (o: Partial<StoredException> = {}): StoredException => ({
  id: 'e1', dedupeKey: 'cc:queue:outbox', queueId: 'outbox', kind: 'INTEGRATION', severity: 'HIGH', state: 'OPEN', ownerSub: null, slaDueAt: null,
  resolvedBy: null, verificationMethod: null, verificationEvidenceRef: null, dismissedUntil: null, version: 1, ...o,
});
const crit = (o: Partial<StoredException> = {}) => rec({ severity: 'CRITICAL', kind: 'SAFETY' as never, queueId: 'safety', dedupeKey: 'cc:queue:safety', ...o });

describe('durable exception transitions', () => {
  it('acknowledge moves OPEN to ACKNOWLEDGED, repeat is an idempotent no-op, other states refuse', () => {
    const p = planTransition(rec(), 'ACKNOWLEDGE', 'a', {}, NOW);
    expect(p).toMatchObject({ ok: true, noop: false, toState: 'ACKNOWLEDGED' });
    expect(planTransition(rec({ state: 'ACKNOWLEDGED' }), 'ACKNOWLEDGE', 'a', {}, NOW)).toMatchObject({ ok: true, noop: true });
    expect(planTransition(rec({ state: 'RESOLVED' }), 'ACKNOWLEDGE', 'a', {}, NOW)).toMatchObject({ ok: false, status: 409, code: 'BAD_TRANSITION' });
  });
  it('assign needs an assignee, implies acknowledgement from OPEN, same owner is a no-op, final states refuse', () => {
    expect(planTransition(rec(), 'ASSIGN', 'a', {}, NOW)).toMatchObject({ ok: false, code: 'ASSIGNEE_REQUIRED' });
    expect(planTransition(rec(), 'ASSIGN', 'a', { assigneeSub: 'b' }, NOW)).toMatchObject({ ok: true, toState: 'ACKNOWLEDGED', patch: { ownerSub: 'b' } });
    expect(planTransition(rec({ ownerSub: 'b', state: 'ACKNOWLEDGED' }), 'ASSIGN', 'a', { assigneeSub: 'b' }, NOW)).toMatchObject({ ok: true, noop: true });
    expect(planTransition(rec({ state: 'RESOLVED' }), 'ASSIGN', 'a', { assigneeSub: 'b' }, NOW)).toMatchObject({ ok: false, code: 'BAD_TRANSITION' });
  });
  it('a critical exception cannot be resolved without verification method and evidence; a non-critical one can', () => {
    expect(planTransition(crit(), 'RESOLVE', 'a', {}, NOW)).toMatchObject({ ok: false, code: 'VERIFICATION_REQUIRED' });
    expect(planTransition(crit(), 'RESOLVE', 'a', { verification: { method: 'manual check', evidenceRef: 'case-1' } }, NOW)).toMatchObject({ ok: true, toState: 'RESOLVED' });
    expect(planTransition(rec(), 'RESOLVE', 'a', {}, NOW)).toMatchObject({ ok: true, toState: 'RESOLVED' });
  });
  it('verify: only RESOLVED, a different person, with evidence', () => {
    const r = rec({ state: 'RESOLVED', resolvedBy: 'a' });
    expect(planTransition(rec(), 'VERIFY', 'b', { evidenceRef: 'x' }, NOW)).toMatchObject({ ok: false, code: 'BAD_TRANSITION' });
    expect(planTransition(r, 'VERIFY', 'a', { evidenceRef: 'x' }, NOW)).toMatchObject({ ok: false, status: 403, code: 'VERIFIER_MUST_DIFFER_FROM_RESOLVER' });
    expect(planTransition(r, 'VERIFY', 'b', {}, NOW)).toMatchObject({ ok: false, code: 'VERIFICATION_REQUIRED' });
    expect(planTransition(r, 'VERIFY', 'b', { evidenceRef: 'x' }, NOW)).toMatchObject({ ok: true, toState: 'VERIFIED' });
  });
  it('dismiss needs a long justification and a bounded future window, and never applies to a critical item', () => {
    const until = new Date(NOW.getTime() + 3_600_000).toISOString();
    const j = 'known vendor outage, tracked in case 42';
    expect(planTransition(rec(), 'DISMISS', 'a', { justification: 'short', until }, NOW)).toMatchObject({ ok: false, code: 'JUSTIFICATION_REQUIRED' });
    expect(planTransition(rec(), 'DISMISS', 'a', { justification: j, until: NOW.toISOString() }, NOW)).toMatchObject({ ok: false, code: 'SUPPRESSION_WINDOW_INVALID' });
    expect(planTransition(rec(), 'DISMISS', 'a', { justification: j, until: new Date(NOW.getTime() + 400 * 86_400_000).toISOString() }, NOW)).toMatchObject({ ok: false, code: 'SUPPRESSION_WINDOW_INVALID' });
    expect(planTransition(crit(), 'DISMISS', 'a', { justification: j, until }, NOW)).toMatchObject({ ok: false, status: 403, code: 'CRITICAL_CANNOT_BE_SUPPRESSED' });
    expect(planTransition(rec(), 'DISMISS', 'a', { justification: j, until }, NOW)).toMatchObject({ ok: true, toState: 'DISMISSED' });
  });
  it('an expired dismissal reads as OPEN again', () => {
    const d = rec({ state: 'DISMISSED', dismissedUntil: new Date(NOW.getTime() - 1) });
    expect(effectiveState(d, NOW)).toBe('OPEN');
    expect(effectiveState(rec({ state: 'DISMISSED', dismissedUntil: new Date(NOW.getTime() + 1000) }), NOW)).toBe('DISMISSED');
    expect(planTransition(d, 'ACKNOWLEDGE', 'a', {}, NOW)).toMatchObject({ ok: true, toState: 'ACKNOWLEDGED' });
  });
});
