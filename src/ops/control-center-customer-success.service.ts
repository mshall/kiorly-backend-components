import { Injectable, Inject, Optional } from '@nestjs/common';
import { AuthUser } from '../common/auth';
import { ApiError, badRequest, forbidden, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { assignmentFromJitScope, assignmentsFromLegacyRoles, isAssignmentEffective, type RoleAssignment } from '../auth/assignments-public';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { OwnerDashboardReads, dashboardReadApiError } from './owner-dashboard-reads';
import { healthScore } from '../common/provider-health';
import { assertControlCenterCapability } from './control-center-enablement-guard';
import { assertTicketInScope, supportTicketFreeTextBlocked, supportTicketFreeTextWarnings, ticketScopeFor } from './control-center-tickets';
import {
  CS_ACCOUNT_DB_FIELDS,
  CS_APPLICATION_DB_FIELDS,
  CS_CONNECTION_DB_FIELDS,
  csAssigneeOrgInScope,
  CS_REGISTRY_INDEX_DB_FIELDS,
  csOrgRowInScope,
  csPrefetchOrgRefIn,
  csRecordPrefetchWhere,
  csScopeFor,
  deploymentSupportedMarkets,
  type CsPortfolioScopeMeta,
  type CsScope,
} from './control-center-customer-success-scope';
import { scopeDimensionUnion, scopeTuplesWhere } from '../common/assignment-scoped-query';
import {
  CS_OPEN_STATUSES, CS_REPORT_KINDS, CS_TASK_WRITE_ROLES, CS_THRESHOLDS, INDICATOR_CATALOGUE, MILESTONES, ORG_REF_RE,
  adoptionOf, buildReport, csCapabilities, customerSuccessDenial, filterRows, indicatorsFor, isOverdue, milestonesFor, onboardingProgress,
  orgRow, parseAccountPatch, parseNewTask, planTaskPatch, portfolioSummary, productAdoptionFactsFromCs, renewalsOf, sortRows, taskCounters, toCsv,
  CUSTOMER_HEALTH_DEFINITION, customerHealthRuleText, computeCustomerHealth,
  type CsCapabilities, type CsOrgFacts, type CsReportKind, type RowFilter, type SevereCustomerHealthEvent,
} from './control-center-customer-success';
import {
  PRODUCT_ADOPTION_ENABLE_ENV, VERTICAL_MILESTONE_DEFINITIONS, buildAdoptionReport, checkStatusOf,
  productAdoptionDenial, productAdoptionEnabled, projectProductAdoption, readinessCountsOf, verticalMilestoneCatalogue,
} from './control-center-product-adoption';
import {
  adoptionReadsToPartnerPayload,
  enrichProductAdoptionWithPartnerSignals,
} from './product-adoption-partner-enrichment';
import { ProductPartnerReadClient } from './product-billing-projection.client';
import { isSyntheticUsageOrg } from './active-usage';
import { MARKETPLACE_OWNED_ACCESS, type MarketplaceOwnedAccess } from '../common/ports/owner-reads.port';

const DAY = 86_400_000;
const ACTIVE_BOOKING = ['CONFIRMED', 'CHECKED_IN', 'COMPLETED'];
const EXCLUDED_APP = ['REJECTED', 'WITHDRAWN', 'EXPIRED'];
const OPEN_TICKET = ['OPEN', 'IN_PROGRESS'];
const CONNECTION_RANK: Record<string, number> = { LIVE: 0, APPROVED: 1, AWAITING_APPROVAL: 2, IN_REVIEW: 3, CHANGES_REQUESTED: 4, SUBMITTED: 5, PAUSED: 6 };
const MAX_ORGS = 2000;
const PROVIDER_LISTING_PAGE = 500;
/** D-71 severe override sources. Only ACTIVE rows are passed to the canonical health definition. */
const ACTIVE_SAFETY_CASE_STATUSES = ['OPEN', 'INVESTIGATING', 'ACTION_PROPOSED'];
const SEVERE_SAFETY_CASE_SEVERITIES = ['HIGH', 'CRITICAL'];
const ACTIVE_INCIDENT_STATUSES = ['DECLARED', 'INVESTIGATING', 'IDENTIFIED', 'MITIGATED'];
const SEVERE_INCIDENT_SEVERITIES = ['SEV1', 'SEV2'];

type SevereSafetyCaseRow = { id: string; tenantId: string | null; organizationId: string | null; severity: string };
type SevereIncidentRow = { id: string; severity: string; markets: string[] };

/**
 * D-71: turn active source rows into normalised severe events per organisation.
 * SAFETY: a HIGH/CRITICAL Trust & Safety case linked by tenantId (orgRef) or canonical organizationId.
 * RELIABILITY: an active SEV1 (-> CRITICAL) / SEV2 (-> HIGH) incident whose markets include the org market.
 * Deterministic: events are deduplicated by kind|severity|ref inside each org.
 */
function severeHealthEventsByOrg(
  orgRefs: readonly string[],
  marketOf: (orgRef: string) => string,
  canonicalOf: ReadonlyMap<string, string>,
  safetyCases: readonly SevereSafetyCaseRow[],
  incidents: readonly SevereIncidentRow[],
): Map<string, SevereCustomerHealthEvent[]> {
  const orgSet = new Set(orgRefs);
  const byCanonical = new Map<string, string[]>();
  for (const orgRef of orgRefs) {
    const canonical = canonicalOf.get(orgRef);
    if (!canonical) continue;
    const list = byCanonical.get(canonical) ?? [];
    list.push(orgRef);
    byCanonical.set(canonical, list);
  }
  const perOrg = new Map<string, Map<string, SevereCustomerHealthEvent>>();
  const add = (orgRef: string, event: SevereCustomerHealthEvent) => {
    const bucket = perOrg.get(orgRef) ?? new Map<string, SevereCustomerHealthEvent>();
    bucket.set(`${event.kind}|${event.severity}|${event.ref}`, event);
    perOrg.set(orgRef, bucket);
  };
  for (const c of safetyCases) {
    const event: SevereCustomerHealthEvent = {
      ref: c.id,
      kind: 'SAFETY',
      severity: c.severity === 'CRITICAL' ? 'CRITICAL' : 'HIGH',
    };
    if (c.tenantId && orgSet.has(c.tenantId)) add(c.tenantId, event);
    if (c.organizationId) for (const orgRef of byCanonical.get(c.organizationId) ?? []) add(orgRef, event);
  }
  for (const inc of incidents) {
    const event: SevereCustomerHealthEvent = {
      ref: inc.id,
      kind: 'RELIABILITY',
      severity: inc.severity === 'SEV1' ? 'CRITICAL' : 'HIGH',
    };
    for (const orgRef of orgRefs) {
      if (inc.markets.includes(marketOf(orgRef))) add(orgRef, event);
    }
  }
  return new Map([...perOrg.entries()].map(([orgRef, bucket]) => [orgRef, [...bucket.values()]]));
}

type LoadFactsBundle = { facts: CsOrgFacts[]; portfolioScope: CsPortfolioScopeMeta };

/** Lightweight org rows for Provider 360 registry index / DB-side pagination (R10-16). */
export type CsOrgIndexRow = {
  orgRef: string;
  market: string;
  product: string | null;
  name: string | null;
  nameAr: string | null;
  canonicalOrgId: string | null;
  ownerSub: string | null;
};

export type LoadOrgIndexBundle = {
  organisations: CsOrgIndexRow[];
  portfolioScope: CsPortfolioScopeMeta;
};

/** Registry classification row: index identity + CS facts assembled from indexed SoR reads. */
export type CsRegistryIndexRow = CsOrgIndexRow & { facts: CsOrgFacts };

type AppRecord = {
  verticals?: string[]; status?: string; lastActivityAt?: string; createdAt?: string;
  tasks?: Record<string, { mandatory?: boolean; status?: string }>;
  facts?: NonNullable<CsOrgFacts['application']>['facts'];
  history?: Array<{ at?: string; kind?: string; to?: string }>;
};

const stepsOf = (readiness: unknown): Array<{ key: string; status: string }> => {
  const s = (readiness as { steps?: unknown } | null)?.steps;
  return Array.isArray(s) ? s.filter((x): x is { key: string; status: string } => !!x && typeof x.key === 'string' && typeof x.status === 'string').slice(0, 60) : [];
};
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/**
 * Kiorly for Business Customer Success Center. Reads the existing systems of record (provider applications, partner connections, listings, bookings,
 * provider-success signals, support tickets, identity mappings, vertical booking / inbound integration metadata) and keeps only Customer Success's own
 * state (ownership, CS-recorded dates, tasks and escalations). OPS-02 product adoption projections are embedded when
 * CONTROL_CENTER_PRODUCT_ADOPTION_ENABLED=true (also OFF by default). Every route is OFF until CONTROL_CENTER_CUSTOMER_SUCCESS_ENABLED=true; writes also
 * honour the Control Center admin-writes kill switch.
 * Scope: Business product family, assignment-preserving markets (SEC-03) and, when Passport sends structured assignments, organisations / tenants.
 */
@Injectable()
export class ControlCenterCustomerSuccessService {
  constructor(
    private readonly prisma: PrismaService, @Inject(MARKETPLACE_OWNED_ACCESS) private readonly marketplaceAccess: MarketplaceOwnedAccess,
    private readonly partners: ProductPartnerReadClient,
    private readonly zoneReads: ZoneReads,
    @Optional() dashboardReads?: OwnerDashboardReads
  ) {
    this.dashboardReads = dashboardReads ?? new OwnerDashboardReads({ prisma: this.prisma });
  }

  private readonly dashboardReads: OwnerDashboardReads;

  private assertEnabled() {
    const d = customerSuccessDenial();
    if (d) throw forbidden(d.code, d.message, { key: d.key, scope: d.scope });
  }

  private caps(u: AuthUser, need: keyof CsCapabilities): CsCapabilities {
    const c = csCapabilities(u.roles);
    if (!c[need]) throw forbidden('FORBIDDEN_ROLE', 'Insufficient role for this Customer Success action', { capability: need });
    return c;
  }

  /**
   * FINAL-012 / SEC-03: complete assignment tuples only — never
   * flat-role market helpers or ownership-id union filters (Cartesian risk).
   * Customer Success is Business-workspace only → product=business via csScopeFor.
   */
  private scopeOf(u: AuthUser): CsScope {
    return csScopeFor(u);
  }

  private audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({ data: { actor: u.sub, action, resource: 'customer-success', resourceId: resourceId ?? undefined, metadata: metadata as object } });
  }

  /** Paginated LIVE listing projection for tenant ids — no silent row cap. */
  private async liveListingMetaForTenants(tenantIds: readonly string[]) {
    if (!tenantIds.length) return [] as Array<{ tenantId: string | null; minFeeMinor: number | null; nextSlotAt: Date | null }>;
    const out: Array<{ tenantId: string | null; minFeeMinor: number | null; nextSlotAt: Date | null }> = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.zoneReads.of('Provider').findMany({
        where: { tenantId: { in: [...tenantIds] }, status: 'LIVE' },
        select: { id: true, tenantId: true, minFeeMinor: true, nextSlotAt: true },
        orderBy: { id: 'asc' },
        take: PROVIDER_LISTING_PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      out.push(...page.map((p) => ({ tenantId: p.tenantId, minFeeMinor: p.minFeeMinor, nextSlotAt: p.nextSlotAt })));
      if (page.length < PROVIDER_LISTING_PAGE) break;
      cursor = page[page.length - 1]!.id;
    }
    return out;
  }

  /** Normalize single / multi orgRef restriction for prefetch. */
  private onlyOpts(only?: string | readonly string[]): { orgRef?: string; orgRefIn?: string[] | null } {
    if (only == null) return {};
    if (typeof only === 'string') return { orgRef: only };
    const refs = [...new Set(only.filter((x) => typeof x === 'string' && x.length > 0))];
    return { orgRefIn: refs.length ? refs : ['__none__'] };
  }

  /**
   * Assignment-preserving org index over applications / connections / CS accounts + Passport mappings.
   * No bookings, signals, tickets, or listing enrichment — used for R10-16 registry pagination.
   */
  private async loadOrgIndex(
    scope: CsScope,
    only?: string | readonly string[],
    opts: { uncapped?: boolean } = {},
  ): Promise<LoadOrgIndexBundle> {
    const empty: LoadOrgIndexBundle = { organisations: [], portfolioScope: { matchedOrgs: 0, capped: false, cap: MAX_ORGS } };
    if (!scope.tuples.length) return empty;

    const orgUnion = scopeDimensionUnion(scope.tuples, 'organization');
    const canonicalLocalIds =
      orgUnion === null
        ? null
        : orgUnion.length
          ? [...new Set(
            (await this.prisma.identityMapping.findMany({
              where: { entityType: 'ORGANIZATION', status: 'ACTIVE', canonicalId: { in: orgUnion } },
              select: { localId: true },
            })).map((m) => m.localId),
          )]
          : [];
    const restrict = this.onlyOpts(only);
    const orgRefIn = restrict.orgRef || restrict.orgRefIn ? (restrict.orgRefIn ?? null) : csPrefetchOrgRefIn(scope, canonicalLocalIds);
    const prefetch = { orgRef: restrict.orgRef, orgRefIn: restrict.orgRef ? null : orgRefIn };
    const appWhere = csRecordPrefetchWhere(scope, CS_APPLICATION_DB_FIELDS, prefetch);
    const connWhere = csRecordPrefetchWhere(scope, CS_CONNECTION_DB_FIELDS, prefetch);
    const accountWhere = csRecordPrefetchWhere(scope, CS_ACCOUNT_DB_FIELDS, prefetch);

    const [apps, conns, accounts] = await Promise.all([
      this.zoneReads.of('ProviderApplication').findMany({
        where: appWhere,
        select: { orgRef: true, countryCode: true, status: true, record: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        distinct: ['orgRef'],
      }),
      this.zoneReads.of('PartnerConnection').findMany({
        where: connWhere,
        select: { orgRef: true, kind: true, name: true, nameAr: true, market: true, status: true },
      }),
      this.marketplaceAccess.customerSuccessAccount().findMany({
        where: accountWhere,
        select: { orgRef: true, market: true, ownerSub: true },
      }),
    ]);
    const appOf = new Map<string, (typeof apps)[number]>();
    for (const a of apps) if (!appOf.has(a.orgRef)) appOf.set(a.orgRef, a);
    const connOf = new Map<string, (typeof conns)[number]>();
    for (const c of conns) {
      if (c.status === 'REJECTED') continue;
      const cur = connOf.get(c.orgRef);
      if (!cur || (CONNECTION_RANK[c.status] ?? 9) < (CONNECTION_RANK[cur.status] ?? 9)) connOf.set(c.orgRef, c);
    }
    const accountOf = new Map(accounts.map((a) => [a.orgRef, a]));
    const universe = new Set<string>([
      ...[...appOf.values()].filter((a) => !EXCLUDED_APP.includes(a.status)).map((a) => a.orgRef),
      ...connOf.keys(),
      ...accountOf.keys(),
    ]);
    const marketOf = (o: string) => (connOf.get(o)?.market ?? appOf.get(o)?.countryCode ?? accountOf.get(o)?.market ?? 'EG').toUpperCase();
    const candidates = [...universe].filter((o) => scope.markets.includes(marketOf(o)));
    const mappings = candidates.length
      ? await this.prisma.identityMapping.findMany({
          where: { entityType: 'ORGANIZATION', status: 'ACTIVE', localId: { in: candidates } },
          select: { localId: true, canonicalId: true },
        })
      : [];
    const canonicalOf = new Map<string, string>();
    for (const m of mappings) if (!canonicalOf.has(m.localId)) canonicalOf.set(m.localId, m.canonicalId);
    const matchedOrgs = candidates.filter((o) =>
      csOrgRowInScope(scope, { orgRef: o, market: marketOf(o), canonicalOrgId: canonicalOf.get(o) ?? null }),
    );
    const portfolioScope: CsPortfolioScopeMeta = {
      matchedOrgs: matchedOrgs.length,
      capped: opts.uncapped ? false : matchedOrgs.length > MAX_ORGS,
      cap: MAX_ORGS,
    };
    const orgRefs = opts.uncapped ? matchedOrgs.sort() : matchedOrgs.sort().slice(0, MAX_ORGS);
    const canonicalIds = [...new Set(orgRefs.map((o) => canonicalOf.get(o)).filter((x): x is string => !!x))];
    const orgs = canonicalIds.length
      ? await this.zoneReads.of('MasterOrganization').findMany({
          where: { id: { in: canonicalIds } },
          select: { id: true, legalName: true, legalNameAr: true },
        })
      : [];
    const orgName = new Map(orgs.map((o) => [o.id, o]));
    const organisations: CsOrgIndexRow[] = orgRefs.map((orgRef) => {
      const a = appOf.get(orgRef);
      const c = connOf.get(orgRef);
      const acc = accountOf.get(orgRef);
      const canonical = canonicalOf.get(orgRef) ?? null;
      const rec = (a?.record ?? {}) as AppRecord;
      const legal = canonical ? orgName.get(canonical) : undefined;
      return {
        orgRef,
        market: marketOf(orgRef),
        product: c?.kind ?? rec.verticals?.[0] ?? null,
        name: c?.name ?? legal?.legalName ?? null,
        nameAr: c?.nameAr ?? legal?.legalNameAr ?? null,
        canonicalOrgId: canonical,
        ownerSub: acc?.ownerSub ?? null,
      };
    });
    return { organisations, portfolioScope };
  }

  /** Facts per in-scope organisation. With `only`, restrict to that org (or set); unknown / out of scope look the same (empty). */
  private async loadFacts(scope: CsScope, now: Date, only?: string | readonly string[]): Promise<LoadFactsBundle> {
    try { return await this.loadFactsInner(scope, now, only); } catch (e) { throw dashboardReadApiError(e); }
  }

  private async loadFactsInner(scope: CsScope, now: Date, only?: string | readonly string[]): Promise<LoadFactsBundle> {
    const empty: LoadFactsBundle = { facts: [], portfolioScope: { matchedOrgs: 0, capped: false, cap: MAX_ORGS } };
    if (!scope.tuples.length) return empty;

    const orgUnion = scopeDimensionUnion(scope.tuples, 'organization');
    const canonicalLocalIds =
      orgUnion === null
        ? null
        : orgUnion.length
          ? [...new Set(
            (await this.prisma.identityMapping.findMany({
              where: { entityType: 'ORGANIZATION', status: 'ACTIVE', canonicalId: { in: orgUnion } },
              select: { localId: true },
            })).map((m) => m.localId),
          )]
          : [];
    const restrict = this.onlyOpts(only);
    const orgRefIn = restrict.orgRef || restrict.orgRefIn
      ? (restrict.orgRefIn ?? null)
      : csPrefetchOrgRefIn(scope, canonicalLocalIds);
    const prefetch = { orgRef: restrict.orgRef, orgRefIn: restrict.orgRef ? null : orgRefIn };
    const appWhere = csRecordPrefetchWhere(scope, CS_APPLICATION_DB_FIELDS, prefetch);
    const connWhere = csRecordPrefetchWhere(scope, CS_CONNECTION_DB_FIELDS, prefetch);
    const accountWhere = csRecordPrefetchWhere(scope, CS_ACCOUNT_DB_FIELDS, prefetch);

    const [apps, conns, accounts] = await Promise.all([
      this.zoneReads.of('ProviderApplication').findMany({
        where: appWhere,
        select: { id: true, orgRef: true, countryCode: true, status: true, createdAt: true, record: true },
        orderBy: { createdAt: 'desc' },
        distinct: ['orgRef'],
      }),
      this.zoneReads.of('PartnerConnection').findMany({
        where: connWhere,
        select: { id: true, kind: true, orgRef: true, name: true, nameAr: true, market: true, status: true, approvedAt: true, liveAt: true, readiness: true, checks: true, registrationId: true, updatedAt: true },
      }),
      this.marketplaceAccess.customerSuccessAccount().findMany({ where: accountWhere }),
    ]);
    const appOf = new Map<string, (typeof apps)[number]>();
    for (const a of apps) if (!appOf.has(a.orgRef)) appOf.set(a.orgRef, a);
    const connOf = new Map<string, (typeof conns)[number]>();
    for (const c of conns) {
      if (c.status === 'REJECTED') continue;
      const cur = connOf.get(c.orgRef);
      if (!cur || (CONNECTION_RANK[c.status] ?? 9) < (CONNECTION_RANK[cur.status] ?? 9)) connOf.set(c.orgRef, c);
    }
    const accountOf = new Map(accounts.map((a) => [a.orgRef, a]));
    const universe = new Set<string>([...[...appOf.values()].filter((a) => !EXCLUDED_APP.includes(a.status)).map((a) => a.orgRef), ...connOf.keys(), ...accountOf.keys()]);
    const marketOf = (o: string) => (connOf.get(o)?.market ?? appOf.get(o)?.countryCode ?? accountOf.get(o)?.market ?? 'EG').toUpperCase();
    // Coarse pre-filter by market union for mapping fetch only — authoritative filter is tuple match below.
    const candidates = [...universe].filter((o) => scope.markets.includes(marketOf(o)));
    const mappings = candidates.length ? await this.prisma.identityMapping.findMany({ where: { entityType: 'ORGANIZATION', status: 'ACTIVE', localId: { in: candidates } }, select: { localId: true, canonicalId: true } }) : [];
    const canonicalOf = new Map<string, string>();
    for (const m of mappings) if (!canonicalOf.has(m.localId)) canonicalOf.set(m.localId, m.canonicalId);
    // FINAL-012: ONE assignment tuple must cover market + canonical org + orgRef together.
    const matchedOrgs = candidates.filter((o) =>
      csOrgRowInScope(scope, { orgRef: o, market: marketOf(o), canonicalOrgId: canonicalOf.get(o) ?? null }),
    );
    const portfolioScope: CsPortfolioScopeMeta = {
      matchedOrgs: matchedOrgs.length,
      capped: matchedOrgs.length > MAX_ORGS,
      cap: MAX_ORGS,
    };
    const orgRefs = matchedOrgs.sort().slice(0, MAX_ORGS);
    if (!orgRefs.length) return { facts: [], portfolioScope };

    const canonicalIds = [...new Set(orgRefs.map((o) => canonicalOf.get(o)).filter((x): x is string => !!x))];
    const since = new Date(now.getTime() - CS_THRESHOLDS.adoptionWindowDays * DAY);
    const registrationIds = [...new Set([...connOf.values()].map((c) => c.registrationId).filter((x): x is string => !!x))];
    const inboundOrgIds = [
      ...orgRefs.flatMap((o) => {
        const k = (connOf.get(o)?.kind ?? '').toUpperCase();
        if (k === 'PHARMACY') return [`pharmacy:${o}`, o];
        if (k === 'LAB') return [`lab:${o}`, o];
        return [] as string[];
      }),
      ...registrationIds.flatMap((id) => [`pharmacy:${id}`, `lab:${id}`]),
    ];
    const [listings, listingMeta, bookings, firstBookings, verticalBookings, firstVertical, inboundWindow, inboundFailures, inboundFirst, partners, signals, evaluated, tickets, tasks, orgs, safetyCases, incidents] = await Promise.all([
      this.zoneReads.of('Provider').groupBy({ by: ['tenantId', 'status'], where: { tenantId: { in: orgRefs }, status: { in: ['LIVE', 'PAUSED'] } }, _count: { _all: true } }),
      this.liveListingMetaForTenants(orgRefs),
      this.zoneReads.of('BookingIntent').groupBy({ by: ['tenantId'], where: { tenantId: { in: orgRefs }, status: { in: ACTIVE_BOOKING }, createdAt: { gte: since } }, _count: { _all: true } }),
      this.zoneReads.of('BookingIntent').groupBy({ by: ['tenantId'], where: { tenantId: { in: orgRefs }, status: { in: ACTIVE_BOOKING } }, _min: { createdAt: true } }),
      this.zoneReads.of('VerticalBooking').groupBy({ by: ['orgRef'], where: { orgRef: { in: orgRefs }, status: 'CONFIRMED', createdAt: { gte: since } }, _count: { _all: true } }),
      this.zoneReads.of('VerticalBooking').groupBy({ by: ['orgRef'], where: { orgRef: { in: orgRefs }, status: 'CONFIRMED' }, _min: { createdAt: true } }),
      inboundOrgIds.length
        ? this.dashboardReads.run({ kind: 'inboundCountByOrg', orgIds: inboundOrgIds, states: ['PROCESSED'], since })
        : Promise.resolve([] as Array<{ orgId: string; _count: { _all: number } }>),
      inboundOrgIds.length
        ? this.dashboardReads.run({ kind: 'inboundCountByOrg', orgIds: inboundOrgIds, states: ['FAILED', 'DEAD'], since })
        : Promise.resolve([] as Array<{ orgId: string; _count: { _all: number } }>),
      inboundOrgIds.length
        ? this.dashboardReads.run({ kind: 'inboundFirstAtByOrg', orgIds: inboundOrgIds, state: 'PROCESSED' })
        : Promise.resolve([] as Array<{ orgId: string; _min: { createdAt: Date | null } }>),
      registrationIds.length
        ? this.zoneReads.of('PartnerRegistration').findMany({ where: { id: { in: registrationIds } }, select: { id: true, active: true } })
        : Promise.resolve([] as Array<{ id: string; active: boolean }>),
      this.zoneReads.of('ProviderSuccessSignal').findMany({ where: { orgRef: { in: orgRefs }, resolvedAt: null }, select: { orgRef: true, signal: true } }),
      this.prisma.auditLog.findFirst({ where: { action: 'provider_success.evaluate' }, select: { id: true } }),
      this.prisma.controlCenterSupportTicket.findMany({
        where: { productScope: 'business', status: { in: OPEN_TICKET }, OR: [{ tenantId: { in: orgRefs } }, ...(canonicalIds.length ? [{ organizationId: { in: canonicalIds } }] : [])] },
        select: { tenantId: true, organizationId: true, priority: true },
      }),
      this.prisma.customerSuccessTask.findMany({ where: { orgRef: { in: orgRefs }, status: { in: [...CS_OPEN_STATUSES] } }, select: { orgRef: true, kind: true, status: true, priority: true, dueAt: true } }),
      canonicalIds.length ? this.zoneReads.of('MasterOrganization').findMany({ where: { id: { in: canonicalIds } }, select: { id: true, legalName: true, legalNameAr: true, createdBy: true, registrationAuthority: true } }) : Promise.resolve([]),
      this.prisma.controlCenterTrustSafetyCase.findMany({
        where: {
          severity: { in: SEVERE_SAFETY_CASE_SEVERITIES },
          status: { in: ACTIVE_SAFETY_CASE_STATUSES },
          OR: [{ tenantId: { in: orgRefs } }, ...(canonicalIds.length ? [{ organizationId: { in: canonicalIds } }] : [])],
        },
        select: { id: true, tenantId: true, organizationId: true, severity: true },
      }),
      this.prisma.controlCenterIncident.findMany({
        where: {
          severity: { in: SEVERE_INCIDENT_SEVERITIES },
          status: { in: ACTIVE_INCIDENT_STATUSES },
          productScope: { in: ['global', 'business'] },
        },
        select: { id: true, severity: true, markets: true },
      }),
    ]);
    const orgName = new Map(orgs.map((o) => [o.id, o]));
    const partnerActive = new Map(partners.map((p) => [p.id, p.active]));
    const listingOf = (o: string) => {
      const liveRows = listingMeta.filter((l) => l.tenantId === o);
      return {
        live: listings.filter((l) => l.tenantId === o && l.status === 'LIVE').reduce((s, l) => s + l._count._all, 0),
        paused: listings.filter((l) => l.tenantId === o && l.status === 'PAUSED').reduce((s, l) => s + l._count._all, 0),
        hasFees: liveRows.some((l) => l.minFeeMinor != null && l.minFeeMinor >= 0),
        hasNextSlot: liveRows.some((l) => l.nextSlotAt != null),
      };
    };
    const bookingsOf = new Map(bookings.map((b) => [b.tenantId, b._count._all]));
    const firstOf = new Map(firstBookings.map((b) => [b.tenantId, b._min.createdAt]));
    const verticalOf = new Map(verticalBookings.map((b) => [b.orgRef, b._count._all]));
    const firstVerticalOf = new Map(firstVertical.map((b) => [b.orgRef, b._min.createdAt]));
    const inboundCountByOrg = new Map<string, number>();
    const inboundFailuresByOrg = new Map<string, number>();
    const inboundFirstByOrg = new Map<string, Date>();
    const mapInboundKey = (orgId: string): string | null => {
      if (orgRefs.includes(orgId)) return orgId;
      const m = /^(pharmacy|lab):(.+)$/i.exec(orgId);
      if (!m) return null;
      const id = m[2]!;
      if (orgRefs.includes(id)) return id;
      for (const [orgRef, c] of connOf) if (c.registrationId === id) return orgRef;
      return null;
    };
    for (const row of inboundWindow) {
      const orgRef = mapInboundKey(row.orgId);
      if (!orgRef) continue;
      inboundCountByOrg.set(orgRef, (inboundCountByOrg.get(orgRef) ?? 0) + row._count._all);
    }
    for (const row of inboundFailures) {
      const orgRef = mapInboundKey(row.orgId);
      if (!orgRef) continue;
      inboundFailuresByOrg.set(orgRef, (inboundFailuresByOrg.get(orgRef) ?? 0) + row._count._all);
    }
    for (const row of inboundFirst) {
      const orgRef = mapInboundKey(row.orgId);
      const at = row._min.createdAt;
      if (!orgRef || !at) continue;
      const cur = inboundFirstByOrg.get(orgRef);
      if (!cur || at < cur) inboundFirstByOrg.set(orgRef, at);
    }
    // D-71 severe override events (active HIGH/CRITICAL safety cases; active SEV1/SEV2 incidents for the market).
    const severeByOrg = severeHealthEventsByOrg(orgRefs, marketOf, canonicalOf, safetyCases, incidents);

    const facts = orgRefs.map((orgRef): CsOrgFacts => {
      const a = appOf.get(orgRef); const c = connOf.get(orgRef); const acc = accountOf.get(orgRef); const canonical = canonicalOf.get(orgRef) ?? null;
      const rec = (a?.record ?? {}) as AppRecord;
      const mandatory = Object.values(rec.tasks ?? {}).filter((t) => t && t.mandatory);
      const hist = Array.isArray(rec.history) ? rec.history : [];
      const firstTo = (to: string) => hist.find((h) => h?.kind === 'APPLICATION' && h.to === to)?.at ?? null;
      const steps = stepsOf(c?.readiness);
      const counts = readinessCountsOf(c?.readiness);
      const open = signals.filter((s) => s.orgRef === orgRef).map((s) => s.signal);
      const mine = tickets.filter((t) => t.tenantId === orgRef || (!!canonical && t.organizationId === canonical));
      const legal = canonical ? orgName.get(canonical) : undefined;
      return {
        orgRef, market: marketOf(orgRef), product: c?.kind ?? rec.verticals?.[0] ?? null,
        name: c?.name ?? legal?.legalName ?? null, nameAr: c?.nameAr ?? legal?.legalNameAr ?? null, canonicalOrgId: canonical,
        application: a ? {
          id: a.id, status: a.status, createdAt: a.createdAt.toISOString(), lastActivityAt: rec.lastActivityAt ?? null,
          mandatoryTotal: mandatory.length, mandatoryVerified: mandatory.filter((t) => t.status === 'VERIFIED').length,
          facts: rec.facts ?? {}, submittedAt: firstTo('SUBMITTED'), activatedAt: firstTo('ACTIVATED'),
        } : null,
        connection: c ? {
          id: c.id, kind: c.kind, status: c.status, approvedAt: iso(c.approvedAt), liveAt: iso(c.liveAt),
          stepsDone: steps.filter((s) => ['done', 'DONE', 'skipped'].includes(s.status)).length, stepsTotal: steps.length,
          registrationId: c.registrationId ?? null, readinessSteps: steps,
          readinessCounts: Object.fromEntries(Object.entries(counts).filter(([, v]) => typeof v === 'number')) as Record<string, number>,
          handshakeStatus: checkStatusOf(c.checks, 'handshake'), credentialsStatus: checkStatusOf(c.checks, 'credentials'),
        } : null,
        listings: listingOf(orgRef),
        bookingsInWindow: bookingsOf.get(orgRef) ?? 0,
        firstBookingAt: iso(firstOf.get(orgRef) ?? null),
        verticalBookingsInWindow: verticalOf.get(orgRef) ?? 0,
        firstVerticalBookingAt: iso(firstVerticalOf.get(orgRef) ?? null),
        integrationEventsInWindow: inboundCountByOrg.get(orgRef) ?? 0,
        integrationFailuresInWindow: inboundFailuresByOrg.get(orgRef) ?? 0,
        firstIntegrationEventAt: iso(inboundFirstByOrg.get(orgRef) ?? null),
        partnerRegistrationActive: c?.registrationId ? (partnerActive.get(c.registrationId) ?? null) : null,
        openSignals: [...new Set(open)],
        activationScore: evaluated ? healthScore(open.map((signal) => ({ signal }))) : null,
        support: { open: mine.length, high: mine.filter((t) => t.priority === 'HIGH').length },
        tasks: taskCounters(tasks.filter((t) => t.orgRef === orgRef), now),
        account: acc ? { ownerSub: acc.ownerSub, renewalDueAt: iso(acc.renewalDueAt), trialEndsAt: iso(acc.trialEndsAt), revision: acc.revision } : null,
        severeHealthEvents: severeByOrg.get(orgRef) ?? [],
        // D-65: registry-picker heuristic + fixture org-ref convention; synthetic orgs never count as active usage.
        syntheticOrg: isSyntheticUsageOrg({
          orgRef,
          createdBy: legal?.createdBy ?? null,
          legalName: legal?.legalName ?? c?.name ?? null,
          registrationAuthority: legal?.registrationAuthority ?? null,
        }),
      };
    });
    return { facts, portfolioScope };
  }

  private async factsForOrg(u: AuthUser, orgRef: string, now: Date): Promise<CsOrgFacts> {
    if (!ORG_REF_RE.test(orgRef)) throw badRequest('ORG_REF_INVALID', 'orgRef is invalid');
    const { facts: [f] } = await this.loadFacts(this.scopeOf(u), now, orgRef);
    if (!f) {
      await this.audit(u, 'customer_success.access_denied', orgRef, { reason: 'ORG_NOT_IN_SCOPE' });
      throw notFound('ORG_NOT_FOUND', 'No Business organisation with this reference in your scope');
    }
    return f;
  }

  /**
   * Resolve a CS assignee / owner from workforce directory, Passport contact snapshot,
   * active JIT grants, and unexpired ENT-07 delegations. Self-assignment uses the same
   * checks; the live session is only a fallback when the caller has no directory projection.
   */
  private async resolveCsStaffAuthority(
    u: AuthUser,
    sub: string,
    now: Date,
    code: 'ASSIGNEE_OUT_OF_SCOPE' | 'OWNER_OUT_OF_SCOPE',
  ): Promise<{ roles: string[]; assignments: RoleAssignment[] }> {
    const staff = await this.prisma.internalStaffMember.findFirst({
      where: { passportSub: sub },
      select: { roles: true, status: true },
    });
    if (staff?.status === 'OFFBOARDED') {
      throw badRequest(code, 'This person is offboarded and cannot be assigned', { sub, reason: 'OFFBOARDED' });
    }
    if (staff && staff.status !== 'ACTIVE') {
      throw badRequest(code, 'This person is not an active workforce member', { sub, reason: staff.status });
    }
    const contact = await this.zoneReads.of('OpsStaffContact').findUnique({
      where: { sub },
      select: { roles: true, roleAssignments: true },
    });
    const snapshot = Array.isArray(contact?.roleAssignments)
      ? (contact!.roleAssignments as unknown as RoleAssignment[])
      : null;

    let roles = (staff?.status === 'ACTIVE' ? staff.roles : null) ?? contact?.roles ?? [];
    let assignments: RoleAssignment[] = snapshot?.length
      ? snapshot
      : (roles.length ? assignmentsFromLegacyRoles(roles) : []);

    // Self-assignment still uses the caller's live Passport seats (current, not a stale snapshot).
    if (sub === u.sub) {
      if (u.roles?.length) roles = [...u.roles];
      assignments = u.assignments?.length ? [...u.assignments] : (assignments.length ? assignments : assignmentsFromLegacyRoles(roles));
    }

    if (staff?.status === 'ACTIVE') {
      const jit = await this.prisma.controlCenterJitGrant.findMany({
        where: { granteeSub: sub, status: 'ACTIVE', revokedAt: null, expiresAt: { gt: now } },
        select: {
          grantedRoles: true, expiresAt: true, grantedBy: true,
          scopeProduct: true, scopeMarket: true, scopeVertical: true, scopeOrgId: true,
        },
        take: 20,
      }).catch(() => []);
      for (const g of jit) {
        for (const role of g.grantedRoles ?? []) {
          if (!roles.includes(role)) roles = [...roles, role];
          assignments = [...assignments, assignmentFromJitScope({
            role,
            product: g.scopeProduct ?? 'business',
            market: g.scopeMarket ?? '',
            vertical: g.scopeVertical,
            orgId: g.scopeOrgId,
            effectiveUntil: g.expiresAt,
            grantedBy: g.grantedBy,
          })];
        }
      }
    }

    const delegations = await this.prisma.controlCenterRoleDelegation.findMany({
      where: {
        delegateSub: sub,
        status: 'ACTIVE',
        revokedAt: null,
        effectiveFrom: { lte: now },
        effectiveUntil: { gt: now },
      },
      select: {
        role: true, productScope: true, countries: true, verticals: true,
        organizations: true, tenants: true, effectiveFrom: true, effectiveUntil: true,
      },
      take: 20,
    }).catch(() => []);
    for (const d of delegations) {
      if (d.role && !roles.includes(d.role)) roles = [...roles, d.role];
      assignments = [...assignments, {
        role: d.role,
        productScope: d.productScope as RoleAssignment['productScope'],
        countries: d.countries,
        verticals: d.verticals,
        organizations: d.organizations?.length ? d.organizations : undefined,
        tenants: d.tenants?.length ? d.tenants : undefined,
        effectiveFrom: d.effectiveFrom,
        effectiveUntil: d.effectiveUntil,
        status: 'ACTIVE',
        source: 'claim',
      }];
    }

    const effective = assignments.filter((a) => isAssignmentEffective(a, now));
    if (assignments.length > 0 && effective.length === 0) {
      throw badRequest(code, 'This person has no effective assignment remaining', { sub, reason: 'ASSIGNMENT_EXPIRED' });
    }
    return { roles, assignments: effective.length ? effective : assignments };
  }

  /** Workforce + CS write role must hold before any organisation is assigned. */
  private async assertCsStaffEligible(
    u: AuthUser,
    sub: string,
    now: Date,
    code: 'ASSIGNEE_OUT_OF_SCOPE' | 'OWNER_OUT_OF_SCOPE',
  ): Promise<{ roles: string[]; assignments: RoleAssignment[] }> {
    const auth = await this.resolveCsStaffAuthority(u, sub, now, code);
    if (!auth.roles.some((r) => CS_TASK_WRITE_ROLES.includes(r))) {
      throw badRequest(code, 'This person does not hold a Customer Success role', {
        sub,
        reason: 'INELIGIBLE_ASSIGNMENT',
      });
    }
    return auth;
  }

  /**
   * Assignee / owner must be an active workforce principal whose current product, country,
   * vertical, organisation/tenant and effective seats cover this organisation.
   * Self-assignment does not skip these checks.
   */
  private async assertCsStaff(
    u: AuthUser,
    sub: string,
    org: Pick<CsOrgFacts, 'orgRef' | 'market' | 'product' | 'canonicalOrgId'>,
    code: 'ASSIGNEE_OUT_OF_SCOPE' | 'OWNER_OUT_OF_SCOPE',
    now = new Date(),
  ) {
    const auth = await this.assertCsStaffEligible(u, sub, now, code);
    const scope = csScopeFor({ roles: auth.roles, assignments: auth.assignments });
    if (!csAssigneeOrgInScope(scope, org)) {
      throw badRequest(code, 'This person is not authorized for this organisation\'s assignment scope', {
        sub,
        reason: 'ORG_OUT_OF_SCOPE',
        market: org.market,
        orgRef: org.orgRef,
      });
    }
  }

  /**
   * Package seam for sibling Business CC surfaces (Provider 360 governed bulk).
   * Reuses the same owner validation + optimistic revision contract as updateAccount;
   * does not assert CS enablement (callers gate on their own feature flag).
   */
  async packageAssignOwner(
    u: AuthUser,
    orgRef: string,
    body: { ownerSub: string; revision?: number },
    now = new Date(),
  ): Promise<{
    orgRef: string;
    ownerSub: string | null;
    ownerAssignedBy: string | null;
    ownerAssignedAt: Date | null;
    revision: number;
    datesSource: 'CS_RECORDED';
  }> {
    this.caps(u, 'manageAccounts');
    assertControlCenterCapability('adminWrites');
    const f = await this.factsForOrg(u, orgRef, now);
    const current = await this.marketplaceAccess.customerSuccessAccount().findUnique({ where: { orgRef: f.orgRef } });
    const patchBody: Record<string, unknown> = { ownerSub: body.ownerSub };
    if (current) {
      // Prefer caller revision when provided; otherwise lock on the freshly read row (DB updateMany still OCC).
      patchBody.revision = body.revision !== undefined ? body.revision : current.revision;
    }
    const parsed = parseAccountPatch(patchBody, current ? current.revision : null);
    if ('code' in parsed) throw new ApiError(parsed.status ?? 400, parsed.code, parsed.message, { revision: current?.revision ?? null });
    const p = parsed.patch;
    if (p.ownerSub) await this.assertCsStaff(u, p.ownerSub, f, 'OWNER_OUT_OF_SCOPE', now);
    const ownerChange = p.ownerSub !== undefined && p.ownerSub !== (current?.ownerSub ?? null)
      ? { ownerSub: p.ownerSub, ownerAssignedBy: p.ownerSub ? u.sub : null, ownerAssignedAt: p.ownerSub ? now : null } : {};
    let saved;
    if (!current) {
      saved = await this.marketplaceAccess.customerSuccessAccount().create({
        data: { orgRef: f.orgRef, market: f.market, ...ownerChange, updatedBy: u.sub },
      });
    } else {
      const res = await this.marketplaceAccess.customerSuccessAccount().updateMany({
        where: { orgRef: f.orgRef, revision: current.revision },
        data: { ...ownerChange, updatedBy: u.sub, revision: { increment: 1 } },
      });
      if (res.count !== 1) throw new ApiError(409, 'REVISION_CONFLICT', 'The account changed since you loaded it; reload and retry');
      saved = await this.marketplaceAccess.customerSuccessAccount().findUniqueOrThrow({ where: { orgRef: f.orgRef } });
    }
    await this.audit(u, 'customer_success.account_updated', f.orgRef, {
      market: f.market,
      source: 'package_assign_owner',
      before: { ownerSub: current?.ownerSub ?? null },
      after: { ownerSub: saved.ownerSub },
    });
    return {
      orgRef: saved.orgRef,
      ownerSub: saved.ownerSub,
      ownerAssignedBy: saved.ownerAssignedBy,
      ownerAssignedAt: saved.ownerAssignedAt,
      revision: saved.revision,
      datesSource: 'CS_RECORDED' as const,
    };
  }

  private async partnerAdoptionReadsForMarket(market: string) {
    const outcomes = await this.partners.adoptionAll(market, CS_THRESHOLDS.adoptionWindowDays);
    return adoptionReadsToPartnerPayload(
      outcomes.map((o) => (o.ok ? { kind: o.kind, ok: true, data: o.data } : { kind: o.kind, ok: false })),
    );
  }

  private async productAdoptionPayload(f: CsOrgFacts, partnerReads?: Awaited<ReturnType<ControlCenterCustomerSuccessService['partnerAdoptionReadsForMarket']>>) {
    if (!productAdoptionEnabled()) {
      return { enabled: false as const, denial: productAdoptionDenial(), key: PRODUCT_ADOPTION_ENABLE_ENV };
    }
    const reads = partnerReads ?? (await this.partnerAdoptionReadsForMarket(f.market));
    const facts = enrichProductAdoptionWithPartnerSignals(productAdoptionFactsFromCs(f), reads);
    return projectProductAdoption(facts, CS_THRESHOLDS.adoptionWindowDays);
  }

  /**
   * Package seam for sibling Business CC surfaces (Provider 360).
   * Reuses FINAL-012 tuple-scoped fact loading; does not assert CS enablement
   * (callers gate on their own feature flag).
   * `only` may be one orgRef or a page of orgRefs (R10-16 page-scoped enrichment).
   */
  async packageScopedFacts(u: AuthUser, now = new Date(), only?: string | readonly string[]): Promise<LoadFactsBundle> {
    return this.loadFacts(this.scopeOf(u), now, only);
  }

  /**
   * Cheap assignment-preserving org index for Provider 360 registry pagination (R10-16).
   * Does not load bookings / signals / tickets / listing enrichment.
   */
  async packageScopedOrgIndex(
    u: AuthUser,
    only?: string | readonly string[],
    opts: { uncapped?: boolean } = {},
  ): Promise<LoadOrgIndexBundle> {
    return this.loadOrgIndex(this.scopeOf(u), only, opts);
  }

  /**
   * R11-08: rebuild the operational registry projection from the existing org-index sources.
   * Ordinary page reads use this table. A rebuild runs only when a source watermark moves.
   */
  async ensureProviderRegistryIndex(): Promise<void> {
    const source = await this.providerRegistrySourceFingerprint();
    const state = await this.prisma.controlCenterProviderRegistryIndexState.findUnique({ where: { id: 'provider-registry' } });
    if (state && state.sourceFingerprint === source.fingerprint) return;
    await this.rebuildProviderRegistryIndex(source);
  }

  private async providerRegistrySourceFingerprint(): Promise<{ watermark: Date; fingerprint: string }> {
    const [app, conn, account, mapping, master, appCount, connCount, accountCount, mappingCount, masterCount] = await Promise.all([
      this.zoneReads.of('ProviderApplication').findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.zoneReads.of('PartnerConnection').findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.marketplaceAccess.customerSuccessAccount().findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.prisma.identityMapping.findFirst({ where: { entityType: 'ORGANIZATION' }, orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.zoneReads.of('MasterOrganization').findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.zoneReads.of('ProviderApplication').count(),
      this.zoneReads.of('PartnerConnection').count(),
      this.marketplaceAccess.customerSuccessAccount().count(),
      this.prisma.identityMapping.count({ where: { entityType: 'ORGANIZATION' } }),
      this.zoneReads.of('MasterOrganization').count(),
    ]);
    const stamps = [app?.updatedAt, conn?.updatedAt, account?.updatedAt, mapping?.updatedAt, master?.updatedAt].filter((d): d is Date => !!d);
    const watermark = stamps.length ? new Date(Math.max(...stamps.map((d) => d.getTime()))) : new Date(0);
    const fingerprint = [
      deploymentSupportedMarkets().join(','),
      appCount, connCount, accountCount, mappingCount, masterCount,
      watermark.toISOString(),
    ].join('|');
    return { watermark, fingerprint };
  }

  private async rebuildProviderRegistryIndex(source: { watermark: Date; fingerprint: string }): Promise<void> {
    const markets = deploymentSupportedMarkets();
    const scope: CsScope = {
      markets,
      source: 'legacy-roles',
      tuples: [{
        role: 'platform_owner',
        product: ['business'],
        country: markets,
        organization: null,
        tenant: null,
        source: 'legacy-role',
      }],
    };
    const index = await this.loadOrgIndex(scope, undefined, { uncapped: true });
    const orgRefs = index.organisations.map((row) => row.orgRef);
    await this.prisma.$transaction(async (tx) => {
      if (!orgRefs.length) await tx.controlCenterProviderRegistryIndex.deleteMany();
      else await tx.controlCenterProviderRegistryIndex.deleteMany({ where: { orgRef: { notIn: orgRefs } } });
      for (const row of index.organisations) {
        await tx.controlCenterProviderRegistryIndex.upsert({
          where: { orgRef: row.orgRef },
          create: {
            orgRef: row.orgRef,
            market: row.market,
            productScope: 'business',
            product: row.product,
            name: row.name,
            nameAr: row.nameAr,
            canonicalOrgId: row.canonicalOrgId,
            ownerSub: row.ownerSub,
          },
          update: {
            market: row.market,
            productScope: 'business',
            product: row.product,
            name: row.name,
            nameAr: row.nameAr,
            canonicalOrgId: row.canonicalOrgId,
            ownerSub: row.ownerSub,
          },
        });
      }
      await tx.controlCenterProviderRegistryIndexState.upsert({
        where: { id: 'provider-registry' },
        create: { id: 'provider-registry', refreshedAt: new Date(), sourceWatermark: source.watermark, sourceFingerprint: source.fingerprint, rowCount: orgRefs.length },
        update: { refreshedAt: new Date(), sourceWatermark: source.watermark, sourceFingerprint: source.fingerprint, classificationFingerprint: '', rowCount: orgRefs.length },
      });
    });
  }

  /**
   * R11-08: one assignment-preserving registry page from the projection.
   * Filters, exact count, and cursor/offset run in the database.
   */
  async packageScopedOrgIndexPage(
    u: AuthUser,
    filter: {
      q?: string; market?: string; product?: string; owner?: string; page?: number; pageSize?: number; cursor?: string;
      health?: string; acquisition?: string; onboarding?: string; commercialReadiness?: string; commercial?: string;
      subscription?: string; activity?: string; marketplace?: string; compliance?: string;
    },
    callerSub: string,
  ): Promise<{ organisations: CsOrgIndexRow[]; matchedOrgs: number; total: number; page: number; pageSize: number; nextCursor: string | null }> {
    await this.ensureProviderRegistryIndex();
    const scope = this.scopeOf(u);
    const pageSize = Math.min(Math.max(Number(filter.pageSize) || 50, 1), 200);
    const page = Math.max(Number(filter.page) || 1, 1);
    if (!scope.tuples.length || !scope.markets.length) {
      return { organisations: [], matchedOrgs: 0, total: 0, page, pageSize, nextCursor: null };
    }
    // Fail closed when a seat restricts a dimension this projection cannot carry (vertical, facility, …).
    const tupleWhere = scopeTuplesWhere(scope.tuples, CS_REGISTRY_INDEX_DB_FIELDS);
    const scopeAnd: Record<string, unknown>[] = [
      { market: { in: scope.markets } },
      tupleWhere.OR.length ? tupleWhere : { orgRef: '__none__' },
    ];
    const matchedOrgs = await this.prisma.controlCenterProviderRegistryIndex.count({ where: { AND: scopeAnd } });
    const filterAnd = [...scopeAnd];
    if (filter.market) filterAnd.push({ market: filter.market.toUpperCase() });
    if (filter.product) filterAnd.push({ product: { equals: filter.product, mode: 'insensitive' } });
    if (filter.owner === 'me') filterAnd.push({ ownerSub: callerSub });
    else if (filter.owner === 'unassigned') filterAnd.push({ ownerSub: null });
    else if (filter.owner) filterAnd.push({ ownerSub: filter.owner });
    // Status filters match only classified rows. Null means the classifier has not written the row.
    if (filter.health) filterAnd.push({ health: filter.health.toUpperCase() });
    if (filter.acquisition) filterAnd.push({ acquisition: filter.acquisition.toUpperCase() });
    if (filter.onboarding) filterAnd.push({ onboarding: filter.onboarding.toUpperCase() });
    const readiness = (filter.commercialReadiness ?? filter.commercial)?.toUpperCase();
    if (readiness) filterAnd.push({ commercialReadiness: readiness });
    if (filter.subscription) filterAnd.push({ subscriptionStatus: filter.subscription.toUpperCase() });
    if (filter.activity) filterAnd.push({ activityStatus: filter.activity.toUpperCase() });
    if (filter.marketplace) filterAnd.push({ marketplace: filter.marketplace.toUpperCase() });
    if (filter.compliance) filterAnd.push({ compliance: filter.compliance.toUpperCase() });
    const q = filter.q?.trim();
    if (q) {
      filterAnd.push({
        OR: [
          { orgRef: { contains: q, mode: 'insensitive' } },
          { name: { contains: q, mode: 'insensitive' } },
          { nameAr: { contains: q } },
        ],
      });
    }
    let cursor = filter.cursor?.trim() || undefined;
    if (cursor) {
      const hit = await this.prisma.controlCenterProviderRegistryIndex.findFirst({
        where: { AND: [...filterAnd, { orgRef: cursor }] },
        select: { orgRef: true },
      });
      if (!hit) cursor = undefined;
    }
    const pageWhere = cursor ? { AND: [...filterAnd, { orgRef: { gt: cursor } }] } : { AND: filterAnd };
    const total = await this.prisma.controlCenterProviderRegistryIndex.count({ where: { AND: filterAnd } });
    const rows = await this.prisma.controlCenterProviderRegistryIndex.findMany({
      where: pageWhere,
      orderBy: { orgRef: 'asc' },
      skip: cursor ? 0 : (page - 1) * pageSize,
      take: pageSize,
    });
    const organisations = rows
      .filter((row) => csOrgRowInScope(scope, { orgRef: row.orgRef, market: row.market, canonicalOrgId: row.canonicalOrgId }))
      .map((row) => ({
        orgRef: row.orgRef,
        market: row.market,
        product: row.product,
        name: row.name,
        nameAr: row.nameAr,
        canonicalOrgId: row.canonicalOrgId,
        ownerSub: row.ownerSub,
      }));
    return {
      organisations,
      matchedOrgs,
      total,
      page: cursor ? 1 : page,
      pageSize,
      nextCursor: organisations.length ? organisations[organisations.length - 1]!.orgRef : null,
    };
  }

  private platformRegistryScope(): CsScope {
    const markets = deploymentSupportedMarkets();
    return {
      markets,
      source: 'legacy-roles',
      tuples: [{
        role: 'platform_owner',
        product: ['business'],
        country: markets,
        organization: null,
        tenant: null,
        source: 'legacy-role',
      }],
    };
  }

  /** Every projected organisation, including rows a later page query will still scope. */
  async registryIndexOrgRefs(): Promise<string[]> {
    await this.ensureProviderRegistryIndex();
    const rows = await this.prisma.controlCenterProviderRegistryIndex.findMany({
      select: { orgRef: true, market: true, product: true },
      orderBy: { orgRef: 'asc' },
    });
    return rows.map((r) => r.orgRef);
  }

  async registryIndexProducts(): Promise<Array<{ market: string; product: string | null }>> {
    await this.ensureProviderRegistryIndex();
    return this.prisma.controlCenterProviderRegistryIndex.findMany({
      select: { market: true, product: true },
      distinct: ['market', 'product'],
    });
  }

  /**
   * Local classification inputs. Billing reachability is appended by Provider 360,
   * because subscription status comes from the signed product billing read.
   */
  async localClassificationFingerprint(): Promise<string> {
    try { return await this.localClassificationFingerprintInner(); } catch (e) { throw dashboardReadApiError(e); }
  }

  private async localClassificationFingerprintInner(): Promise<string> {
    const source = await this.providerRegistrySourceFingerprint();
    const [policy, signal, signalResolved, ticket, task, booking, vertical, inbound, safetyCase, incident, policyCount, signalCount, ticketCount, taskCount, safetyCaseCount, incidentCount] = await Promise.all([
      this.zoneReads.of('GrowthActivityPolicyVersion').findFirst({ where: { status: 'ACTIVE' }, orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.zoneReads.of('ProviderSuccessSignal').findFirst({ orderBy: { lastSeenAt: 'desc' }, select: { lastSeenAt: true } }),
      this.zoneReads.of('ProviderSuccessSignal').findFirst({ where: { resolvedAt: { not: null } }, orderBy: { resolvedAt: 'desc' }, select: { resolvedAt: true } }),
      this.prisma.controlCenterSupportTicket.findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.prisma.customerSuccessTask.findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.zoneReads.of('BookingIntent').findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.zoneReads.of('VerticalBooking').findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.dashboardReads.run({ kind: 'inboundLatestUpdatedAt' }),
      this.prisma.controlCenterTrustSafetyCase.findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.prisma.controlCenterIncident.findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
      this.zoneReads.of('GrowthActivityPolicyVersion').count({ where: { status: 'ACTIVE' } }),
      this.zoneReads.of('ProviderSuccessSignal').count(),
      this.prisma.controlCenterSupportTicket.count(),
      this.prisma.customerSuccessTask.count(),
      this.prisma.controlCenterTrustSafetyCase.count(),
      this.prisma.controlCenterIncident.count(),
    ]);
    return [
      source.fingerprint,
      policyCount,
      policy?.updatedAt.toISOString() ?? '',
      signalCount,
      signal?.lastSeenAt.toISOString() ?? '',
      signalResolved?.resolvedAt?.toISOString() ?? '',
      ticketCount,
      ticket?.updatedAt.toISOString() ?? '',
      taskCount,
      task?.updatedAt.toISOString() ?? '',
      booking?.updatedAt.toISOString() ?? '',
      vertical?.updatedAt.toISOString() ?? '',
      inbound?.updatedAt.toISOString() ?? '',
      safetyCaseCount,
      safetyCase?.updatedAt.toISOString() ?? '',
      incidentCount,
      incident?.updatedAt.toISOString() ?? '',
    ].join('|');
  }

  async classificationProjectionCurrent(fingerprint: string): Promise<boolean> {
    const state = await this.prisma.controlCenterProviderRegistryIndexState.findUnique({ where: { id: 'provider-registry' } });
    if (!state || state.classificationFingerprint !== fingerprint) return false;
    const missing = await this.prisma.controlCenterProviderRegistryIndex.count({ where: { subscriptionStatus: null } });
    return missing === 0;
  }

  /** Facts for one classification batch. Batch size stays under the facts cap so no organisation is dropped. */
  async registryFactsFor(orgRefs: readonly string[], now = new Date()): Promise<CsOrgFacts[]> {
    if (!orgRefs.length) return [];
    const { facts } = await this.loadFacts(this.platformRegistryScope(), now, orgRefs);
    return facts;
  }

  async writeRegistryClassification(rows: ReadonlyArray<{
    orgRef: string;
    health: string;
    acquisition: string;
    onboarding: string;
    commercialReadiness: string;
    subscriptionStatus: string;
    activityStatus: string;
    marketplace: string;
    compliance: string;
  }>): Promise<void> {
    for (const row of rows) {
      await this.prisma.controlCenterProviderRegistryIndex.updateMany({
        where: { orgRef: row.orgRef },
        data: {
          health: row.health,
          acquisition: row.acquisition,
          onboarding: row.onboarding,
          commercialReadiness: row.commercialReadiness,
          subscriptionStatus: row.subscriptionStatus,
          activityStatus: row.activityStatus,
          marketplace: row.marketplace,
          compliance: row.compliance,
        },
      });
    }
  }

  async markClassificationCurrent(fingerprint: string): Promise<void> {
    await this.prisma.controlCenterProviderRegistryIndexState.updateMany({
      where: { id: 'provider-registry' },
      data: { classificationFingerprint: fingerprint },
    });
  }

  /**
   * W433: the provider follow-up automation (a MARKETPLACE module outside this package) executes an INTERNAL_TASK rule by creating this task. It goes through
   * this service so the SHARED control-center table CustomerSuccessTask keeps its single writer module (the three-database placement is inferred from who touches a table).
   */
  async createFollowupActivationTask(input: { orgRef: string; market: string; title: string; createdBy: string; dueAt: Date }) {
    return this.prisma.customerSuccessTask.create({
      data: {
        id: newId('kx_cst'),
        orgRef: input.orgRef,
        market: input.market,
        kind: 'TASK',
        category: 'ACTIVATION',
        title: input.title,
        priority: 'NORMAL',
        escalationLevel: 0,
        createdBy: input.createdBy,
        updatedBy: input.createdBy,
        dueAt: input.dueAt,
      },
    });
  }

  /**
   * R11-08: assignment-preserving classification index for registry filters.
   * Loads DB/index fields needed for activity / health / marketplace / onboarding
   * (including tickets, tasks, inbound events, listing meta). Does not silently truncate.
   */
  async packageScopedRegistryIndex(u: AuthUser, now = new Date()): Promise<{
    organisations: CsRegistryIndexRow[];
    portfolioScope: CsPortfolioScopeMeta;
  }> {
    try { return await this.packageScopedRegistryIndexInner(u, now); } catch (e) { throw dashboardReadApiError(e); }
  }

  private async packageScopedRegistryIndexInner(u: AuthUser, now = new Date()): Promise<{
    organisations: CsRegistryIndexRow[];
    portfolioScope: CsPortfolioScopeMeta;
  }> {
    const index = await this.loadOrgIndex(this.scopeOf(u), undefined, { uncapped: true });
    const orgRefs = index.organisations.map((o) => o.orgRef);
    if (!orgRefs.length) return { organisations: [], portfolioScope: index.portfolioScope };

    const since = new Date(now.getTime() - CS_THRESHOLDS.adoptionWindowDays * DAY);
    const canonicalIds = [...new Set(index.organisations.map((o) => o.canonicalOrgId).filter((x): x is string => !!x))];
    const [apps, conns, accounts, listings, listingMeta, bookings, firstBookings, verticalBookings, firstVertical, signals, evaluated, tickets, tasks, safetyCases, incidents] = await Promise.all([
      this.zoneReads.of('ProviderApplication').findMany({
        where: { orgRef: { in: orgRefs } },
        select: { id: true, orgRef: true, status: true, createdAt: true, record: true },
        orderBy: { createdAt: 'desc' },
        distinct: ['orgRef'],
      }),
      this.zoneReads.of('PartnerConnection').findMany({
        where: { orgRef: { in: orgRefs } },
        select: { id: true, kind: true, orgRef: true, status: true, approvedAt: true, liveAt: true, readiness: true, checks: true, registrationId: true },
      }),
      this.marketplaceAccess.customerSuccessAccount().findMany({
        where: { orgRef: { in: orgRefs } },
        select: { orgRef: true, ownerSub: true, renewalDueAt: true, trialEndsAt: true, revision: true },
      }),
      this.zoneReads.of('Provider').groupBy({
        by: ['tenantId', 'status'],
        where: { tenantId: { in: orgRefs }, status: { in: ['LIVE', 'PAUSED'] } },
        _count: { _all: true },
      }),
      this.liveListingMetaForTenants(orgRefs),
      this.zoneReads.of('BookingIntent').groupBy({
        by: ['tenantId'],
        where: { tenantId: { in: orgRefs }, status: { in: ACTIVE_BOOKING }, createdAt: { gte: since } },
        _count: { _all: true },
      }),
      this.zoneReads.of('BookingIntent').groupBy({
        by: ['tenantId'],
        where: { tenantId: { in: orgRefs }, status: { in: ACTIVE_BOOKING } },
        _min: { createdAt: true },
      }),
      this.zoneReads.of('VerticalBooking').groupBy({
        by: ['orgRef'],
        where: { orgRef: { in: orgRefs }, status: 'CONFIRMED', createdAt: { gte: since } },
        _count: { _all: true },
      }),
      this.zoneReads.of('VerticalBooking').groupBy({
        by: ['orgRef'],
        where: { orgRef: { in: orgRefs }, status: 'CONFIRMED' },
        _min: { createdAt: true },
      }),
      this.zoneReads.of('ProviderSuccessSignal').findMany({
        where: { orgRef: { in: orgRefs }, resolvedAt: null },
        select: { orgRef: true, signal: true },
      }),
      this.prisma.auditLog.findFirst({ where: { action: 'provider_success.evaluate' }, select: { id: true } }),
      this.prisma.controlCenterSupportTicket.findMany({
        where: { productScope: 'business', status: { in: OPEN_TICKET }, OR: [{ tenantId: { in: orgRefs } }, ...(canonicalIds.length ? [{ organizationId: { in: canonicalIds } }] : [])] },
        select: { tenantId: true, organizationId: true, priority: true },
      }),
      this.prisma.customerSuccessTask.findMany({
        where: { orgRef: { in: orgRefs }, status: { in: [...CS_OPEN_STATUSES] } },
        select: { orgRef: true, kind: true, status: true, priority: true, dueAt: true },
      }),
      this.prisma.controlCenterTrustSafetyCase.findMany({
        where: {
          severity: { in: SEVERE_SAFETY_CASE_SEVERITIES },
          status: { in: ACTIVE_SAFETY_CASE_STATUSES },
          OR: [{ tenantId: { in: orgRefs } }, ...(canonicalIds.length ? [{ organizationId: { in: canonicalIds } }] : [])],
        },
        select: { id: true, tenantId: true, organizationId: true, severity: true },
      }),
      this.prisma.controlCenterIncident.findMany({
        where: {
          severity: { in: SEVERE_INCIDENT_SEVERITIES },
          status: { in: ACTIVE_INCIDENT_STATUSES },
          productScope: { in: ['global', 'business'] },
        },
        select: { id: true, severity: true, markets: true },
      }),
    ]);

    const appOf = new Map<string, (typeof apps)[number]>();
    for (const a of apps) if (!appOf.has(a.orgRef)) appOf.set(a.orgRef, a);
    const connOf = new Map<string, (typeof conns)[number]>();
    for (const c of conns) {
      if (c.status === 'REJECTED') continue;
      const cur = connOf.get(c.orgRef);
      if (!cur || (CONNECTION_RANK[c.status] ?? 9) < (CONNECTION_RANK[cur.status] ?? 9)) connOf.set(c.orgRef, c);
    }
    const bookingsOf = new Map(bookings.map((b) => [b.tenantId, b._count._all]));
    const firstOf = new Map(firstBookings.map((b) => [b.tenantId, b._min.createdAt]));
    const verticalOf = new Map(verticalBookings.map((b) => [b.orgRef, b._count._all]));
    const firstVerticalOf = new Map(firstVertical.map((b) => [b.orgRef, b._min.createdAt]));
    const accountOf = new Map(accounts.map((a) => [a.orgRef, a]));
    const registrationIds = [...new Set([...connOf.values()].map((c) => c.registrationId).filter((x): x is string => !!x))];
    const inboundOrgIds = [
      ...orgRefs.flatMap((o) => {
        const k = (connOf.get(o)?.kind ?? '').toUpperCase();
        if (k === 'PHARMACY') return [`pharmacy:${o}`, o];
        if (k === 'LAB') return [`lab:${o}`, o];
        return [] as string[];
      }),
      ...registrationIds.flatMap((id) => [`pharmacy:${id}`, `lab:${id}`]),
    ];
    const [inboundWindow, inboundFailures, inboundFirst, partnerRows] = await Promise.all([
      inboundOrgIds.length
        ? this.dashboardReads.run({ kind: 'inboundCountByOrg', orgIds: inboundOrgIds, states: ['PROCESSED'], since })
        : Promise.resolve([] as Array<{ orgId: string; _count: { _all: number } }>),
      inboundOrgIds.length
        ? this.dashboardReads.run({ kind: 'inboundCountByOrg', orgIds: inboundOrgIds, states: ['FAILED', 'DEAD'], since })
        : Promise.resolve([] as Array<{ orgId: string; _count: { _all: number } }>),
      inboundOrgIds.length
        ? this.dashboardReads.run({ kind: 'inboundFirstAtByOrg', orgIds: inboundOrgIds, state: 'PROCESSED' })
        : Promise.resolve([] as Array<{ orgId: string; _min: { createdAt: Date | null } }>),
      registrationIds.length
        ? this.zoneReads.of('PartnerRegistration').findMany({ where: { id: { in: registrationIds } }, select: { id: true, active: true } })
        : Promise.resolve([] as Array<{ id: string; active: boolean }>),
    ]);
    const inboundCountByOrg = new Map<string, number>();
    const inboundFailuresByOrg = new Map<string, number>();
    const inboundFirstByOrg = new Map<string, Date>();
    const mapInboundKey = (orgId: string): string | null => {
      if (orgRefs.includes(orgId)) return orgId;
      const m = /^(pharmacy|lab):(.+)$/i.exec(orgId);
      if (!m) return null;
      const id = m[2]!;
      if (orgRefs.includes(id)) return id;
      for (const [orgRef, c] of connOf) if (c.registrationId === id) return orgRef;
      return null;
    };
    for (const ev of inboundWindow) {
      const orgRef = mapInboundKey(ev.orgId);
      if (!orgRef) continue;
      inboundCountByOrg.set(orgRef, (inboundCountByOrg.get(orgRef) ?? 0) + ev._count._all);
    }
    for (const ev of inboundFailures) {
      const orgRef = mapInboundKey(ev.orgId);
      if (!orgRef) continue;
      inboundFailuresByOrg.set(orgRef, (inboundFailuresByOrg.get(orgRef) ?? 0) + ev._count._all);
    }
    for (const ev of inboundFirst) {
      const orgRef = mapInboundKey(ev.orgId);
      const at = ev._min.createdAt;
      if (!orgRef || !at) continue;
      const cur = inboundFirstByOrg.get(orgRef);
      if (!cur || at < cur) inboundFirstByOrg.set(orgRef, at);
    }
    const canonicalOf = new Map<string, string>();
    const marketByOrg = new Map<string, string>();
    for (const o of index.organisations) {
      if (o.canonicalOrgId) canonicalOf.set(o.orgRef, o.canonicalOrgId);
      marketByOrg.set(o.orgRef, o.market.toUpperCase());
    }
    const severeByOrg = severeHealthEventsByOrg(
      orgRefs,
      (orgRef) => marketByOrg.get(orgRef) ?? 'EG',
      canonicalOf,
      safetyCases,
      incidents,
    );
    const partnerActive = new Map(partnerRows.map((p) => [p.id, p.active]));
    const listingOf = (o: string) => {
      const liveRows = listingMeta.filter((l) => l.tenantId === o);
      return {
        live: listings.filter((l) => l.tenantId === o && l.status === 'LIVE').reduce((s, l) => s + l._count._all, 0),
        paused: listings.filter((l) => l.tenantId === o && l.status === 'PAUSED').reduce((s, l) => s + l._count._all, 0),
        hasFees: liveRows.some((l) => l.minFeeMinor != null && l.minFeeMinor >= 0),
        hasNextSlot: liveRows.some((l) => l.nextSlotAt != null),
      };
    };

    const organisations: CsRegistryIndexRow[] = index.organisations.map((row) => {
      const a = appOf.get(row.orgRef);
      const c = connOf.get(row.orgRef);
      const rec = (a?.record ?? {}) as AppRecord;
      const mandatory = Object.values(rec.tasks ?? {}).filter((t) => t && t.mandatory);
      const hist = Array.isArray(rec.history) ? rec.history : [];
      const firstTo = (to: string) => hist.find((h) => h?.kind === 'APPLICATION' && h.to === to)?.at ?? null;
      const steps = stepsOf(c?.readiness);
      const open = signals.filter((s) => s.orgRef === row.orgRef).map((s) => s.signal);
      return {
        ...row,
        facts: {
          orgRef: row.orgRef,
          market: row.market,
          product: row.product,
          name: row.name,
          nameAr: row.nameAr,
          canonicalOrgId: row.canonicalOrgId,
          application: a ? {
            id: a.id, status: a.status, createdAt: a.createdAt.toISOString(), lastActivityAt: rec.lastActivityAt ?? null,
            mandatoryTotal: mandatory.length, mandatoryVerified: mandatory.filter((t) => t.status === 'VERIFIED').length,
            facts: rec.facts ?? {}, submittedAt: firstTo('SUBMITTED'), activatedAt: firstTo('ACTIVATED'),
          } : null,
          connection: c ? {
            id: c.id, kind: c.kind, status: c.status, approvedAt: iso(c.approvedAt), liveAt: iso(c.liveAt),
            stepsDone: steps.filter((s) => ['done', 'DONE', 'skipped'].includes(s.status)).length, stepsTotal: steps.length,
            registrationId: c.registrationId ?? null, readinessSteps: steps, readinessCounts: {},
            handshakeStatus: checkStatusOf(c.checks, 'handshake'), credentialsStatus: checkStatusOf(c.checks, 'credentials'),
          } : null,
          listings: listingOf(row.orgRef),
          bookingsInWindow: bookingsOf.get(row.orgRef) ?? 0,
          firstBookingAt: iso(firstOf.get(row.orgRef) ?? null),
          verticalBookingsInWindow: verticalOf.get(row.orgRef) ?? 0,
          firstVerticalBookingAt: iso(firstVerticalOf.get(row.orgRef) ?? null),
          integrationEventsInWindow: inboundCountByOrg.get(row.orgRef) ?? 0,
          integrationFailuresInWindow: inboundFailuresByOrg.get(row.orgRef) ?? 0,
          firstIntegrationEventAt: iso(inboundFirstByOrg.get(row.orgRef) ?? null),
          partnerRegistrationActive: c?.registrationId ? (partnerActive.get(c.registrationId) ?? null) : null,
          openSignals: [...new Set(open)],
          activationScore: evaluated ? healthScore(open.map((signal) => ({ signal }))) : null,
          support: {
            open: tickets.filter((t) => t.tenantId === row.orgRef || (!!row.canonicalOrgId && t.organizationId === row.canonicalOrgId)).length,
            high: tickets.filter((t) => (t.tenantId === row.orgRef || (!!row.canonicalOrgId && t.organizationId === row.canonicalOrgId)) && t.priority === 'HIGH').length,
          },
          tasks: taskCounters(tasks.filter((t) => t.orgRef === row.orgRef), now),
          account: accountOf.get(row.orgRef)
            ? {
                ownerSub: accountOf.get(row.orgRef)!.ownerSub,
                renewalDueAt: iso(accountOf.get(row.orgRef)!.renewalDueAt),
                trialEndsAt: iso(accountOf.get(row.orgRef)!.trialEndsAt),
                revision: accountOf.get(row.orgRef)!.revision,
              }
            : null,
          severeHealthEvents: severeByOrg.get(row.orgRef) ?? [],
          syntheticOrg: isSyntheticUsageOrg({
            orgRef: row.orgRef,
            legalName: row.name,
          }),
        },
      };
    });
    return { organisations, portfolioScope: index.portfolioScope };
  }

  async overview(u: AuthUser, q: RowFilter & { limit?: string }, now = new Date()) {
    this.assertEnabled();
    const caps = this.caps(u, 'read');
    const { facts, portfolioScope } = await this.loadFacts(this.scopeOf(u), now);
    const all = facts.map((f) => orgRow(f, now));
    const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 500);
    const filtered = sortRows(filterRows(all, q, u.sub));
    await this.audit(u, 'customer_success.overview_viewed', null, { organisations: all.length, filtered: filtered.length, filters: { health: q.health ?? null, owner: q.owner ?? null, product: q.product ?? null, q: q.q ? true : null } });
    return {
      enabled: true, generatedAt: now.toISOString(), capabilities: caps,
      catalogue: INDICATOR_CATALOGUE, milestones: MILESTONES, thresholds: CS_THRESHOLDS,
      healthRule: customerHealthRuleText(), healthDefinition: CUSTOMER_HEALTH_DEFINITION,
      productAdoption: productAdoptionEnabled()
        ? { enabled: true, catalogue: VERTICAL_MILESTONE_DEFINITIONS, envKey: PRODUCT_ADOPTION_ENABLE_ENV }
        : { enabled: false, denial: productAdoptionDenial(), envKey: PRODUCT_ADOPTION_ENABLE_ENV },
      summary: portfolioScope.capped
        ? { ...portfolioSummary(all, u.sub), portfolioIncomplete: true as const, note: `Portfolio facts capped at ${MAX_ORGS} organisations; summary counts only the included slice` }
        : portfolioSummary(all, u.sub),
      portfolioScope,
      organisations: filtered.slice(0, limit), truncated: filtered.length > limit,
    };
  }

  async org(u: AuthUser, orgRef: string, now = new Date()) {
    this.assertEnabled();
    const caps = this.caps(u, 'read');
    const f = await this.factsForOrg(u, orgRef, now);
    const indicators = indicatorsFor(f, now);
    const health = computeCustomerHealth(indicators, f.severeHealthEvents ?? []);
    const tasks = await this.prisma.customerSuccessTask.findMany({ where: { orgRef: f.orgRef }, orderBy: [{ updatedAt: 'desc' }], take: 100 });
    await this.audit(u, 'customer_success.org_viewed', f.orgRef, { market: f.market });
    return {
      generatedAt: now.toISOString(), capabilities: caps,
      organisation: { orgRef: f.orgRef, name: f.name, nameAr: f.nameAr, product: f.product, market: f.market, canonicalOrgId: f.canonicalOrgId, applicationId: f.application?.id ?? null, partnerConnectionId: f.connection?.id ?? null },
      health: health.status, healthBreakdown: health, healthDefinition: CUSTOMER_HEALTH_DEFINITION, indicators,
      onboarding: onboardingProgress(f, now), milestones: milestonesFor(f), adoption: adoptionOf(f),
      productAdoption: await this.productAdoptionPayload(f),
      renewals: renewalsOf(f, now),
      support: f.support,
      account: { ownerSub: f.account?.ownerSub ?? null, revision: f.account?.revision ?? null },
      tasks: tasks.map((t) => ({ ...t, overdue: isOverdue(t, now) })),
    };
  }

  /** OPS-02: vertical milestone catalogue + optional scoped portfolio projection (assignment-preserving). */
  async adoption(u: AuthUser, q: { vertical?: string; limit?: string } = {}, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'read');
    const denial = productAdoptionDenial();
    if (denial) throw forbidden(denial.code, denial.message, { key: denial.key, scope: denial.scope });
    const vertical = q.vertical ? q.vertical.trim().toUpperCase() : null;
    const { facts } = await this.loadFacts(this.scopeOf(u), now);
    const readsByMarket = new Map<string, Awaited<ReturnType<ControlCenterCustomerSuccessService['partnerAdoptionReadsForMarket']>>>();
    const readsFor = async (market: string) => {
      const m = market.toUpperCase();
      if (!readsByMarket.has(m)) readsByMarket.set(m, await this.partnerAdoptionReadsForMarket(m));
      return readsByMarket.get(m)!;
    };
    const projected = [];
    for (const f of facts) {
      const enriched = enrichProductAdoptionWithPartnerSignals(
        productAdoptionFactsFromCs(f),
        await readsFor(f.market),
      );
      const row = projectProductAdoption(enriched, CS_THRESHOLDS.adoptionWindowDays);
      if (!vertical || row.vertical === vertical) projected.push(row);
    }
    const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 500);
    await this.audit(u, 'customer_success.adoption_viewed', null, { organisations: projected.length, vertical });
    return {
      enabled: true, generatedAt: now.toISOString(), envKey: PRODUCT_ADOPTION_ENABLE_ENV,
      privacy: 'OPERATIONAL_METADATA_ONLY' as const,
      catalogue: verticalMilestoneCatalogue(vertical as Parameters<typeof verticalMilestoneCatalogue>[0]),
      summary: buildAdoptionReport(projected).summary,
      organisations: projected.slice(0, limit), truncated: projected.length > limit,
    };
  }

  async listTasks(u: AuthUser, q: { status?: string; kind?: string; assignee?: string; orgRef?: string }, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'read');
    const scope = this.scopeOf(u);
    // Always resolve visible orgRefs through tuple-scoped loadFacts (never market-only when seats exist).
    const { facts: scopeFacts } = await this.loadFacts(scope, now);
    const visible = scopeFacts.map((f) => f.orgRef);
    const status = q.status === 'open' || !q.status ? { in: [...CS_OPEN_STATUSES] } : q.status === 'all' ? undefined : q.status.toUpperCase();
    const orgRefFilter = q.orgRef
      ? { orgRef: visible.includes(q.orgRef) ? q.orgRef : '__none__' }
      : { orgRef: { in: visible.length ? visible : ['__none__'] } };
    const rows = await this.prisma.customerSuccessTask.findMany({
      where: {
        market: { in: scope.markets }, ...orgRefFilter,
        ...(status ? { status } : {}), ...(q.kind ? { kind: q.kind.toUpperCase() } : {}),
        ...(q.assignee === 'me' ? { assigneeSub: u.sub } : q.assignee === 'unassigned' ? { assigneeSub: null } : q.assignee ? { assigneeSub: q.assignee } : {}),
      },
      orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }], take: 500,
    });
    return rows.map((t) => ({ ...t, overdue: isOverdue(t, now) }));
  }

  async createTask(u: AuthUser, body: Record<string, unknown>, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'writeTasks');
    assertControlCenterCapability('adminWrites');
    const parsed = parseNewTask(body ?? {}, now);
    if ('code' in parsed) throw badRequest(parsed.code, parsed.message);
    if (supportTicketFreeTextBlocked(parsed.title, null)) {
      const freeTextWarnings = supportTicketFreeTextWarnings(parsed.title, null);
      await this.audit(u, 'customer_success.free_text_blocked', parsed.orgRef, { freeTextWarnings });
      throw badRequest('FREE_TEXT_SENSITIVE', 'The title looks sensitive — do not paste phones, emails or clinical content', { freeTextWarnings });
    }
    const f = await this.factsForOrg(u, parsed.orgRef, now);
    if (parsed.supportTicketId) {
      const t = await this.prisma.controlCenterSupportTicket.findUnique({ where: { id: parsed.supportTicketId }, select: { productScope: true, market: true, organizationId: true, tenantId: true } });
      if (!t || t.productScope !== 'business' || !assertTicketInScope(ticketScopeFor(u), t)) throw badRequest('SUPPORT_TICKET_UNKNOWN', 'No Business support ticket with this id in your scope');
    }
    if (parsed.assigneeSub) await this.assertCsStaff(u, parsed.assigneeSub, f, 'ASSIGNEE_OUT_OF_SCOPE', now);
    const row = await this.prisma.customerSuccessTask.create({
      data: {
        id: newId('kx_cst'), orgRef: f.orgRef, market: f.market, kind: parsed.kind, category: parsed.category, title: parsed.title, priority: parsed.priority,
        escalationLevel: parsed.escalationLevel, escalationReason: parsed.escalationReason, supportTicketId: parsed.supportTicketId, assigneeSub: parsed.assigneeSub,
        dueAt: parsed.dueAt, createdBy: u.sub, updatedBy: u.sub,
      },
    });
    await this.audit(u, parsed.kind === 'ESCALATION' ? 'customer_success.escalation_created' : 'customer_success.task_created', row.id, {
      orgRef: row.orgRef, market: row.market, category: row.category, priority: row.priority, escalationLevel: row.escalationLevel, escalationReason: row.escalationReason, assigned: !!row.assigneeSub,
    });
    return { ...row, overdue: isOverdue(row, now) };
  }

  async patchTask(u: AuthUser, id: string, body: Record<string, unknown>, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'writeTasks');
    assertControlCenterCapability('adminWrites');
    const row = await this.prisma.customerSuccessTask.findUnique({ where: { id } });
    const scope = this.scopeOf(u);
    const inScope = !!row && scope.markets.includes(row.market) && (await this.loadFacts(scope, now, row.orgRef)).facts.length > 0;
    if (!row || !inScope) {
      await this.audit(u, 'customer_success.access_denied', id, { reason: 'TASK_NOT_IN_SCOPE' });
      throw notFound('TASK_NOT_FOUND', 'No Customer Success task with this id in your scope');
    }
    const plan = planTaskPatch(row, body ?? {}, now);
    if ('code' in plan) throw new ApiError(plan.status ?? 400, plan.code, plan.message, { revision: row.revision });
    if (plan.patch.assigneeSub) {
      const assigneeOrg = (await this.loadFacts(scope, now, row.orgRef)).facts[0];
      if (!assigneeOrg) throw notFound('TASK_NOT_FOUND', 'No Customer Success task with this id in your scope');
      await this.assertCsStaff(u, plan.patch.assigneeSub, assigneeOrg, 'ASSIGNEE_OUT_OF_SCOPE', now);
    }
    const res = await this.prisma.customerSuccessTask.updateMany({ where: { id, revision: row.revision }, data: { ...plan.patch, updatedBy: u.sub, revision: { increment: 1 } } });
    if (res.count !== 1) throw new ApiError(409, 'REVISION_CONFLICT', 'The task changed since you loaded it; reload and retry');
    const out = await this.prisma.customerSuccessTask.findUniqueOrThrow({ where: { id } });
    await this.audit(u, plan.patch.escalationLevel ? 'customer_success.task_escalated' : 'customer_success.task_updated', id, { orgRef: out.orgRef, events: plan.events, status: out.status, escalationLevel: out.escalationLevel });
    return { ...out, overdue: isOverdue(out, now) };
  }

  async updateAccount(u: AuthUser, orgRef: string, body: Record<string, unknown>, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'manageAccounts');
    assertControlCenterCapability('adminWrites');
    const f = await this.factsForOrg(u, orgRef, now);
    const current = await this.marketplaceAccess.customerSuccessAccount().findUnique({ where: { orgRef: f.orgRef } });
    const parsed = parseAccountPatch(body ?? {}, current ? current.revision : null);
    if ('code' in parsed) throw new ApiError(parsed.status ?? 400, parsed.code, parsed.message, { revision: current?.revision ?? null });
    const p = parsed.patch;
    if (p.ownerSub) await this.assertCsStaff(u, p.ownerSub, f, 'OWNER_OUT_OF_SCOPE', now);
    const ownerChange = p.ownerSub !== undefined && p.ownerSub !== (current?.ownerSub ?? null)
      ? { ownerSub: p.ownerSub, ownerAssignedBy: p.ownerSub ? u.sub : null, ownerAssignedAt: p.ownerSub ? now : null } : {};
    const dates = { ...(p.renewalDueAt !== undefined ? { renewalDueAt: p.renewalDueAt } : {}), ...(p.trialEndsAt !== undefined ? { trialEndsAt: p.trialEndsAt } : {}) };
    let saved;
    if (!current) {
      saved = await this.marketplaceAccess.customerSuccessAccount().create({ data: { orgRef: f.orgRef, market: f.market, ...ownerChange, ...dates, updatedBy: u.sub } });
    } else {
      const res = await this.marketplaceAccess.customerSuccessAccount().updateMany({ where: { orgRef: f.orgRef, revision: current.revision }, data: { ...ownerChange, ...dates, updatedBy: u.sub, revision: { increment: 1 } } });
      if (res.count !== 1) throw new ApiError(409, 'REVISION_CONFLICT', 'The account changed since you loaded it; reload and retry');
      saved = await this.marketplaceAccess.customerSuccessAccount().findUniqueOrThrow({ where: { orgRef: f.orgRef } });
    }
    await this.audit(u, 'customer_success.account_updated', f.orgRef, {
      market: f.market,
      before: { ownerSub: current?.ownerSub ?? null, renewalDueAt: iso(current?.renewalDueAt), trialEndsAt: iso(current?.trialEndsAt) },
      after: { ownerSub: saved.ownerSub, renewalDueAt: iso(saved.renewalDueAt), trialEndsAt: iso(saved.trialEndsAt) },
    });
    return { orgRef: saved.orgRef, ownerSub: saved.ownerSub, ownerAssignedBy: saved.ownerAssignedBy, ownerAssignedAt: saved.ownerAssignedAt, renewalDueAt: saved.renewalDueAt, trialEndsAt: saved.trialEndsAt, revision: saved.revision, datesSource: 'CS_RECORDED' as const };
  }

  /** Thin wrapper: owner-only updates go through packageAssignOwner (same validation + OCC). */
  async assignOwnerGoverned(u: AuthUser, orgRef: string, ownerSub: string, revision?: number, now = new Date()) {
    this.assertEnabled();
    return this.packageAssignOwner(u, orgRef, { ownerSub, revision }, now);
  }

  /** Bulk ASSIGN_OWNER: fail the whole request when the owner is globally ineligible (offboard / role / expired seats). */
  async packageAssertOwnerEligible(u: AuthUser, ownerSub: string, now = new Date()) {
    await this.assertCsStaffEligible(u, ownerSub, now, 'OWNER_OUT_OF_SCOPE');
  }

  private async reportData(u: AuthUser, kind: string, now: Date) {
    if (!(CS_REPORT_KINDS as readonly string[]).includes(kind)) throw badRequest('REPORT_UNKNOWN', `report must be one of ${CS_REPORT_KINDS.join(', ')}`);
    if (kind === 'adoption') {
      const denial = productAdoptionDenial();
      if (denial) throw forbidden(denial.code, denial.message, { key: denial.key, scope: denial.scope });
      const { facts } = await this.loadFacts(this.scopeOf(u), now);
      const readsByMarket = new Map<string, Awaited<ReturnType<ControlCenterCustomerSuccessService['partnerAdoptionReadsForMarket']>>>();
      const projected = [];
      for (const f of facts) {
        const m = f.market.toUpperCase();
        if (!readsByMarket.has(m)) readsByMarket.set(m, await this.partnerAdoptionReadsForMarket(m));
        projected.push(
          projectProductAdoption(
            enrichProductAdoptionWithPartnerSignals(productAdoptionFactsFromCs(f), readsByMarket.get(m)!),
            CS_THRESHOLDS.adoptionWindowDays,
          ),
        );
      }
      return buildAdoptionReport(projected);
    }
    const scope = this.scopeOf(u);
    const { facts } = await this.loadFacts(scope, now);
    const rows = sortRows(facts.map((f) => orgRow(f, now)));
    const tasks = kind === 'escalations' && facts.length
      ? await this.prisma.customerSuccessTask.findMany({ where: { orgRef: { in: facts.map((f) => f.orgRef) }, kind: 'ESCALATION', status: { in: [...CS_OPEN_STATUSES] } } })
      : [];
    return buildReport(kind as CsReportKind, { rows, facts, tasks, now, callerSub: u.sub });
  }

  async report(u: AuthUser, kind: string, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'reports');
    const r = await this.reportData(u, kind, now);
    await this.audit(u, 'customer_success.report_generated', kind, { kind, format: 'json', rows: r.rows.length });
    return { generatedAt: now.toISOString(), ...r };
  }

  async reportCsv(u: AuthUser, kind: string, now = new Date()): Promise<string> {
    this.assertEnabled();
    this.caps(u, 'exportCsv');
    const r = await this.reportData(u, kind, now);
    await this.audit(u, 'customer_success.report_generated', kind, { kind, format: 'csv', rows: r.rows.length });
    return toCsv(r.columns, r.rows as Array<Record<string, unknown>>);
  }
}
