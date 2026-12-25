import { accountingPeriod as ap } from '@kiorly/engines';
import type { AuditRow, Clock, GuardMode, IdSource, LedgerRef, PayPeriodStore, PeriodEventEnvelope, PeriodEventSink, PeriodTx, StoredPeriod } from './types';
import { PERIOD_EVENT_TYPES } from './types';
import { sealRow } from './chain';
import { randomUUID } from 'node:crypto';

/**
 * The closed-period guard for Pay writers (design 5.3). ONE choke point: a Pay statement or payout writer calls `check` with the instant the entry is dated, BEFORE it posts,
 * inside the same database transaction (`join`), so the advisory lock the guard takes is held until the posting commits and a concurrent close or reopen cannot slip between
 * the decision and the write (A-5).
 *
 * Modes (resolved by the host with contracts `resolveAccountingGuardMode`): OFF does nothing at all and touches no table (the behaviour before this engine, A-21);
 * SHADOW allows and records `would-refuse` with the code; ENFORCE refuses. Default is SHADOW wherever the host cannot resolve a mode. No tenant is set to ENFORCE here.
 */
export interface GuardCheck {
  ref: LedgerRef; occurredAtMs: number; intent: ap.PostIntent; actor: ap.Actor; site: string; // `site` names the reviewed write site (a code constant, never a row id)
  amountMinor?: number; target?: ap.PostingTarget; timeZone: string; // the ledger's IANA zone, used only to date an entry that has no stored period yet
  join?: unknown; // the caller's open transaction handle (store specific); omitted: the guard opens its own locked unit
}
export type GuardResult =
  | { allow: true; mode: GuardMode; shadowWouldRefuse: string | null; reopenRequestId?: string; periodIds: string[] }
  | { allow: false; mode: 'ENFORCE'; code: string; useAdjustment: boolean; periodId: string | null };

export interface PayPeriodGuardOptions { store: PayPeriodStore; resolveMode: (ref: LedgerRef) => GuardMode | Promise<GuardMode>; events?: PeriodEventSink; clock?: Clock; ids?: IdSource }
const KINDS: readonly ap.PeriodKind[] = ['DAILY_OPERATIONAL', 'MONTH', 'QUARTER', 'FISCAL_YEAR', 'CUSTOM'];

export class PayPeriodGuard {
  private readonly clock: Clock;
  private readonly ids: IdSource;
  constructor(private readonly o: PayPeriodGuardOptions) { this.clock = o.clock ?? { nowMs: () => Date.now() }; this.ids = o.ids ?? { next: (p) => `${p}_${randomUUID()}` }; }

  async check(c: GuardCheck): Promise<GuardResult> {
    let mode: GuardMode;
    try { mode = await this.o.resolveMode(c.ref); } catch { mode = 'SHADOW'; } // an unresolvable mode never blocks money and never silently disables the record
    if (mode === 'OFF') return { allow: true, mode: 'OFF', shadowWouldRefuse: null, periodIds: [] };
    const events: PeriodEventEnvelope[] = [];
    const res = await this.o.store.withLedgerLock(c.ref.tenantId, c.ref.ledgerId, (tx) => this.decide(tx, c, mode, events), c.join);
    for (const e of events) await this.o.events?.emit(e);
    return res;
  }

  /** Write the refusal row of a refused joined check, after the caller rolled its own transaction back (own locked unit, so it must not run while the caller still holds the lock). */
  async recordRefusal(c: GuardCheck, r: Extract<GuardResult, { allow: false }>): Promise<void> {
    await this.o.store.withLedgerLock(c.ref.tenantId, c.ref.ledgerId, (tx) => this.record(tx, c, 'GUARD_REFUSAL', r.code, r.periodId, 'ENFORCE', this.clock.nowMs()));
  }

  private async decide(tx: PeriodTx, c: GuardCheck, mode: GuardMode, events: PeriodEventEnvelope[]): Promise<GuardResult> {
    const now = this.clock.nowMs();
    let all = await tx.listPeriods(c.ref.ledgerId);
    // the operational day is created on demand (design 3.3); formal kinds are only enforced where the tenant generated them, and a gap in them fails closed
    if (!all.some((p) => p.kind === 'DAILY_OPERATIONAL' && p.startsAtMs <= c.occurredAtMs && c.occurredAtMs < p.endsAtMs)) {
      const s = ap.dailyPeriodOf(c.occurredAtMs, c.timeZone);
      const p: StoredPeriod = { id: this.ids.next('per'), tenantId: c.ref.tenantId, ledgerId: c.ref.ledgerId, kind: s.kind, label: s.label, localStart: s.localStart, localEnd: s.localEnd, startsAtMs: s.startsAtMs, endsAtMs: s.endsAtMs, timeZone: s.timeZone, calendarVersion: null, parentPeriodId: null, state: 'OPEN', version: 1, reopenCount: 0, priorLockedState: null, lockedAtMs: null, preparerId: null, createdAtMs: now };
      await tx.insertPeriod(p); all = [...all, p];
    }
    const used: StoredPeriod[] = [];
    let would: { code: string; useAdjustment: boolean; periodId: string | null } | null = null;
    let reopenId: string | undefined;
    for (const kind of KINDS) {
      const ofKind = all.filter((p) => p.kind === kind);
      if (ofKind.length === 0) continue;
      const hit = ofKind.find((p) => p.startsAtMs <= c.occurredAtMs && c.occurredAtMs < p.endsAtMs) ?? null;
      const tz = hit?.timeZone ?? ofKind[0]!.timeZone;
      const reopen = hit?.state === 'REOPENED' ? await tx.activeReopenFor(hit.id) : null;
      const d = ap.decidePost({
        intent: c.intent, entryDate: ap.localDateOfInstant(c.occurredAtMs, tz),
        period: hit ? { id: hit.id, kind: hit.kind, state: hit.state, localStart: hit.localStart, localEnd: hit.localEnd } : null, expectedKind: kind,
        actor: c.actor, nowMs: now, amountMinor: c.amountMinor, target: c.target,
        reopen: reopen && reopen.status === 'APPROVED' ? { requestId: reopen.id, scope: reopen.scope, windowStartMs: reopen.windowStartMs, windowEndMs: reopen.windowEndMs } : null,
        enforcement: mode,
      });
      if (hit) used.push(hit);
      if (!d.allow) {
        const r = { code: d.code, useAdjustment: !!d.useAdjustment, periodId: hit?.id ?? null };
        // Inside the caller's transaction the caller rolls back on a refusal, which would roll the audit row back with it: the row is then written by `recordRefusal` after that rollback.
        if (!c.join) await this.record(tx, c, 'GUARD_REFUSAL', r.code, r.periodId, mode, now);
        events.push(this.event(c, 'REFUSE', r.code, mode, now));
        return { allow: false, mode: 'ENFORCE', code: r.code, useAdjustment: r.useAdjustment, periodId: r.periodId };
      }
      if (d.shadow && !would) would = { code: d.shadow.wouldRefuse, useAdjustment: false, periodId: hit?.id ?? null };
      if (d.mode === 'REOPEN_SCOPE') reopenId = d.reopenRequestId;
    }
    if (would) { await this.record(tx, c, 'GUARD_SHADOW', would.code, would.periodId, mode, now); events.push(this.event(c, 'WOULD_REFUSE', would.code, mode, now)); }
    return { allow: true, mode, shadowWouldRefuse: would?.code ?? null, reopenRequestId: reopenId, periodIds: used.map((p) => p.id) };
  }

  private async record(tx: PeriodTx, c: GuardCheck, kind: 'GUARD_SHADOW' | 'GUARD_REFUSAL', code: string, periodId: string | null, mode: GuardMode, now: number): Promise<AuditRow> {
    const prev = await tx.lastAudit(c.ref.ledgerId);
    const row = sealRow(prev, { id: this.ids.next('aud'), tenantId: c.ref.tenantId, ledgerId: c.ref.ledgerId, periodId, kind, event: c.intent, fromState: null, toState: null, code, actorId: c.actor.id, actorRole: c.actor.role, reason: null, idempotencyKey: null, fingerprint: null, version: null, meta: { site: c.site, mode }, atMs: now });
    await tx.appendAudit(row);
    return row;
  }

  private event(c: GuardCheck, decision: 'REFUSE' | 'WOULD_REFUSE', code: string, mode: GuardMode, now: number): PeriodEventEnvelope {
    return { eventId: this.ids.next('evt'), type: PERIOD_EVENT_TYPES.guardDecisionAudited, tenantId: c.ref.tenantId, ledgerId: c.ref.ledgerId, periodId: null, kind: null, state: null, version: null, fingerprint: null, totalsByCurrency: {}, actorRole: c.actor.role, atMs: now, guard: { mode, decision, code, site: c.site, count: 1 } };
  }
}
