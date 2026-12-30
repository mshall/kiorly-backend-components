import { Inject, Injectable, Optional } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { OUTBOX_DEAD_STATUSES } from '../outbox/outbox-public';
import { OwnerDashboardReads } from './owner-dashboard-reads';
import { ZoneReads } from '../prisma/zone-reads';
import { PRODUCT_PLANS_READ, type ProductKind, type ProductPlansReadPort } from '../common/ports/product-plans.port';
import {
  assertNoMoneyDoubleCount, bookingRates, commissionNetFromFacts, metricForbidden, metricOk, metricUnavailable,
  periodWindow, slicesFor, type ExecFilters, type ExecMetric,
} from './executive-dashboard';
import {
  EXEC_BILLING_PROJECTION_ENV, execBillingProjectionEnabled, executiveDrilldownHooks, executiveMetricsToCsv,
  projectContractedMrrFromProductSlices, unavailableSubscriptionMovementKpis, type ProductPlansSlice,
} from './executive-billing-projection';
import {
  EXEC_INTELLIGENCE_ENV, EXEC_TREND_KEYS, builtVsUnavailableSummary, comparisonPeriods, execIntelligenceEnabled,
  executiveMetricDefinitions, previousEqualWindow, trendOf, unavailableFin02Kpis, type ExecTrendPoint,
} from './executive-intelligence';
import { canAccessWorkspace } from '../auth/auth-public';
import { toPartnerBillingResult } from './billing-read.service';
import { assembleAuthoritativeBilling, type AuthoritativeBillingAssembly } from './partner-read-contracts';
import { pushAuthoritativeBillingMetrics } from './executive-authoritative-billing';
import { ProductPartnerReadClient } from './product-billing-projection.client';
import { isControlCenterBreakGlass } from './control-center-migration';

const GBV_STATUSES = ['CONFIRMED', 'CHECKED_IN', 'COMPLETED'] as const;
const REVENUE_STATUSES = ['CONFIRMED', 'BILLED'] as const;
const PHARMACY_FULFILLED = ['DISPENSED', 'PARTIALLY_FULFILLED'] as const;
const SUPPORT_OPEN = ['OPEN', 'IN_PROGRESS'] as const;
const SUPPORT_SLA_MS = 48 * 86_400_000;

type Measured = { metrics: ExecMetric[] };

/**
 * Control Center executive dashboard. Reads existing tables + product plan overviews only;
 * returns counts/sums/rates — never names, phones, national ids or clinical text.
 * Each source is isolated: failure → `unavailable`, never a fabricated zero for that source.
 */
@Injectable()
export class ExecutiveDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(PRODUCT_PLANS_READ) private readonly products: ProductPlansReadPort,
    private readonly partners: ProductPartnerReadClient,
    private readonly zoneReads: ZoneReads,
    @Optional() dashboardReads?: OwnerDashboardReads
  ) {
    this.dashboardReads = dashboardReads ?? new OwnerDashboardReads({ prisma: this.prisma });
  }

  private readonly dashboardReads: OwnerDashboardReads;

  async overview(u: AuthUser, f: ExecFilters, now = new Date()) {
    const window = periodWindow(f.period, now);
    const metrics: ExecMetric[] = [];
    const slices = slicesFor(f.product);
    const projectionOn = execBillingProjectionEnabled();
    const intelligenceOn = execIntelligenceEnabled();
    const prevWindow = previousEqualWindow(window.from, window.to);

    for (const slice of slices) {
      const allowed = canAccessWorkspace(u.roles, slice) || isControlCenterBreakGlass(u.roles) || canAccessWorkspace(u.roles, 'global');
      if (!allowed) {
        metrics.push(metricForbidden(`${slice}.blocked`, slice));
        continue;
      }
      if (slice === 'marketplace') {
        metrics.push(...(await this.marketplace(f, window.from, window.to, intelligenceOn)).metrics);
      } else {
        metrics.push(...(await this.business(f, window.from, window.to, now, projectionOn, intelligenceOn)).metrics);
      }
    }

    metrics.push(...(await this.sharedOps(f, intelligenceOn)).metrics);
    this.appendFin02Unavailable(metrics, slices);

    const guard = assertNoMoneyDoubleCount(metrics);
    const drilldowns = executiveDrilldownHooks().filter((h) => {
      if (h.product === 'shared') return true;
      return slices.includes(h.product);
    });

    let trends: ExecTrendPoint[] = [];
    if (intelligenceOn) {
      trends = await this.computeTrends(u, f, metrics, prevWindow.from, prevWindow.to, now, projectionOn);
    }

    const definitions = executiveMetricDefinitions().filter((d) => {
      if (d.product === 'shared') return true;
      if (f.product === 'all') return true;
      return d.product === f.product;
    });

    await this.prisma.auditLog.create({
      data: {
        actor: u.sub,
        action: 'internal.executive_dashboard_viewed',
        resource: 'control-center',
        metadata: {
          roles: u.roles,
          filters: f,
          window: { from: window.from.toISOString(), to: window.to.toISOString(), timeZone: window.timeZone },
          metricKeys: metrics.map((m) => m.key),
          moneyGuardOk: guard.ok,
          billingProjectionEnabled: projectionOn,
          intelligenceEnabled: intelligenceOn,
          trendCount: trends.length,
        } as object,
      },
    });

    return {
      generatedAt: now.toISOString(),
      filters: f,
      window: { from: window.from.toISOString(), to: window.to.toISOString(), timeZone: window.timeZone },
      currencyDefault: 'EGP',
      doubleCountGuard: { moneyCrossProductForbidden: true, ok: guard.ok, offenders: guard.offenders },
      billingProjection: {
        enabled: projectionOn,
        killSwitch: `${EXEC_BILLING_PROJECTION_ENV}=false`,
        enableWith: `${EXEC_BILLING_PROJECTION_ENV}=true`,
        defaultSafe: true,
      },
      intelligence: {
        enabled: intelligenceOn,
        killSwitch: `${EXEC_INTELLIGENCE_ENV}=false`,
        enableWith: `${EXEC_INTELLIGENCE_ENV}=true`,
        defaultSafe: true,
        summary: builtVsUnavailableSummary(definitions),
      },
      definitions,
      comparisons: intelligenceOn
        ? comparisonPeriods(f.period, { from: window.from, to: window.to }, prevWindow)
        : null,
      trends,
      drilldowns,
      metrics,
      byProduct: {
        marketplace: metrics.filter((m) => m.product === 'marketplace'),
        business: metrics.filter((m) => m.product === 'business'),
        shared: metrics.filter((m) => m.product === 'shared'),
      },
    };
  }

  async exportCsv(u: AuthUser, f: ExecFilters, now = new Date()) {
    const body = await this.overview(u, f, now);
    await this.prisma.auditLog.create({
      data: {
        actor: u.sub,
        action: 'internal.executive_dashboard_exported',
        resource: 'control-center',
        metadata: { filters: f, rows: body.metrics.length } as object,
      },
    });
    return {
      name: `executive-${f.product}-${f.market}-${f.period}.csv`,
      body: executiveMetricsToCsv(body.metrics.map((m) => ({
        key: m.key,
        product: m.product,
        state: m.state,
        provenance: m.provenance,
        value: m.value,
        unit: m.unit,
        currency: m.currency,
        note: m.note,
        limitation: m.limitation,
        revenueKind: m.revenueKind,
      }))),
    };
  }

  private async marketplace(f: ExecFilters, from: Date, to: Date, intelligenceOn: boolean): Promise<Measured> {
    const metrics: ExecMetric[] = [];
    const market = f.market;

    try {
      const patients = await this.prisma.patientProfile.count({ where: { deletedAt: null, market } });
      metrics.push(metricOk('patients', 'marketplace', patients, {
        note: 'PatientProfile rows (Passport), not Clinic charts',
        limitation: 'Excludes soft-deleted profiles; no PHI fields returned',
      }));
    } catch {
      metrics.push(metricUnavailable('patients', 'marketplace', 'PatientProfile source unavailable'));
    }

    let providerIds: string[] | null = null;
    let providers: Array<{ id: string; status: string; verificationRegister: string | null }> | null = null;
    try {
      providers = await this.zoneReads.of('Provider').findMany({
        where: { market },
        select: { id: true, status: true, verificationRegister: true },
      });
      providerIds = providers.map((p) => p.id);
      const live = providers.filter((p) => p.status === 'LIVE').length;
      metrics.push(metricOk('providers', 'marketplace', live, {
        note: 'LIVE Provider listings',
        limitation: 'Mirrored catalogue; status LIVE only',
      }));
      if (intelligenceOn) {
        const verified = providers.filter((p) => p.status === 'LIVE' && p.verificationRegister).length;
        metrics.push(metricOk('providers.verified', 'marketplace', verified, {
          note: 'LIVE providers with verificationRegister set',
          limitation: 'Register presence ≠ KYC decision',
        }));
      }
    } catch {
      metrics.push(metricUnavailable('providers', 'marketplace', 'Provider source unavailable'));
      if (intelligenceOn) {
        metrics.push(metricUnavailable('providers.verified', 'marketplace', 'Provider source unavailable'));
      }
    }

    const bookingMarket = providerIds ? { providerId: { in: providerIds } } : null;

    if (!bookingMarket) {
      metrics.push(metricUnavailable('bookings.total', 'marketplace', 'Provider market index unavailable'));
      metrics.push(metricUnavailable('bookings.completedRatePct', 'marketplace', 'Provider market index unavailable', { unit: 'percent' }));
      metrics.push(metricUnavailable('bookings.cancelRatePct', 'marketplace', 'Provider market index unavailable', { unit: 'percent' }));
      metrics.push(metricUnavailable('bookings.noShowRatePct', 'marketplace', 'Provider market index unavailable', { unit: 'percent' }));
      metrics.push(metricUnavailable('marketplace.gmvMinor', 'marketplace', 'Provider market index unavailable', {
        unit: 'minor', currency: 'EGP', isRevenue: false,
      }));
    } else {
      try {
        const rows = providerIds!.length === 0 ? [] : await this.zoneReads.of('BookingIntent').groupBy({
          by: ['status'],
          where: { createdAt: { gte: from, lt: to }, ...bookingMarket },
          _count: { _all: true },
        });
        const by = Object.fromEntries(rows.map((r) => [r.status, r._count._all]));
        const total = rows.reduce((a, r) => a + r._count._all, 0);
        const completed = by.COMPLETED ?? 0;
        const cancelled = by.CANCELLED ?? 0;
        const noShow = by.NO_SHOW ?? 0;
        const rates = bookingRates({ total, completed, cancelled, noShow });
        metrics.push(metricOk('bookings.total', 'marketplace', rates.total, { note: 'BookingIntent created in period for providers in market' }));
        metrics.push(metricOk('bookings.completed', 'marketplace', rates.completed));
        metrics.push(metricOk('bookings.cancelled', 'marketplace', rates.cancelled));
        metrics.push(metricOk('bookings.noShow', 'marketplace', rates.noShow));
        metrics.push(rates.completedRatePct == null
          ? metricUnavailable('bookings.completedRatePct', 'marketplace', 'No bookings in period', { unit: 'percent' })
          : metricOk('bookings.completedRatePct', 'marketplace', rates.completedRatePct, { unit: 'percent' }));
        metrics.push(rates.cancelRatePct == null
          ? metricUnavailable('bookings.cancelRatePct', 'marketplace', 'No bookings in period', { unit: 'percent' })
          : metricOk('bookings.cancelRatePct', 'marketplace', rates.cancelRatePct, { unit: 'percent' }));
        metrics.push(rates.noShowRatePct == null
          ? metricUnavailable('bookings.noShowRatePct', 'marketplace', 'No bookings in period', { unit: 'percent' })
          : metricOk('bookings.noShowRatePct', 'marketplace', rates.noShowRatePct, { unit: 'percent' }));
      } catch {
        metrics.push(metricUnavailable('bookings.total', 'marketplace', 'BookingIntent source unavailable'));
        metrics.push(metricUnavailable('bookings.completedRatePct', 'marketplace', 'BookingIntent source unavailable', { unit: 'percent' }));
        metrics.push(metricUnavailable('bookings.cancelRatePct', 'marketplace', 'BookingIntent source unavailable', { unit: 'percent' }));
        metrics.push(metricUnavailable('bookings.noShowRatePct', 'marketplace', 'BookingIntent source unavailable', { unit: 'percent' }));
      }

      try {
        const gbv = providerIds!.length === 0
          ? { _sum: { feeMinor: 0 } }
          : await this.zoneReads.of('BookingIntent').aggregate({
            where: {
              createdAt: { gte: from, lt: to },
              status: { in: [...GBV_STATUSES] },
              feeMinor: { not: null },
              ...bookingMarket,
            },
            _sum: { feeMinor: true },
          });
        metrics.push(metricOk('marketplace.gmvMinor', 'marketplace', gbv._sum.feeMinor ?? 0, {
          unit: 'minor', currency: 'EGP', isRevenue: false,
          note: 'Gross booking value = sum(feeMinor) for CONFIRMED|CHECKED_IN|COMPLETED created in period',
          limitation: 'Not Kiorly revenue; excludes null feeMinor; deposits and Pay captures are separate',
        }));
      } catch {
        metrics.push(metricUnavailable('marketplace.gmvMinor', 'marketplace', 'GBV source unavailable', {
          unit: 'minor', currency: 'EGP', isRevenue: false,
        }));
      }
    }

    try {
      const facts = await this.zoneReads.of('GrowthRevenueFact').findMany({
        where: { market, occurredAt: { gte: from, lt: to } },
        select: { kind: true, status: true, amountMinor: true },
      });
      const net = commissionNetFromFacts(facts.map((r) => ({
        kind: r.kind === 'REVERSAL' ? 'REVERSAL' : 'CHARGE',
        status: r.status,
        amountMinor: r.amountMinor,
      })));
      metrics.push(metricOk('marketplace.grossCommissionMinor', 'marketplace', net.chargedMinor, {
        unit: 'minor', currency: 'EGP', revenueKind: 'recognized',
        note: 'GrowthRevenueFact CONFIRMED|BILLED charges before reversals',
        limitation: 'Gross commission — not GBV; PENDING excluded',
      }));
      metrics.push(metricOk('marketplace.commissionNetMinor', 'marketplace', net.revenueMinor, {
        unit: 'minor', currency: 'EGP', revenueKind: 'recognized',
        note: 'GrowthRevenueFact CONFIRMED|BILLED charges minus reversals',
        limitation: 'Pending/disputed/waived charges excluded; not SaaS subscription revenue',
      }));
      metrics.push(metricOk('marketplace.commissionPendingMinor', 'marketplace', net.pendingMinor, {
        unit: 'minor', currency: 'EGP',
        note: 'PENDING charges not yet revenue',
      }));
    } catch {
      metrics.push(metricUnavailable('marketplace.grossCommissionMinor', 'marketplace', 'GrowthRevenueFact source unavailable', {
        unit: 'minor', currency: 'EGP', revenueKind: 'unavailable',
      }));
      metrics.push(metricUnavailable('marketplace.commissionNetMinor', 'marketplace', 'GrowthRevenueFact source unavailable', {
        unit: 'minor', currency: 'EGP',
      }));
    }

    try {
      const fees = await this.prisma.ledgerEntry.aggregate({
        where: { account: 'MARKETPLACE_FEES', createdAt: { gte: from, lt: to } },
        _sum: { creditMinor: true, debitMinor: true },
      });
      const net = (fees._sum.creditMinor ?? 0) - (fees._sum.debitMinor ?? 0);
      metrics.push(metricOk('marketplace.ledgerFeesNetMinor', 'marketplace', net, {
        unit: 'minor', currency: 'EGP',
        note: 'Pay ledger MARKETPLACE_FEES credits − debits in period',
        limitation: 'Vertical-order take only; not clinic visit commission; not Gate D live Pay',
      }));
    } catch {
      metrics.push(metricUnavailable('marketplace.ledgerFeesNetMinor', 'marketplace', 'LedgerEntry source unavailable', {
        unit: 'minor', currency: 'EGP',
      }));
    }

    // Refunds settled in window (Pay Refund SoR).
    try {
      const refunds = await this.prisma.refund.aggregate({
        where: { status: 'SETTLED', settledAt: { gte: from, lt: to } },
        _sum: { amountMinor: true },
        _count: { _all: true },
      });
      metrics.push(metricOk('marketplace.refundsSettledMinor', 'marketplace', refunds._sum.amountMinor ?? 0, {
        unit: 'minor', currency: 'EGP', isRevenue: false,
        note: 'Refund SETTLED with settledAt in period',
        limitation: 'Patient / deposit refunds on Pay ledger; not SaaS credit notes; Gate D live PSP separate',
      }));
      metrics.push(metricOk('marketplace.refundsSettledCount', 'marketplace', refunds._count._all, {
        note: 'Count of SETTLED refunds in period',
      }));
    } catch {
      metrics.push(metricUnavailable('marketplace.refundsSettledMinor', 'marketplace', 'Refund source unavailable', {
        unit: 'minor', currency: 'EGP', isRevenue: false,
      }));
    }

    // Open settlement / partner liabilities (snapshot).
    try {
      const payable = await this.prisma.ledgerEntry.aggregate({
        where: { account: { startsWith: 'PAYABLE:' } },
        _sum: { creditMinor: true, debitMinor: true },
      });
      const open = (payable._sum.creditMinor ?? 0) - (payable._sum.debitMinor ?? 0);
      metrics.push(metricOk('marketplace.settlementLiabilityPayableMinor', 'marketplace', Math.max(0, open), {
        unit: 'minor', currency: 'EGP', isRevenue: false,
        note: 'Open ledger net on PAYABLE:* accounts (credits − debits)',
        limitation: 'Snapshot liability owed to clinics/partners; not period GMV; vertical payout cadence is NEEDS_HUMAN',
      }));
    } catch {
      metrics.push(metricUnavailable('marketplace.settlementLiabilityPayableMinor', 'marketplace', 'PAYABLE ledger source unavailable', {
        unit: 'minor', currency: 'EGP', isRevenue: false,
      }));
    }

    try {
      const unmatched = await this.prisma.pspSettlementLine.aggregate({
        where: { matched: false },
        _sum: { amountMinor: true },
        _count: { _all: true },
      });
      metrics.push(metricOk('marketplace.settlementUnmatchedMinor', 'marketplace', unmatched._sum.amountMinor ?? 0, {
        unit: 'minor', currency: 'EGP', isRevenue: false,
        note: 'PspSettlementLine rows with matched=false',
        limitation: 'Imported vendor settlement lines awaiting reconciliation; not a cash balance',
      }));
      metrics.push(metricOk('marketplace.settlementUnmatchedCount', 'marketplace', unmatched._count._all, {
        note: 'Unmatched settlement line count',
      }));
    } catch {
      metrics.push(metricUnavailable('marketplace.settlementUnmatchedMinor', 'marketplace', 'PspSettlementLine source unavailable', {
        unit: 'minor', currency: 'EGP', isRevenue: false,
      }));
    }

    if (intelligenceOn) {
      await this.appendMarketplaceIntelligence(metrics, market, from, to, providerIds);
    }

    return { metrics };
  }

  private async appendMarketplaceIntelligence(
    metrics: ExecMetric[],
    market: string,
    from: Date,
    to: Date,
    providerIds: string[] | null,
  ) {
    if (providerIds) {
      try {
        const rows = providerIds.length === 0
          ? []
          : await this.zoneReads.of('BookingIntent').findMany({
            where: { createdAt: { gte: from, lt: to }, providerId: { in: providerIds } },
            select: { sub: true },
            distinct: ['sub'],
          });
        const active = rows.length;
        metrics.push(metricOk('patients.active', 'marketplace', active, {
          note: 'Distinct BookingIntent.sub in period for market providers',
          limitation: 'Booking activity only — not pharmacy/lab/imaging identity merge',
        }));

        const prev = previousEqualWindow(from, to);
        const prevSubs = providerIds.length === 0
          ? new Set<string>()
          : new Set((await this.zoneReads.of('BookingIntent').findMany({
            where: { createdAt: { gte: prev.from, lt: prev.to }, providerId: { in: providerIds } },
            select: { sub: true },
            distinct: ['sub'],
          })).map((r) => r.sub));
        const returning = rows.filter((r) => prevSubs.has(r.sub)).length;
        metrics.push(metricOk('patients.returning', 'marketplace', returning, {
          note: 'Subs with bookings in both current and prior equal window',
          limitation: 'Booking proxy — not SaaS retention',
        }));
        const rate = active > 0 ? Math.round((returning / active) * 10000) / 100 : null;
        metrics.push(rate == null
          ? metricUnavailable('patients.returningRatePct', 'marketplace', 'No active bookers in period', { unit: 'percent' })
          : metricOk('patients.returningRatePct', 'marketplace', rate, { unit: 'percent' }));
      } catch {
        metrics.push(metricUnavailable('patients.active', 'marketplace', 'BookingIntent source unavailable'));
        metrics.push(metricUnavailable('patients.returning', 'marketplace', 'BookingIntent source unavailable'));
        metrics.push(metricUnavailable('patients.returningRatePct', 'marketplace', 'BookingIntent source unavailable', { unit: 'percent' }));
      }
    } else {
      metrics.push(metricUnavailable('patients.active', 'marketplace', 'Provider market index unavailable'));
      metrics.push(metricUnavailable('patients.returning', 'marketplace', 'Provider market index unavailable'));
      metrics.push(metricUnavailable('patients.returningRatePct', 'marketplace', 'Provider market index unavailable', { unit: 'percent' }));
    }

    try {
      const opened = await this.prisma.paymentDispute.aggregate({
        where: { openedAt: { gte: from, lt: to } },
        _sum: { amountMinor: true },
        _count: { _all: true },
      });
      metrics.push(metricOk('marketplace.chargebacksOpenedMinor', 'marketplace', opened._sum.amountMinor ?? 0, {
        unit: 'minor', currency: 'EGP', isRevenue: false,
        note: 'PaymentDispute openedAt in period (platform-wide)',
        limitation: 'Not market-sliced; opened amount ≠ lost amount; Gate D separate',
      }));
      metrics.push(metricOk('marketplace.chargebacksOpenedCount', 'marketplace', opened._count._all, {
        note: 'Opened dispute count',
      }));
    } catch {
      metrics.push(metricUnavailable('marketplace.chargebacksOpenedMinor', 'marketplace', 'PaymentDispute source unavailable', {
        unit: 'minor', currency: 'EGP', isRevenue: false,
      }));
    }

    try {
      const lost = await this.prisma.paymentDispute.aggregate({
        where: { state: 'LOST', resolvedAt: { gte: from, lt: to } },
        _sum: { amountMinor: true },
        _count: { _all: true },
      });
      metrics.push(metricOk('marketplace.chargebacksLostMinor', 'marketplace', lost._sum.amountMinor ?? 0, {
        unit: 'minor', currency: 'EGP', isRevenue: false,
        note: 'PaymentDispute LOST with resolvedAt in period',
        limitation: 'Not market-sliced; Gate D separate',
      }));
      metrics.push(metricOk('marketplace.chargebacksLostCount', 'marketplace', lost._count._all));
    } catch {
      metrics.push(metricUnavailable('marketplace.chargebacksLostMinor', 'marketplace', 'PaymentDispute source unavailable', {
        unit: 'minor', currency: 'EGP', isRevenue: false,
      }));
    }

    try {
      const regs = await this.zoneReads.of('PartnerConnection').findMany({
        where: { market, kind: 'PHARMACY', status: 'LIVE', registrationId: { not: null } },
        select: { registrationId: true },
      });
      const regIds = regs.map((r) => r.registrationId!).filter(Boolean);
      if (!regIds.length) {
        metrics.push(metricOk('orders.pharmacy.total', 'marketplace', 0, {
          note: 'No LIVE pharmacy partners with registrationId in market',
        }));
        metrics.push(metricUnavailable('orders.pharmacy.fulfillmentRatePct', 'marketplace', 'No pharmacy orders in period', { unit: 'percent' }));
      } else {
        const byStatus = await this.zoneReads.of('PharmacyOrder').groupBy({
          by: ['status'],
          where: { createdAt: { gte: from, lt: to }, registrationId: { in: regIds } },
          _count: { _all: true },
        });
        const total = byStatus.reduce((a, r) => a + r._count._all, 0);
        const fulfilled = byStatus
          .filter((r) => (PHARMACY_FULFILLED as readonly string[]).includes(r.status))
          .reduce((a, r) => a + r._count._all, 0);
        metrics.push(metricOk('orders.pharmacy.total', 'marketplace', total, {
          note: 'PharmacyOrder created in period for LIVE pharmacy registrations in market',
        }));
        const rate = total > 0 ? Math.round((fulfilled / total) * 10000) / 100 : null;
        metrics.push(rate == null
          ? metricUnavailable('orders.pharmacy.fulfillmentRatePct', 'marketplace', 'No pharmacy orders in period', { unit: 'percent' })
          : metricOk('orders.pharmacy.fulfillmentRatePct', 'marketplace', rate, {
            unit: 'percent',
            note: 'DISPENSED + PARTIALLY_FULFILLED ÷ total',
          }));
      }
    } catch {
      metrics.push(metricUnavailable('orders.pharmacy.total', 'marketplace', 'PharmacyOrder source unavailable'));
      metrics.push(metricUnavailable('orders.pharmacy.fulfillmentRatePct', 'marketplace', 'PharmacyOrder source unavailable', { unit: 'percent' }));
    }
  }

  private async business(f: ExecFilters, from: Date, to: Date, now: Date, projectionOn: boolean, intelligenceOn: boolean): Promise<Measured> {
    const metrics: ExecMetric[] = [];
    const market = f.market;

    try {
      const orgsLive = await this.zoneReads.of('PartnerConnection').count({ where: { status: 'LIVE', market } });
      metrics.push(metricOk('orgs.partnerLive', 'business', orgsLive, {
        note: 'PartnerConnection LIVE in market',
        limitation: 'Product tenants connected via onboarding; not MasterOrganization identity count',
      }));
      const orgsOpen = await this.zoneReads.of('PartnerConnection').count({
        where: { market, status: { notIn: ['LIVE', 'REJECTED'] } },
      });
      metrics.push(metricOk('orgs.partnerInOnboarding', 'business', orgsOpen, {
        note: 'PartnerConnection not LIVE/REJECTED',
      }));
    } catch {
      metrics.push(metricUnavailable('orgs.partnerLive', 'business', 'PartnerConnection source unavailable'));
    }

    try {
      const identityOrgs = await this.zoneReads.of('MasterOrganization').count({
        where: { market, status: { notIn: ['MERGED', 'CLOSED'] }, mergedIntoId: null },
      });
      metrics.push(metricOk('orgs.identityActive', 'business', identityOrgs, {
        note: 'MasterOrganization not MERGED/CLOSED',
        limitation: 'Identity registry; may include orgs without a LIVE PartnerConnection — do not sum with partnerLive into one revenue org count',
      }));
    } catch {
      metrics.push(metricUnavailable('orgs.identityActive', 'business', 'MasterOrganization source unavailable'));
    }

    try {
      const wentLive = await this.zoneReads.of('PartnerConnection').count({
        where: { market, status: 'LIVE', liveAt: { gte: from, lt: to } },
      });
      metrics.push(metricOk('orgs.wentLiveInPeriod', 'business', wentLive, {
        note: 'PartnerConnection that reached LIVE in period',
      }));
    } catch {
      metrics.push(metricUnavailable('orgs.wentLiveInPeriod', 'business', 'PartnerConnection source unavailable'));
    }

    // Vertical org-count slices (PartnerConnection LIVE by kind) — measured connectivity, not billing status.
    try {
      const byKind = await this.zoneReads.of('PartnerConnection').groupBy({
        by: ['kind'],
        where: { market, status: 'LIVE' },
        _count: { _all: true },
      });
      for (const row of byKind) {
        const kind = (row.kind || 'UNKNOWN').toLowerCase();
        metrics.push(metricOk(`orgs.partnerLive.${kind}`, 'business', row._count._all, {
          note: `PartnerConnection LIVE kind=${row.kind}`,
          limitation: 'Connectivity slice; not paid subscription count',
        }));
      }
    } catch {
      metrics.push(metricUnavailable('orgs.partnerLive.byKind', 'business', 'PartnerConnection kind slice unavailable'));
    }

    await this.appendSubscriptionMetrics(metrics, market, from, to, now, projectionOn);

    try {
      const claims = await this.prisma.commissionClaim.aggregate({
        where: {
          market,
          chargeStatus: { in: [...REVENUE_STATUSES] },
          confirmedAt: { gte: from, lt: to },
        },
        _sum: { amountMinor: true },
        _count: { _all: true },
      });
      metrics.push(metricOk('business.commissionClaimsMinor', 'business', claims._sum.amountMinor ?? 0, {
        unit: 'minor', currency: 'EGP',
        note: 'CommissionClaim CONFIRMED|BILLED with confirmedAt in period',
        limitation: 'Clinic visit commission claims; do not add to marketplace.gmvMinor or subscription MRR',
      }));
    } catch {
      metrics.push(metricUnavailable('business.commissionClaimsMinor', 'business', 'CommissionClaim source unavailable', {
        unit: 'minor', currency: 'EGP',
      }));
    }

    if (intelligenceOn) {
      await this.appendBusinessIntelligence(metrics, market, from, to);
    }

    return { metrics };
  }

  private async appendBusinessIntelligence(metrics: ExecMetric[], market: string, from: Date, to: Date) {
    try {
      const cohort = await this.zoneReads.of('PartnerConnection').findMany({
        where: { market, createdAt: { gte: from, lt: to } },
        select: { status: true },
      });
      const total = cohort.length;
      const live = cohort.filter((c) => c.status === 'LIVE').length;
      const rate = total > 0 ? Math.round((live / total) * 10000) / 100 : null;
      metrics.push(rate == null
        ? metricUnavailable('onboarding.conversionPct', 'business', 'No partner connections created in period', { unit: 'percent' })
        : metricOk('onboarding.conversionPct', 'business', rate, {
          unit: 'percent',
          note: 'Share of period-created PartnerConnection now LIVE',
          limitation: 'Point-in-time cohort status — not Kaplan–Meier time-to-live',
        }));
    } catch {
      metrics.push(metricUnavailable('onboarding.conversionPct', 'business', 'PartnerConnection source unavailable', { unit: 'percent' }));
    }

    try {
      const approved = await this.zoneReads.of('PartnerConnection').count({
        where: { market, approvedAt: { gte: from, lt: to } },
      });
      const rejected = await this.zoneReads.of('PartnerConnection').count({
        where: { market, status: 'REJECTED', updatedAt: { gte: from, lt: to } },
      });
      const den = approved + rejected;
      const rate = den > 0 ? Math.round((approved / den) * 10000) / 100 : null;
      metrics.push(rate == null
        ? metricUnavailable('onboarding.acceptancePct', 'business', 'No approve/reject decisions in period', { unit: 'percent' })
        : metricOk('onboarding.acceptancePct', 'business', rate, {
          unit: 'percent',
          note: 'approved / (approved + rejected) in period',
          limitation: 'Rejected uses updatedAt as decision proxy (no rejectedAt column)',
        }));
    } catch {
      metrics.push(metricUnavailable('onboarding.acceptancePct', 'business', 'PartnerConnection source unavailable', { unit: 'percent' }));
    }
  }

  private async appendSubscriptionMetrics(
    metrics: ExecMetric[],
    market: string,
    from: Date,
    to: Date,
    now: Date,
    projectionOn: boolean,
  ) {
    // Cash SaaS from Pay ledger (measured) — independent of catalogue projection kill-switch.
    try {
      const saas = await this.prisma.ledgerEntry.findMany({
        where: {
          account: { startsWith: 'SAAS:' },
          createdAt: { gte: from, lt: to },
        },
        select: { account: true, creditMinor: true, debitMinor: true, currency: true },
      });
      const sales = saas.filter((e) => e.account.includes(':SALES'));
      const cashMinor = sales.reduce((s, e) => s + (e.creditMinor - e.debitMinor), 0);
      metrics.push(metricOk('subscription.cashSaasMinor', 'business', cashMinor, {
        unit: 'minor', currency: sales[0]?.currency ?? 'EGP',
        provenance: 'measured',
        revenueKind: 'cash',
        note: 'Pay ledger SAAS:*:SALES credits − debits in period',
        limitation: 'Cash collected on SaaS operating-model charges only; not contracted MRR; Gate D live PSP separate',
      }));
    } catch {
      metrics.push(metricUnavailable('subscription.cashSaasMinor', 'business', 'SAAS ledger source unavailable', {
        unit: 'minor', currency: 'EGP', revenueKind: 'unavailable',
      }));
    }

    // CLOSE-018: authoritative contracted MRR / ARR / paid counts from signed product billing reads.
    const assembly = await this.authoritativeBilling(market);
    pushAuthoritativeBillingMetrics(metrics, assembly);

    const have = new Set(metrics.map((m) => m.key));
    for (const spec of unavailableSubscriptionMovementKpis()) {
      if (have.has(spec.key)) continue;
      metrics.push(metricUnavailable(spec.key, 'business', spec.reasonCode, {
        unit: spec.unit,
        currency: spec.currency,
        revenueKind: spec.unit === 'minor' ? 'unavailable' : undefined,
        limitation: spec.limitation,
        note: `${spec.reasonCode}: ${spec.note}`,
      }));
    }

    if (!projectionOn) {
      metrics.push(metricUnavailable('subscription.mrrMinor', 'business', 'BILLING_PROJECTION_DISABLED', {
        unit: 'minor', currency: 'EGP', revenueKind: 'unavailable',
        limitation: `Set ${EXEC_BILLING_PROJECTION_ENV}=true to project Pharmacy/Lab estimated contracted MRR from product plan overviews. Authoritative MRR is subscription.mrrContractedAuthoritativeMinor.`,
      }));
      metrics.push(metricUnavailable('subscription.arrMinor', 'business', 'BILLING_PROJECTION_DISABLED', {
        unit: 'minor', currency: 'EGP', revenueKind: 'unavailable',
        limitation: 'ARR = 12 × estimated contracted MRR when projection is enabled',
      }));
      return;
    }

    const slices = await this.loadProductSlices();
    const projected = projectContractedMrrFromProductSlices(slices, market, now);
    if (projected.state === 'ok' && projected.mrrMinor != null && projected.arrMinor != null) {
      metrics.push(metricOk('subscription.mrrMinor', 'business', projected.mrrMinor, {
        unit: 'minor', currency: projected.currency, provenance: 'estimated', revenueKind: 'contracted_estimated',
        note: projected.note,
        limitation: projected.limitation,
      }));
      metrics.push(metricOk('subscription.arrMinor', 'business', projected.arrMinor, {
        unit: 'minor', currency: projected.currency, provenance: 'estimated', revenueKind: 'contracted_estimated',
        note: 'ARR = 12 × estimated contracted MRR (not recognized ARR)',
        limitation: projected.limitation,
      }));
      for (const line of projected.lines) {
        metrics.push(metricOk(`subscription.mrrByVertical.${line.product.toLowerCase()}.${line.edition.toLowerCase()}`, 'business', line.lineMrrMinor, {
          unit: 'minor', currency: line.currency, provenance: 'estimated', revenueKind: 'contracted_estimated',
          note: `${line.product} ${line.edition} × ${line.orgCount} orgs @ monthly ${line.monthlyMinor}`,
          limitation: 'Vertical slice of estimated contracted MRR',
        }));
      }
    } else {
      metrics.push(metricUnavailable('subscription.mrrMinor', 'business', projected.reasonCode ?? 'NO_CONTRACTED_MRR_LINES', {
        unit: 'minor', currency: projected.currency, revenueKind: 'unavailable', limitation: projected.limitation,
      }));
      metrics.push(metricUnavailable('subscription.arrMinor', 'business', projected.reasonCode ?? 'NO_CONTRACTED_MRR_LINES', {
        unit: 'minor', currency: projected.currency, revenueKind: 'unavailable', limitation: projected.limitation,
      }));
    }
  }

  private async authoritativeBilling(market: string): Promise<AuthoritativeBillingAssembly> {
    try {
      const results = (await this.partners.billingAll(market)).map(toPartnerBillingResult);
      return assembleAuthoritativeBilling({ market, results });
    } catch {
      return assembleAuthoritativeBilling({ market, results: [] });
    }
  }

  private async loadProductSlices(): Promise<ProductPlansSlice[]> {
    // Executive contracted-MRR projection stays Pharmacy+Lab only (FIN-01). Dental is COM-15 NO_ACTIVE_PRICE until founder publish.
    const one = async (kind: 'PHARMACY' | 'LAB'): Promise<ProductPlansSlice> => {
      if (!this.products.configured(kind)) {
        return { product: kind, available: false, reason: 'PRODUCT_PRICES_NOT_CONFIGURED', prices: [], organisations: [] };
      }
      try {
        const o = await this.products.overview(kind);
        return {
          product: kind,
          available: true,
          prices: o.prices.map((p) => ({
            edition: p.edition,
            marketCode: p.marketCode,
            interval: p.interval,
            currency: p.currency,
            amount: p.amount,
            validFrom: p.validFrom,
            validTo: p.validTo,
          })),
          organisations: o.organisations.map((x) => ({
            edition: x.edition,
            marketCode: x.marketCode,
            count: x.count,
          })),
        };
      } catch (e) {
        return {
          product: kind,
          available: false,
          reason: e instanceof Error ? e.message.slice(0, 120) : 'PRODUCT_UNAVAILABLE',
          prices: [],
          organisations: [],
        };
      }
    };
    return Promise.all([one('PHARMACY'), one('LAB')]);
  }

  private async sharedOps(f: ExecFilters, intelligenceOn: boolean): Promise<Measured> {
    const metrics: ExecMetric[] = [];
    let dead = 0;
    let flags = 0;
    try {
      dead = await this.prisma.outboxEvent.count({ where: { status: { in: [...OUTBOX_DEAD_STATUSES] } } }); // Q-715 slice 2: dead includes QUARANTINED audit rows
      metrics.push(metricOk('ops.outboxDead', 'shared', dead, { note: 'OutboxEvent DEAD' }));
    } catch {
      metrics.push(metricUnavailable('ops.outboxDead', 'shared', 'OutboxEvent source unavailable'));
    }
    try {
      flags = await this.prisma.flagChangeRequest.count({ where: { status: 'PENDING' } });
      metrics.push(metricOk('ops.flagRequestsPending', 'shared', flags, { note: 'FlagChangeRequest PENDING' }));
    } catch {
      metrics.push(metricUnavailable('ops.flagRequestsPending', 'shared', 'FlagChangeRequest source unavailable'));
    }

    if (!intelligenceOn) return { metrics };

    try {
      const inboundFailed = await this.dashboardReads.run({ kind: 'inboundFailedCount', states: ['FAILED', 'DEAD'] });
      metrics.push(metricOk('ops.integrationHealthDead', 'shared', dead + inboundFailed, {
        note: 'OutboxEvent DEAD + InboundEventInbox FAILED|DEAD',
        limitation: 'Composite health signal — not a full SLO board',
      }));
    } catch {
      metrics.push(metricUnavailable('ops.integrationHealthDead', 'shared', 'Integration inbox source unavailable'));
    }

    let supportOpen = 0;
    try {
      supportOpen = await this.prisma.controlCenterSupportTicket.count({
        where: { market: f.market, status: { in: [...SUPPORT_OPEN] } },
      });
      metrics.push(metricOk('support.openCount', 'shared', supportOpen, {
        note: 'ControlCenterSupportTicket OPEN|IN_PROGRESS in market',
      }));
      const breach = await this.prisma.controlCenterSupportTicket.count({
        where: {
          market: f.market,
          status: { in: [...SUPPORT_OPEN] },
          updatedAt: { lt: new Date(Date.now() - SUPPORT_SLA_MS) },
        },
      });
      metrics.push(metricOk('support.slaBreachCount', 'shared', breach, {
        note: 'Open tickets idle > 48h (COMPLAINT_SLA_HOURS placeholder)',
        limitation: 'Placeholder SLA — not a contractual commitment',
      }));
    } catch {
      metrics.push(metricUnavailable('support.openCount', 'shared', 'SupportTicket source unavailable'));
      metrics.push(metricUnavailable('support.slaBreachCount', 'shared', 'SupportTicket source unavailable'));
    }

    try {
      const partnersOpen = await this.zoneReads.of('PartnerConnection').count({
        where: { market: f.market, status: { notIn: ['LIVE', 'REJECTED'] } },
      });
      metrics.push(metricOk('ops.backlogOpen', 'shared', flags + partnersOpen + supportOpen + dead, {
        note: 'flag PENDING + partners in flight + support open + outbox DEAD/QUARANTINED',
        limitation: 'Heterogeneous work-item sum',
      }));
    } catch {
      metrics.push(metricUnavailable('ops.backlogOpen', 'shared', 'Backlog sources unavailable'));
    }

    try {
      const incidents = await this.prisma.safetyAlert.count({ where: { status: { not: 'RESOLVED' } } });
      metrics.push(metricOk('ops.incidentsOpen', 'shared', incidents, {
        note: 'SafetyAlert not RESOLVED',
        limitation: 'Home-visit safety alerts only — not a general incident SoR',
      }));
    } catch {
      metrics.push(metricUnavailable('ops.incidentsOpen', 'shared', 'SafetyAlert source unavailable'));
    }

    return { metrics };
  }

  private appendFin02Unavailable(metrics: ExecMetric[], slices: Array<'marketplace' | 'business'>) {
    const existing = new Set(metrics.map((m) => m.key));
    const wantBiz = slices.includes('business');
    const wantShared = true;
    for (const spec of unavailableFin02Kpis()) {
      if (existing.has(spec.key)) continue;
      const product: ExecMetric['product'] =
        spec.key.startsWith('ops.') || spec.key.startsWith('customer.') || spec.key.startsWith('financial.margin')
          ? 'shared'
          : 'business';
      if (product === 'business' && !wantBiz) continue;
      if (product === 'shared' && !wantShared) continue;
      metrics.push(metricUnavailable(spec.key, product, spec.reasonCode, {
        unit: spec.unit,
        currency: spec.currency,
        revenueKind: spec.unit === 'minor' ? 'unavailable' : undefined,
        limitation: spec.limitation,
        note: `${spec.reasonCode}: ${spec.note}`,
      }));
    }
  }

  private async computeTrends(
    u: AuthUser,
    f: ExecFilters,
    currentMetrics: readonly ExecMetric[],
    prevFrom: Date,
    prevTo: Date,
    now: Date,
    projectionOn: boolean,
  ): Promise<ExecTrendPoint[]> {
    const prevMetrics: ExecMetric[] = [];
    const slices = slicesFor(f.product);
    for (const slice of slices) {
      const allowed = canAccessWorkspace(u.roles, slice) || isControlCenterBreakGlass(u.roles) || canAccessWorkspace(u.roles, 'global');
      if (!allowed) continue;
      if (slice === 'marketplace') {
        prevMetrics.push(...(await this.marketplace(f, prevFrom, prevTo, true)).metrics);
      } else {
        prevMetrics.push(...(await this.business(f, prevFrom, prevTo, now, projectionOn, true)).metrics);
      }
    }
    const curBy = new Map(currentMetrics.map((m) => [m.key, m]));
    const prevBy = new Map(prevMetrics.map((m) => [m.key, m]));
    const out: ExecTrendPoint[] = [];
    for (const key of EXEC_TREND_KEYS) {
      const c = curBy.get(key);
      const p = prevBy.get(key);
      if (!c && !p) continue;
      const product = c?.product ?? p?.product ?? 'shared';
      const curVal = c && c.state !== 'unavailable' && c.state !== 'forbidden' ? c.value : null;
      const prevVal = p && p.state !== 'unavailable' && p.state !== 'forbidden' ? p.value : null;
      out.push(trendOf(key, product, curVal, prevVal, { unit: c?.unit ?? p?.unit, currency: c?.currency ?? p?.currency }));
    }
    return out;
  }
}

