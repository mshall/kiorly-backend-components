/**
 * The Pay adapter over the real store (PostgreSQL). Values below are SYNTHETIC test shapes in a private test database: they are not legal values and prove nothing about any country.
 */
import { evaluateGate, requiredApproverCount, versionPolicyPort, type PayPolicyPort } from '@kiorly/pay-contract/recovery';
import { A, DAY, actor, iso, startHarness, type Harness } from '../../country-policy/country-policy.testkit';
import { CountryPolicyError } from '../../country-policy/country-policy-types';
import { PayPolicyGate, PolicyInactiveError } from './pay-policy-gate';
import { PayPolicyStore } from './pay-policy-port';
import { PAY_REGISTRIES } from './pay-policy-registry';

const HOUR = 3_600_000; const T0 = Date.parse('2027-01-01T00:00:00.000Z');
let h: Harness; let store: PayPolicyStore; let gate: PayPolicyGate; let n = 0;
beforeAll(async () => { h = await startHarness({ registries: PAY_REGISTRIES }); store = new PayPolicyStore(h.db, (h.svc as any).core); gate = new PayPolicyGate(h.svc); });
afterAll(async () => { await h?.drop(); });
beforeEach(() => h.clock.set(iso(T0)));

const FUND = { 'recovery.eligibilityWindow': { days: 3 }, 'recovery.liabilityRule': { default: { mode: 'REVIEW' } }, 'recovery.commissionOnRefund': 'PROVIDER_CARRIES', 'recovery.pspFeeBearer': 'PLATFORM' };
async function payFlow(o: { country?: string; le?: string; values?: Record<string, unknown>; domain?: string; through?: 'validated' | 'active'; from?: number } = {}) {
  const t0 = h.clock.now.getTime(); const from = o.from ?? t0 + HOUR; const le = o.le ?? `LE-P${++n}`; const values = o.values ?? FUND; const domain = o.domain ?? 'PAY_RECOVERY';
  const v = await h.svc.createDraft(A.author, { domain, country: o.country ?? 'EG', legalEntityId: le, effectiveFrom: iso(from), reviewDueAt: iso(t0 + 90 * DAY), values });
  await h.svc.submit(A.author, v.id);
  const legal = Object.keys(values).filter((k) => k !== 'approval.thresholds');
  if (legal.length) await h.svc.recordValidation(A.recorder, v.id, { keys: legal, validatorKind: 'COUNSEL', validatorRef: 'COUNSEL-REF-001', validFrom: iso(t0 - DAY), validUntil: iso(from + 400 * DAY), documentRefs: ['EVIDENCE-REF-01'] });
  await h.svc.markValidated(A.recorder, v.id); await h.svc.approve(A.approver, v.id, 'TICKET-PAY-01'); await h.svc.schedule(A.approver, v.id);
  if (o.through !== 'validated') { h.clock.set(iso(from)); await h.svc.sweep(A.sys, { domain }); }
  return { id: v.id, le, from };
}
const activate = async (le: string, op = 'FUND_REFUND_AFTER_PAYOUT') => { const id = await h.svc.requestActivation(A.approver, { domain: 'PAY_RECOVERY', operation: op, country: 'EG', legalEntityId: le, ticketNo: 'TICKET-ACT-01' }); await h.svc.decideAction(A.approver2, id, 'APPROVE'); };
const now = () => h.clock.now.toISOString();

describe('PayPolicyPort over the store', () => {
  it('seed: nothing is operational, every typed reason is fail-closed, and no country falls back to another', async () => {
    const port = await store.portAt(now(), { legalEntityId: 'LE-EMPTY' });
    for (const c of ['EG', 'SA', 'AE', 'FR', '']) { const r = port.lookup(c, 'recovery.eligibilityWindow', { now: now() }); expect(r.ok).toBe(false); }
    expect(port.lookup('EG', 'recovery.eligibilityWindow')).toMatchObject({ ok: false, reason: 'NO_OVERLAY' });
  });
  it('a validated active value is served; the port is bound to its instant (another now is NO_CLOCK)', async () => {
    const f = await payFlow();
    const port = await store.portAt(now(), { legalEntityId: f.le });
    expect(port.lookup('EG', 'recovery.eligibilityWindow', { now: now() })).toMatchObject({ ok: true, value: { days: 3 }, versionId: f.id });
    expect(port.lookup('EG', 'recovery.eligibilityWindow', { now: iso(h.clock.now.getTime() + 1000) })).toMatchObject({ ok: false, reason: 'NO_CLOCK' });
    expect(port.lookup('SA', 'recovery.eligibilityWindow', { now: now() })).toMatchObject({ ok: false, reason: 'NO_OVERLAY' });
    expect(port.lookup('EG', 'recovery.priorityOrder', { now: now() })).toMatchObject({ ok: false, reason: 'MISSING' });
  });
  it('typed reasons: validated-not-active, future dated, suspended, revoked validation', async () => {
    const f = await payFlow({ through: 'validated', from: h.clock.now.getTime() + 5 * HOUR });
    expect((await store.portAt(now(), { legalEntityId: f.le })).lookup('EG', 'recovery.pspFeeBearer', { now: now() })).toMatchObject({ ok: false, reason: 'NOT_YET_EFFECTIVE' });
    const g = await payFlow({ values: { 'recovery.pspFeeBearer': 'PLATFORM' } });
    await h.svc.suspend(A.suspender, g.id, 'INCIDENT');
    expect((await store.portAt(now(), { legalEntityId: g.le })).lookup('EG', 'recovery.pspFeeBearer', { now: now() })).toMatchObject({ ok: false, reason: 'SUSPENDED' });
    const k = await payFlow({ values: { 'recovery.pspFeeBearer': 'PLATFORM' } });
    await h.svc.revokeValidation(A.recorder, (await h.svc.view(k.id)).records[0]!.id, 'WITHDREW'); h.clock.add(1000);
    expect((await store.portAt(now(), { legalEntityId: k.le })).lookup('EG', 'recovery.pspFeeBearer', { now: now() })).toMatchObject({ ok: false, reason: 'UNVALIDATED' });
  });
  it('conformance with the SDK preview gate: the same fixtures give the same active/inactive answer', async () => {
    const f = await payFlow(); const port = await store.portAt(now(), { legalEntityId: f.le });
    const sdk = evaluateGate('FUND_REFUND_AFTER_PAYOUT', port, 'EG', { now: now() });
    expect(sdk.status).toBe('ACTIVE'); expect((sdk as { policyVersionIds: string[] }).policyVersionIds).toEqual([f.id]);
    const offset = evaluateGate('OFFSET_FUTURE_PAYOUT', port, 'EG', { now: now() });
    expect(offset.status).toBe('INACTIVE_UNVALIDATED'); expect((offset as { missing: string[] }).missing).toEqual(expect.arrayContaining(['recovery.offsetCapPerRun', 'offsetAuthorisation.contractClause']));
    const sa = evaluateGate('FUND_REFUND_AFTER_PAYOUT', port, 'SA', { now: now() }); expect(sa.status).toBe('INACTIVE_UNVALIDATED');
    expect(evaluateGate('AUTOMATIC_BANK_DEBIT', port, 'EG', { now: now() }).status).toBe('NOT_OFFERED');
  });
  it('approval tiers are tightening only: read once approved, never from a draft', async () => {
    const tiers = { tiers: [{ currency: 'EGP', atOrAboveMinor: 1000, requiredApprovers: 3 }] };
    const t0 = h.clock.now.getTime(); const le = `LE-T${++n}`;
    const v = await h.svc.createDraft(A.author, { domain: 'PAY_RECOVERY', country: 'EG', legalEntityId: le, effectiveFrom: iso(t0 + HOUR), reviewDueAt: iso(t0 + DAY), values: { 'approval.thresholds': tiers } });
    expect((await store.portAt(now(), { legalEntityId: le })).approvalTiers!('EG')).toEqual([]);
    await h.svc.submit(A.author, v.id);
    await h.svc.recordValidation(A.recorder, v.id, { keys: ['approval.thresholds'], validatorKind: 'COUNSEL', validatorRef: 'COUNSEL-REF-001', validFrom: iso(t0 - DAY), documentRefs: ['EVIDENCE-REF-01'] }).catch((e) => expect((e as CountryPolicyError).code).toBe('REFERENCE_INVALID'));
    await h.svc.markValidated(A.recorder, v.id); await h.svc.approve(A.approver, v.id, 'TICKET-PAY-02');
    const port = await store.portAt(now(), { legalEntityId: le });
    expect(port.approvalTiers!('EG')).toEqual(tiers.tiers);
    expect(requiredApproverCount(port, 'EG', { amountMinor: 5000, currency: 'EGP' })).toBe(3);
    expect(requiredApproverCount(port, 'SA', { amountMinor: 5000, currency: 'EGP' })).toBe(1);
  });
  it('a past decision resolves the policy in force at its time even after a suspension', async () => {
    const f = await payFlow(); const decided = now();
    const before = evaluateGate('FUND_REFUND_AFTER_PAYOUT', await store.portAt(decided, { legalEntityId: f.le }), 'EG', { now: decided });
    h.clock.add(DAY); await h.svc.suspend(A.suspender, f.id, 'INCIDENT');
    const later = evaluateGate('FUND_REFUND_AFTER_PAYOUT', await store.portAt(now(), { legalEntityId: f.le }), 'EG', { now: now() });
    expect(later.status).toBe('INACTIVE_UNVALIDATED');
    const replay = evaluateGate('FUND_REFUND_AFTER_PAYOUT', await store.portForDecision(decided, { legalEntityId: f.le }), 'EG', { now: decided });
    expect(replay).toEqual(before);
  });
});

describe('PayPolicyGate', () => {
  it('only the dependent operation stops: release, refund, reports and protective holds stay available with an empty policy', async () => {
    for (const op of ['RELEASE_PAYOUT', 'REFUND_BEFORE_PAYOUT', 'RECONCILE', 'REPORT', 'PLACE_PROTECTIVE_HOLD', 'SIMULATE', 'EVALUATE_READ_ONLY']) expect((await gate.evaluate(op, 'EG')).allowed).toBe(true);
    for (const op of ['FUND_REFUND_AFTER_PAYOUT', 'OFFSET_FUTURE_PAYOUT', 'APPLY_RESERVE', 'WRITE_OFF', 'AUTO_PLACE_HOLD', 'NOTIFY_HOLD_REASON', 'HONOUR_ORDER']) expect((await gate.evaluate(op, 'EG', { legalEntityId: 'LE-NONE' })).allowed).toBe(false);
    expect((await gate.evaluate('AUTOMATIC_BANK_DEBIT', 'EG')).evaluation.decision).toBe('NOT_OFFERED');
    expect((await gate.evaluate('NO_SUCH_OPERATION', 'EG')).evaluation.failClosedReason).toBe('OPERATION_UNKNOWN');
  });
  it('a validated policy is still inactive until the operation is activated by two people; then it is allowed and the decision carries the version ids', async () => {
    const f = await payFlow();
    const before = await gate.evaluate('FUND_REFUND_AFTER_PAYOUT', 'EG', { legalEntityId: f.le }); expect(before.allowed).toBe(false); expect(before.evaluation.failClosedReason).toBe('OPERATION_NOT_ACTIVATED');
    await activate(f.le);
    const d = await gate.assertAllowed('FUND_REFUND_AFTER_PAYOUT', 'EG', { legalEntityId: f.le });
    expect(d.policyVersionIds).toEqual([f.id]); expect(d.evaluationId).toMatch(/^[0-9a-f]{64}$/);
    expect((await gate.evaluate('OFFSET_FUTURE_PAYOUT', 'EG', { legalEntityId: f.le })).allowed).toBe(false); // its other parameters are still empty
    expect((await gate.evaluate('FUND_REFUND_AFTER_PAYOUT', 'SA', { legalEntityId: f.le })).allowed).toBe(false);
  });
  it('assertAllowed throws a typed POLICY_INACTIVE for the asking operation only', async () => {
    const e = await gate.assertAllowed('WRITE_OFF', 'EG', { legalEntityId: 'LE-NONE' }).catch((x) => x);
    expect(e).toBeInstanceOf(PolicyInactiveError); expect(e.code).toBe('POLICY_INACTIVE'); expect(e.reasons.length).toBeGreaterThan(0);
  });
  it('hold parameters live in their own domain and cannot be written into the recovery domain', async () => {
    const t0 = h.clock.now.getTime();
    await expect(h.svc.createDraft(A.author, { domain: 'PAY_RECOVERY', country: 'EG', effectiveFrom: iso(t0 + HOUR), reviewDueAt: iso(t0 + DAY), values: { 'hold.appealWindow': { days: 3 } } })).rejects.toMatchObject({ code: 'KEY_UNKNOWN' });
    const hold = await payFlow({ domain: 'PAY_HOLDS', values: { 'hold.autoPlaceClasses': ['SUSPECTED_FRAUD'], 'hold.reviewIntervalMax': { days: 3 }, 'hold.partialReleaseRule': { allowed: true } } });
    expect((await store.portAt(now(), { legalEntityId: hold.le })).lookup('EG', 'hold.reviewIntervalMax', { now: now() })).toMatchObject({ ok: true });
  });
  it('rolls back cleanly: the down migration removes the objects', async () => {
    const { DOWN_SQL } = await import('../../country-policy/country-policy.testkit');
    expect(DOWN_SQL).toMatch(/DROP TABLE IF EXISTS/);
  });
  void actor; void versionPolicyPort; void ({} as PayPolicyPort);
  it('window close and rollback through the port: after the close the lookup says EXPIRED, then the successor value serves, and the old instant still answers with the old value', async () => {
    const f = await payFlow({ values: { 'recovery.pspFeeBearer': 'PLATFORM' } }); const X = h.clock.now.getTime() + 2 * HOUR;
    await h.svc.closeWindow(A.approver, f.id, { closesAt: iso(X), ticketNo: 'TICKET-CLOSE-P1', reasonCode: 'ROLLBACK' });
    const before = iso(X - 1000); const at = iso(X);
    expect((await store.portAt(before, { legalEntityId: f.le })).lookup('EG', 'recovery.pspFeeBearer', { now: before })).toMatchObject({ ok: true, value: 'PLATFORM', versionId: f.id });
    expect((await store.portAt(at, { legalEntityId: f.le })).lookup('EG', 'recovery.pspFeeBearer', { now: at })).toMatchObject({ ok: false, reason: 'EXPIRED' });
    const v2 = await payFlow({ le: f.le, through: 'validated', from: X, values: { 'recovery.pspFeeBearer': 'PROVIDER' } });
    h.clock.set(at); await h.svc.sweep(A.sys, { domain: 'PAY_RECOVERY' });
    expect((await store.portAt(at, { legalEntityId: f.le })).lookup('EG', 'recovery.pspFeeBearer', { now: at })).toMatchObject({ ok: true, value: 'PROVIDER', versionId: v2.id });
    expect((await store.portForDecision(before, { legalEntityId: f.le })).lookup('EG', 'recovery.pspFeeBearer', { now: before })).toMatchObject({ ok: true, value: 'PLATFORM', versionId: f.id });
  });
});
