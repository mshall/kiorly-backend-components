import { Injectable } from '@nestjs/common';
import { ApiError, badRequest, forbidden } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { toPartnerBillingResult } from './billing-read.service';
import type { BillingSubscriptionProjection, BillingVertical } from './billing-read-contracts';
import { assembleAuthoritativeBilling } from './partner-read-contracts';
import { ProductPartnerReadClient } from './product-billing-projection.client';
import {
  assembleRevenueFeed, commissionLines, dedupeSubscriptionRows, saasLinesFromRows, saasLinesFromSnapshots, subscriptionKey,
  type RevenueFeedResult, type SnapshotRow, type VerticalCoverage,
} from './control-center-revenue-feed';
import { unitEconomicsEnabled } from './control-center-unit-economics';
import { costLineAccess } from './control-center-cost-lines';

/** Markets whose billing reads are combined. Rows without a country match every market read and are collapsed before summing. */
export const REVENUE_FEED_MARKETS = ['EG', 'AE', 'SA'] as const;
const VERTICALS: readonly BillingVertical[] = ['CLINIC', 'NURSING', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY'];
const COVERAGE_PREFIX = 'coverage:';

/** Africa/Cairo calendar month `YYYY-MM` of an instant (DST-aware). */
export function cairoPeriod(d: Date): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit' }).formatToParts(d);
  return `${p.find((x) => x.type === 'year')!.value}-${p.find((x) => x.type === 'month')!.value}`;
}
/** [start, end) UTC instants of an Africa/Cairo calendar month. */
export function cairoMonthRange(period: string): { start: Date; end: Date } {
  const [y, m] = period.split('-').map(Number) as [number, number];
  const at = (yy: number, mm: number): Date => {
    const guess = Date.UTC(yy, mm - 1, 1, 0, 0, 0);
    for (const offsetH of [2, 3]) { // Egypt is UTC+2, or UTC+3 in summer time
      const cand = new Date(guess - offsetH * 3_600_000);
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(cand);
      const get = (t: string) => Number(parts.find((x) => x.type === t)!.value);
      if (get('year') === yy && get('month') === mm && get('day') === 1 && (get('hour') % 24) === 0) return cand;
    }
    return new Date(guess - 2 * 3_600_000);
  };
  return { start: at(y, m), end: m === 12 ? at(y + 1, 1) : at(y, m + 1) };
}

/**
 * Authoritative revenue feed for the unit economics contribution view (Workstream C). Reads, never posts.
 * Current month: live signed product billing reads (SaaS, CALCULATED contracted) + commission accruals. Closed months: the captured revenue snapshot
 * history (written by `capture`) + commission accruals; a month with no capture has an UNAVAILABLE SaaS part, never a zero.
 */
@Injectable()
export class ControlCenterRevenueFeedService {
  constructor(private readonly prisma: PrismaService, private readonly partners: ProductPartnerReadClient) {}

  private async liveRows(): Promise<{ rows: BillingSubscriptionProjection[]; coverage: VerticalCoverage[]; asOf: string | null; freshness: string }> {
    const rows: BillingSubscriptionProjection[] = [];
    const cov = new Map<BillingVertical, VerticalCoverage>();
    let asOf: string | null = null; let freshness = 'request_time';
    for (const market of REVENUE_FEED_MARKETS) {
      const results = (await this.partners.billingAll(market)).map(toPartnerBillingResult);
      const asm = assembleAuthoritativeBilling({ market, results });
      rows.push(...asm.rows);
      for (const v of asm.verticals) {
        const prev = cov.get(v.vertical);
        const cur: VerticalCoverage = { vertical: v.vertical, state: v.state === 'ok' ? 'ok' : v.state === 'no_billing_sor' ? 'no_billing_sor' : 'unavailable', reasonCode: v.reasonCode };
        if (!prev || (prev.state === 'ok' && cur.state !== 'ok')) cov.set(v.vertical, cur);
        if (v.fetchedAt && (!asOf || v.fetchedAt < asOf)) asOf = v.fetchedAt; // the oldest answer bounds the freshness of the whole
        if (v.freshness !== 'request_time') freshness = v.freshness;
      }
    }
    for (const v of VERTICALS) if (!cov.has(v)) cov.set(v, { vertical: v, state: 'unavailable', reasonCode: 'NOT_READ' });
    return { rows, coverage: [...cov.values()], asOf, freshness };
  }

  private async commission(period: string): Promise<RevenueFeedResult['lines'] | null> {
    try {
      const { start, end } = cairoMonthRange(period);
      const rows = await this.prisma.marketplaceCommissionAccrual.findMany({ where: { createdAt: { gte: start, lt: end } }, select: { currency: true, commissionMinor: true, eventKey: true, eventType: true } });
      return commissionLines(period, rows.map((r) => ({ currency: r.currency, commissionMinor: r.commissionMinor, eventKey: `${r.eventKey}|${r.eventType}` })));
    } catch { return null; }
  }

  async feed(period: string, now = new Date()): Promise<RevenueFeedResult> {
    const current = cairoPeriod(now);
    if (period > current) throw badRequest('PERIOD_IN_FUTURE', 'Revenue for a future month does not exist', { field: 'period' });
    const commission = await this.commission(period);
    if (period === current) {
      const live = await this.liveRows();
      const anyOk = live.coverage.some((c) => c.state === 'ok');
      return assembleRevenueFeed({
        period, source: 'LIVE_PARTNER_BILLING_READS', saas: anyOk ? saasLinesFromRows(period, live.rows) : null, coverage: live.coverage, commission,
        asOf: live.asOf, freshness: live.freshness, noSnapshotReason: 'PARTNER_BILLING_READ_UNAVAILABLE',
      });
    }
    const snaps = await this.prisma.controlCenterRevenueSnapshot.findMany({ where: { period } });
    if (!snaps.length) {
      return assembleRevenueFeed({
        period, source: 'REVENUE_SNAPSHOT_HISTORY', saas: null, coverage: [], commission, asOf: null, freshness: 'unavailable', noSnapshotReason: 'NO_SNAPSHOT_FOR_PERIOD',
      });
    }
    const coverage: VerticalCoverage[] = VERTICALS.map((v) => {
      const s = snaps.find((x) => x.subscriptionKey === `${COVERAGE_PREFIX}${v}`);
      return !s ? { vertical: v, state: 'unavailable' as const, reasonCode: 'NOT_CAPTURED' } : s.status === 'COVERAGE_OK' ? { vertical: v, state: 'ok' as const, reasonCode: null } : { vertical: v, state: 'unavailable' as const, reasonCode: s.status.replace(/^COVERAGE_/, '') };
    });
    const rows: SnapshotRow[] = snaps.filter((s) => !s.subscriptionKey.startsWith(COVERAGE_PREFIX)).map((s) => ({
      subscriptionKey: s.subscriptionKey, canonicalOrgId: s.canonicalOrgId, vertical: s.vertical, status: s.status, currency: s.currency,
      contractedMonthlyMinor: s.contractedMonthlyMinor, basis: s.basis as SnapshotRow['basis'],
    }));
    const asOf = snaps.reduce((m, s) => (s.sourceAsOf < m ? s.sourceAsOf : m), snaps[0]!.sourceAsOf).toISOString();
    return assembleRevenueFeed({ period, source: 'REVENUE_SNAPSHOT_HISTORY', saas: saasLinesFromSnapshots(period, rows), coverage, commission, asOf, freshness: 'eventual' });
  }

  /**
   * Capture the current month's per-subscription revenue facts into history (idempotent per period + subscription; the last capture of a month wins).
   * Finance write role, flag-gated, audited. Verticals whose read failed get a coverage marker instead of rows, so a later read cannot mistake them for zero.
   */
  async capture(actor: { sub: string; roles: readonly string[] }, now = new Date()) {
    if (!unitEconomicsEnabled()) throw new ApiError(404, 'NOT_FOUND', 'Not found');
    if (!costLineAccess(actor.roles, 'submit')) throw forbidden('FORBIDDEN_FINANCE_SCOPE', 'Insufficient financial permission scope');
    const period = cairoPeriod(now);
    const live = await this.liveRows();
    const { rows } = dedupeSubscriptionRows(live.rows);
    let written = 0;
    const okVerticals = new Set(live.coverage.filter((c) => c.state === 'ok').map((c) => c.vertical));
    for (const r of rows) {
      if (!okVerticals.has(r.vertical)) continue;
      const amount = r.contractedRecurringMinor != null && r.currency ? BigInt(r.contractedRecurringMinor) : null;
      const basis = amount == null ? 'UNAVAILABLE' : r.revenueKind === 'contracted_authoritative' && r.authority === 'authoritative' ? 'CALCULATED' : 'ESTIMATED';
      const data = { canonicalOrgId: r.canonicalOrgId, vertical: r.vertical, market: r.country, status: r.subscriptionStatus, currency: r.currency, contractedMonthlyMinor: basis === 'UNAVAILABLE' ? null : amount, basis, sourceAsOf: new Date(r.asOf), capturedAt: now };
      const key = subscriptionKey(r);
      await this.prisma.controlCenterRevenueSnapshot.upsert({ where: { period_subscriptionKey: { period, subscriptionKey: key } }, update: data, create: { period, subscriptionKey: key, ...data } });
      written++;
    }
    for (const c of live.coverage) {
      const key = `${COVERAGE_PREFIX}${c.vertical}`;
      const data = { vertical: c.vertical, status: c.state === 'ok' ? 'COVERAGE_OK' : `COVERAGE_${c.reasonCode ?? c.state.toUpperCase()}`.slice(0, 120), basis: 'UNAVAILABLE', currency: null, contractedMonthlyMinor: null, sourceAsOf: now, capturedAt: now };
      await this.prisma.controlCenterRevenueSnapshot.upsert({ where: { period_subscriptionKey: { period, subscriptionKey: key } }, update: data, create: { period, subscriptionKey: key, ...data } });
    }
    await this.prisma.auditLog.create({ data: { actor: actor.sub, action: 'internal.revenue_snapshot_captured', resource: 'control-center', metadata: { period, rows: written, coverage: live.coverage.map((c) => `${c.vertical}:${c.state}`) } as object } });
    return { period, rowsWritten: written, coverage: live.coverage };
  }
}
