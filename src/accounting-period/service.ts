import { randomUUID } from 'node:crypto';
import { accountingPeriod as ap } from '@kiorly/engines';
import { sealRow } from './chain';
import { buildFacts } from './facts';
import { figuresFingerprint, figuresOf } from './figures';
import {
  ok, PERIOD_EVENT_TYPES, refuse,
  type AuditRow, type Clock, type CloseRun, type IdSource, type LedgerRef, type LedgerWindow, type PayLedgerReader, type PayPeriodStore, type PeriodEvent, type PeriodEventEnvelope,
  type PeriodEventSink, type PeriodTx, type ReopenRow, type Result, type SettlementReader, type StoredPeriod,
} from './types';

const LOCKED = new Set(['HARD_CLOSED', 'RECLOSED']);
const CHILD_OK = new Set(['SOFT_CLOSED', 'UNDER_REVIEW', 'HARD_CLOSED', 'RECLOSED']);
const SCHEDULER = 'SYSTEM:period-scheduler';

export interface PayPeriodServiceOptions {
  store: PayPeriodStore; ledger: PayLedgerReader; settlement: SettlementReader;
  /** Tenant accounting policy (tenant configuration, never statutory). Default: the empty policy, which fails closed (every discrepancy material, no exceptions, no reopen). */
  policyFor?: (tenantId: string, ledgerId: string) => ap.AccountingPolicy | Promise<ap.AccountingPolicy>;
  /** The base currency or currencies of the ledger, so an empty period still reports its checks. Empty list: nothing is reported and the close stays blocked (fail closed). */
  currenciesFor?: (ref: LedgerRef) => readonly string[] | Promise<readonly string[]>;
  events?: PeriodEventSink; clock?: Clock; ids?: IdSource;
}
export interface TransitionRequest { periodId: string; event: PeriodEvent; expectedVersion: number; idempotencyKey: string; actor: ap.Actor; reason?: string }
export interface TransitionOutcome { period: StoredPeriod; transitionId: string; replay: boolean; cascaded: string[] }
export interface ReopenDecisionOutcome { outcome: 'APPROVED' | 'APPROVAL_RECORDED' | 'REJECTED' | 'WITHDRAWN'; period: StoredPeriod }
export interface ReadinessOutcome { run: CloseRun; report: ap.ReadinessReport }

export class PayPeriodService {
  private readonly o: PayPeriodServiceOptions;
  private readonly clock: Clock;
  private readonly ids: IdSource;
  constructor(o: PayPeriodServiceOptions) {
    this.o = o;
    this.clock = o.clock ?? { nowMs: () => Date.now() };
    this.ids = o.ids ?? { next: (p) => `${p}_${randomUUID()}` };
  }

  // ------------------------------------------------------------------------------------------------ periods
  /** Create periods from engine spans (`dailyPeriodOf`, `generateFiscalYear`, `makeCustomPeriod`). Idempotent per (ledger, kind, localStart); an overlap of the same kind is refused. */
  async createPeriods(ref: LedgerRef, spans: readonly ap.PeriodSpan[], actor: ap.Actor): Promise<Result<StoredPeriod[]>> {
    if (!ap.isFinanceRole(actor.role) && actor.role !== 'SYSTEM') return refuse('ACTOR_NOT_AUTHORISED');
    return this.unit(ref, async (tx) => {
      const existing = await tx.listPeriods(ref.ledgerId);
      const made: StoredPeriod[] = [];
      for (const s of spans) {
        const same = existing.find((p) => p.kind === s.kind && p.localStart === s.localStart);
        if (same) { made.push(same); continue; }
        if (existing.some((p) => p.kind === s.kind && p.startsAtMs < s.endsAtMs && s.startsAtMs < p.endsAtMs)) return refuse('PERIOD_OVERLAP', { label: s.label });
        const parent = s.parentLabel ? existing.find((p) => p.label === s.parentLabel && p.kind !== s.kind) : undefined;
        const p = this.newPeriod(ref, s, parent?.id ?? null);
        await tx.insertPeriod(p); existing.push(p); made.push(p);
      }
      await this.audit(tx, ref, { kind: 'PERIOD_CREATED', periodId: null, actor, code: null, meta: { created: made.length, kinds: [...new Set(spans.map((s) => s.kind))] } });
      return ok(made);
    });
  }

  newPeriod(ref: LedgerRef, s: ap.PeriodSpan, parentPeriodId: string | null): StoredPeriod {
    return { id: this.ids.next('per'), tenantId: ref.tenantId, ledgerId: ref.ledgerId, kind: s.kind, label: s.label, localStart: s.localStart, localEnd: s.localEnd, startsAtMs: s.startsAtMs, endsAtMs: s.endsAtMs, timeZone: s.timeZone, calendarVersion: s.calendarVersion, parentPeriodId, state: 'OPEN', version: 1, reopenCount: 0, priorLockedState: null, lockedAtMs: null, preparerId: null, createdAtMs: this.clock.nowMs() };
  }

  // ------------------------------------------------------------------------------------------------ readiness
  /** Store a readiness run (the "close run"): the facts are counted from the Pay ledger and the reconciliation source, the engine decides. Never silent: a run that cannot finalise says why. */
  async runReadiness(ref: LedgerRef, periodId: string, actor: ap.Actor): Promise<Result<ReadinessOutcome>> {
    if (!ap.hasCapability(actor.role, 'PREPARE')) return refuse('ACTOR_NOT_AUTHORISED');
    return this.unit(ref, async (tx, out) => {
      const period = await tx.getPeriod(periodId);
      if (!period || period.ledgerId !== ref.ledgerId) return refuse('PERIOD_NOT_FOUND');
      if (period.state !== 'SOFT_CLOSED' && period.state !== 'REOPENED' && period.state !== 'UNDER_REVIEW') return refuse('READINESS_NOT_ALLOWED_IN_STATE', { state: period.state });
      const prev = await tx.latestCloseRun(period.id);
      const carried = prev ? await tx.listExceptions(prev.id) : [];
      const { report } = await this.evaluate(tx, ref, period, actor.id, carried);
      const run: CloseRun = { id: this.ids.next('run'), periodId: period.id, ledgerId: ref.ledgerId, inputFingerprint: report.inputFingerprint, checks: { results: report.results, notEvaluated: report.notEvaluated, reason: report.reason }, totalsByCurrency: report.totalsByCurrency, canFinalise: report.canFinalise, preparedBy: actor.id, preparedAtMs: this.clock.nowMs() };
      await tx.saveCloseRun(run);
      for (const e of carried.filter((x) => x.expiresAtMs > run.preparedAtMs)) await tx.saveException({ ...e, id: this.ids.next('exc'), closeRunId: run.id });
      out.push(this.envelope(ref, PERIOD_EVENT_TYPES.readinessEvaluated, period, actor, run.inputFingerprint));
      return ok({ run, report });
    });
  }

  /** Accept one named blocker for this close: a different qualified approver, a justification, an expiry; AMEND_WITHOUT_HISTORY and MIXED_CURRENCY can never be accepted. */
  async acceptException(ref: LedgerRef, periodId: string, p: { check: ap.ReadinessCheckId; currency: string; amountMinor: number; justification: string; expiresAtMs: number }, by: ap.Actor): Promise<Result<{ exceptionId: string }>> {
    return this.unit(ref, async (tx) => {
      const period = await tx.getPeriod(periodId);
      if (!period || period.ledgerId !== ref.ledgerId) return refuse('PERIOD_NOT_FOUND');
      const run = await tx.latestCloseRun(period.id);
      if (!run) return refuse('READINESS_NOT_STORED');
      const policy = await this.policy(ref);
      const r = ap.acceptException(p, by, run.preparedBy, policy, this.clock.nowMs());
      if (!r.ok) { await this.audit(tx, ref, { kind: 'REFUSAL', periodId: period.id, actor: by, code: r.code, event: 'ACCEPT_EXCEPTION', reason: p.justification }); return refuse(r.code); }
      const row = { id: this.ids.next('exc'), closeRunId: run.id, periodId: period.id, check: p.check, currency: p.currency, amountMinor: r.exception.amountMinor, justification: r.exception.justification, acceptedBy: by.id, acceptedRole: by.role, expiresAtMs: r.exception.expiresAtMs };
      await tx.saveException(row);
      await this.audit(tx, ref, { kind: 'EXCEPTION', periodId: period.id, actor: by, code: null, event: 'ACCEPT_EXCEPTION', reason: r.exception.justification, meta: { check: p.check, currency: p.currency, amountMinor: row.amountMinor, expiresAtMs: row.expiresAtMs } });
      return ok({ exceptionId: row.id });
    });
  }

  // ------------------------------------------------------------------------------------------------ transitions
  /** One state transition. Every input of the engine decision that is a FACT is computed here from stored data, never taken from the caller. A refusal is stored in the audit chain too. */
  async transition(ref: LedgerRef, req: TransitionRequest): Promise<Result<TransitionOutcome>> {
    return this.unit(ref, async (tx, out) => this.applyTransition(tx, ref, req, out));
  }

  private async applyTransition(tx: PeriodTx, ref: LedgerRef, req: TransitionRequest, out: PeriodEventEnvelope[]): Promise<Result<TransitionOutcome>> {
    const period = await tx.getPeriod(req.periodId);
    if (!period || period.ledgerId !== ref.ledgerId) return refuse('PERIOD_NOT_FOUND');
    const prev = await tx.findAuditByKey(period.id, req.idempotencyKey);
    if (prev) {
      const fp = ap.requestFingerprint({ event: req.event, state: prev.fromState!, expectedVersion: req.expectedVersion, reason: req.reason });
      if (ap.checkIdempotency({ key: req.idempotencyKey, fingerprint: prev.fingerprint ?? '' }, req.idempotencyKey, fp) === 'REPLAY') return ok({ period, transitionId: String(prev.meta.transitionId ?? ''), replay: true, cascaded: [] });
      await this.audit(tx, ref, { kind: 'REFUSAL', periodId: period.id, actor: req.actor, code: 'IDEMPOTENCY_KEY_REUSED', event: req.event, fromState: period.state });
      return refuse('IDEMPOTENCY_KEY_REUSED');
    }
    const now = this.clock.nowMs();
    const policy = await this.policy(ref);
    const reopen = await tx.activeReopenFor(period.id);
    const f = await this.factsFor(tx, ref, period, req, reopen, policy, now);
    const d = ap.authoriseTransition({ kind: period.kind, state: period.state, version: period.version, reopenCount: period.reopenCount, priorLockedState: period.priorLockedState ?? reopen?.priorLockedState, event: req.event, expectedVersion: req.expectedVersion, idempotencyKey: req.idempotencyKey, actor: req.actor, reason: req.reason, preparerId: period.preparerId ?? undefined, requesterId: reopen?.requesterId, facts: f });
    if (!d.ok) { await this.audit(tx, ref, { kind: 'REFUSAL', periodId: period.id, actor: req.actor, code: d.code, event: req.event, fromState: period.state, reason: req.reason, version: period.version, meta: { transitionId: d.transitionId } }); return refuse(d.code, { transitionId: d.transitionId }); }
    const next: StoredPeriod = { ...period, state: d.to, version: d.version, reopenCount: d.reopenCount, lockedAtMs: d.locked ? now : null };
    if (req.event === 'SUBMIT_FOR_REVIEW') next.preparerId = req.actor.id;
    if (req.event === 'REQUEST_REOPEN') next.priorLockedState = period.state as 'HARD_CLOSED' | 'RECLOSED';
    else if (req.event === 'APPROVE_REOPEN' || req.event === 'REJECT_REOPEN' || req.event === 'WITHDRAW_REOPEN' || req.event === 'EXPIRE_REQUEST') next.priorLockedState = null;
    if (!(await tx.updatePeriod(next, period.version))) { await this.audit(tx, ref, { kind: 'REFUSAL', periodId: period.id, actor: req.actor, code: 'VERSION_CONFLICT', event: req.event, fromState: period.state }); return refuse('VERSION_CONFLICT'); }
    // figures are frozen when the day or month closes softly and again when the close is approved: drift is later measured against them
    let totals: PeriodEventEnvelope['totalsByCurrency'] = {};
    let figuresFp: string | null = null;
    if (req.event === 'SOFT_CLOSE' || req.event === 'APPROVE_CLOSE') {
      const w = await this.o.ledger.window(ref, period.startsAtMs, period.endsAtMs, null);
      const fig = figuresOf(w); figuresFp = figuresFingerprint(fig);
      await tx.saveClosedFigures({ periodId: period.id, closeVersion: d.version, fingerprint: figuresFp, figures: fig, atMs: now });
      totals = totalsOf(w);
    }
    const cascaded: string[] = [];
    if (d.locked) cascaded.push(...(await this.cascade(tx, ref, next, req.actor, now)));
    if (reopen) {
      const status = req.event === 'REJECT_REOPEN' ? 'REJECTED' : req.event === 'WITHDRAW_REOPEN' ? 'WITHDRAWN' : req.event === 'EXPIRE_REQUEST' ? 'EXPIRED' : req.event === 'EXPIRE_WINDOW' || (req.event === 'SUBMIT_FOR_REVIEW' && period.state === 'REOPENED') ? 'COMPLETED' : null;
      if (status) await tx.updateReopen({ ...reopen, status });
    }
    await this.audit(tx, ref, { kind: 'TRANSITION', periodId: period.id, actor: req.actor, code: null, event: req.event, fromState: period.state, toState: d.to, reason: d.reason, idempotencyKey: req.idempotencyKey, fingerprint: ap.requestFingerprint({ event: req.event, state: period.state, expectedVersion: req.expectedVersion, reason: req.reason }), version: d.version, meta: { transitionId: d.transitionId, locked: d.locked, reopenCount: d.reopenCount, closedFigures: figuresFp, cascaded: cascaded.length } });
    out.push(this.envelope(ref, eventTypeFor(req.event), next, req.actor, figuresFp, totals));
    return ok({ period: next, transitionId: d.transitionId, replay: false, cascaded });
  }

  /** Locking a month locks its soft-closed child days in the same unit (design 3.2). Each cascaded child gets its own audit row. */
  private async cascade(tx: PeriodTx, ref: LedgerRef, parent: StoredPeriod, actor: ap.Actor, now: number): Promise<string[]> {
    const done: string[] = [];
    for (const c of (await tx.listPeriods(ref.ledgerId)).filter((p) => p.parentPeriodId === parent.id && (p.state === 'SOFT_CLOSED' || p.state === 'UNDER_REVIEW'))) {
      const n: StoredPeriod = { ...c, state: 'HARD_CLOSED', version: c.version + 1, lockedAtMs: now };
      if (!(await tx.updatePeriod(n, c.version))) throw new Error('CASCADE_VERSION_CONFLICT');
      await this.audit(tx, ref, { kind: 'TRANSITION', periodId: c.id, actor, code: null, event: 'APPROVE_CLOSE', fromState: c.state, toState: 'HARD_CLOSED', version: n.version, meta: { cascadeFrom: parent.id } });
      done.push(c.id);
    }
    return done;
  }

  private async factsFor(tx: PeriodTx, ref: LedgerRef, p: StoredPeriod, req: TransitionRequest, reopen: ReopenRow | null, policy: ap.AccountingPolicy, now: number): Promise<ap.TransitionFacts> {
    const all = await tx.listPeriods(ref.ledgerId);
    const children = all.filter((c) => c.parentPeriodId === p.id);
    const prior = priorOf(all, p);
    const facts: ap.TransitionFacts = {
      hasFinanceScope: ap.isFinanceRole(req.actor.role),
      schedulerAllowedByPolicy: policy.autoSoftClose,
      childPeriodsClosedOrExcepted: children.every((c) => CHILD_OK.has(c.state)),
      dependentSuccessorLocked: all.some((q) => q.kind === p.kind && q.localStart >= p.localEnd && LOCKED.has(q.state)),
      priorPeriodLockedOrOrderingException: prior ? LOCKED.has(prior.state) : true,
      reopenWindowWithinPolicy: reopen?.status === 'APPROVED', reopenMfaFresh: reopen?.status === 'APPROVED', reopenApprovalComplete: reopen?.status === 'APPROVED',
      windowEnded: !!reopen && now >= reopen.windowEndMs, requestExpired: !!reopen && now >= reopen.windowEndMs,
    };
    const needsRun = req.event === 'SUBMIT_FOR_REVIEW' || req.event === 'APPROVE_CLOSE';
    if (needsRun) {
      const run = await tx.latestCloseRun(p.id);
      facts.readinessStored = !!run;
      if (run && (req.event === 'APPROVE_CLOSE' || p.state === 'REOPENED')) {
        const carried = await tx.listExceptions(run.id);
        const { report } = await this.evaluate(tx, ref, p, run.preparedBy, carried);
        facts.readinessCanFinalise = report.canFinalise;
        facts.readinessFresh = report.inputFingerprint === run.inputFingerprint;
        if (p.state === 'REOPENED') facts.amendmentsReconciled = report.canFinalise && facts.readinessFresh && !!reopen?.approvedAtMs && run.preparedAtMs >= reopen.approvedAtMs;
      }
    }
    return facts;
  }

  /** Counts the readiness facts for one period from the ledger and the reconciliation source, then lets the engine evaluate them. */
  private async evaluate(tx: PeriodTx, ref: LedgerRef, p: StoredPeriod, preparerId: string, carried: ReadonlyArray<{ check: ap.ReadinessCheckId; currency: string; amountMinor: number; justification: string; acceptedBy: string; acceptedRole: ap.PeriodRole; expiresAtMs: number }>): Promise<{ report: ap.ReadinessReport; window: LedgerWindow }> {
    const policy = await this.policy(ref);
    const all = await tx.listPeriods(ref.ledgerId);
    const children = all.filter((c) => c.parentPeriodId === p.id);
    const window = await this.o.ledger.window(ref, p.startsAtMs, p.endsAtMs, null);
    const settlement = await this.o.settlement.facts(ref, p.startsAtMs, p.endsAtMs);
    let drifted = 0;
    for (const c of children) {
      const fig = await tx.getClosedFigures(c.id);
      if (!fig) continue;
      const w = await this.o.ledger.window(ref, c.startsAtMs, c.endsAtMs, null);
      if (figuresFingerprint(figuresOf(w)) !== fig.fingerprint) drifted++;
    }
    const base = await (this.o.currenciesFor?.(ref) ?? []);
    const { facts, notApplicable } = buildFacts({ window, settlement, children, driftedChildren: drifted, prior: priorOf(all, p), currencies: base });
    const report = ap.evaluateReadiness({
      periodKind: p.kind, periodLabel: p.label, facts, notApplicable,
      policy: { materialityMinorByCurrency: policy.materialityMinorByCurrency, exceptableChecks: policy.exceptableChecks, blockingWarnChecks: policy.blockingWarnChecks },
      exceptions: carried.map((e) => ({ check: e.check, currency: e.currency, amountMinor: e.amountMinor, justification: e.justification, acceptedBy: { id: e.acceptedBy, role: e.acceptedRole }, expiresAtMs: e.expiresAtMs })),
      preparerId, nowMs: this.clock.nowMs(),
    });
    return { report, window };
  }

  // ------------------------------------------------------------------------------------------------ reopen workflow
  /** T6: file a structured, scoped, time-boxed reopen request and move the period to REOPEN_REQUESTED in the same unit. */
  async requestReopen(ref: LedgerRef, r: { periodId: string; actor: ap.Actor; reasonCode: string; reasonText: string; scope: ap.ReopenScope; windowStartMs: number; windowEndMs: number; idempotencyKey: string; expectedVersion: number; expectedEffectMinorByCurrency?: Record<string, number> }): Promise<Result<{ requestId: string; period: StoredPeriod }>> {
    return this.unit(ref, async (tx, out) => {
      const period = await tx.getPeriod(r.periodId);
      if (!period || period.ledgerId !== ref.ledgerId) return refuse('PERIOD_NOT_FOUND');
      const policy = await this.policy(ref);
      const d = ap.decideReopenRequest({ tenantId: ref.tenantId, ledgerId: ref.ledgerId, periodId: period.id, periodKind: period.kind, periodState: period.state, requester: r.actor, reasonCode: r.reasonCode, reasonText: r.reasonText, scope: r.scope, windowStartMs: r.windowStartMs, windowEndMs: r.windowEndMs, expectedEffectMinorByCurrency: r.expectedEffectMinorByCurrency }, policy.reopen, this.clock.nowMs());
      if (!d.ok) { await this.audit(tx, ref, { kind: 'REFUSAL', periodId: period.id, actor: r.actor, code: d.code, event: 'REQUEST_REOPEN', fromState: period.state, reason: r.reasonText }); return refuse(d.code); }
      const t = await this.applyTransition(tx, ref, { periodId: period.id, event: 'REQUEST_REOPEN', expectedVersion: r.expectedVersion, idempotencyKey: r.idempotencyKey, actor: r.actor, reason: r.reasonText }, out);
      if (!t.ok) return t; // the refusal row is already in the audit chain; no request row exists
      const row: ReopenRow = { id: this.ids.next('rop'), tenantId: ref.tenantId, ledgerId: ref.ledgerId, periodId: period.id, periodKind: period.kind, requesterId: r.actor.id, reasonCode: r.reasonCode, reasonText: r.reasonText, scope: r.scope, windowStartMs: r.windowStartMs, windowEndMs: r.windowEndMs, status: 'PENDING', approvals: [], requiredApprovers: d.requiredApprovers, priorLockedState: d.priorLockedState, createdAtMs: this.clock.nowMs(), approvedAtMs: null };
      await tx.insertReopen(row);
      await this.audit(tx, ref, { kind: 'REOPEN', periodId: period.id, actor: r.actor, code: null, event: 'REOPEN_REQUESTED', meta: { requestId: row.id, scope: row.scope.kind, windowStartMs: row.windowStartMs, windowEndMs: row.windowEndMs } });
      return ok({ requestId: row.id, period: t.value.period });
    });
  }

  /** T7/T8: one approver's decision on a pending request. With a two-approver policy the first approval is only recorded. The fresh MFA time comes from the host's step-up, never from the caller's word. */
  async decideReopen(ref: LedgerRef, d: { requestId: string; decision: 'APPROVE' | 'REJECT' | 'WITHDRAW'; actor: ap.Actor; mfaVerifiedAtMs: number | null; reason?: string; idempotencyKey: string }): Promise<Result<ReopenDecisionOutcome>> {
    return this.unit<ReopenDecisionOutcome>(ref, async (tx, out) => {
      const row = await tx.getReopen(d.requestId);
      if (!row || row.ledgerId !== ref.ledgerId) return refuse('REQUEST_NOT_FOUND');
      if (row.status === 'COMPLETED') return refuse('NOT_PENDING');
      const period = await tx.getPeriod(row.periodId);
      if (!period) return refuse('PERIOD_NOT_FOUND');
      const now = this.clock.nowMs();
      if (d.decision !== 'APPROVE') {
        const t = await this.applyTransition(tx, ref, { periodId: period.id, event: d.decision === 'REJECT' ? 'REJECT_REOPEN' : 'WITHDRAW_REOPEN', expectedVersion: period.version, idempotencyKey: d.idempotencyKey, actor: d.actor, reason: d.reason }, out);
        if (!t.ok) return t;
        return ok({ outcome: d.decision === 'REJECT' ? ('REJECTED' as const) : ('WITHDRAWN' as const), period: t.value.period });
      }
      const policy = await this.policy(ref);
      const v = ap.decideReopenApproval({ tenantId: row.tenantId, ledgerId: row.ledgerId, periodId: row.periodId, periodKind: row.periodKind, requesterId: row.requesterId, status: row.status, scope: row.scope, windowStartMs: row.windowStartMs, windowEndMs: row.windowEndMs, approvals: row.approvals }, { id: d.actor.id, role: d.actor.role, tenantId: ref.tenantId, mfaVerifiedAtMs: d.mfaVerifiedAtMs }, policy.reopen, now);
      if (!v.ok) { await this.audit(tx, ref, { kind: 'REFUSAL', periodId: period.id, actor: d.actor, code: v.code, event: 'APPROVE_REOPEN', fromState: period.state }); return refuse(v.code); }
      if (v.outcome === 'APPROVAL_RECORDED') {
        await tx.updateReopen({ ...row, approvals: v.approvals });
        await this.audit(tx, ref, { kind: 'REOPEN', periodId: period.id, actor: d.actor, code: null, event: 'APPROVAL_RECORDED', meta: { requestId: row.id, remaining: v.remaining } });
        return ok({ outcome: 'APPROVAL_RECORDED' as const, period });
      }
      await tx.updateReopen({ ...row, approvals: v.approvals, status: 'APPROVED', approvedAtMs: now }); // the transition's facts read this row
      const t = await this.applyTransition(tx, ref, { periodId: period.id, event: 'APPROVE_REOPEN', expectedVersion: period.version, idempotencyKey: d.idempotencyKey, actor: d.actor, reason: d.reason }, out);
      if (!t.ok) { await tx.updateReopen(row); return t; } // refused: the request goes back to its previous state, the refusal row stays in the chain
      return ok({ outcome: 'APPROVED' as const, period: t.value.period });
    });
  }

  /** Scheduler (system actor): move a reopen request or reopen window past its limit to its engine-defined next state (T7c, T10). Returns the ids it moved. */
  async expireDue(ref: LedgerRef): Promise<string[]> {
    const moved: string[] = [];
    const ids = await this.o.store.withLedgerLock(ref.tenantId, ref.ledgerId, async (tx) => (await tx.listPeriods(ref.ledgerId)).filter((p) => p.state === 'REOPENED' || p.state === 'REOPEN_REQUESTED').map((p) => ({ id: p.id, state: p.state, version: p.version })));
    for (const p of ids) {
      const r = await this.transition(ref, { periodId: p.id, event: p.state === 'REOPENED' ? 'EXPIRE_WINDOW' : 'EXPIRE_REQUEST', expectedVersion: p.version, idempotencyKey: `expire:${p.id}:${p.version}`, actor: { id: SCHEDULER, role: 'SYSTEM' } });
      if (r.ok && !r.value.replay) moved.push(p.id);
    }
    return moved;
  }

  // ------------------------------------------------------------------------------------------------ corrections
  /** Plan a correction of an entry of a locked period: it posts in the earliest open period on or after the original, references the original, never lands in the locked one. The Pay writer posts it. */
  async planCorrection(ref: LedgerRef, original: ap.AdjustmentOriginal, req: ap.AdjustmentRequest, todayLocal: string): Promise<Result<Extract<ap.AdjustmentPlan, { ok: true }>>> {
    const policy = await this.policy(ref);
    return this.o.store.withLedgerLock(ref.tenantId, ref.ledgerId, async (tx) => {
      const orig = await tx.getPeriod(original.periodId);
      if (!orig || orig.ledgerId !== ref.ledgerId) return refuse('PERIOD_NOT_FOUND');
      const open = (await tx.listPeriods(ref.ledgerId, orig.kind)).map(toRef);
      const plan = ap.planAdjustment({ ...original, periodState: orig.state }, req, open, todayLocal, policy.adjustment);
      if (!plan.ok) { await this.audit(tx, ref, { kind: 'REFUSAL', periodId: orig.id, actor: req.actor, code: plan.code, event: 'PLAN_ADJUSTMENT' }); return refuse(plan.code); }
      return ok(plan);
    });
  }

  // ------------------------------------------------------------------------------------------------ reads
  async getPeriod(ref: LedgerRef, id: string): Promise<StoredPeriod | null> { return this.o.store.withLedgerLock(ref.tenantId, ref.ledgerId, (tx) => tx.getPeriod(id)); }
  async listPeriods(ref: LedgerRef, kind?: StoredPeriod['kind']): Promise<StoredPeriod[]> { return this.o.store.withLedgerLock(ref.tenantId, ref.ledgerId, (tx) => tx.listPeriods(ref.ledgerId, kind)); }

  // ------------------------------------------------------------------------------------------------ internals
  private async policy(ref: LedgerRef): Promise<ap.AccountingPolicy> { return (await this.o.policyFor?.(ref.tenantId, ref.ledgerId)) ?? ap.emptyAccountingPolicy(); }

  private async unit<T>(ref: LedgerRef, fn: (tx: PeriodTx, events: PeriodEventEnvelope[]) => Promise<Result<T>>): Promise<Result<T>> {
    const events: PeriodEventEnvelope[] = [];
    const res = await this.o.store.withLedgerLock(ref.tenantId, ref.ledgerId, (tx) => fn(tx, events));
    if (res.ok) for (const e of events) await this.o.events?.emit(e); // after commit: a rolled-back unit emits nothing
    return res;
  }

  /** Append one hash-chained audit row (design: every transition AND refusal). Must run inside the ledger lock so the chain has one writer. */
  async audit(tx: PeriodTx, ref: LedgerRef, a: { kind: AuditRow['kind']; periodId: string | null; actor: ap.Actor; code: string | null; event?: string; fromState?: AuditRow['fromState']; toState?: AuditRow['toState']; reason?: string | null; idempotencyKey?: string | null; fingerprint?: string | null; version?: number | null; meta?: Record<string, unknown> }): Promise<AuditRow> {
    const prev = await tx.lastAudit(ref.ledgerId);
    const row = sealRow(prev, { id: this.ids.next('aud'), tenantId: ref.tenantId, ledgerId: ref.ledgerId, periodId: a.periodId, kind: a.kind, event: a.event ?? null, fromState: a.fromState ?? null, toState: a.toState ?? null, code: a.code, actorId: a.actor.id, actorRole: a.actor.role, reason: a.reason ?? null, idempotencyKey: a.idempotencyKey ?? null, fingerprint: a.fingerprint ?? null, version: a.version ?? null, meta: a.meta ?? {}, atMs: this.clock.nowMs() });
    await tx.appendAudit(row);
    return row;
  }

  private envelope(ref: LedgerRef, type: PeriodEventEnvelope['type'], p: StoredPeriod, actor: ap.Actor, fingerprint: string | null, totals: PeriodEventEnvelope['totalsByCurrency'] = {}): PeriodEventEnvelope {
    return { eventId: this.ids.next('evt'), type, tenantId: ref.tenantId, ledgerId: ref.ledgerId, periodId: p.id, kind: p.kind, state: p.state, version: p.version, fingerprint, totalsByCurrency: totals, actorRole: actor.role, atMs: this.clock.nowMs() };
  }
}

const toRef = (p: StoredPeriod): ap.PeriodRef => ({ id: p.id, kind: p.kind, state: p.state, localStart: p.localStart, localEnd: p.localEnd });
const priorOf = (all: readonly StoredPeriod[], p: StoredPeriod): StoredPeriod | null => all.filter((q) => q.kind === p.kind && q.localEnd <= p.localStart).sort((a, b) => (a.localEnd < b.localEnd ? 1 : -1))[0] ?? null;
const totalsOf = (w: LedgerWindow): PeriodEventEnvelope['totalsByCurrency'] => { const t: PeriodEventEnvelope['totalsByCurrency'] = {}; for (const a of w.accounts) { const c = (t[a.currency] ??= { debitMinor: 0, creditMinor: 0 }); c.debitMinor += a.debitMinor; c.creditMinor += a.creditMinor; } return t; };
function eventTypeFor(e: PeriodEvent): PeriodEventEnvelope['type'] {
  switch (e) {
    case 'SUBMIT_FOR_REVIEW': return PERIOD_EVENT_TYPES.closeRequested;
    case 'APPROVE_CLOSE': return PERIOD_EVENT_TYPES.closeApproved;
    case 'REQUEST_REOPEN': return PERIOD_EVENT_TYPES.reopenRequested;
    case 'APPROVE_REOPEN': return PERIOD_EVENT_TYPES.reopenApproved;
    default: return PERIOD_EVENT_TYPES.stateChanged;
  }
}
