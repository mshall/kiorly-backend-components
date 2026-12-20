/**
 * R11-21 Unified Business Calendar service — live aggregation, no calendar SoR.
 * Reads authoritative tables / signed billing façades. Never invents dates.
 */
import { Injectable, Optional } from '@nestjs/common';
import { AuthUser } from '../common/auth';
import { badRequest, forbidden } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { providerAcquisitionCrmEnabled } from '../common/provider-acquisition-flag';
import { customerSuccessEnabled } from './control-center-customer-success';
import { cmsPublishEnabled } from './control-center-cms-publish';
import { reportingEnabled } from './control-center-reporting';
import { supportDueAt } from './control-center-support-sla';
import { MigrationHubClient } from './control-center-migration-hub.client';
import type { MigrationHubJobProjection } from './control-center-migration-hub';
import { ProductPartnerReadClient, productBillingIngressCatalogue } from './product-billing-projection.client';
import type { ValidatedBillingSnapshot } from './partner-read-contracts';
import {
  CALENDAR_MAX_WINDOW_MS,
  CALENDAR_SOURCE_CATALOGUE,
  CALENDAR_SOURCE_TAKE,
  businessCalendarDenial,
  calendarWindow,
  eventInWindow,
  eventVisible,
  migrationMilestoneEvent,
  zonedLocalToUtc,
  okSource,
  parseCalendarQuery,
  recountVisibleSources,
  resolveCalendarFilters,
  unavailableSource,
  type CalendarEvent,
  type CalendarProduct,
  type CalendarSourceId,
  type CalendarSourceReport,
} from './control-center-business-calendar';

const OPEN_CS = ['OPEN', 'IN_PROGRESS', 'BLOCKED'];
const OPEN_OPS = ['OPEN', 'IN_PROGRESS', 'WAITING_PROVIDER', 'AWAITING_APPROVAL'];
const OPEN_TICKET = ['OPEN', 'IN_PROGRESS'];

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

function productOfSurface(surface: string | null | undefined): CalendarProduct {
  const s = String(surface ?? '').toLowerCase();
  if (s === 'marketplace') return 'marketplace';
  if (s === 'business') return 'business';
  return 'global';
}

@Injectable()
export class ControlCenterBusinessCalendarService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly zoneReads: ZoneReads,
    @Optional() private readonly billing?: ProductPartnerReadClient,
    @Optional() private readonly migrationHub?: MigrationHubClient
  ) {}

  private assertEnabled() {
    const d = businessCalendarDenial();
    if (d) throw forbidden(d.code, d.message, { key: d.key, scope: d.scope });
  }

  catalogue() {
    this.assertEnabled();
    return {
      enabled: true,
      warehouse: false as const,
      views: ['day', 'week', 'month', 'agenda'],
      sources: CALENDAR_SOURCE_CATALOGUE,
    };
  }

  async query(u: AuthUser, raw: Record<string, unknown>, now = new Date()) {
    this.assertEnabled();
    const parsed = parseCalendarQuery(raw, now);
    if (!parsed.ok) throw badRequest(parsed.error.code, parsed.error.message);

    const scoped = resolveCalendarFilters({
      principal: u,
      requestedMarket: parsed.query.market,
      requestedProduct: parsed.query.product,
    });
    if (!scoped.ok) throw forbidden(scoped.code, scoped.message);

    const ymd = parsed.query.anchor;
    const [yy, mm, dd] = ymd.split('-').map(Number);
    const anchor = zonedLocalToUtc(
      { year: yy!, month: mm ?? 1, day: dd ?? 1, hour: 12 },
      parsed.query.timezone,
    );
    const window = calendarWindow({ view: parsed.query.view, timezone: parsed.query.timezone, anchor });
    if (window.to.getTime() - window.from.getTime() > CALENDAR_MAX_WINDOW_MS) {
      throw badRequest('WINDOW_TOO_LARGE', 'calendar window exceeds the bounded maximum');
    }

    const sources: CalendarSourceReport[] = [];
    const events: CalendarEvent[] = [];

    const collect = (report: CalendarSourceReport, rows: CalendarEvent[]) => {
      sources.push(report);
      if (report.status === 'OK') events.push(...rows);
    };

    collect(...(await this.loadDemos(scoped.markets, window)));
    collect(...(await this.loadFollowUps(scoped.markets, window)));
    collect(...(await this.loadOnboarding(scoped.markets, window)));
    collect(...(await this.loadMigration(scoped.markets, scoped.products, window)));
    const commercialDates = await this.loadTrialsAndRenewals(scoped.markets, window);
    collect(commercialDates.trialReport, commercialDates.trialEvents);
    collect(commercialDates.renewalReport, commercialDates.renewalEvents);
    collect(...(await this.loadContracts(scoped.markets, scoped.products, window)));
    collect(...(await this.loadCommercialWindows(scoped.markets, window)));
    collect(...(await this.loadCms(scoped.markets, window)));
    collect(...(await this.loadCredentials(scoped.markets, window)));
    collect(...(await this.loadSupportSla(scoped.markets, scoped.products, window)));
    collect(...(await this.loadScheduledReports(window)));
    collect(...(await this.loadAccessReviews(scoped.markets, scoped.products, window)));
    collect(...(await this.loadPrivilegedExpiry(scoped.markets, scoped.products, window)));

    const visible = events
      .filter((e) => eventVisible(e, { tuples: scoped.tuples, owner: parsed.query.owner, status: parsed.query.status, priority: parsed.query.priority }))
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id));
    const scopedSources = recountVisibleSources(sources, visible);

    await this.prisma.auditLog.create({
      data: {
        actor: u.sub,
        action: 'control_center.business_calendar.query',
        resource: 'control-center-business-calendar',
        metadata: {
          view: parsed.query.view,
          timezone: parsed.query.timezone,
          markets: scoped.markets,
          products: scoped.products,
          eventCount: visible.length,
          unavailable: scopedSources.filter((s) => s.status !== 'OK').map((s) => s.id),
        },
      },
    }).catch(() => undefined);

    return {
      view: parsed.query.view,
      timezone: parsed.query.timezone,
      date: parsed.query.anchor,
      from: window.from.toISOString(),
      to: window.to.toISOString(),
      markets: scoped.markets,
      products: scoped.products,
      sources: scopedSources,
      events: visible,
      warehouse: false as const,
    };
  }

  private inWin(d: Date | null | undefined, window: { from: Date; to: Date }): d is Date {
    return !!d && eventInWindow(d, window.from, window.to);
  }

  private async loadDemos(markets: string[], window: { from: Date; to: Date }): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    if (!providerAcquisitionCrmEnabled()) {
      return [unavailableSource('sales_demos', 'CRM_DISABLED', 'Provider acquisition CRM is off; demo dates are not treated as empty success', 'DISABLED'), []];
    }
    try {
      const rows = await this.zoneReads.of('GrowthProviderProspect').findMany({
        where: { market: { in: markets }, demoAt: { gte: window.from, lt: window.to } },
        take: CALENDAR_SOURCE_TAKE,
        select: { id: true, displayName: true, market: true, ownerSub: true, stage: true, demoAt: true },
      });
      const events = rows.filter((r) => this.inWin(r.demoAt, window)).map((r) => ({
        id: `demo:${r.id}`,
        source: 'sales_demos' as const,
        kind: 'SALES_DEMO',
        title: r.displayName,
        startsAt: r.demoAt!.toISOString(),
        endsAt: null,
        product: 'business' as const,
        market: r.market,
        ownerSub: r.ownerSub,
        status: r.stage,
        priority: null,
        authority: 'AUTHORITATIVE' as const,
        href: `/control-center/provider-acquisition`,
        action: 'open' as const,
      }));
      return [okSource('sales_demos', events.length), events];
    } catch {
      return [unavailableSource('sales_demos', 'CRM_READ_FAILED', 'Provider acquisition SoR could not be read'), []];
    }
  }

  private async loadFollowUps(markets: string[], window: { from: Date; to: Date }): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    if (!providerAcquisitionCrmEnabled()) {
      return [unavailableSource('provider_follow_ups', 'CRM_DISABLED', 'Provider acquisition CRM is off; follow-up dates are not treated as empty success', 'DISABLED'), []];
    }
    try {
      const rows = await this.zoneReads.of('GrowthProviderProspect').findMany({
        where: { market: { in: markets }, followUpAt: { gte: window.from, lt: window.to } },
        take: CALENDAR_SOURCE_TAKE,
        select: { id: true, displayName: true, market: true, ownerSub: true, stage: true, followUpAt: true },
      });
      const events = rows.filter((r) => this.inWin(r.followUpAt, window)).map((r) => ({
        id: `followup:${r.id}`,
        source: 'provider_follow_ups' as const,
        kind: 'PROVIDER_FOLLOW_UP',
        title: r.displayName,
        startsAt: r.followUpAt!.toISOString(),
        endsAt: null,
        product: 'business' as const,
        market: r.market,
        ownerSub: r.ownerSub,
        status: r.stage,
        priority: null,
        authority: 'AUTHORITATIVE' as const,
        href: `/control-center/provider-followups`,
        action: 'open' as const,
      }));
      return [okSource('provider_follow_ups', events.length), events];
    } catch {
      return [unavailableSource('provider_follow_ups', 'CRM_READ_FAILED', 'Provider follow-up SoR could not be read'), []];
    }
  }

  private async loadOnboarding(markets: string[], window: { from: Date; to: Date }): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    const events: CalendarEvent[] = [];
    let csOk = false;
    let opsOk = false;
    if (customerSuccessEnabled()) {
      try {
        const tasks = await this.prisma.customerSuccessTask.findMany({
          where: { market: { in: markets }, category: 'ONBOARDING', status: { in: OPEN_CS }, dueAt: { gte: window.from, lt: window.to } },
          take: CALENDAR_SOURCE_TAKE,
          select: { id: true, title: true, market: true, assigneeSub: true, status: true, priority: true, dueAt: true },
        });
        for (const t of tasks) {
          if (!this.inWin(t.dueAt, window)) continue;
          events.push({
            id: `cs-task:${t.id}`,
            source: 'onboarding_tasks',
            kind: 'ONBOARDING_TASK',
            title: t.title,
            startsAt: t.dueAt.toISOString(),
            endsAt: null,
            product: 'business',
            market: t.market,
            ownerSub: t.assigneeSub,
            status: t.status,
            priority: t.priority,
            authority: 'AUTHORITATIVE',
            href: '/control-center/customer-success',
            action: 'open',
          });
        }
        csOk = true;
      } catch {
        csOk = false;
      }
    }
    try {
      const cases = await this.zoneReads.of('ProviderOpsCase').findMany({
        where: { market: { in: markets }, status: { in: OPEN_OPS }, slaDueAt: { gte: window.from, lt: window.to } },
        take: CALENDAR_SOURCE_TAKE,
        select: { id: true, queue: true, market: true, assignee: true, status: true, priority: true, slaDueAt: true },
      });
      for (const c of cases) {
        events.push({
          id: `ops-case:${c.id}`,
          source: 'onboarding_tasks',
          kind: 'PROVIDER_OPS_SLA',
          title: c.queue,
          startsAt: c.slaDueAt.toISOString(),
          endsAt: null,
          product: 'business',
          market: c.market,
          ownerSub: c.assignee,
          status: c.status,
          priority: c.priority,
          authority: 'AUTHORITATIVE',
          href: '/provider-ops',
          action: 'open',
        });
      }
      opsOk = true;
    } catch {
      opsOk = false;
    }
    if (csOk || opsOk) {
      const limitation = csOk
        ? opsOk
          ? 'CS onboarding tasks plus provider-ops SLA due times'
          : 'CS onboarding tasks; provider-ops SLA read failed'
        : 'Provider-ops SLA due times; Customer Success Center is off so CS onboarding tasks are omitted';
      return [okSource('onboarding_tasks', events.length, limitation), events];
    }
    if (!customerSuccessEnabled()) {
      return [unavailableSource('onboarding_tasks', 'CS_DISABLED', 'Customer Success Center is off and provider-ops SLA could not be read; onboarding due dates are not treated as empty success', 'DISABLED'), []];
    }
    return [unavailableSource('onboarding_tasks', 'ONBOARDING_READ_FAILED', 'Onboarding task SoR could not be read'), []];
  }

  /**
   * Live read of Migration Hub jobs. The hub stays the SoR.
   * Unconfigured or unreachable hub is UNAVAILABLE, never an empty OK.
   * Jobs whose organisation market cannot be resolved are omitted (fail closed).
   * Identity-provider migration jobs are a different SoR and are not substituted.
   */
  private async loadMigration(
    markets: string[],
    products: CalendarProduct[],
    window: { from: Date; to: Date },
  ): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    if (!products.includes('business')) {
      return [okSource('migration_milestones', 0, 'Migration Hub milestones are Business-workspace rows'), []];
    }
    const hub = this.migrationHub ?? new MigrationHubClient();
    if (!hub.credential()) {
      return [
        unavailableSource(
          'migration_milestones',
          'HUB_NOT_CONFIGURED',
          'Migration Hub URL or service token is not configured. An empty calendar is not reported as zero migrations.',
        ),
        [],
      ];
    }
    const listed = await hub.listJobs();
    if (!listed.ok) {
      return [
        unavailableSource(
          'migration_milestones',
          listed.reasonCode,
          'Migration Hub did not answer. Stage stays unknown; an empty list is not treated as no milestones.',
        ),
        [],
      ];
    }
    try {
      const scopedJobs = await this.migrationJobsInScope(listed.data, markets);
      const events: CalendarEvent[] = [];
      let omitted = 0;
      for (const row of scopedJobs) {
        const at = new Date(row.job.updatedAt);
        if (Number.isNaN(at.getTime()) || !eventInWindow(at, window.from, window.to)) continue;
        const event = migrationMilestoneEvent({
          jobId: row.job.id,
          stage: row.job.stage,
          updatedAt: row.job.updatedAt,
          market: row.market,
          orgRef: row.orgRef,
          ownerSub: row.ownerSub,
        });
        if (!event) {
          omitted += 1;
          continue;
        }
        events.push(event);
        if (events.length >= CALENDAR_SOURCE_TAKE) break;
      }
      const unresolved = listed.data.length - scopedJobs.length;
      const limitation = unresolved || omitted
        ? 'Current Migration Hub stage at job updatedAt. Jobs without a resolvable organisation market are omitted.'
        : 'Current Migration Hub stage at job updatedAt';
      return [okSource('migration_milestones', events.length, limitation), events];
    } catch {
      return [
        unavailableSource(
          'migration_milestones',
          'MIGRATION_MARKET_READ_FAILED',
          'Migration Hub answered, but organisation markets could not be read. Milestones are not shown without a market.',
        ),
        [],
      ];
    }
  }

  private async migrationJobsInScope(
    jobs: readonly MigrationHubJobProjection[],
    markets: string[],
  ): Promise<Array<{ job: MigrationHubJobProjection; orgRef: string; market: string; ownerSub: string | null }>> {
    const keys = [...new Set(jobs.flatMap((j) => [j.tenantId, j.projectId].filter((x): x is string => !!x && x.trim().length > 0)))];
    if (!keys.length) return [];
    const mappings = await this.prisma.identityMapping.findMany({
      where: {
        entityType: 'ORGANIZATION',
        status: 'ACTIVE',
        OR: [{ localId: { in: keys } }, { canonicalId: { in: keys } }],
      },
      select: { localId: true, canonicalId: true },
    });
    const localOf = new Map<string, string>();
    for (const key of keys) localOf.set(key, key);
    for (const m of mappings) {
      localOf.set(m.canonicalId, m.localId);
      localOf.set(m.localId, m.localId);
    }
    const orgRefs = [...new Set([...localOf.values()])];
    const [accounts, connections, applications] = await Promise.all([
      this.zoneReads.of('CustomerSuccessAccount').findMany({
        where: { orgRef: { in: orgRefs } },
        select: { orgRef: true, market: true, ownerSub: true },
      }),
      this.zoneReads.of('PartnerConnection').findMany({
        where: { orgRef: { in: orgRefs }, status: { not: 'REJECTED' } },
        select: { orgRef: true, market: true },
      }),
      this.zoneReads.of('ProviderApplication').findMany({
        where: { orgRef: { in: orgRefs } },
        select: { orgRef: true, countryCode: true },
        orderBy: { createdAt: 'desc' },
      }),
    ]);
    const accountOf = new Map(accounts.map((a) => [a.orgRef, a]));
    const connOf = new Map<string, string>();
    for (const c of connections) if (!connOf.has(c.orgRef)) connOf.set(c.orgRef, c.market);
    const appOf = new Map<string, string>();
    for (const a of applications) if (!appOf.has(a.orgRef)) appOf.set(a.orgRef, a.countryCode);
    const out: Array<{ job: MigrationHubJobProjection; orgRef: string; market: string; ownerSub: string | null }> = [];
    for (const job of jobs) {
      const candidates = [job.tenantId, job.projectId].filter((x): x is string => !!x && x.trim().length > 0);
      let resolved: { orgRef: string; market: string; ownerSub: string | null } | null = null;
      for (const raw of candidates) {
        const orgRef = localOf.get(raw) ?? raw;
        const market = (connOf.get(orgRef) ?? appOf.get(orgRef) ?? accountOf.get(orgRef)?.market ?? '').trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(market)) continue;
        resolved = { orgRef, market, ownerSub: accountOf.get(orgRef)?.ownerSub ?? null };
        break;
      }
      if (!resolved || !markets.includes(resolved.market)) continue;
      out.push({ job, orgRef: resolved.orgRef, market: resolved.market, ownerSub: resolved.ownerSub });
    }
    return out;
  }

  private async loadTrialsAndRenewals(
    markets: string[],
    window: { from: Date; to: Date },
  ): Promise<{
    trialReport: CalendarSourceReport;
    renewalReport: CalendarSourceReport;
    trialEvents: CalendarEvent[];
    renewalEvents: CalendarEvent[];
  }> {
    const trialEvents: CalendarEvent[] = [];
    const renewalEvents: CalendarEvent[] = [];
    let csOk = false;
    if (customerSuccessEnabled()) {
      try {
        const accounts = await this.zoneReads.of('CustomerSuccessAccount').findMany({
          where: {
            market: { in: markets },
            OR: [
              { trialEndsAt: { gte: window.from, lt: window.to } },
              { renewalDueAt: { gte: window.from, lt: window.to } },
            ],
          },
          take: CALENDAR_SOURCE_TAKE,
          select: { orgRef: true, market: true, ownerSub: true, trialEndsAt: true, renewalDueAt: true },
        });
        for (const a of accounts) {
          if (this.inWin(a.trialEndsAt, window)) {
            trialEvents.push({
              id: `cs-trial:${a.orgRef}`,
              source: 'trial_expiration',
              kind: 'TRIAL_EXPIRATION',
              title: a.orgRef,
              startsAt: a.trialEndsAt.toISOString(),
              endsAt: null,
              product: 'business',
              market: a.market,
              ownerSub: a.ownerSub,
              status: 'CS_RECORDED',
              priority: null,
              authority: 'CS_RECORDED',
              href: '/control-center/renewals',
              action: 'open',
            });
          }
          if (this.inWin(a.renewalDueAt, window)) {
            renewalEvents.push({
              id: `cs-renewal:${a.orgRef}`,
              source: 'subscription_renewal',
              kind: 'SUBSCRIPTION_RENEWAL',
              title: a.orgRef,
              startsAt: a.renewalDueAt.toISOString(),
              endsAt: null,
              product: 'business',
              market: a.market,
              ownerSub: a.ownerSub,
              status: 'CS_RECORDED',
              priority: null,
              authority: 'CS_RECORDED',
              href: '/control-center/renewals',
              action: 'open',
            });
          }
        }
        csOk = true;
      } catch {
        csOk = false;
      }
    }

    const billing = await this.loadBillingDates(markets, window);
    trialEvents.push(...billing.trials);
    renewalEvents.push(...billing.renewals);

    const trialReport: CalendarSourceReport = billing.available
      ? okSource('trial_expiration', trialEvents.length, csOk ? 'Includes CS-recorded trialEndsAt plus product billing trialEndsAt' : 'Product billing trialEndsAt; CS dates unavailable')
      : csOk
        ? okSource('trial_expiration', trialEvents.length, 'CS-recorded trialEndsAt only; product billing partner read UNAVAILABLE')
        : unavailableSource('trial_expiration', billing.reason || 'CS_DISABLED', 'Neither CS-recorded nor product billing trial dates could be read');

    const renewalReport: CalendarSourceReport = billing.available
      ? okSource('subscription_renewal', renewalEvents.length, csOk ? 'Includes CS-recorded renewalDueAt plus product billing renewalAt' : 'Product billing renewalAt; CS dates unavailable')
      : csOk
        ? okSource('subscription_renewal', renewalEvents.length, 'CS-recorded renewalDueAt only; product billing partner read UNAVAILABLE')
        : unavailableSource('subscription_renewal', billing.reason || 'CS_DISABLED', 'Neither CS-recorded nor product billing renewal dates could be read');

    return { trialReport, renewalReport, trialEvents, renewalEvents };
  }

  private async loadBillingDates(markets: string[], window: { from: Date; to: Date }): Promise<{
    available: boolean;
    reason: string;
    trials: CalendarEvent[];
    renewals: CalendarEvent[];
  }> {
    const ingress = productBillingIngressCatalogue();
    if (!this.billing || ingress.every((r) => r.status === 'NOT_CONFIGURED')) {
      return { available: false, reason: 'BILLING_PARTNER_READ_UNAVAILABLE', trials: [], renewals: [] };
    }
    const trials: CalendarEvent[] = [];
    const renewals: CalendarEvent[] = [];
    let anyOk = false;
    for (const market of markets) {
      let outcomes;
      try {
        outcomes = await this.billing.billingAll(market);
      } catch {
        continue;
      }
      for (const o of outcomes) {
        if (!o.ok) continue;
        anyOk = true;
        const snap = o.data as ValidatedBillingSnapshot;
        for (const row of snap.rows ?? []) {
          const org = row.canonicalOrgId ?? 'unknown';
          if (row.trialEndsAt) {
            const d = new Date(row.trialEndsAt);
            if (this.inWin(d, window)) {
              trials.push({
                id: `bill-trial:${o.kind}:${org}`,
                source: 'trial_expiration',
                kind: 'TRIAL_EXPIRATION',
                title: org,
                startsAt: d.toISOString(),
                endsAt: null,
                product: 'business',
                market: row.country ?? market,
                ownerSub: null,
                status: row.subscriptionStatus ?? null,
                priority: null,
                authority: 'AUTHORITATIVE',
                href: '/control-center/renewals',
                action: 'open',
              });
            }
          }
          if (row.renewalAt) {
            const d = new Date(row.renewalAt);
            if (this.inWin(d, window)) {
              renewals.push({
                id: `bill-renewal:${o.kind}:${org}`,
                source: 'subscription_renewal',
                kind: 'SUBSCRIPTION_RENEWAL',
                title: org,
                startsAt: d.toISOString(),
                endsAt: null,
                product: 'business',
                market: row.country ?? market,
                ownerSub: null,
                status: row.subscriptionStatus ?? null,
                priority: null,
                authority: 'AUTHORITATIVE',
                href: '/control-center/renewals',
                action: 'open',
              });
            }
          }
        }
      }
    }
    return { available: anyOk, reason: anyOk ? '' : 'BILLING_PARTNER_READ_UNAVAILABLE', trials, renewals };
  }

  private async loadContracts(
    markets: string[],
    products: CalendarProduct[],
    window: { from: Date; to: Date },
  ): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    try {
      const [agreements, contracts] = await Promise.all([
        this.zoneReads.of('RaAgreement').findMany({
          where: { market: { in: markets }, effectiveTo: { gte: window.from, lt: window.to } },
          take: CALENDAR_SOURCE_TAKE,
          select: { id: true, agreementKey: true, market: true, status: true, effectiveTo: true },
        }),
        products.includes('marketplace')
          ? this.zoneReads.of('TravelSupplierContract').findMany({
              where: { validTo: { gte: window.from, lt: window.to } },
              take: CALENDAR_SOURCE_TAKE,
              select: { id: true, supplierId: true, status: true, validTo: true },
            })
          : Promise.resolve([]),
      ]);
      const events: CalendarEvent[] = [];
      for (const a of agreements) {
        if (!this.inWin(a.effectiveTo, window)) continue;
        events.push({
          id: `ra-contract:${a.id}`,
          source: 'contract_expiration',
          kind: 'RA_AGREEMENT',
          title: a.agreementKey,
          startsAt: a.effectiveTo.toISOString(),
          endsAt: null,
          product: 'business',
          market: a.market,
          ownerSub: null,
          status: a.status,
          priority: null,
          authority: 'AUTHORITATIVE',
          href: '/revenue-assurance',
          action: 'open',
        });
      }
      for (const c of contracts) {
        if (!this.inWin(c.validTo, window)) continue;
        events.push({
          id: `travel-contract:${c.id}`,
          source: 'contract_expiration',
          kind: 'TRAVEL_SUPPLIER_CONTRACT',
          title: c.supplierId,
          startsAt: c.validTo.toISOString(),
          endsAt: null,
          product: 'marketplace',
          market: null,
          ownerSub: null,
          status: c.status,
          priority: null,
          authority: 'AUTHORITATIVE',
          href: '/revenue-assurance',
          action: 'open',
        });
      }
      return [okSource('contract_expiration', events.length, 'Operational expiry only; rates and patient fields omitted'), events];
    } catch {
      return [unavailableSource('contract_expiration', 'CONTRACT_READ_FAILED', 'Contract expiry SoR could not be read'), []];
    }
  }

  private async loadCommercialWindows(markets: string[], window: { from: Date; to: Date }): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    try {
      const [prices, promos, campaigns] = await Promise.all([
        this.zoneReads.of('KiorlyPlanPriceProposal').findMany({
          where: { marketCode: { in: markets }, effectiveFrom: { gte: window.from, lt: window.to }, status: { in: ['PENDING', 'APPROVED'] } },
          take: CALENDAR_SOURCE_TAKE,
          select: { id: true, planKey: true, marketCode: true, status: true, effectiveFrom: true, product: true },
        }),
        this.zoneReads.of('SponsoredPromotionProjection').findMany({
          where: {
            market: { in: markets },
            OR: [
              { startsAt: { gte: window.from, lt: window.to } },
              { endsAt: { gte: window.from, lt: window.to } },
            ],
          },
          take: CALENDAR_SOURCE_TAKE,
          select: { id: true, nameEn: true, market: true, status: true, startsAt: true, endsAt: true },
        }),
        this.zoneReads.of('GrowthCampaign').findMany({
          where: {
            market: { in: markets },
            OR: [
              { startsAt: { gte: window.from, lt: window.to } },
              { endsAt: { gte: window.from, lt: window.to } },
            ],
          },
          take: CALENDAR_SOURCE_TAKE,
          select: { id: true, name: true, market: true, status: true, ownerSub: true, startsAt: true, endsAt: true },
        }),
      ]);
      const events: CalendarEvent[] = [];
      for (const p of prices) {
        events.push({
          id: `price:${p.id}`,
          source: 'package_price_discount_windows',
          kind: 'PRICE_ACTIVATION',
          title: p.planKey,
          startsAt: p.effectiveFrom.toISOString(),
          endsAt: null,
          product: 'business',
          market: p.marketCode,
          ownerSub: null,
          status: p.status,
          priority: null,
          authority: 'AUTHORITATIVE',
          href: '/kiorly-plans',
          action: 'open',
        });
      }
      for (const p of promos) {
        const at = this.inWin(p.startsAt, window) ? p.startsAt : p.endsAt;
        if (!this.inWin(at, window)) continue;
        events.push({
          id: `promo:${p.id}`,
          source: 'package_price_discount_windows',
          kind: this.inWin(p.startsAt, window) ? 'DISCOUNT_START' : 'DISCOUNT_END',
          title: p.nameEn || p.id,
          startsAt: at.toISOString(),
          endsAt: iso(p.endsAt),
          product: 'marketplace',
          market: p.market,
          ownerSub: null,
          status: p.status,
          priority: null,
          authority: 'AUTHORITATIVE',
          href: '/growth',
          action: 'open',
        });
      }
      for (const c of campaigns) {
        const at = this.inWin(c.startsAt, window) ? c.startsAt : c.endsAt;
        if (!this.inWin(at, window)) continue;
        events.push({
          id: `campaign:${c.id}`,
          source: 'package_price_discount_windows',
          kind: this.inWin(c.startsAt, window) ? 'CAMPAIGN_START' : 'CAMPAIGN_END',
          title: c.name,
          startsAt: at.toISOString(),
          endsAt: iso(c.endsAt),
          product: 'marketplace',
          market: c.market,
          ownerSub: c.ownerSub,
          status: c.status,
          priority: null,
          authority: 'AUTHORITATIVE',
          href: '/growth',
          action: 'open',
        });
      }
      return [okSource('package_price_discount_windows', events.length), events];
    } catch {
      return [unavailableSource('package_price_discount_windows', 'COMMERCIAL_WINDOW_READ_FAILED', 'Price/discount window SoR could not be read'), []];
    }
  }

  private async loadCms(markets: string[], window: { from: Date; to: Date }): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    if (!cmsPublishEnabled()) {
      return [unavailableSource('cms_publication', 'CMS_DISABLED', 'CMS publishing is off; publication schedules are not treated as empty success', 'DISABLED'), []];
    }
    try {
      const rows = await this.prisma.cmsContentDocument.findMany({
        where: {
          market: { in: markets },
          OR: [
            { scheduledPublishAt: { gte: window.from, lt: window.to } },
            { expiresAt: { gte: window.from, lt: window.to } },
          ],
        },
        take: CALENDAR_SOURCE_TAKE,
        select: { id: true, slug: true, surface: true, market: true, status: true, scheduledPublishAt: true, expiresAt: true, updatedBy: true },
      });
      const events: CalendarEvent[] = [];
      for (const r of rows) {
        const product = productOfSurface(r.surface);
        if (this.inWin(r.scheduledPublishAt, window)) {
          events.push({
            id: `cms-pub:${r.id}`,
            source: 'cms_publication',
            kind: 'CMS_SCHEDULED_PUBLISH',
            title: r.slug,
            startsAt: r.scheduledPublishAt.toISOString(),
            endsAt: iso(r.expiresAt),
            product,
            market: r.market,
            ownerSub: r.updatedBy,
            status: r.status,
            priority: null,
            authority: 'AUTHORITATIVE',
            href: product === 'marketplace' ? '/control-center/content/marketplace' : product === 'business' ? '/control-center/content/business' : '/control-center/content',
            action: 'open',
          });
        }
        if (this.inWin(r.expiresAt, window)) {
          events.push({
            id: `cms-exp:${r.id}`,
            source: 'cms_publication',
            kind: 'CMS_EXPIRY',
            title: r.slug,
            startsAt: r.expiresAt.toISOString(),
            endsAt: null,
            product,
            market: r.market,
            ownerSub: r.updatedBy,
            status: r.status,
            priority: null,
            authority: 'AUTHORITATIVE',
            href: '/control-center/content',
            action: 'open',
          });
        }
      }
      return [okSource('cms_publication', events.length), events];
    } catch {
      return [unavailableSource('cms_publication', 'CMS_READ_FAILED', 'CMS publication SoR could not be read'), []];
    }
  }

  private async loadCredentials(markets: string[], window: { from: Date; to: Date }): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    try {
      const rows = await this.prisma.identityCredential.findMany({
        where: { market: { in: markets }, expiresAt: { gte: window.from, lt: window.to } },
        take: CALENDAR_SOURCE_TAKE,
        select: { id: true, type: true, market: true, status: true, expiresAt: true, subjectKind: true },
      });
      const events = rows.filter((r) => this.inWin(r.expiresAt, window)).map((r) => ({
        id: `cred:${r.id}`,
        source: 'credential_expiry' as const,
        kind: 'CREDENTIAL_EXPIRY',
        title: `${r.subjectKind}:${r.type}`,
        startsAt: r.expiresAt!.toISOString(),
        endsAt: null,
        product: 'global' as const,
        market: r.market,
        ownerSub: null,
        status: r.status,
        priority: null,
        authority: 'AUTHORITATIVE' as const,
        href: '/identity-governance',
        action: 'open' as const,
      }));
      return [okSource('credential_expiry', events.length), events];
    } catch {
      return [unavailableSource('credential_expiry', 'CREDENTIAL_READ_FAILED', 'Credential SoR could not be read'), []];
    }
  }

  private async loadSupportSla(
    markets: string[],
    products: CalendarProduct[],
    window: { from: Date; to: Date },
  ): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    try {
      const rows = await this.prisma.controlCenterSupportTicket.findMany({
        where: { market: { in: markets }, status: { in: OPEN_TICKET }, productScope: { in: [...products] } },
        take: CALENDAR_SOURCE_TAKE,
        select: { id: true, subject: true, market: true, productScope: true, assigneeSub: true, status: true, priority: true, createdAt: true },
      });
      const events: CalendarEvent[] = [];
      for (const t of rows) {
        const due = supportDueAt(t.createdAt, t.priority);
        if (!this.inWin(due, window)) continue;
        const product = (['marketplace', 'business', 'global'] as const).includes(t.productScope as CalendarProduct)
          ? (t.productScope as CalendarProduct)
          : 'global';
        events.push({
          id: `sla:${t.id}`,
          source: 'support_sla',
          kind: 'SUPPORT_SLA_DUE',
          title: t.subject,
          startsAt: due.toISOString(),
          endsAt: null,
          product,
          market: t.market,
          ownerSub: t.assigneeSub,
          status: t.status,
          priority: t.priority,
          authority: 'DERIVED',
          href: '/control-center/support',
          action: 'open',
        });
      }
      return [okSource('support_sla', events.length, 'Due-at derived from priority policy; tickets have no stored deadline column'), events];
    } catch {
      return [unavailableSource('support_sla', 'SUPPORT_READ_FAILED', 'Support ticket SoR could not be read'), []];
    }
  }

  private async loadScheduledReports(window: { from: Date; to: Date }): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    if (!reportingEnabled()) {
      return [unavailableSource('scheduled_reports', 'REPORTING_DISABLED', 'Reporting Center is off; scheduled reports are not treated as empty success', 'DISABLED'), []];
    }
    try {
      const rows = await this.prisma.controlCenterScheduledReport.findMany({
        where: { status: 'ACTIVE', nextRunAt: { gte: window.from, lt: window.to } },
        take: CALENDAR_SOURCE_TAKE,
        select: { id: true, domain: true, ownerSub: true, status: true, nextRunAt: true },
      });
      const events = rows.map((r) => ({
        id: `sched:${r.id}`,
        source: 'scheduled_reports' as const,
        kind: 'SCHEDULED_REPORT',
        title: r.domain,
        startsAt: r.nextRunAt.toISOString(),
        endsAt: null,
        product: 'global' as const,
        market: null,
        ownerSub: r.ownerSub,
        status: r.status,
        priority: null,
        authority: 'AUTHORITATIVE' as const,
        href: '/control-center/reporting',
        action: 'open' as const,
      }));
      return [okSource('scheduled_reports', events.length), events];
    } catch {
      return [unavailableSource('scheduled_reports', 'REPORTING_READ_FAILED', 'Scheduled report SoR could not be read'), []];
    }
  }

  private async loadAccessReviews(
    markets: string[],
    products: CalendarProduct[],
    window: { from: Date; to: Date },
  ): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    try {
      const rows = await this.prisma.controlCenterAccessReviewCampaign.findMany({
        where: { market: { in: markets }, status: 'OPEN', dueAt: { gte: window.from, lt: window.to }, productScope: { in: [...products] } },
        take: CALENDAR_SOURCE_TAKE,
        select: { id: true, title: true, market: true, productScope: true, status: true, dueAt: true, createdBy: true },
      });
      const events = rows.map((r) => ({
        id: `access:${r.id}`,
        source: 'access_reviews' as const,
        kind: 'ACCESS_REVIEW_DUE',
        title: r.title,
        startsAt: r.dueAt.toISOString(),
        endsAt: null,
        product: (['marketplace', 'business', 'global'] as const).includes(r.productScope as CalendarProduct)
          ? (r.productScope as CalendarProduct)
          : 'global',
        market: r.market,
        ownerSub: r.createdBy,
        status: r.status,
        priority: null,
        authority: 'AUTHORITATIVE' as const,
        href: '/access-review',
        action: 'open' as const,
      }));
      return [okSource('access_reviews', events.length), events];
    } catch {
      return [unavailableSource('access_reviews', 'ACCESS_REVIEW_READ_FAILED', 'Access review SoR could not be read'), []];
    }
  }

  private async loadPrivilegedExpiry(
    markets: string[],
    products: CalendarProduct[],
    window: { from: Date; to: Date },
  ): Promise<[CalendarSourceReport, CalendarEvent[]]> {
    try {
      const [jit, seats] = await Promise.all([
        this.prisma.controlCenterJitGrant.findMany({
          where: { status: 'ACTIVE', expiresAt: { gte: window.from, lt: window.to } },
          take: CALENDAR_SOURCE_TAKE,
          select: { id: true, granteeSub: true, expiresAt: true, status: true, scopeProduct: true, scopeMarket: true },
        }),
        this.prisma.controlCenterSeatAssignment.findMany({
          where: { status: 'ACTIVE', effectiveUntil: { gte: window.from, lt: window.to } },
          take: CALENDAR_SOURCE_TAKE,
          select: { id: true, passportSub: true, role: true, productScope: true, countries: true, effectiveUntil: true, status: true },
        }),
      ]);
      const events: CalendarEvent[] = [];
      for (const g of jit) {
        if (g.scopeMarket && !markets.includes(g.scopeMarket)) continue;
        const product = (g.scopeProduct === 'marketplace' || g.scopeProduct === 'business' || g.scopeProduct === 'global')
          ? g.scopeProduct
          : 'global';
        if (!products.includes(product)) continue;
        events.push({
          id: `jit:${g.id}`,
          source: 'privileged_assignment_expiration',
          kind: 'JIT_EXPIRY',
          title: g.granteeSub,
          startsAt: g.expiresAt.toISOString(),
          endsAt: null,
          product,
          market: g.scopeMarket,
          ownerSub: g.granteeSub,
          status: g.status,
          priority: null,
          authority: 'AUTHORITATIVE',
          href: '/control-center/jit',
          action: 'open',
        });
      }
      for (const s of seats) {
        if (!s.effectiveUntil) continue;
        const product = (s.productScope === 'marketplace' || s.productScope === 'business' || s.productScope === 'global')
          ? s.productScope
          : 'global';
        if (!products.includes(product)) continue;
        const seatMarkets = (s.countries ?? []).map((c) => c.toUpperCase());
        if (seatMarkets.length && !seatMarkets.includes('*') && !seatMarkets.some((m) => markets.includes(m))) continue;
        events.push({
          id: `seat:${s.id}`,
          source: 'privileged_assignment_expiration',
          kind: 'SEAT_EXPIRY',
          title: `${s.role}:${s.passportSub}`,
          startsAt: s.effectiveUntil.toISOString(),
          endsAt: null,
          product,
          market: seatMarkets.find((m) => markets.includes(m)) ?? null,
          ownerSub: s.passportSub,
          status: s.status,
          priority: null,
          authority: 'AUTHORITATIVE',
          href: '/staff',
          action: 'open',
        });
      }
      return [okSource('privileged_assignment_expiration', events.length), events];
    } catch {
      return [unavailableSource('privileged_assignment_expiration', 'PRIVILEGE_READ_FAILED', 'Privileged assignment SoR could not be read'), []];
    }
  }
}
