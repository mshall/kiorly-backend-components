import { Inject, Injectable, Optional } from '@nestjs/common';
import { AuthUser, isFreshStepUp } from '../common/auth';
import { ApiError, badRequest, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { OUTBOX_DEAD_STATUSES } from '../outbox/outbox-public';
import { ZoneReads } from '../prisma/zone-reads';
import {
  AuthSessionService,
  DASHBOARDS, INTERNAL_ROLES, canAccessWorkspace, canOpenDashboard, dashboardsOf, explainEffectiveAccess, financeScopesOf, flagConsoleOf,
  internalRole, normalizeBrandKey, scopesOf, type Brand, type DashboardKey, type ProductScope,
} from '../auth/auth-public';
import { AuditIntegrityService } from './audit-integrity.service';
import { OwnerDashboardReads, dashboardReadApiError } from './owner-dashboard-reads';
import { AUDIT_CHAIN_KIORLY, AUDIT_CHAIN_READER, type AuditChainReader } from '../outbox/audit-chain/audit-chain-public';
import { ControlCenterJitService } from './control-center-jit.service';
import {
  breakGlassConstraints,
  enrichMigrationAccount,
  inventoryMigratableAccounts,
  isControlCenterBreakGlass,
  legacyBroadRetirementPlan,
  migrationRollbackNotes,
  SEC04_MIGRATION_POLICY_VERSION,
} from './control-center-migration';
import { controlCenterEnablement } from './control-center-enablement';
import { stripClinicalFieldsFromAdminResponse } from './control-center-clinical-deny';
import { allowedMarketsForRoles } from './control-center-p12';
import { ticketScopeFor, ticketScopeWhere } from './control-center-tickets';
import { shouldRevokePreviousHolder } from './control-center-offboard-access';
import { RESOURCE_PRODUCT, marketScopeWhere, resolveResourceMarkets, resourceScopeTuplesFor, type ResourceFamily } from './control-center-resource-scope';
import { scopeTuplesWhere } from '../common/assignment-scoped-query';
import {
  APPROVALS_INBOX_TAKE,
  campaignApprovalItem,
  flagItem,
  jitItem,
  partnerItem,
  planProposalItem,
  seoVersionItem,
  type ActionableApprovalItem,
} from './control-center-approvals';
import {
  adminSearchCategoriesForRoles,
  assertAdminSearchCategory,
  normalizeAdminSearchQuery,
  type AdminSearchCategory,
} from './control-center-admin-search';
import { ControlCenterReportingService } from './control-center-reporting.service';

/**
 * Internal back-office dashboards (3 Dec 2026). Aggregates only: counts, sums and references. No patient identifier is returned by any dashboard;
 * the support lookup answers with a masked status card. Every dashboard view, lookup and action is written to the AuditLog (and therefore sealed).
 * Figures whose source is not built yet are returned with `state: 'not_built'` (and the console says so) instead of a made-up zero.
 */
export interface Figure { key: string; value: number | string | null; tone?: 'ok' | 'warn' | 'danger'; unit?: 'minor' | 'percent' | 'days' }
export interface Row { key: string; primary: string; secondary?: string; end?: string }
export interface Section { id: string; to?: string; state?: 'ok' | 'not_built' | 'unavailable'; figures: Figure[]; rows?: Row[] }
export interface Dashboard { key: DashboardKey; brand: Brand; generatedAt: string; sections: Section[] }

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const tone = (n: number, warnAt = 1, dangerAt = Infinity): Figure['tone'] => (n >= dangerAt ? 'danger' : n >= warnAt ? 'warn' : 'ok');
const KIORLY_PRODUCT = { startsWith: 'kiorly' };
const CONTROL_SUPERS = new Set(['super_admin', 'platform_owner', 'marketplace_super_admin', 'business_super_admin']);
const STAFF_ROLES_OF = (brand: Brand) => INTERNAL_ROLES.filter((r) => r.brand === brand && !CONTROL_SUPERS.has(r.role)).map((r) => r.role);
const REVIEW_DUE_DAYS = 90;
/** Egypt PDPL / health-data obligations tracked manually until a compliance register exists (legal dashboard). */
const REG_CHECKLIST = ['pdpl_registration', 'dpo_appointed', 'cross_border_transfer', 'breach_notification_72h', 'health_data_licence', 'records_retention', 'dpa_with_partners', 'consent_texts_versioned'];

@Injectable()
export class InternalDashboardsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly zoneReads: ZoneReads,
    private readonly integrity: AuditIntegrityService,
    @Optional() private readonly jit?: ControlCenterJitService,
    @Optional() private readonly sessions?: AuthSessionService,
    @Optional() private readonly reporting?: ControlCenterReportingService,
    @Optional() @Inject(AUDIT_CHAIN_READER) private readonly auditChainReader?: AuditChainReader,
    @Optional() dashboardReads?: OwnerDashboardReads
  ) {
    this.dashboardReads = dashboardReads ?? new OwnerDashboardReads({ prisma: this.prisma });
  }

  private readonly dashboardReads: OwnerDashboardReads;

  /** Offboarding / seat move: a person who leaves a seat keeps no JIT elevation, no live marketplace session, and no reporting/export disclosure. */
  private async endAccessOf(
    actor: string,
    passportSub: string | null,
    reason: string,
  ): Promise<{ jitRevoked: number; sessionsRevoked: number; reportingRevoked?: { schedules: number; exports: number; artifactsDropped: number } }> {
    if (!passportSub) return { jitRevoked: 0, sessionsRevoked: 0 };
    const jitRevoked = this.jit ? await this.jit.revokeAllForGrantee(actor, passportSub, reason) : 0;
    const sessionsRevoked = this.sessions ? (await this.sessions.revokeAllForSub(passportSub)).count : 0;
    let reportingRevoked: { schedules: number; exports: number; artifactsDropped: number } | undefined;
    if (this.reporting) {
      reportingRevoked = await this.reporting.revokeDisclosureForPrincipal(actor, passportSub, reason);
    }
    return { jitRevoked, sessionsRevoked, ...(reportingRevoked ? { reportingRevoked } : {}) };
  }

  private audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({ data: { actor: u.sub, action, resource: 'InternalBackOffice', resourceId: resourceId ?? undefined, metadata: { roles: u.roles, ...metadata } as object } });
  }


  me(u: AuthUser) {
    const roles = u.roles.filter((r) => internalRole(r));
    const productScopes = scopesOf(u.roles);
    const ticketScope = ticketScopeFor(u);
    const workspaces = (['global', 'marketplace', 'business'] as const).filter((w) => canAccessWorkspace(u.roles, w));
    const flagConsole = flagConsoleOf(u.roles);
    const financeScopes = financeScopesOf(u.roles);
    return {
      sub: u.sub, roles,
      roleInfo: roles.map((r) => {
        const ir = internalRole(r)!;
        return { role: r, brand: ir.brand, productScope: ir.productScope, department: ir.department, stepUp: !!ir.stepUp, deprecated: !!ir.deprecated };
      }),
      dashboards: dashboardsOf(u.roles),
      productScopes,
      /** Support-ticket product scopes (may be broader than workspace scopes for platform_owner). */
      ticketProductScopes: ticketScope.productScopes,
      workspaces,
      flagConsole,
      financeScopes,
      effectivePermissions: {
        workspaces,
        productScopes,
        ticketProductScopes: ticketScope.productScopes,
        flagConsole,
        financeScopes,
        canMutateFlags: roles.some((r) => CONTROL_SUPERS.has(r)),
        canOpenMigrationPreview: roles.some((r) => CONTROL_SUPERS.has(r)),
        canSupportLookup: roles.some((r) => CONTROL_SUPERS.has(r) || r === 'support' || r === 'kiorly_support'),
        adminSearchCategories: adminSearchCategoriesForRoles(roles),
        breakGlass: isControlCenterBreakGlass(u.roles),
        /** §35: why this principal has access (role attribution; no Cartesian expansion). */
        explanation: explainEffectiveAccess(u.roles),
      },
      stepUpFresh: isFreshStepUp(u),
      controlCenter: controlCenterEnablement(),
      allowedMarkets: allowedMarketsForRoles(u.roles),
    };
  }

  /**
   * Unified pending-approvals inbox (Master Prompt §27): queue counts + actionable rows from
   * existing maker-checker SoR only. Decisions stay on domain APIs (paths on each row).
   * Never invents GMV or PHI; failed sources are omitted (state unavailable).
   */
  async approvalsInbox(u: AuthUser) {
    const items: Array<{ id: string; label: string; to: string; count: number; workspace: ProductScope }> = [];
    const pending: ActionableApprovalItem[] = [];
    const now = new Date();
    // Wave-1 resource ABAC: partner/lead (and nested campaign market) stay country-scoped.
    const markets = resolveResourceMarkets({ roles: u.roles });
    const marketWhere = marketScopeWhere(markets);
    const allow = (workspace: ProductScope) => canAccessWorkspace(u.roles, workspace) || isControlCenterBreakGlass(u.roles);
    const push = (id: string, label: string, to: string, count: number, workspace: ProductScope) => {
      // Product workspace filter: Marketplace seats never see Business-only inbox rows (and vice versa).
      if (!allow(workspace)) return;
      items.push({ id, label, to, count, workspace });
    };
    try {
      const [n, rows] = await Promise.all([
        this.prisma.flagChangeRequest.count({ where: { status: 'PENDING' } }),
        allow('global')
          ? this.prisma.flagChangeRequest.findMany({
            where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' }, take: APPROVALS_INBOX_TAKE,
            select: { id: true, flagKey: true, scope: true, scopeId: true, requestedBy: true, createdAt: true },
          })
          : Promise.resolve([]),
      ]);
      push('flag-requests', 'Flag change requests', '/flags', n, 'global');
      for (const r of rows) pending.push(flagItem(r, now));
    } catch { /* source unavailable */ }
    try {
      // Org registry counts/rows are market-scoped (EG-only admin must not see SA awaiting rows).
      const partnerWhere = { status: 'AWAITING_APPROVAL' as const, ...marketWhere };
      const [n, rows] = await Promise.all([
        this.zoneReads.of('PartnerConnection').count({ where: partnerWhere }),
        allow('business')
          ? this.zoneReads.of('PartnerConnection').findMany({
            where: partnerWhere, orderBy: { updatedAt: 'asc' }, take: APPROVALS_INBOX_TAKE,
            select: { id: true, kind: true, name: true, market: true, requestedBy: true, updatedAt: true, createdAt: true },
          })
          : Promise.resolve([]),
      ]);
      push('partner-approvals', 'Partner onboarding awaiting approval', '/partner-onboarding', n, 'business');
      for (const r of rows) pending.push(partnerItem(r, now));
    } catch { /* source unavailable */ }
    try {
      const [n, rows] = await Promise.all([
        this.zoneReads.of('KiorlyPlanPriceProposal').count({ where: { status: 'PENDING' } }),
        allow('business')
          ? this.zoneReads.of('KiorlyPlanPriceProposal').findMany({
            where: { status: 'PENDING' }, orderBy: { proposedAt: 'asc' }, take: APPROVALS_INBOX_TAKE,
            select: { id: true, product: true, planKey: true, marketCode: true, interval: true, amount: true, currency: true, proposedBy: true, proposedAt: true },
          })
          : Promise.resolve([]),
      ]);
      push('plan-proposals', 'Plan price proposals', '/kiorly-plans', n, 'business');
      for (const r of rows) pending.push(planProposalItem(r, now));
    } catch { /* source unavailable */ }
    try {
      const n = await this.prisma.outboxEvent.count({ where: { status: { in: [...OUTBOX_DEAD_STATUSES] } } }); // Q-715 slice 2: dead includes QUARANTINED
      push('outbox-dead', 'Outbox dead letters', '/outbox', n, 'global');
    } catch { /* source unavailable */ }
    try {
      const n = await this.zoneReads.of('Lead').count({ where: { status: 'NEW', ...marketWhere } });
      push('join-requests', 'New join requests', '/leads', n, 'business');
    } catch { /* source unavailable */ }
    try {
      const [n, rows] = await Promise.all([
        this.zoneReads.of('SeoSettingVersion').count({ where: { status: 'PENDING_APPROVAL' } }),
        allow('global')
          ? this.zoneReads.of('SeoSettingVersion').findMany({
            where: { status: 'PENDING_APPROVAL' }, orderBy: { createdAt: 'asc' }, take: APPROVALS_INBOX_TAKE,
            select: { id: true, surface: true, section: true, version: true, createdBy: true, createdAt: true },
          })
          : Promise.resolve([]),
      ]);
      push('seo-approvals', 'SEO settings awaiting approval', '/seo', n, 'global');
      for (const r of rows) pending.push(seoVersionItem(r, now));
    } catch { /* source unavailable */ }
    try {
      const campaignWhere = { decision: null, campaign: marketWhere };
      const [n, rows] = await Promise.all([
        this.zoneReads.of('GrowthCampaignApproval').count({ where: campaignWhere }),
        allow('marketplace')
          ? this.zoneReads.of('GrowthCampaignApproval').findMany({
            where: campaignWhere, orderBy: { requestedAt: 'asc' }, take: APPROVALS_INBOX_TAKE,
            select: {
              id: true, campaignId: true, kind: true, requestedBy: true, requestedAt: true, snapshotHash: true,
              campaign: { select: { name: true, market: true, key: true } },
            },
          })
          : Promise.resolve([]),
      ]);
      push('campaign-approvals', 'Growth campaign approvals', '/growth/approvals', n, 'marketplace');
      for (const r of rows) pending.push(campaignApprovalItem(r, now));
    } catch { /* source unavailable */ }
    try {
      // JIT approve/reject is break-glass-only; still show the queue count under global for owners.
      await this.jit?.sweepExpired?.();
      const jitWhere = { status: 'PENDING_APPROVAL' as const, revokedAt: null, expiresAt: { gt: now } };
      const [n, rows] = await Promise.all([
        this.prisma.controlCenterJitGrant.count({ where: jitWhere }),
        allow('global') && isControlCenterBreakGlass(u.roles)
          ? this.prisma.controlCenterJitGrant.findMany({
            where: jitWhere, orderBy: { createdAt: 'asc' }, take: APPROVALS_INBOX_TAKE,
            select: {
              id: true, granteeSub: true, requestedBy: true, requestedRoles: true, reason: true,
              scopeMarket: true, scopeProduct: true, createdAt: true,
            },
          })
          : Promise.resolve([]),
      ]);
      push('jit-approvals', 'JIT elevation requests', '/control-center/jit', n, 'global');
      for (const r of rows) pending.push(jitItem(r, now));
    } catch { /* source unavailable */ }
    try {
      const scope = ticketScopeFor(u);
      const n = await this.prisma.controlCenterSupportTicket.count({
        where: { AND: [ticketScopeWhere(scope), { status: { in: ['OPEN', 'IN_PROGRESS'] } }] },
      });
      // Tickets are SHARED (row ABAC); inbox workspace tag must be one the seat can open.
      const pushWs: ProductScope = scope.productScopes.includes('marketplace')
        ? 'marketplace'
        : scope.productScopes.includes('business')
          ? 'business'
          : 'global';
      push('support-tickets', 'Open support tickets', '/control-center/support', n, pushWs);
    } catch { /* source unavailable */ }
    pending.sort((a, b) => b.ageSeconds - a.ageSeconds);
    await this.audit(u, 'internal.approvals_inbox_viewed', null, {
      itemCount: items.length,
      total: items.reduce((a, x) => a + x.count, 0),
      actionable: pending.length,
      markets,
    });
    return {
      generatedAt: new Date().toISOString(),
      totalPending: items.reduce((a, x) => a + x.count, 0),
      items,
      /** Actionable maker-checker rows; decide via `decide.paths` on each domain API (no second SoR). */
      pending,
      viewerSub: u.sub,
    };
  }

  async dashboard(u: AuthUser, key: string, brandQ?: string): Promise<Dashboard> {
    if (!(DASHBOARDS as readonly string[]).includes(key)) throw notFound('DASHBOARD_NOT_FOUND', 'Unknown dashboard');
    const mine = dashboardsOf(u.roles).filter((d) => d.key === key);
    const brand = (normalizeBrandKey(brandQ) ?? mine[0]?.brand) as Brand | undefined;
    if (!brand || !canOpenDashboard(u.roles, key, brand)) throw forbidden('FORBIDDEN_DASHBOARD', 'This dashboard is not part of your role', { key, brand: brand ?? null });
    const k = key as DashboardKey;
    let sections: Section[];
    try { sections = await this.build(k, brand); } catch (e) { throw dashboardReadApiError(e); }
    await this.audit(u, 'internal.dashboard_viewed', `${brand}:${k}`, { key: k, brand });
    return { key: k, brand, generatedAt: new Date().toISOString(), sections };
  }

  private build(k: DashboardKey, b: Brand): Promise<Section[]> {
    switch (k) {
      case 'operations': return this.operations(b);
      case 'marketing': return this.marketing(b);
      case 'sales': return this.sales(b);
      case 'finance': return this.finance(b);
      case 'legal': return this.legal(b);
      case 'hr': return this.hr(b);
      case 'support': return this.support(b);
      case 'access-review': return this.accessReview(b);
    }
  }

  // ── Operations: partner onboarding queue, facility licence evidence, incidents, comms DLQ/outbox health, SLA breaches ──
  private async operations(b: Brand): Promise<Section[]> {
    const pc = await this.zoneReads.of('PartnerConnection').groupBy({ by: ['status'], _count: { _all: true } });
    const by = (s: string) => pc.find((r) => r.status === s)?._count._all ?? 0;
    const open = pc.filter((r) => !['LIVE', 'REJECTED'].includes(r.status)).reduce((a, r) => a + r._count._all, 0);
    const awaiting = await this.zoneReads.of('PartnerConnection').findMany({ where: { status: { notIn: ['LIVE', 'REJECTED'] } }, orderBy: { createdAt: 'asc' }, take: 5, select: { id: true, kind: true, market: true, status: true, createdAt: true } });
    const [labPending, imgExpiring, imgNoEvidence] = await Promise.all([
      this.zoneReads.of('LabFacilityRecord').count({ where: { verification: { not: 'VERIFIED' } } }),
      this.zoneReads.of('ImagingFacilityRecord').count({ where: { licenceValidUntil: { lt: new Date(Date.now() + 30 * DAY) } } }),
      this.zoneReads.of('ImagingFacilityRecord').count({ where: { licenceEvidenceRef: null } }),
    ]);
    const [outPending, outFailed, outDead, outStale, commFailed] = await Promise.all([
      this.prisma.outboxEvent.count({ where: { status: 'PENDING' } }), this.prisma.outboxEvent.count({ where: { status: 'FAILED' } }),
      this.prisma.outboxEvent.count({ where: { status: { in: [...OUTBOX_DEAD_STATUSES] } } }), this.prisma.outboxEvent.count({ where: { status: { in: ['PENDING', 'FAILED'] }, createdAt: { lt: new Date(Date.now() - 3_600_000) } } }),
      b === 'kiorly'
        ? this.dashboardReads.run({ kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: ago(1) })
        : this.dashboardReads.run({ kind: 'communicationFailedCount', productNotStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: ago(1) }),
    ]);
    const slaPartners = await this.zoneReads.of('PartnerConnection').count({ where: { status: { notIn: ['LIVE', 'REJECTED'] }, updatedAt: { lt: ago(5) } } });
    const slaLeads = b === 'kiorly' ? await this.zoneReads.of('Lead').count({ where: { status: 'NEW', createdAt: { lt: ago(2) } } }) : 0;
    const incidents = b === 'marketplace' ? await this.prisma.safetyAlert.count({ where: { status: { not: 'RESOLVED' } } }) : null;
    return [
      { id: 'partnerQueue', to: '/partner-onboarding', figures: [{ key: 'open', value: open }, { key: 'awaitingApproval', value: by('AWAITING_APPROVAL'), tone: tone(by('AWAITING_APPROVAL')) }, { key: 'changesRequested', value: by('CHANGES_REQUESTED') }],
        rows: awaiting.map((r) => ({ key: r.id, primary: `${r.kind} · ${r.market}`, secondary: r.status, end: r.createdAt.toISOString().slice(0, 10) })) },
      { id: 'licenceEvidence', to: '/lab-facilities', figures: [{ key: 'labUnverified', value: labPending, tone: tone(labPending) }, { key: 'imagingExpiring30d', value: imgExpiring, tone: tone(imgExpiring, 1, 1) }, { key: 'imagingNoEvidence', value: imgNoEvidence, tone: tone(imgNoEvidence) }] },
      ...(incidents === null ? [] : [{ id: 'incidents', to: '/safety', figures: [{ key: 'openIncidents', value: incidents, tone: tone(incidents, 1, 1) }] } as Section]),
      { id: 'commsHealth', to: '/comms', figures: [{ key: 'outboxPending', value: outPending }, { key: 'outboxFailed', value: outFailed, tone: tone(outFailed) }, { key: 'outboxDead', value: outDead, tone: tone(outDead, 1, 1) }, { key: 'commsFailed24h', value: commFailed, tone: tone(commFailed, 5, 50) }] },
      { id: 'slaBreaches', figures: [{ key: 'outboxStale1h', value: outStale, tone: tone(outStale, 1, 10) }, { key: 'partnersIdle5d', value: slaPartners, tone: tone(slaPartners) }, ...(b === 'kiorly' ? [{ key: 'joinRequestsUnanswered2d', value: slaLeads, tone: tone(slaLeads) } as Figure] : [])] },
    ];
  }

  // ── Marketing: SEO settings, campaigns, funnels, consented analytics, content ──
  private async marketing(b: Brand): Promise<Section[]> {
    const consents = await this.zoneReads.of('GrowthVisitorConsent').groupBy({ by: ['analytics'], where: { createdAt: { gt: ago(30) } }, _count: { _all: true } });
    const yes = consents.find((c) => c.analytics)?._count._all ?? 0; const all = consents.reduce((a, c) => a + c._count._all, 0);
    const analytics: Section = { id: 'consentedAnalytics', figures: [{ key: 'consentRate30d', value: all ? Math.round((yes / all) * 100) : null, unit: 'percent' }, { key: 'consentDecisions30d', value: all }] };
    const seoSettings: Section = { id: 'seoSettings', to: '/seo', figures: [{ key: 'seoSurface', value: b === 'kiorly' ? 'kiorly-site' : 'kiorly-marketplace' }] }; // the SEO settings page (versioned, maker-checker for robots and redirects)
    if (b === 'kiorly') {
      const funnel = await this.zoneReads.of('PartnerFunnelMark').groupBy({ by: ['stage'], _count: { _all: true } });
      const leads30 = await this.zoneReads.of('Lead').count({ where: { createdAt: { gt: ago(30) } } });
      return [seoSettings, { id: 'partnerFunnel', figures: funnel.map((f) => ({ key: `stage:${f.stage}`, value: f._count._all })) }, { id: 'joinRequests', to: '/leads', figures: [{ key: 'joinRequests30d', value: leads30 }] }, analytics];
    }
    const [camp, seo, seoFailing] = await Promise.all([
      this.zoneReads.of('GrowthCampaign').groupBy({ by: ['status'], _count: { _all: true } }),
      this.zoneReads.of('SeoQualityReport').aggregate({ _avg: { score: true }, _count: { _all: true } }),
      this.zoneReads.of('SeoQualityReport').count({ where: { score: { lt: 70 } } }),
    ]);
    return [
      seoSettings,
      { id: 'seoQuality', to: '/growth/seo', figures: [{ key: 'pagesChecked', value: seo._count._all }, { key: 'avgScore', value: seo._avg.score === null ? null : Math.round(seo._avg.score) }, { key: 'pagesBelow70', value: seoFailing, tone: tone(seoFailing, 1, 20) }] },
      { id: 'campaigns', to: '/growth/campaigns', figures: camp.map((c) => ({ key: `status:${c.status}`, value: c._count._all })) },
      analytics,
      { id: 'content', state: 'not_built', figures: [] },
    ];
  }

  // ── Sales: leads, pipeline, partner deals, commissions ──
  private async sales(b: Brand): Promise<Section[]> {
    const [pl, live30, claims] = await Promise.all([
      this.zoneReads.of('PartnerLead').groupBy({ by: ['status'], _count: { _all: true } }),
      this.zoneReads.of('PartnerConnection').count({ where: { status: 'LIVE', liveAt: { gt: ago(30) } } }),
      this.prisma.commissionClaim.groupBy({ by: ['collectionStatus', 'currency'], _sum: { amountMinor: true }, _count: { _all: true } }),
    ]);
    const leads: Section = b === 'kiorly'
      ? { id: 'leads', to: '/leads', figures: (await this.zoneReads.of('Lead').groupBy({ by: ['status'], _count: { _all: true } })).map((l) => ({ key: `status:${l.status}`, value: l._count._all })) }
      : { id: 'leads', figures: (await this.zoneReads.of('CorporateLead').groupBy({ by: ['status'], _count: { _all: true } })).map((l) => ({ key: `status:${l.status}`, value: l._count._all })) };
    return [
      leads,
      { id: 'pipeline', to: '/partner-leads', figures: pl.map((l) => ({ key: `status:${l.status}`, value: l._count._all })) },
      { id: 'partnerDeals', to: '/partner-onboarding', figures: [{ key: 'wentLive30d', value: live30 }] },
      { id: 'commissions', figures: claims.map((c) => ({ key: `collection:${c.collectionStatus}:${c.currency}`, value: c._sum.amountMinor ?? 0, unit: 'minor' as const })) },
    ];
  }

  // ── Finance: Kiorly Pay ledger, settlements, payouts, refunds, comms cost per message, reconciliation exceptions ──
  private async finance(b: Brand): Promise<Section[]> {
    const commWhere = b === 'kiorly' ? { product: KIORLY_PRODUCT } : { NOT: { product: KIORLY_PRODUCT } };
    const cost = await this.prisma.communicationAttempt.aggregate({ where: { at: { gt: ago(30) }, communication: commWhere }, _sum: { costMinor: true }, _count: { _all: true } });
    const costSection: Section = { id: 'commsCost', to: '/comms', figures: [{ key: 'attempts30d', value: cost._count._all }, { key: 'cost30d', value: cost._sum.costMinor ?? 0, unit: 'minor' }, { key: 'costPerMessage', value: cost._count._all ? Math.round((cost._sum.costMinor ?? 0) / cost._count._all) : null, unit: 'minor' }] };
    const claims = await this.prisma.commissionClaim.groupBy({ by: ['collectionStatus'], _sum: { amountMinor: true }, _count: { _all: true } });
    const commissionSection: Section = { id: 'commissions', to: '/commissions', figures: claims.map((c) => ({ key: `collection:${c.collectionStatus}`, value: c._sum.amountMinor ?? 0, unit: 'minor' as const })) };
    if (b === 'kiorly') return [commissionSection, costSection];
    const [tx30, payouts, refunds, lastSettle, recon] = await Promise.all([
      this.prisma.ledgerTx.count({ where: { createdAt: { gt: ago(30) } } }),
      this.prisma.payout.groupBy({ by: ['status'], _sum: { amountMinor: true }, _count: { _all: true } }),
      this.prisma.refund.groupBy({ by: ['status'], _sum: { amountMinor: true }, _count: { _all: true } }),
      this.prisma.pspSettlementFile.findFirst({ orderBy: { importedAt: 'desc' }, select: { psp: true, importedAt: true, lineCount: true, rejected: true } }),
      this.zoneReads.of('ReconciliationRun').findMany({ orderBy: { createdAt: 'desc' }, take: 5, select: { id: true, kind: true, status: true, discrepancies: true, createdAt: true } }),
    ]);
    const exceptions = recon.reduce((a, r) => a + (Array.isArray(r.discrepancies) ? r.discrepancies.length : 0), 0);
    return [
      { id: 'ledger', to: '/pay-ops', figures: [{ key: 'ledgerTx30d', value: tx30 }] },
      { id: 'settlements', to: '/reconciliation', figures: [{ key: 'lastSettlementLines', value: lastSettle?.lineCount ?? null }, { key: 'lastSettlementRejected', value: lastSettle?.rejected ?? null, tone: tone(lastSettle?.rejected ?? 0) }, { key: 'lastSettlementAt', value: lastSettle?.importedAt.toISOString().slice(0, 10) ?? null }] },
      { id: 'payouts', figures: payouts.map((p) => ({ key: `status:${p.status}`, value: p._sum.amountMinor ?? 0, unit: 'minor' as const })) },
      { id: 'refunds', figures: refunds.map((p) => ({ key: `status:${p.status}`, value: p._sum.amountMinor ?? 0, unit: 'minor' as const, tone: p.status === 'FAILED' ? tone(p._count._all) : undefined })) },
      costSection,
      { id: 'reconciliation', to: '/reconciliation', figures: [{ key: 'exceptions', value: exceptions, tone: tone(exceptions, 1, 1) }], rows: recon.map((r) => ({ key: r.id, primary: r.kind, secondary: r.status, end: r.createdAt.toISOString().slice(0, 10) })) },
      commissionSection,
    ];
  }

  // ── Legal / compliance: consents, DPA status, data-subject requests, audit seal verify, regulatory checklist ──
  private async legal(b: Brand): Promise<Section[]> {
    const [consents, dsr, dsrOverdue] = await Promise.all([
      this.prisma.consentRecord.groupBy({ by: ['purpose', 'granted'], _count: { _all: true } }),
      this.prisma.dataRequest.groupBy({ by: ['kind', 'status'], _count: { _all: true } }),
      this.prisma.dataRequest.count({ where: { status: { not: 'COMPLETED' }, requestedAt: { lt: ago(30) } } }),
    ]);
    // P12-30 (F-1 fixed): the auditSeal card reads the OWNER read op auditChain.latest({ chain: 'kiorly' }) through the injected owner chain reader; it never queries
    // AuditChainCheckpoint here (the old unfiltered findFirst mixed the `kiorly` and `comms` chains). Null only when the owner answered and chain `kiorly` has no
    // checkpoint yet. No reader bound, or the owner read fails (down/timeout/5xx -> AuditOwnerUnavailableError): explicit `unavailable` state, never null/0/[] as "never sealed".
    let seal: Section;
    if (!this.auditChainReader) {
      seal = { id: 'auditSeal', state: 'unavailable', figures: [] };
    } else {
      try {
        const cp = await this.auditChainReader.latest({ chain: AUDIT_CHAIN_KIORLY });
        seal = { id: 'auditSeal', figures: [{ key: 'lastSealSeq', value: cp?.seq ?? null }, { key: 'sealedUpTo', value: cp?.upToAt.toISOString().slice(0, 10) ?? null }] };
      } catch {
        seal = { id: 'auditSeal', state: 'unavailable', figures: [] };
      }
    }
    const checklist: Section = { id: 'regulatoryChecklist', figures: [], rows: REG_CHECKLIST.map((k) => ({ key: k, primary: k, secondary: 'manual' })) };
    const dpa: Section = { id: 'dpaStatus', state: 'not_built', figures: [] }; // no DPA register yet: shown as not built, never as zero
    if (b === 'kiorly') return [dpa, seal, checklist];
    return [
      { id: 'consents', figures: consents.map((c) => ({ key: `${c.purpose}:${c.granted ? 'granted' : 'withdrawn'}`, value: c._count._all })) },
      dpa,
      { id: 'dataSubjectRequests', figures: [...dsr.map((d) => ({ key: `${d.kind}:${d.status}`, value: d._count._all })), { key: 'overdue30d', value: dsrOverdue, tone: tone(dsrOverdue, 1, 1) }] },
      seal, checklist,
    ];
  }

  // ── HR: internal staff directory, roles, onboarding and offboarding, access reviews ──
  private async hr(b: Brand): Promise<Section[]> {
    const [byDept, recent, last] = await Promise.all([
      this.prisma.internalStaffMember.groupBy({ by: ['department', 'status'], where: { brand: b }, _count: { _all: true } }),
      this.prisma.internalStaffMember.findMany({ where: { brand: b }, orderBy: { updatedAt: 'desc' }, take: 6, select: { id: true, displayName: true, department: true, status: true, roles: true, updatedAt: true } }),
      this.prisma.internalAccessReview.findFirst({ where: { brand: b }, orderBy: { createdAt: 'desc' }, select: { createdAt: true, decision: true } }),
    ]);
    const active = byDept.filter((d) => d.status === 'ACTIVE').reduce((a, d) => a + d._count._all, 0);
    const days = last ? Math.floor((Date.now() - last.createdAt.getTime()) / DAY) : null;
    return [
      { id: 'staffDirectory', to: '/staff', figures: [{ key: 'activeStaff', value: active }, ...byDept.filter((d) => d.status === 'ACTIVE').map((d) => ({ key: `dept:${d.department}`, value: d._count._all }))],
        rows: recent.map((r) => ({ key: r.id, primary: r.displayName, secondary: `${r.department} · ${r.roles.join(', ')}`, end: r.status })) }, // internal staff names only, never patients
      { id: 'onboardingOffboarding', to: '/staff', figures: [{ key: 'offboarded', value: byDept.filter((d) => d.status === 'OFFBOARDED').reduce((a, d) => a + d._count._all, 0) }] },
      { id: 'accessReviews', to: '/access-review', figures: [{ key: 'daysSinceReview', value: days, unit: 'days', tone: days === null || days > REVIEW_DUE_DAYS ? 'danger' : 'ok' }, { key: 'lastDecision', value: last?.decision ?? null }] },
    ];
  }

  // ── Support: partner and patient tickets, safe lookups (no PHI by default) ──
  private async support(b: Brand): Promise<Section[]> {
    const lookup: Section = { id: 'safeLookup', to: '/support-lookup', figures: [] };
    const tickets: Section = { id: 'tickets', state: 'not_built', figures: [] }; // no ticket system yet: said plainly
    if (b === 'kiorly') {
      const [newLeads, changes] = await Promise.all([this.zoneReads.of('Lead').count({ where: { status: 'NEW' } }), this.zoneReads.of('PartnerConnection').count({ where: { status: 'CHANGES_REQUESTED' } })]);
      return [tickets, { id: 'partnerQueue', figures: [{ key: 'joinRequestsNew', value: newLeads, tone: tone(newLeads) }, { key: 'changesRequested', value: changes }] }, lookup];
    }
    const [unread, dsrOpen, commFailed] = await Promise.all([
      this.zoneReads.of('PartnerLead').count({ where: { status: 'NEW' } }),
      this.prisma.dataRequest.count({ where: { status: { not: 'COMPLETED' } } }),
      this.dashboardReads.run({ kind: 'communicationFailedCount', productNotStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: ago(1) }),
    ]);
    return [tickets, { id: 'queues', figures: [{ key: 'partnerLeadsNew', value: unread, tone: tone(unread) }, { key: 'dataRequestsOpen', value: dsrOpen }, { key: 'commsFailed24h', value: commFailed, tone: tone(commFailed, 5, 50) }] }, lookup];
  }

  // ── Access review (super admin and HR): role holders per brand, sign-ins nobody onboarded, review due ──
  private async accessReview(b: Brand): Promise<Section[]> {
    const staff = await this.prisma.internalStaffMember.findMany({ where: { brand: b, status: 'ACTIVE' }, select: { roles: true, passportSub: true } });
    const holders = STAFF_ROLES_OF(b).map((role) => ({ key: `role:${role}`, value: staff.filter((s) => s.roles.includes(role)).length }));
    const known = new Set(staff.map((s) => s.passportSub).filter(Boolean) as string[]);
    const brandRoles = new Set(STAFF_ROLES_OF(b));
    const signedIn = await this.zoneReads.of('OpsStaffContact').findMany({ select: { sub: true, roles: true } });
    const unknown = signedIn.filter((c) => c.roles.some((r) => brandRoles.has(r)) && !known.has(c.sub)).length;
    const last = await this.prisma.internalAccessReview.findFirst({ where: { brand: b }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
    const days = last ? Math.floor((Date.now() - last.createdAt.getTime()) / DAY) : null;
    return [
      { id: 'roleHolders', to: '/access-review', figures: holders },
      { id: 'reviewFindings', to: '/access-review', figures: [{ key: 'signInsNotInDirectory', value: unknown, tone: tone(unknown, 1, 1) }, { key: 'daysSinceReview', value: days, unit: 'days', tone: days === null || days > REVIEW_DUE_DAYS ? 'danger' : 'ok' }] },
    ];
  }

  // ── HR actions ──
  private hrBrandOf(u: AuthUser, brand: string): Brand {
    if (brand !== 'marketplace' && brand !== 'kiorly') throw badRequest('BRAND_INVALID', 'brand must be kiorly or kiorly');
    if (!canOpenDashboard(u.roles, 'hr', brand)) throw forbidden('FORBIDDEN_BRAND', 'Not your brand');
    return brand;
  }
  listStaff(u: AuthUser, brand: string) {
    const b = this.hrBrandOf(u, brand);
    return this.prisma.internalStaffMember.findMany({ where: { brand: b }, orderBy: [{ status: 'asc' }, { displayName: 'asc' }] });
  }

  /**
   * Control Center account migration dry-run (P0 / SEC-04). Lists directory + signed-in ops contacts that hold
   * legacy / Control Center roles with proposed flat roles + structured assignment bindings. Does not write Passport
   * or staff rows. Does not flip CONTROL_CENTER_LEGACY_BROAD_WORKSPACE (founder activation).
   */
  async controlCenterMigrationPreview(u: AuthUser) {
    if (!isControlCenterBreakGlass(u.roles) && !u.roles.includes('marketplace_super_admin') && !u.roles.includes('business_super_admin')) {
      throw forbidden('FORBIDDEN_ROLE', 'Control Center migration preview needs a Control Center super');
    }
    const legacyRoles = ['super_admin', 'platform_owner', 'marketplace_super_admin', 'business_super_admin', 'ops_admin', 'finance', 'support', 'growth_admin'];
    const [staff, contacts] = await Promise.all([
      this.prisma.internalStaffMember.findMany({
        where: { status: 'ACTIVE', roles: { hasSome: legacyRoles } },
        select: { id: true, brand: true, displayName: true, workEmail: true, roles: true, passportSub: true, status: true },
        take: 500,
      }),
      this.zoneReads.of('OpsStaffContact').findMany({
        where: { roles: { hasSome: legacyRoles } },
        select: { sub: true, roles: true, lastSeenAt: true },
        take: 500,
      }),
    ]);
    const directory = staff.map((s) => ({
      source: 'internalStaffMember' as const,
      ...s,
      ...enrichMigrationAccount(s.roles, { workEmail: s.workEmail, passportSub: s.passportSub ?? undefined }),
    }));
    const signedIn = contacts.map((c) => ({
      source: 'opsStaffContact' as const,
      passportSub: c.sub,
      roles: c.roles,
      updatedAt: c.lastSeenAt,
      ...enrichMigrationAccount(c.roles, { passportSub: c.sub }),
    }));
    const inventory = inventoryMigratableAccounts([
      ...staff.map((s) => ({ passportSub: s.passportSub, workEmail: s.workEmail, displayName: s.displayName, roles: s.roles })),
      ...contacts.map((c) => ({ passportSub: c.sub, workEmail: null, displayName: null, roles: c.roles })),
    ]);
    const expansions = [...directory, ...signedIn].filter((r) => r.mapping.privilegeExpansion).length;
    const needsFounder = [...directory, ...signedIn].filter((r) => r.mapping.requiresFounderDecision).length;
    await this.audit(u, 'internal.control_center_migration_preview', null, {
      directory: directory.length,
      signedIn: signedIn.length,
      privilegeExpansions: expansions,
      needsFounderDecision: needsFounder,
      policyVersion: SEC04_MIGRATION_POLICY_VERSION,
    });
    return {
      evidence: 'BUILT / FIXTURE_TESTED (SEC-04): dry-run only; Passport role grants stay in Passport until founder applies via trusted MigrationApproval (Account #59 / MAPR)',
      generatedAt: new Date().toISOString(),
      policyVersion: SEC04_MIGRATION_POLICY_VERSION,
      directory,
      signedIn,
      inventory,
      privilegeExpansionBlockedCount: expansions,
      needsFounderDecisionCount: needsFounder,
      legacyBroadRetirement: legacyBroadRetirementPlan(),
      breakGlass: breakGlassConstraints(),
      rollback: migrationRollbackNotes(),
      policy: {
        legacySuperAdmin:
          'SEC-04: do NOT auto-convert every historical super_admin into unrestricted platform_owner; founder-named holders only (HOLDERS.md / namedPlatformOwnerSubs)',
        marketplaceSuper: 'founder-named Marketplace operators only',
        businessSuper: 'founder-named Business operators only',
        opsAdmin: 'keep productScope=marketplace structured seat; do not auto-promote to marketplace_super_admin',
        finance: 'keep productScope=global structured seat (EG countries); never mint Business money scopes',
        support: 'keep productScope=marketplace structured seat',
        growthAdmin: 'keep productScope=marketplace structured seat',
        noPrivilegeExpansion: 'dry-run refuses mappings that mint marketplace_super_admin / business_super_admin or unnamed platform_owner',
        lastPlatformOwner: 'refuse batches that would leave zero platform_owner/super_admin',
        apply: 'Passport flat roles apply via trusted MigrationApproval (MAPR); marketplace FINAL-013 POST …/seat-assignments/apply materialises durable structured seats under the same MAPR (IdP tables untouched; elevation kill-switch)',
        sessions: 'after seat apply, invokeMigrationSessionRevocation → endMarketplaceAccess (reuse offboard hooks)',
        rollback: 're-grant prior roles via a new MAPR; set CONTROL_CENTER_LEGACY_BROAD_WORKSPACE=true only as temporary founder rollback — never flip false from this API',
      },
    };
  }
  async onboard(u: AuthUser, body: { brand?: string; displayName?: string; workEmail?: string; department?: string; roles?: string[]; passportSub?: string }) {
    const b = this.hrBrandOf(u, String(body?.brand ?? ''));
    const displayName = String(body?.displayName ?? '').trim().slice(0, 120); const workEmail = String(body?.workEmail ?? '').trim().toLowerCase();
    if (!displayName || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(workEmail)) throw badRequest('STAFF_INVALID', 'displayName and a work e-mail are required');
    const roles = [...new Set(Array.isArray(body?.roles) ? body.roles.map(String) : [])];
    const valid = STAFF_ROLES_OF(b);
    if (!roles.length || roles.some((r) => !valid.includes(r))) throw badRequest('ROLE_INVALID', `roles must be ${b} internal roles`, { allowed: valid });
    // HR never grants Control Center supers, and only break-glass may grant another HR role (no self-propagation of HR).
    if (roles.some((r) => r === 'hr' || r === 'kiorly_hr') && !isControlCenterBreakGlass(u.roles)) throw forbidden('FORBIDDEN_GRANT', 'Only a platform owner / legacy super admin grants an HR role');
    const department = String(body?.department ?? internalRole(roles[0])!.department);
    try {
      const row = await this.prisma.internalStaffMember.create({ data: { brand: b, department, displayName, workEmail, roles, passportSub: body?.passportSub?.trim() || null, onboardedBy: u.sub } });
      await this.audit(u, 'internal.staff_onboarded', row.id, { brand: b, department, roles });
      return row;
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw new ApiError(409, 'STAFF_EXISTS', 'This e-mail is already in the directory');
      throw e;
    }
  }
  async offboard(u: AuthUser, id: string, body: { reason?: string }) {
    const row = await this.prisma.internalStaffMember.findUnique({ where: { id } });
    if (!row) throw notFound('STAFF_NOT_FOUND', 'Not found');
    this.hrBrandOf(u, row.brand);
    const reason = String(body?.reason ?? '').trim().slice(0, 300);
    if (!reason) throw badRequest('REASON_REQUIRED', 'A reason is required');
    if (row.passportSub && row.passportSub === u.sub) throw forbidden('SELF_OFFBOARD', 'You cannot offboard yourself');
    if (row.status === 'OFFBOARDED') {
      // Residual revoke (idempotent) for rows offboarded before session/JIT wiring.
      const ended = await this.endAccessOf(u.sub, row.passportSub, `offboard revoke replay: ${reason}`);
      await this.audit(u, 'internal.staff_offboard_revoke_replay', id, { brand: row.brand, roles: row.roles, ...ended });
      return { ...row, ...ended };
    }
    const out = await this.prisma.internalStaffMember.update({ where: { id }, data: { status: 'OFFBOARDED', offboardedBy: u.sub, offboardedAt: new Date(), offboardReason: reason } });
    const ended = await this.endAccessOf(u.sub, row.passportSub, `offboarded: ${reason}`);
    await this.audit(u, 'internal.staff_offboarded', id, { brand: row.brand, roles: row.roles, ...ended });
    return { ...out, ...ended };
  }

  /**
   * Reassign a Control Center / internal **seat** (same workEmail) to a new person.
   * Keeps the seat e-mail and roles; updates displayName + passportSub. Passport role transfer
   * is separate: `POST /api/ops/control-center-seats/reassign` on Passport (platform_owner).
   */
  async reassignSeat(u: AuthUser, id: string, body: { displayName?: string; passportSub?: string; reason?: string }) {
    if (!isControlCenterBreakGlass(u.roles) && !u.roles.includes('marketplace_super_admin') && !u.roles.includes('business_super_admin')) {
      throw forbidden('FORBIDDEN', 'Only a Control Center super or platform owner reassigns a seat');
    }
    const row = await this.prisma.internalStaffMember.findUnique({ where: { id } });
    if (!row) throw notFound('STAFF_NOT_FOUND', 'Not found');
    this.hrBrandOf(u, row.brand);
    if (row.status !== 'ACTIVE') throw badRequest('STAFF_INACTIVE', 'Reassign only an ACTIVE seat; onboard a new row if needed');
    const reason = String(body?.reason ?? '').trim().slice(0, 300);
    if (!reason) throw badRequest('REASON_REQUIRED', 'A reason is required');
    const displayName = String(body?.displayName ?? '').trim().slice(0, 120);
    if (!displayName) throw badRequest('NAME_REQUIRED', 'displayName of the new holder is required');
    const passportSub = body?.passportSub?.trim() || null;
    if (passportSub && passportSub === u.sub) throw forbidden('SELF_REASSIGN', 'You cannot reassign a seat to yourself via this path');
    const previous = { displayName: row.displayName, passportSub: row.passportSub };
    const out = await this.prisma.internalStaffMember.update({
      where: { id },
      data: { displayName, passportSub },
    });
    const ended = shouldRevokePreviousHolder(row.passportSub, passportSub)
      ? await this.endAccessOf(u.sub, row.passportSub, `seat reassigned: ${reason}`)
      : { jitRevoked: 0, sessionsRevoked: 0 };
    await this.audit(u, 'internal.staff_seat_reassigned', id, {
      brand: row.brand, workEmail: row.workEmail, roles: row.roles, previous, reason, previousHolder: ended,
      passportHint: 'Also run Passport POST /api/ops/control-center-seats/reassign for the seat e-mail',
      cognitoRefreshRevoke: 'EXTERNAL — Passport/Cognito admin revoke not called from marketplace',
    });
    return { ...out, previous, previousHolder: ended, passportReassignRequired: true };
  }
  listReviews(u: AuthUser, brand: string) {
    const b = this.hrBrandOf(u, brand);
    return this.prisma.internalAccessReview.findMany({ where: { brand: b }, orderBy: { createdAt: 'desc' }, take: 20 });
  }
  async attestReview(u: AuthUser, body: { brand?: string; decision?: string; note?: string }) {
    const b = this.hrBrandOf(u, String(body?.brand ?? ''));
    const decision = body?.decision === 'CHANGES_REQUIRED' ? 'CHANGES_REQUIRED' : body?.decision === 'CONFIRMED' ? 'CONFIRMED' : null;
    if (!decision) throw badRequest('DECISION_INVALID', 'decision must be CONFIRMED or CHANGES_REQUIRED');
    const snapshot = await this.accessReview(b);
    const row = await this.prisma.internalAccessReview.create({ data: { brand: b, reviewer: u.sub, decision, note: body?.note?.toString().slice(0, 500) || null, snapshot: snapshot as object } });
    await this.audit(u, 'internal.access_review_attested', row.id, { brand: b, decision });
    return row;
  }

  // ── Legal action: verify the audit seal (step-up) ──
  async sealVerify(u: AuthUser) {
    const r = await this.integrity.verify();
    await this.audit(u, 'internal.audit_seal_verified', null, { ok: (r as { ok?: boolean }).ok ?? null });
    return r;
  }

  // ── Support: masked lookup by a reference (never a name, phone or national id) ──
  async lookup(u: AuthUser, refQ: string) {
    const ref = String(refQ ?? '').trim();
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(ref)) throw badRequest('REF_INVALID', 'Use a booking, order, payment, join-request or partner reference');
    const card = await this.maskedReferenceCard(u, ref);
    await this.audit(u, 'internal.support_lookup', ref, { found: !!card });
    if (!card) throw notFound('REF_NOT_FOUND', 'No record with this reference');
    // Defense in depth: allow-list strip (Scenario H / MP-P0-07) — never clinical fields.
    return stripClinicalFieldsFromAdminResponse({ ref, ...card, masked: true });
  }

  private async maskedReferenceCard(u: AuthUser, ref: string): Promise<Record<string, unknown> | null> {
    const kiorlyOnly = u.roles.some((r) => r.startsWith('kiorly_') || r === 'business_super_admin') && !isControlCenterBreakGlass(u.roles) && !u.roles.includes('marketplace_super_admin');
    if (!kiorlyOnly && ref.startsWith('kx_bk_')) {
      const r = await this.zoneReads.of('BookingIntent').findUnique({ where: { id: ref }, select: { status: true, channel: true, startsAt: true } });
      if (r) return { kind: 'booking', status: r.status, channel: r.channel, date: r.startsAt.toISOString().slice(0, 10) };
      return null;
    }
    if (!kiorlyOnly && ref.startsWith('kx_ph_')) {
      const r = await this.zoneReads.of('PharmacyOrder').findUnique({ where: { id: ref }, select: { status: true, createdAt: true } });
      if (r) return { kind: 'pharmacy_order', status: r.status, date: r.createdAt.toISOString().slice(0, 10) };
      return null;
    }
    if (!kiorlyOnly && ref.startsWith('pay_')) {
      const r = await this.prisma.paymentIntent.findUnique({ where: { id: ref }, select: { status: true, amountMinor: true, currency: true } });
      if (r) return { kind: 'payment', status: r.status, amountMinor: r.amountMinor, currency: r.currency };
      return null;
    }
    const l = await this.zoneReads.of('Lead').findFirst({ where: { ref }, select: { status: true, providerType: true, market: true } });
    if (l) return { kind: 'join_request', status: l.status, providerType: l.providerType, market: l.market };
    const c = await this.zoneReads.of('PartnerConnection').findUnique({ where: { id: ref }, select: { status: true, kind: true, market: true } });
    if (c) return { kind: 'partner', status: c.status, partnerKind: c.kind, market: c.market };
    return null;
  }

  /**
   * Permission-aware Control Center admin search (Wave 3).
   * Categories are decided from roles before any query; markets from seat ABAC; results capped and masked.
   * Never accepts phone/national-id shaped queries; never returns clinical fields or encrypted contact blobs.
   */
  async adminSearch(u: AuthUser, qRaw: string, categoryRaw?: string) {
    const normalized = normalizeAdminSearchQuery(qRaw);
    if (!normalized.ok) throw badRequest(normalized.reason, 'Use a short alphanumeric query; never a phone or national id');
    let category: AdminSearchCategory | 'all';
    try {
      category = assertAdminSearchCategory(u.roles, categoryRaw);
    } catch (e) {
      const err = e as { code?: string; allowed?: string[]; requested?: string };
      throw forbidden(err.code ?? 'FORBIDDEN_SEARCH_CATEGORY', 'Category not permitted for this seat', {
        allowed: err.allowed, requested: err.requested,
      });
    }
    const allowedCats = adminSearchCategoriesForRoles(u.roles);
    const markets = allowedMarketsForRoles(u.roles);
    const ticketScope = ticketScopeFor(u);
    const run = (c: AdminSearchCategory) => category === 'all' || category === c;
    const take = 8;
    const q = normalized.q;
    const results: Array<{ category: AdminSearchCategory; id: string; title: string; subtitle?: string; meta?: Record<string, string> }> = [];

    if (run('reference') && allowedCats.includes('reference') && /^[A-Za-z0-9_-]{4,64}$/.test(q)) {
      const card = await this.maskedReferenceCard(u, q);
      if (card) {
        results.push({
          category: 'reference',
          id: q,
          title: String(card.kind ?? 'reference'),
          subtitle: String(card.status ?? ''),
          meta: Object.fromEntries(Object.entries(card).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, String(v)])),
        });
      }
    }

    // CC-SUP-002 / FINAL-GAP-03: partner / lead search is bounded by assignment tuples for that product family
    // (role workspace gate + assignmentCoversProduct; market only on these models, so org-/tenant-restricted
    // seats match none). Legacy-synthesized seats stay product-unbound via the shared SEC-01 helper.
    // Empty covering seats short-circuit (do not rely on Prisma `{ OR: [] }` next to a top-level search `OR`).
    const familyScope = (family: ResourceFamily) => resourceScopeTuplesFor({
      roles: u.roles,
      assignments: u.assignments,
      family,
      roleCanAccess: (role) => canAccessWorkspace([role], RESOURCE_PRODUCT[family]),
    });

    if (run('partners') && allowedCats.includes('partners')) {
      const partnerScope = familyScope('partner_connections');
      if (partnerScope.tuples.length && partnerScope.markets.length) {
        const rows = await this.zoneReads.of('PartnerConnection').findMany({
          where: {
            market: { in: partnerScope.markets.filter((m) => markets.includes(m)) },
            AND: [scopeTuplesWhere(partnerScope.tuples, { country: 'market' })],
            OR: [
              { id: { contains: q, mode: 'insensitive' } },
              { name: { contains: q, mode: 'insensitive' } },
              { orgRef: { contains: q, mode: 'insensitive' } },
            ],
          },
          select: { id: true, name: true, kind: true, status: true, market: true },
          take,
          orderBy: { updatedAt: 'desc' },
        });
        for (const r of rows) {
          results.push({
            category: 'partners',
            id: r.id,
            title: r.name,
            subtitle: `${r.kind} · ${r.status}`,
            meta: { market: r.market, kind: r.kind, status: r.status },
          });
        }
      }
    }

    if (run('leads') && allowedCats.includes('leads')) {
      const leadScope = familyScope('leads');
      if (leadScope.tuples.length && leadScope.markets.length) {
        const rows = await this.zoneReads.of('Lead').findMany({
          where: {
            market: { in: leadScope.markets.filter((m) => markets.includes(m)) },
            AND: [scopeTuplesWhere(leadScope.tuples, { country: 'market' })],
            OR: [
              { ref: { contains: q, mode: 'insensitive' } },
              { id: { contains: q, mode: 'insensitive' } },
              { legalName: { contains: q, mode: 'insensitive' } },
            ],
          },
          select: { id: true, ref: true, status: true, providerType: true, market: true, legalName: true },
          take,
          orderBy: { updatedAt: 'desc' },
        });
        for (const r of rows) {
          // legalName is an org/trade name on join requests — not a patient identifier.
          results.push({
            category: 'leads',
            id: r.id,
            title: r.ref,
            subtitle: `${r.providerType} · ${r.status}`,
            meta: { market: r.market, legalName: r.legalName.slice(0, 80), status: r.status },
          });
        }
      }
    }

    if (run('tickets') && allowedCats.includes('tickets')) {
      const rows = await this.prisma.controlCenterSupportTicket.findMany({
        where: {
          AND: [
            ticketScopeWhere(ticketScope),
            {
              OR: [
                { id: { contains: q, mode: 'insensitive' } },
                { subject: { contains: q, mode: 'insensitive' } },
                { ref: { contains: q, mode: 'insensitive' } },
              ],
            },
          ],
        },
        select: { id: true, subject: true, status: true, market: true, ref: true, priority: true, productScope: true },
        take,
        orderBy: { updatedAt: 'desc' },
      });
      for (const r of rows) {
        results.push({
          category: 'tickets',
          id: r.id,
          title: r.subject.slice(0, 120),
          subtitle: `${r.status} · ${r.priority}`,
          meta: { market: r.market, ...(r.ref ? { ref: r.ref } : {}), status: r.status },
        });
      }
    }

    if (run('staff') && allowedCats.includes('staff')) {
      const brands: Brand[] = isControlCenterBreakGlass(u.roles)
        ? ['marketplace', 'kiorly']
        : u.roles.some((r) => r === 'business_super_admin' || r.startsWith('kiorly_'))
          ? ['kiorly']
          : ['marketplace'];
      const rows = await this.prisma.internalStaffMember.findMany({
        where: {
          brand: { in: brands },
          OR: [
            { displayName: { contains: q, mode: 'insensitive' } },
            { workEmail: { contains: q, mode: 'insensitive' } },
            { id: { contains: q, mode: 'insensitive' } },
          ],
        },
        select: { id: true, displayName: true, workEmail: true, brand: true, department: true, status: true },
        take,
        orderBy: { displayName: 'asc' },
      });
      for (const r of rows) {
        results.push({
          category: 'staff',
          id: r.id,
          title: r.displayName,
          subtitle: `${r.brand} · ${r.department} · ${r.status}`,
          meta: { workEmail: r.workEmail, brand: r.brand, status: r.status },
        });
      }
    }

    await this.audit(u, 'internal.admin_search', null, {
      qLen: q.length,
      category,
      allowedCats,
      markets,
      ticketProductScopes: ticketScope.productScopes,
      resultCount: results.length,
      // Never log the raw query when it might contain free text — only length + category.
    });

    return {
      q,
      category,
      allowedCategories: allowedCats,
      markets,
      ticketProductScopes: ticketScope.productScopes,
      // Cap total payload; never expose unrestricted totals (no facet counts).
      results: results.slice(0, 24),
      masked: true,
    };
  }
}
