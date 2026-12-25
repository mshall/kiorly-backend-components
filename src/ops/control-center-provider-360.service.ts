import { Inject, Injectable, Optional } from '@nestjs/common';
import { AuthUser } from '../common/auth';
import { ApiError, badRequest, forbidden, notFound, unavailable } from '../common/errors';
import { newId } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';
import { loginOptsFromActivitySignal } from './activity-signal-contract';
import { ACTIVITY_SIGNAL_PORT, type ActivitySignalPort } from './activity-signal.port';
import { ControlCenterCustomerSuccessService } from './control-center-customer-success.service';
import {
  CS_THRESHOLDS,
  adoptionOf,
  indicatorsFor,
  milestonesFor,
  onboardingProgress,
  renewalsOf,
  type CsOrgFacts,
} from './control-center-customer-success';
import { csOrgRowInScope, csScopeFor } from './control-center-customer-success-scope';
import type { BillingSubscriptionProjection, BillingVertical } from './billing-read-contracts';
import {
  listOrgSubscriptionProjections,
  partnerKindForVertical,
  pickOrgSubscriptionProjection,
  ProductPartnerReadClient,
  type ProductBillingKind,
} from './product-billing-projection.client';
import type { BillingSnapshotCompleteness, PartnerUnavailableSlot } from './partner-read-contracts';
import { ACTIVITY_POLICY_PORT, type ActivityPolicyPort } from './activity-policy.port';
import { proposedDefaultPolicyPayload, validateThresholds } from './activity-policy';
import {
  DEFAULT_PROV_ACTIVITY_THRESHOLDS,
  ORG_REF_RE,
  PROV_EXPORT_DOMAIN,
  PROV_SAVED_VIEW_DOMAIN,
  PROV_STATUS_DIMENSIONS,
  PROV_SUBSCRIPTION_STATUSES,
  activityOf,
  allowedProvTabs,
  applyProvCursor,
  assertProvBulkAction,
  assertProvExportColumns,
  filterProvIndexRows,
  filterProvRows,
  paginateProvRows,
  parseBulkRevisions,
  parseProvListQuery,
  parseSavedViewBody,
  provCapabilities,
  provExportRowOf,
  provFilterNeedsEnrichedFacts,
  provider360Denial,
  registryRowOf,
  sortProvRows,
  statusDimensionsOf,
  provHealthScore,
  type ProvActivityOpts,
  type ProvActivityThresholds,
  type ProvBillingInput,
  type ProvBulkItemOutcome,
  type ProvCapabilities,
  type ProvListFilter,
  type ProvRegistryRow,
} from './control-center-provider-360';
import { revenueBlockForProfile } from './control-center-provider-revenue.service';
import { PROVIDER_ACQUISITION_READ, type ProviderAcquisitionReadPort } from '../common/ports/provider-acquisition.port';
import { createHash } from 'node:crypto';
import {
  jobBelongsToOrg,
  migrationViewFromJobs,
  migrationViewUnavailable,
  parseMigrationJobCreate,
} from './control-center-migration-hub';
import { MigrationHubClient } from './control-center-migration-hub.client';
import {
  assertNoClinicalColumns,
  authorizeExportDownload,
  buildSecureExportRow,
  newExportRequestId,
  planExportRequest,
  renderAggregateCsv,
  sealGeneratedExport,
  type SecureExportRequest,
} from './control-center-secure-export';
import { REPORTING_ENABLE_ENV } from './control-center-reporting';
import {
  getExportArtifact,
  issueExportDownloadToken,
  verifyExportDownloadToken,
} from './control-center-export-ttl';

const MAX_SAVED = 25;

type BillingCacheEntry =
  | {
      available: true;
      rows: BillingSubscriptionProjection[];
      history: BillingSubscriptionProjection[];
      droppedRows: number;
      historyDroppedRows: number;
      asOf: string;
      unavailable: PartnerUnavailableSlot[];
      noBillingSor: boolean;
      hitMaxRows: boolean;
      completeness: BillingSnapshotCompleteness | null;
      freshness: string;
    }
  | { available: false; reasonCode: string };

const SUBSCRIPTION_UNAVAILABLE_FIELDS = /subscription|billing.?sor|org.?subscription/i;

/**
 * Provider 360° Management Center — Business workspace operational registry.
 * Reuses CS fact loading + Passport IdentityMapping org identity. No clinical payloads.
 *
 * R10-01: subscriptionStatus from signed product billing projections (never from onboarding facts).
 * R10-16: cheap org-index pagination when dimension filters are absent; page-scoped fact enrichment.
 * R10-02: activity timestamps come from injectable ActivitySignalPort (default UNAVAILABLE
 * → ACTIVITY_UNKNOWN). Never invent login history; live Passport enablement is BLOCKED_FOUNDER (FA-18).
 */
@Injectable()
export class ControlCenterProvider360Service {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cs: ControlCenterCustomerSuccessService,
    @Inject(ACTIVITY_SIGNAL_PORT) private readonly activitySignals: ActivitySignalPort,
    private readonly partners: ProductPartnerReadClient,
    @Optional() @Inject(ACTIVITY_POLICY_PORT) private readonly activityPolicies: ActivityPolicyPort | undefined,
    @Optional() @Inject(PROVIDER_ACQUISITION_READ) private readonly acquisitionCrm?: ProviderAcquisitionReadPort,
    @Optional() private readonly migrationHub?: MigrationHubClient,
  ) {}

  private assertEnabled() {
    const d = provider360Denial();
    if (d) throw forbidden(d.code, d.message, { key: d.key, scope: d.scope });
  }

  private caps(u: AuthUser, need: keyof ProvCapabilities): ProvCapabilities {
    const c = provCapabilities(u.roles);
    if (!c[need]) throw forbidden('FORBIDDEN_ROLE', 'Insufficient role for this Provider 360 action', { capability: need });
    return c;
  }

  private audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: {
        actor: u.sub,
        action,
        resource: 'provider-360',
        resourceId: resourceId ?? undefined,
        metadata: metadata as object,
      },
    });
  }

  /** Resolve privacy-minimized activity opts from ActivitySignalPort (fail closed). */
  private async activityOptsFor(f: CsOrgFacts): Promise<ProvActivityOpts> {
    const avail = await this.activitySignals.getOrgActivitySignal({
      orgRef: f.orgRef,
      productKey: f.product,
      canonicalOrgId: f.canonicalOrgId,
    });
    return loginOptsFromActivitySignal(avail);
  }

  private async activityOptsBatch(facts: readonly CsOrgFacts[]): Promise<Map<string, ProvActivityOpts>> {
    const entries = await Promise.all(
      facts.map(async (f) => [f.orgRef, await this.activityOptsFor(f)] as const),
    );
    return new Map(entries);
  }

  private async factsForOrg(u: AuthUser, orgRef: string, now: Date): Promise<CsOrgFacts> {
    if (!ORG_REF_RE.test(orgRef)) throw badRequest('ORG_REF_INVALID', 'orgRef is invalid');
    const { facts: [f] } = await this.cs.packageScopedFacts(u, now, orgRef);
    if (!f) {
      await this.audit(u, 'provider_360.access_denied', orgRef, { reason: 'ORG_NOT_IN_SCOPE' });
      throw notFound('ORG_NOT_FOUND', 'No Business organisation with this reference in your scope');
    }
    // Defence in depth: re-check tuple match.
    const scope = csScopeFor(u);
    if (!csOrgRowInScope(scope, { orgRef: f.orgRef, market: f.market, canonicalOrgId: f.canonicalOrgId })) {
      await this.audit(u, 'provider_360.access_denied', orgRef, { reason: 'ORG_NOT_IN_SCOPE' });
      throw notFound('ORG_NOT_FOUND', 'No Business organisation with this reference in your scope');
    }
    return f;
  }

  /** Per-request cache of signed billing snapshots keyed by kind+market (never invent zeros). */
  private async billingSnapshot(
    cache: Map<string, BillingCacheEntry>,
    kind: ProductBillingKind,
    market: string,
  ): Promise<BillingCacheEntry> {
    const key = `${kind}:${market.toUpperCase()}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const read = await this.partners.billing(kind, market);
    const entry: BillingCacheEntry = read.ok
      ? {
          available: true,
          rows: read.data.rows,
          history: read.data.history ?? [],
          droppedRows: read.data.droppedRows ?? 0,
          historyDroppedRows: read.data.historyDroppedRows ?? 0,
          asOf: read.data.asOf,
          unavailable: read.data.unavailable ?? [],
          noBillingSor: read.data.noBillingSor === true,
          hitMaxRows: read.data.hitMaxRows === true,
          completeness: read.data.completeness ?? null,
          freshness: read.freshness,
        }
      : { available: false, reasonCode: read.reasonCode };
    cache.set(key, entry);
    return entry;
  }

  private billingInputForOrg(
    f: Pick<CsOrgFacts, 'orgRef' | 'product' | 'canonicalOrgId' | 'market'>,
    snap: BillingCacheEntry | null,
  ): ProvBillingInput {
    if (!snap) return { available: false };
    if (!snap.available) return { available: false };
    const verticalHint =
      (f.product ?? '').toUpperCase() === 'NURSE' || (f.product ?? '').toUpperCase() === 'NURSING'
        ? ('NURSING' as BillingVertical)
        : ((f.product ?? '').toUpperCase() as BillingVertical | undefined);
    const alsoMatch = [f.orgRef, f.canonicalOrgId].filter((x): x is string => !!x);
    const hint =
      verticalHint && ['CLINIC', 'NURSING', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY'].includes(verticalHint)
        ? verticalHint
        : undefined;
    const matches = listOrgSubscriptionProjections(
      { subscriptions: snap.rows },
      f.canonicalOrgId ?? f.orgRef,
      hint,
      alsoMatch,
    );
    const projection = pickOrgSubscriptionProjection(
      { subscriptions: snap.rows },
      f.canonicalOrgId ?? f.orgRef,
      hint,
      alsoMatch,
    );
    if (matches.length > 1 && !projection) {
      return { available: true, projection: null, concurrentConflict: true };
    }
    if (projection) {
      return {
        available: true,
        projection: {
          subscriptionStatus: projection.subscriptionStatus,
          contractedRecurringMinor: projection.contractedRecurringMinor,
          trialEndsAt: projection.trialEndsAt,
          cancelExpandContract: projection.cancelExpandContract,
          reasonCode: projection.reasonCode,
        },
      };
    }
    const historyMatches = listOrgSubscriptionProjections(
      { subscriptions: snap.history },
      f.canonicalOrgId ?? f.orgRef,
      hint,
      alsoMatch,
    );
    const asOfOk = typeof snap.asOf === 'string' && Number.isFinite(Date.parse(snap.asOf));
    const verticalForUnavailable =
      hint ?? (verticalHint && ['CLINIC', 'NURSING', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY'].includes(verticalHint)
        ? verticalHint
        : undefined);
    const subscriptionUnavailable = snap.unavailable.some(
      (u) =>
        (!verticalForUnavailable || u.vertical === verticalForUnavailable)
        && SUBSCRIPTION_UNAVAILABLE_FIELDS.test(u.field),
    );
    // Dropped rows, MAX_ROWS, stale freshness, missing asOf, or subscription unavailable
    // slots make a missing org row incomplete evidence — never NEVER_SUBSCRIBED.
    const snapshotBlocked =
      snap.droppedRows > 0
      || snap.historyDroppedRows > 0
      || snap.hitMaxRows
      || snap.noBillingSor
      || snap.freshness !== 'request_time'
      || !asOfOk
      || subscriptionUnavailable;
    const proven =
      !snapshotBlocked
      && snap.completeness?.proven === true
      && snap.completeness.historyCoverage === true
      && snap.freshness === 'request_time';
    return {
      available: true,
      projection: null,
      orgAbsentFromSnapshot: true,
      previouslySubscribed: historyMatches.length > 0,
      snapshotCompletenessProven: proven,
    };
  }

  private async billingForFacts(
    facts: readonly CsOrgFacts[],
    cache: Map<string, BillingCacheEntry>,
  ): Promise<Map<string, ProvBillingInput>> {
    const out = new Map<string, ProvBillingInput>();
    for (const f of facts) {
      const kind = partnerKindForVertical(f.product);
      if (!kind) {
        out.set(f.orgRef, { available: false });
        continue;
      }
      const snap = await this.billingSnapshot(cache, kind, f.market);
      out.set(f.orgRef, this.billingInputForOrg(f, snap));
    }
    return out;
  }

  /**
   * Write classification columns for every projected organisation.
   * Batches stay under the facts cap. A status-filter page then reads those columns in SQL.
   */
  private async ensureRegistryClassification(now: Date, billingCache: Map<string, BillingCacheEntry>): Promise<void> {
    const local = await this.cs.localClassificationFingerprint();
    const products = await this.cs.registryIndexProducts();
    const billingBits: string[] = [];
    for (const row of products) {
      const kind = partnerKindForVertical(row.product);
      if (!kind) {
        billingBits.push(`${row.market}:${row.product ?? ''}:none`);
        continue;
      }
      const snap = await this.billingSnapshot(billingCache, kind, row.market);
      billingBits.push(snap.available
        ? `${kind}:${row.market}:ok:${snap.asOf ?? ''}:${snap.rows.length}:${snap.freshness}:${snap.completeness?.proven === true}`
        : `${kind}:${row.market}:unavailable:${snap.reasonCode ?? ''}`);
    }
    const fingerprint = `${local}|${billingBits.sort().join(',')}`;
    if (await this.cs.classificationProjectionCurrent(fingerprint)) return;

    const orgRefs = await this.cs.registryIndexOrgRefs();
    for (let i = 0; i < orgRefs.length; i += 200) {
      const batch = orgRefs.slice(i, i + 200);
      const facts = await this.cs.registryFactsFor(batch, now);
      const billingByOrg = await this.billingForFacts(facts, billingCache);
      const classified = await this.rowsFromFacts(facts, billingByOrg, now);
      const written = new Set(classified.map((row) => row.orgRef));
      await this.cs.writeRegistryClassification([
        ...classified.map((row) => ({
          orgRef: row.orgRef,
          health: row.health,
          acquisition: row.statuses.acquisition,
          onboarding: row.statuses.onboarding,
          commercialReadiness: row.statuses.commercialReadiness,
          subscriptionStatus: row.subscriptionStatus,
          activityStatus: row.activityStatus,
          marketplace: row.statuses.marketplace,
          compliance: row.statuses.compliance,
        })),
        // An indexed organisation whose facts did not load stays UNKNOWN. It is not dropped from the count.
        ...batch.filter((orgRef) => !written.has(orgRef)).map((orgRef) => ({
          orgRef,
          health: 'UNKNOWN',
          acquisition: 'UNKNOWN',
          onboarding: 'UNKNOWN',
          commercialReadiness: 'UNKNOWN',
          subscriptionStatus: 'UNKNOWN',
          activityStatus: 'ACTIVITY_UNKNOWN',
          marketplace: 'UNKNOWN',
          compliance: 'UNKNOWN',
        })),
      ]);
    }
    await this.cs.markClassificationCurrent(fingerprint);
  }

  private async activityThresholdsFor(f: Pick<CsOrgFacts, 'market' | 'product'>): Promise<ProvActivityThresholds> {
    if (!this.activityPolicies) {
      // W433: no port provided (the marketplace activity-policy module is not part of this deployment) = no ACTIVE version = the proposed default, as before.
      const d = proposedDefaultPolicyPayload((f.product ?? 'ALL').toUpperCase());
      const t = validateThresholds(d.thresholds);
      const th = 'error' in t ? d.thresholds : t;
      return { activeDays: th.activeDays, atRiskDays: th.atRiskDays, inactiveDays: th.inactiveDays };
    }
    const policy = await this.activityPolicies.effectivePolicy(f.market, f.product ?? 'ALL');
    return {
      activeDays: policy.thresholds.activeDays,
      atRiskDays: policy.thresholds.atRiskDays,
      inactiveDays: policy.thresholds.inactiveDays,
    };
  }

  private async rowsFromFacts(
    facts: readonly CsOrgFacts[],
    billingByOrg: Map<string, ProvBillingInput>,
    now: Date,
  ): Promise<ProvRegistryRow[]> {
    const optsByOrg = await this.activityOptsBatch(facts);
    const rows: ProvRegistryRow[] = [];
    for (const f of facts) {
      rows.push(
        registryRowOf(
          f,
          {
            ...(optsByOrg.get(f.orgRef) ?? { loginSourceAvailable: false }),
            billing: billingByOrg.get(f.orgRef) ?? { available: false },
            activityThresholds: await this.activityThresholdsFor(f),
          },
          now,
        ),
      );
    }
    return rows;
  }

  async list(u: AuthUser, raw: Record<string, string>, now = new Date()) {
    this.assertEnabled();
    const caps = this.caps(u, 'read');
    const filter = parseProvListQuery(raw);
    const billingCache = new Map<string, BillingCacheEntry>();
    const needsEnriched = provFilterNeedsEnrichedFacts(filter);
    if (needsEnriched) await this.ensureRegistryClassification(now, billingCache);

    const queryPath: 'ORG_INDEX_PAGE' = 'ORG_INDEX_PAGE';
    // R11-08: identity and status filters, exact count, and page all run on the projection.
    const pageMeta = await this.cs.packageScopedOrgIndexPage(u, filter, u.sub);
    const portfolioScope = { matchedOrgs: pageMeta.matchedOrgs, capped: false, cap: pageMeta.matchedOrgs };
    const pageRefs = pageMeta.organisations.map((r) => r.orgRef);
    const { facts } = pageRefs.length
      ? await this.cs.packageScopedFacts(u, now, pageRefs)
      : { facts: [] as CsOrgFacts[] };
    const billingByOrg = await this.billingForFacts(facts, billingCache);
    const organisations = sortProvRows(await this.rowsFromFacts(facts, billingByOrg, now));
    const pagination = {
      page: pageMeta.page,
      pageSize: pageMeta.pageSize,
      total: pageMeta.total,
      totalPages: Math.max(1, Math.ceil(pageMeta.total / pageMeta.pageSize)),
      nextCursor: pageMeta.nextCursor,
    };

    await this.audit(u, 'provider_360.registry_listed', null, {
      total: pagination.total,
      page: pagination.page,
      pageSize: pagination.pageSize,
      queryPath,
      filters: {
        q: filter.q ? true : null,
        market: filter.market ?? null,
        product: filter.product ?? null,
        activity: filter.activity ?? null,
        acquisition: filter.acquisition ?? null,
        commercialReadiness: filter.commercialReadiness ?? null,
        subscription: filter.subscription ?? null,
      },
    });
    return {
      enabled: true,
      generatedAt: now.toISOString(),
      capabilities: caps,
      tabs: allowedProvTabs(u.roles),
      statusDimensions: [...PROV_STATUS_DIMENSIONS],
      subscriptionStatuses: [...PROV_SUBSCRIPTION_STATUSES],
      activityRule:
        'R10-02 ActivitySignalPort → lastSuccessfulAuthAt / lastInteractiveSessionAt / lastMeaningfulUsageAt; ACTIVITY_UNKNOWN when UNAVAILABLE; refresh/health/poll/M2M excluded from meaningful; no PHI; live Passport FA-18 BLOCKED_FOUNDER',
      healthRule: 'D-71 canonical customer health (six weighted dimensions + severe SAFETY/RELIABILITY override; see CUSTOMER_HEALTH_DEFINITION_VERSION); healthScore remains the OB-36 activation score and is null until the evaluator has run; no AI',
      commercialRule:
        'commercialReadiness from onboarding facts (subscriptionReady/payReady); subscriptionStatus from signed product billing projections — READY ≠ ACTIVE_PAID; missing billing ⇒ UNKNOWN',
      queryPath,
      queryPathNote:
        'Registry pages filter, count, and page the assignment-preserving projection in the database (R11-08), including status, health, and subscription filters. Classification is refreshed when source facts, activity policy, or billing reachability change. Full facts load for the returned page only. Counts are exact scoped totals (no silent truncate).',
      thresholds: {
        staleActivityDays: DEFAULT_PROV_ACTIVITY_THRESHOLDS.activeDays,
        activationScoreRedBelow: CS_THRESHOLDS.activationScoreRedBelow,
        activityPolicy: 'effective ActivityPolicyService (ACTIVE or PROPOSED_DEFAULT)',
      },
      portfolioScope,
      pagination,
      organisations,
    };
  }

  async profile(u: AuthUser, orgRef: string, now = new Date()) {
    this.assertEnabled();
    const caps = this.caps(u, 'read');
    const f = await this.factsForOrg(u, orgRef, now);
    const login = await this.activityOptsFor(f);
    const billingCache = new Map<string, BillingCacheEntry>();
    const kind = partnerKindForVertical(f.product);
    const snap = kind ? await this.billingSnapshot(billingCache, kind, f.market) : null;
    const billing = this.billingInputForOrg(f, snap);
    const activityThresholds = await this.activityThresholdsFor(f);
    const activity = activityOf(f, login, now, activityThresholds);
    const statuses = statusDimensionsOf(f, activity, now, billing);
    const health = provHealthScore(f);
    const tabs = allowedProvTabs(u.roles);
    const tabPayload: Record<string, unknown> = {
      overview: {
        organisation: {
          orgRef: f.orgRef,
          name: f.name,
          nameAr: f.nameAr,
          product: f.product,
          market: f.market,
          canonicalOrgId: f.canonicalOrgId,
          applicationId: f.application?.id ?? null,
          partnerConnectionId: f.connection?.id ?? null,
        },
        statuses,
        health,
        activitySummary: {
          activityStatus: activity.activityStatus,
          lastLoginAt: activity.lastLogin.at,
          lastMeaningfulUsageAt: activity.lastMeaningfulUsage.at,
        },
      },
    };
    if (tabs.includes('onboarding')) {
      tabPayload.onboarding = { progress: onboardingProgress(f, now), milestones: milestonesFor(f), applicationStatus: f.application?.status ?? null };
    }
    if (tabs.includes('acquisition') && caps.crm) {
      const crm = this.acquisitionCrm
        ? await this.acquisitionCrm.readForProvider360(u, {
            orgRef: f.orgRef,
            canonicalOrgId: f.canonicalOrgId,
            market: f.market,
            vertical: f.product,
            applicationId: f.application?.id ?? null,
          })
        : {
            crmEnabled: false,
            availability: 'CRM_UNAVAILABLE' as const,
            linkStatus: 'UNAVAILABLE' as const,
            prospect: null,
            timeline: [],
            actions: [],
            navigation: null,
            honesty: { historyPreservedAfterConversion: true, noSilentMerge: true, sor: 'growth.provider-acquisition' },
          };
      tabPayload.acquisition = {
        connectionStatus: f.connection?.status ?? null,
        connectionKind: f.connection?.kind ?? null,
        acquisitionStatus: statuses.acquisition,
        ownerSub: f.account?.ownerSub ?? null,
        crm,
      };
    }
    if (tabs.includes('commercial') && caps.commercial) {
      tabPayload.commercial = {
        ...renewalsOf(f, now),
        commercialReadiness: statuses.commercialReadiness,
        /** @deprecated Alias of commercialReadiness */
        commercialStatus: statuses.commercialReadiness,
        subscriptionStatus: statuses.subscription,
        subscriptionReady: f.application?.facts.subscriptionReady ?? null,
        payReady: f.application?.facts.payReady ?? null,
        billingAuthority: billing.available
          ? (billing.projection
            ? 'PRODUCT_BILLING_PROJECTION'
            : billing.previouslySubscribed
              ? 'PRODUCT_BILLING_HISTORY_ROW'
              : billing.snapshotCompletenessProven
                ? 'PRODUCT_BILLING_COMPLETE_NO_ORG_ROW'
                : 'PRODUCT_BILLING_INCOMPLETE_SNAPSHOT')
          : 'UNAVAILABLE',
        contractedRecurringMinor: billing.projection?.contractedRecurringMinor ?? null,
        cashCollectedMinor: null,
        trialEndsAt: billing.projection?.trialEndsAt ?? null,
        note:
          'commercialReadiness is onboarding only; subscriptionStatus is product OrgSubscription×PlanPrice / Subscription×PlanPrice via signed billing door. Contracted recurring ≠ cash collected. Missing or incomplete billing snapshot ⇒ UNKNOWN (not NEVER_SUBSCRIBED). No high-risk financial mutation from Provider 360. Dental SoR readable without inventing Egypt prices.',
      };
    }
    if (tabs.includes('commercial') && caps.commercial) {
      // Customer Revenue Intelligence slice 1: finance-scope gated, flag OFF by default; key omitted when not allowed.
      const revenue = await revenueBlockForProfile(
        {
          partners: this.partners,
          audit: (action, metadata) => this.audit(u, action, f.orgRef, metadata),
          // History is only this organisation's captured month-end rows (coverage markers are keyed `coverage:*` and carry no org id).
          history: (o) => this.prisma.controlCenterRevenueSnapshot.findMany({ where: { canonicalOrgId: o.canonicalOrgId }, orderBy: { period: 'asc' }, take: 240 }),
        },
        u,
        { orgRef: f.orgRef, market: f.market, canonicalOrgId: f.canonicalOrgId, product: f.product },
        now,
      );
      if (revenue) tabPayload.revenue = revenue;
    }
    if (tabs.includes('activity')) {
      tabPayload.activity = activity;
    }
    if (tabs.includes('marketplace')) {
      tabPayload.marketplace = {
        status: statuses.marketplace,
        listings: f.listings,
        connectionStatus: f.connection?.status ?? null,
      };
    }
    if (tabs.includes('compliance') && caps.compliance) {
      tabPayload.compliance = {
        status: statuses.compliance,
        openSignals: [...f.openSignals].sort(),
        activationScore: f.activationScore,
        support: f.support,
      };
    }
    if (tabs.includes('adoption')) {
      tabPayload.adoption = adoptionOf(f);
    }
    if (tabs.includes('migration')) {
      tabPayload.migration = await this.migrationForFacts(f);
    }
    if (tabs.includes('support')) {
      const tasks = await this.prisma.customerSuccessTask.findMany({
        where: { orgRef: f.orgRef },
        orderBy: [{ updatedAt: 'desc' }],
        take: 50,
        select: {
          id: true, kind: true, category: true, title: true, status: true, priority: true,
          escalationLevel: true, assigneeSub: true, dueAt: true, revision: true, updatedAt: true,
        },
      });
      tabPayload.support = { open: f.support, tasks, openTasks: f.tasks.openTasks, openEscalations: f.tasks.openEscalations };
    }

    // Indicators always available on overview for health explainability (operational metadata).
    tabPayload.overview = {
      ...(tabPayload.overview as object),
      indicators: indicatorsFor(f, now),
    };

    await this.audit(u, 'provider_360.profile_viewed', f.orgRef, { market: f.market, tabs: tabs.length });
    return {
      generatedAt: now.toISOString(),
      capabilities: caps,
      allowedTabs: tabs,
      privacy: 'OPERATIONAL_METADATA_ONLY' as const,
      clinical: 'DENIED' as const,
      ...tabPayload,
    };
  }

  async migration(u: AuthUser, orgRef: string) {
    this.assertEnabled();
    this.caps(u, 'read');
    const f = await this.factsForOrg(u, orgRef, new Date());
    const view = await this.migrationForFacts(f);
    await this.audit(u, 'provider_360.migration_viewed', f.orgRef, { market: f.market, availability: view.availability });
    return { orgRef: f.orgRef, market: f.market, product: f.product, ...view };
  }

  async createMigrationJob(u: AuthUser, orgRef: string, body: Record<string, unknown>) {
    this.assertEnabled();
    this.caps(u, 'manageAccounts');
    const f = await this.factsForOrg(u, orgRef, new Date());
    let parsed: ReturnType<typeof parseMigrationJobCreate>;
    try {
      parsed = parseMigrationJobCreate(body ?? {}, { orgRef: f.orgRef, canonicalOrgId: f.canonicalOrgId, market: f.market });
    } catch (err) {
      const code = err instanceof Error ? err.message : 'INVALID_INPUT';
      throw badRequest(code, 'Migration job request is not valid for this organisation');
    }
    const hub = this.migrationHub ?? new MigrationHubClient();
    const tenantId = f.canonicalOrgId ?? f.orgRef;
    const id = `mhjob_cc_${createHash('sha256').update(`${f.orgRef}:${parsed.idempotencyKey}`).digest('hex').slice(0, 24)}`;
    const created = await hub.createJob({
      id,
      projectId: parsed.projectId,
      residencyCell: parsed.residencyCell,
      tenantId,
    });
    const confirmed = created.ok ? created : await hub.getJob(id);
    if (!confirmed.ok) {
      await this.audit(u, 'provider_360.migration_job_refused', f.orgRef, { reasonCode: created.ok ? confirmed.reasonCode : created.reasonCode });
      throw unavailable('MIGRATION_HUB_UNAVAILABLE', 'Migration Hub did not create the job', {
        reasonCode: created.ok ? confirmed.reasonCode : created.reasonCode,
      });
    }
    const job = confirmed.data;
    if (!jobBelongsToOrg(job, { orgRef: f.orgRef, canonicalOrgId: f.canonicalOrgId })) {
      throw unavailable('MIGRATION_HUB_UNAVAILABLE', 'Migration Hub job could not be confirmed for this organisation');
    }
    await this.audit(u, 'provider_360.migration_job_requested', f.orgRef, {
      jobId: job.id,
      stage: job.stage,
      residencyCell: job.residencyCell,
    });
    return { orgRef: f.orgRef, job, clinical: 'DENIED' as const, sor: 'kiorly-migration-hub' as const };
  }

  private async migrationForFacts(f: { orgRef: string; canonicalOrgId: string | null }) {
    const hub = this.migrationHub ?? new MigrationHubClient();
    if (!hub.credential()) return migrationViewUnavailable('HUB_NOT_CONFIGURED');
    const listed = await hub.listJobs();
    if (!listed.ok) return migrationViewUnavailable(listed.reasonCode);
    const scoped = listed.data.filter((job) => jobBelongsToOrg(job, { orgRef: f.orgRef, canonicalOrgId: f.canonicalOrgId }));
    return migrationViewFromJobs(scoped);
  }

  async listSavedViews(u: AuthUser) {
    this.assertEnabled();
    this.caps(u, 'read');
    const rows = await this.prisma.controlCenterSavedReport.findMany({
      where: { ownerSub: u.sub, domain: PROV_SAVED_VIEW_DOMAIN },
      orderBy: { updatedAt: 'desc' },
      take: MAX_SAVED,
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      filters: r.filters,
      columns: r.columns,
      revision: r.revision,
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  async saveView(u: AuthUser, body: Record<string, unknown>) {
    this.assertEnabled();
    this.caps(u, 'read');
    let parsed: ReturnType<typeof parseSavedViewBody>;
    try {
      parsed = parseSavedViewBody(body);
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'SAVED_NAME_INVALID';
      throw badRequest(code, 'Invalid saved view');
    }
    const count = await this.prisma.controlCenterSavedReport.count({
      where: { ownerSub: u.sub, domain: PROV_SAVED_VIEW_DOMAIN },
    });
    if (count >= MAX_SAVED) throw badRequest('SAVED_LIMIT', `At most ${MAX_SAVED} saved views per operator`);
    const id = newId('kx_srv');
    const row = await this.prisma.controlCenterSavedReport.create({
      data: {
        id,
        ownerSub: u.sub,
        name: parsed.name,
        domain: PROV_SAVED_VIEW_DOMAIN,
        filters: parsed.filters as object,
        columns: parsed.columns,
      },
    });
    await this.audit(u, 'provider_360.saved_view_created', id, { name: parsed.name });
    return { id: row.id, name: row.name, filters: row.filters, columns: row.columns, revision: row.revision };
  }

  async deleteSavedView(u: AuthUser, id: string) {
    this.assertEnabled();
    this.caps(u, 'read');
    const row = await this.prisma.controlCenterSavedReport.findFirst({
      where: { id, ownerSub: u.sub, domain: PROV_SAVED_VIEW_DOMAIN },
    });
    if (!row) throw notFound('SAVED_VIEW_NOT_FOUND', 'Saved view not found');
    await this.prisma.controlCenterSavedReport.delete({ where: { id } });
    await this.audit(u, 'provider_360.saved_view_deleted', id, {});
    return { ok: true };
  }

  /** Governed bulk ops — assignment-preserving; never auto high-risk financial changes. */
  async bulk(u: AuthUser, body: Record<string, unknown>, now = new Date()) {
    this.assertEnabled();
    const caps = this.caps(u, 'bulk');
    const actionRaw = typeof body.action === 'string' ? body.action : '';
    let action: ReturnType<typeof assertProvBulkAction>;
    try {
      action = assertProvBulkAction(actionRaw);
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'BULK_ACTION_FORBIDDEN';
      throw badRequest(code, 'Bulk action not allowed (financial auto-changes are forbidden)');
    }
    const orgRefs = Array.isArray(body.orgRefs)
      ? body.orgRefs.filter((x): x is string => typeof x === 'string' && ORG_REF_RE.test(x)).slice(0, 100)
      : [];
    if (!orgRefs.length) throw badRequest('ORG_REFS_REQUIRED', 'Provide orgRefs (max 100)');

    const idempotencyKey =
      typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim().slice(0, 128) : '';
    if (idempotencyKey) {
      // Durable replay via recent audited bulk results (no second SoR table).
      const recent = await this.prisma.auditLog.findMany({
        where: {
          actor: u.sub,
          action: { in: ['provider_360.bulk_assign_owner', 'provider_360.bulk_export', 'provider_360.bulk_tag'] },
          resource: 'provider-360',
          createdAt: { gte: new Date(now.getTime() - 7 * 86_400_000) },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      for (const row of recent) {
        const meta = (row.metadata ?? {}) as Record<string, unknown>;
        if (meta.idempotencyKey !== idempotencyKey || !meta.result || typeof meta.result !== 'object') continue;
        const prior = meta.result as Record<string, unknown>;
        if (row.action === 'provider_360.bulk_export' && typeof meta.exportId === 'string') {
          const replayed = await this.replayExportResult(u, meta.exportId, prior);
          if (replayed) return replayed;
        }
        return prior;
      }
    }

    const { facts } = await this.cs.packageScopedFacts(u, now);
    const visible = new Set(facts.map((f) => f.orgRef));
    const inScope = orgRefs.filter((o) => visible.has(o));
    const deniedRefs = orgRefs.filter((o) => !visible.has(o));
    if (deniedRefs.length) {
      await this.audit(u, 'provider_360.bulk_denied', null, { action, denied: deniedRefs.length, orgRefs: deniedRefs.slice(0, 20) });
    }

    if (action === 'EXPORT_SELECTION') {
      return this.secureExportSelection(u, caps, facts, inScope, deniedRefs, body, idempotencyKey, now);
    }

    if (action === 'ASSIGN_OWNER') {
      return this.governedBulkAssignOwner(u, inScope, deniedRefs, body, idempotencyKey, now);
    }

    // ADD_CS_TAG — operational tag via audit metadata only (no second task SoR; no duplicate CS tasks).
    const tag = typeof body.tag === 'string' ? body.tag.trim().slice(0, 40) : '';
    if (!tag || !/^[A-Z0-9_]{2,40}$/.test(tag)) throw badRequest('TAG_INVALID', 'tag must be UPPER_SNAKE (2–40)');
    const tagResult = { action, processed: inScope.length, denied: deniedRefs.length, tag, items: inScope.map((orgRef) => ({ orgRef, status: 'ok' as const })) };
    await this.audit(u, 'provider_360.bulk_tag', null, { tag, orgRefs: inScope.length, idempotencyKey: idempotencyKey || null, result: tagResult });
    return tagResult;
  }

  /**
   * R10-05: bulk CS owner assignment via authorized CS package command (no raw DB bypass).
   * Validates workforce eligibility; per-item outcomes; optional idempotency + revisions.
   */
  private async governedBulkAssignOwner(
    u: AuthUser,
    inScope: string[],
    deniedRefs: string[],
    body: Record<string, unknown>,
    idempotencyKey: string,
    now: Date,
  ) {
    const ownerSub = typeof body.ownerSub === 'string' ? body.ownerSub.trim() : '';
    if (!ownerSub) throw badRequest('OWNER_REQUIRED', 'ownerSub is required for ASSIGN_OWNER');
    // Globally ineligible owners (offboarded / no CS role / expired seats) fail the whole bulk.
    await this.cs.packageAssertOwnerEligible(u, ownerSub, now);
    const revisions = parseBulkRevisions(body.revisions);
    const items: ProvBulkItemOutcome[] = deniedRefs.map((orgRef) => ({
      orgRef,
      status: 'denied',
      code: 'ORG_NOT_IN_SCOPE',
    }));
    let updated = 0;
    for (const orgRef of inScope) {
      try {
        const saved = await this.cs.packageAssignOwner(
          u,
          orgRef,
          { ownerSub, revision: revisions[orgRef] },
          now,
        );
        items.push({ orgRef, status: 'ok', revision: saved.revision });
        updated++;
      } catch (e) {
        if (!(e instanceof ApiError)) {
          items.push({ orgRef, status: 'error', code: 'ASSIGN_FAILED' });
          continue;
        }
        const code = e.code;
        const reason = (e.getResponse() as { reason?: string } | string);
        const denyReason = typeof reason === 'object' ? reason?.reason : undefined;
        if (code === 'REVISION_CONFLICT' || e.getStatus() === 409) {
          items.push({ orgRef, status: 'conflict', code: 'REVISION_CONFLICT' });
        } else if ((code === 'OWNER_OUT_OF_SCOPE' || code === 'OWNER_INVALID') && denyReason === 'ORG_OUT_OF_SCOPE') {
          items.push({ orgRef, status: 'denied', code: 'OWNER_OUT_OF_SCOPE' });
        } else if (code === 'OWNER_OUT_OF_SCOPE' || code === 'OWNER_INVALID') {
          await this.audit(u, 'provider_360.bulk_assign_owner', null, {
            updated,
            failed: true,
            code,
            idempotencyKey: idempotencyKey || null,
          });
          throw e;
        } else if (code === 'ORG_NOT_FOUND') {
          items.push({ orgRef, status: 'denied', code });
        } else {
          items.push({ orgRef, status: 'error', code });
        }
      }
    }
    const result = {
      action: 'ASSIGN_OWNER' as const,
      processed: updated,
      denied: items.filter((i) => i.status === 'denied').length,
      items,
      // Never echo the raw ownerSub in the success payload beyond a boolean (audit has the actor).
      ownerValidated: true,
    };
    await this.audit(u, 'provider_360.bulk_assign_owner', null, {
      updated,
      ownerSub: true,
      idempotencyKey: idempotencyKey || null,
      result,
    });
    return result;
  }

  /**
   * R10-06: EXPORT_SELECTION uses Secure Export Framework — never returns the full dataset inline.
   * Explicit exportCsv permission, field allow-list, formula-injection-safe CSV, durable artifact + TTL.
   */
  private async secureExportSelection(
    u: AuthUser,
    caps: ProvCapabilities,
    facts: CsOrgFacts[],
    inScope: string[],
    deniedRefs: string[],
    body: Record<string, unknown>,
    idempotencyKey: string,
    now: Date,
  ) {
    if (!caps.exportCsv) {
      await this.audit(u, 'provider_360.bulk_export_denied', null, { reason: 'FORBIDDEN_ROLE' });
      throw forbidden('FORBIDDEN_ROLE', 'Insufficient role to export Provider Registry selection', { capability: 'exportCsv' });
    }
    let columns: ReturnType<typeof assertProvExportColumns>;
    try {
      columns = assertProvExportColumns(Array.isArray(body.columns) ? (body.columns as string[]) : null);
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'FORBIDDEN_EXPORT_FIELD';
      throw badRequest(code, 'Export columns violate Provider Registry field restrictions');
    }
    const clinical = assertNoClinicalColumns(columns);
    if (clinical) throw forbidden(clinical.code, clinical.message);

    const scoped = facts.filter((f) => inScope.includes(f.orgRef));
    const billingCache = new Map<string, BillingCacheEntry>();
    const billingByOrg = await this.billingForFacts(scoped, billingCache);
    const registry = sortProvRows(await this.rowsFromFacts(scoped, billingByOrg, now));
    const dataRows = registry.map(provExportRowOf);
    const { csv, rows } = renderAggregateCsv(columns, dataRows);

    const staff = await this.prisma.internalStaffMember.findFirst({
      where: { passportSub: u.sub },
      select: { status: true },
    });
    const offboarded = staff?.status === 'OFFBOARDED';
    // Provider 360 has its own feature flag; reuse the Secure Export domain catalogue without requiring the Reporting Center flag.
    const exportEnv = { ...process.env, [REPORTING_ENABLE_ENV]: 'true' };
    const planned = planExportRequest(
      { sub: u.sub, roles: u.roles, assignments: u.assignments },
      { domain: PROV_EXPORT_DOMAIN, columns: [...columns], organizations: inScope.slice(0, 50), tenants: inScope.slice(0, 50) },
      {
        env: exportEnv,
        now,
        offboarded,
        organizations: inScope.slice(0, 50),
        tenants: inScope.slice(0, 50),
      },
    );
    if (!('ok' in planned) || !planned.ok) {
      const err = planned as { code: string; message: string; status?: number };
      await this.audit(u, 'provider_360.bulk_export_denied', null, { reason: err.code });
      throw new ApiError(err.status ?? 403, err.code, err.message);
    }

    const exportId = newExportRequestId();
    const markets = [...new Set(registry.map((r) => r.market))];
    const row: SecureExportRequest = {
      ...buildSecureExportRow(planned, u.sub, now),
      id: exportId,
      domain: PROV_EXPORT_DOMAIN,
      status: planned.status === 'PENDING_APPROVAL' ? 'PENDING_APPROVAL' : 'QUEUED',
      filters: { ...planned.input.filters, domain: PROV_EXPORT_DOMAIN },
      columns: [...columns],
      markets: markets.length ? markets : [...planned.markets],
      resourceScope: {
        product: 'business',
        organizations: inScope.slice(0, 50),
        tenants: inScope.slice(0, 50),
      },
    };

    await this.prisma.controlCenterExportRequest.create({
      data: {
        id: exportId,
        domain: PROV_EXPORT_DOMAIN,
        status: row.status === 'PENDING_APPROVAL' ? 'PENDING_APPROVAL' : 'GENERATING',
        sensitivity: row.sensitivity,
        actorSub: u.sub,
        filters: { domain: PROV_EXPORT_DOMAIN, orgRefs: inScope } as object,
        columns: [...columns],
        markets: row.markets,
        resourceScope: row.resourceScope as object,
      },
    });

    if (row.status === 'PENDING_APPROVAL') {
      const pending = {
        action: 'EXPORT_SELECTION' as const,
        processed: 0,
        denied: deniedRefs.length,
        export: {
          id: exportId,
          domain: PROV_EXPORT_DOMAIN,
          status: 'PENDING_APPROVAL' as const,
          sensitivity: row.sensitivity,
          columns: [...columns],
          rows: 0,
          byteLength: 0,
          expiresAt: null,
          downloadToken: null,
          clinical: 'DENIED' as const,
          contactFields: 'DENIED' as const,
          financialFields: 'DENIED' as const,
        },
      };
      await this.audit(u, 'provider_360.bulk_export', exportId, {
        count: 0,
        columns: columns.length,
        exportId,
        idempotencyKey: idempotencyKey || null,
        result: pending,
      });
      return pending;
    }

    const sealed = await sealGeneratedExport(row, csv, {
      rows,
      truncated: false,
      filename: `kiorly-provider-registry-${now.toISOString().slice(0, 10)}.csv`,
      now,
    });

    const updated = await this.prisma.controlCenterExportRequest.update({
      where: { id: exportId },
      data: {
        status: 'READY',
        artifactId: sealed.artifact.id,
        byteLength: sealed.artifact.byteLength,
        rows: sealed.artifact.rows,
        truncated: sealed.artifact.truncated,
        expiresAt: sealed.artifact.expiresAt,
        retentionUntil: sealed.patch.retentionUntil ?? undefined,
        updatedAt: now,
      },
    });

    const result = {
      action: 'EXPORT_SELECTION' as const,
      processed: rows,
      denied: deniedRefs.length,
      // No organisations / full dataset — governed export handle only.
      export: {
        id: updated.id,
        domain: PROV_EXPORT_DOMAIN,
        status: updated.status,
        sensitivity: updated.sensitivity,
        columns: updated.columns,
        rows: updated.rows,
        byteLength: updated.byteLength,
        expiresAt: updated.expiresAt?.toISOString() ?? null,
        downloadToken: sealed.token,
        clinical: 'DENIED' as const,
        contactFields: 'DENIED' as const,
        financialFields: 'DENIED' as const,
      },
    };
    await this.audit(u, 'provider_360.bulk_export', exportId, {
      count: rows,
      columns: columns.length,
      artifactId: sealed.artifact.id,
      exportId,
      idempotencyKey: idempotencyKey || null,
      result: { ...result, export: { ...result.export, downloadToken: '[redacted]' } },
    });
    return result;
  }

  private asProviderExport(existing: {
    id: string;
    domain: string;
    status: string;
    sensitivity: string;
    actorSub: string;
    approverSub: string | null;
    approvedAt: Date | null;
    filters: unknown;
    columns: string[];
    markets: string[];
    resourceScope: unknown;
    artifactId: string | null;
    byteLength: number;
    rows: number;
    truncated: boolean;
    createdAt: Date;
    updatedAt: Date;
    expiresAt: Date | null;
    revokedAt: Date | null;
    revokedBy: string | null;
    revokeReason: string | null;
    failureCode: string | null;
    retentionUntil: Date | null;
  }): SecureExportRequest {
    const scopeRaw = (existing.resourceScope ?? {}) as {
      product?: string | null;
      organizations?: string[];
      tenants?: string[];
    };
    const filtersRaw = (existing.filters ?? {}) as SecureExportRequest['filters'];
    return {
      id: existing.id,
      domain: PROV_EXPORT_DOMAIN,
      status: existing.status as SecureExportRequest['status'],
      sensitivity: existing.sensitivity as SecureExportRequest['sensitivity'],
      actorSub: existing.actorSub,
      approverSub: existing.approverSub,
      approvedAt: existing.approvedAt,
      filters: { ...filtersRaw, domain: PROV_EXPORT_DOMAIN },
      columns: existing.columns,
      markets: existing.markets,
      resourceScope: {
        product: scopeRaw.product ?? 'business',
        organizations: [...(scopeRaw.organizations ?? [])],
        tenants: [...(scopeRaw.tenants ?? [])],
      },
      artifactId: existing.artifactId,
      downloadToken: null,
      byteLength: existing.byteLength,
      rows: existing.rows,
      truncated: existing.truncated,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
      expiresAt: existing.expiresAt,
      revokedAt: existing.revokedAt,
      revokedBy: existing.revokedBy,
      revokeReason: existing.revokeReason,
      failureCode: existing.failureCode,
      retentionUntil: existing.retentionUntil,
    };
  }

  private async providerExportDownloadAuth(u: AuthUser, existing: Parameters<ControlCenterProvider360Service['asProviderExport']>[0], token: unknown) {
    const staff = await this.prisma.internalStaffMember.findFirst({
      where: { passportSub: u.sub },
      select: { status: true },
    });
    const { facts } = await this.cs.packageScopedFacts(u, new Date());
    const current = facts.map((f) => f.orgRef);
    const env = { ...process.env, [REPORTING_ENABLE_ENV]: 'true' };
    return authorizeExportDownload(
      { sub: u.sub, roles: u.roles, assignments: u.assignments },
      this.asProviderExport(existing),
      token,
      {
        env,
        offboarded: staff?.status === 'OFFBOARDED',
        currentOrganizations: current,
        currentTenants: current,
        verifyToken: verifyExportDownloadToken,
      },
    );
  }

  private async replayExportResult(u: AuthUser, exportId: string, prior: Record<string, unknown>) {
    const existing = await this.prisma.controlCenterExportRequest.findUnique({ where: { id: exportId } });
    if (!existing || existing.domain !== PROV_EXPORT_DOMAIN || existing.status !== 'READY' || !existing.artifactId) {
      return null;
    }
    if (existing.actorSub !== u.sub) return null;
    const artifact = await getExportArtifact(existing.artifactId);
    if (!artifact || !existing.expiresAt || existing.expiresAt.getTime() <= Date.now()) return null;
    const { token } = issueExportDownloadToken({
      exportId: artifact.id,
      scope: artifact.scope,
      actor: u.sub,
      expiresAt: existing.expiresAt,
    });
    const gate = await this.providerExportDownloadAuth(u, existing, token);
    if (!gate.ok) throw new ApiError(gate.status, gate.code, gate.message);
    const exportMeta = (prior.export && typeof prior.export === 'object' ? prior.export : {}) as Record<string, unknown>;
    return {
      ...prior,
      export: { ...exportMeta, downloadToken: token, expiresAt: existing.expiresAt.toISOString() },
    };
  }

  /** Download a Provider Registry secure export (token + fresh provider_registry reauth; no inline bulk bypass). */
  async downloadExport(u: AuthUser, id: string, token: unknown) {
    this.assertEnabled();
    this.caps(u, 'exportCsv');
    const existing = await this.prisma.controlCenterExportRequest.findUnique({ where: { id } });
    if (!existing || existing.domain !== PROV_EXPORT_DOMAIN) {
      throw notFound('EXPORT_NOT_FOUND', 'Provider Registry export not found');
    }
    const result = await this.providerExportDownloadAuth(u, existing, token);
    await this.audit(u, 'provider_360.export_download', id, {
      outcome: result.ok ? 'DOWNLOADED' : result.outcome,
      artifactId: existing.artifactId,
    });
    if (!result.ok) throw new ApiError(result.status, result.code, result.message);
    return {
      csv: result.artifact.body,
      filename: result.artifact.filename,
      exportId: result.artifact.id,
      expiresAt: result.artifact.expiresAt.toISOString(),
      sizeClass: result.artifact.sizeClass,
      rows: result.artifact.rows,
    };
  }

  /** Lightweight analytics over scoped registry (no PHI). */
  async analytics(u: AuthUser, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'reports');
    const { facts, portfolioScope } = await this.cs.packageScopedFacts(u, now);
    const billingCache = new Map<string, BillingCacheEntry>();
    const billingByOrg = await this.billingForFacts(facts, billingCache);
    const rows = await this.rowsFromFacts(facts, billingByOrg, now);
    const byDim = (key: keyof typeof rows[0]['statuses']) => {
      const m: Record<string, number> = {};
      for (const r of rows) {
        const v = r.statuses[key];
        m[v] = (m[v] ?? 0) + 1;
      }
      return m;
    };
    const activityUnknown = rows.filter((r) => r.activityStatus === 'ACTIVITY_UNKNOWN').length;
    await this.audit(u, 'provider_360.analytics_viewed', null, { organisations: rows.length });
    return {
      generatedAt: now.toISOString(),
      portfolioScope,
      total: rows.length,
      byHealth: rows.reduce((acc, r) => { acc[r.health] = (acc[r.health] ?? 0) + 1; return acc; }, {} as Record<string, number>),
      byAcquisition: byDim('acquisition'),
      byOnboarding: byDim('onboarding'),
      byCommercialReadiness: byDim('commercialReadiness'),
      bySubscription: byDim('subscription'),
      /** @deprecated Alias of byCommercialReadiness */
      byCommercial: byDim('commercialReadiness'),
      byActivity: byDim('activity'),
      byMarketplace: byDim('marketplace'),
      byCompliance: byDim('compliance'),
      activityUnknown,
      healthScoreKnown: rows.filter((r) => r.healthScore != null).length,
      healthScoreUnknown: rows.filter((r) => r.healthScore == null).length,
      privacy: 'OPERATIONAL_METADATA_ONLY' as const,
    };
  }

  /** Apply a saved view filter server-side (same list path). */
  async listFromSavedView(u: AuthUser, viewId: string, raw: Record<string, string>, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'read');
    const view = await this.prisma.controlCenterSavedReport.findFirst({
      where: { id: viewId, ownerSub: u.sub, domain: PROV_SAVED_VIEW_DOMAIN },
    });
    if (!view) throw notFound('SAVED_VIEW_NOT_FOUND', 'Saved view not found');
    const saved = (view.filters ?? {}) as ProvListFilter;
    const merged: Record<string, string> = {
      ...Object.fromEntries(
        Object.entries(saved).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)]),
      ),
      ...raw,
    };
    return this.list(u, merged, now);
  }
}
