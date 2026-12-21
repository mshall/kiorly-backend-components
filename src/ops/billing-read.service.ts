import { Inject, Injectable } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { PRODUCT_PLANS_READ, type ProductKind, type ProductPlansReadPort } from '../common/ports/product-plans.port';
import {
  assembleBillingReadSnapshot,
  summariseVerticalSor,
  type BillingReadSnapshot,
  type OverviewOrgCount,
  type OverviewPriceFact,
} from './billing-read-contracts';
import { ownershipIdsFromAssignments } from './control-center-tickets';
import { EXEC_BILLING_PROJECTION_ENV, execBillingProjectionEnabled } from './executive-billing-projection';
import { partnerRowInScope, type PartnerBillingResult } from './partner-read-contracts';
import { ProductPartnerReadClient, productBillingIngressCatalogue } from './product-billing-projection.client';

/** Turn one signed-read outcome into the assembler's input shape. */
export function toPartnerBillingResult(o: Awaited<ReturnType<ProductPartnerReadClient['billing']>>): PartnerBillingResult {
  return o.ok
    ? { kind: o.kind, ok: true, snapshot: o.data, reasonCode: null, freshness: o.freshness, fetchedAt: o.fetchedAt }
    : { kind: o.kind, ok: false, snapshot: null, reasonCode: o.reasonCode, freshness: 'unavailable', fetchedAt: null };
}

/**
 * FIN-01 Marketplace billing read facade.
 * CLOSE-017: per-org authoritative rows come from signed product billing-subscriptions doors (Clinic+Nurse,
 * Pharmacy, Lab, Dental, Radiology); estimated Pharmacy/Lab overview aggregates stay behind the exec
 * billing kill-switch and are never merged into authoritative MRR. No competing ledger.
 */
@Injectable()
export class BillingReadService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(PRODUCT_PLANS_READ) private readonly products: ProductPlansReadPort,
    private readonly partners: ProductPartnerReadClient,
  ) {}

  async snapshot(user: AuthUser, market: string): Promise<BillingReadSnapshot & {
    projectionNote: string;
    verticalSummary: ReturnType<typeof summariseVerticalSor>;
    ingress: ReturnType<typeof productBillingIngressCatalogue>;
  }> {
    const includeEstimated = execBillingProjectionEnabled();
    let pharmacyOverview: { prices: OverviewPriceFact[]; organisations: OverviewOrgCount[] } | null = null;
    let labOverview: { prices: OverviewPriceFact[]; organisations: OverviewOrgCount[] } | null = null;

    if (includeEstimated && this.products.configured()) {
      pharmacyOverview = await this.loadOverview('PHARMACY');
      labOverview = await this.loadOverview('LAB');
    }

    const partnerResults = (await this.partners.billingAll(market)).map(toPartnerBillingResult);
    const scope = ownershipIdsFromAssignments(user.assignments ?? []);

    const snap = assembleBillingReadSnapshot({
      market,
      includeEstimatedAggregates: includeEstimated,
      pharmacyOverview,
      labOverview,
      partnerResults,
      rowInScope: partnerRowInScope(scope),
    });

    await this.prisma.auditLog.create({
      data: {
        actor: user.sub,
        action: 'internal.billing_read_snapshot',
        resource: 'control-center',
        metadata: {
          market,
          includeEstimated,
          estimatedLineCount: snap.estimatedAggregates.length,
          unavailableCount: snap.unavailable.length,
          subscriptionRowCount: snap.subscriptions.length,
          partnerReads: snap.partnerReads.map((r) => ({ kind: r.kind, ok: r.ok, reasonCode: r.reasonCode, freshness: r.freshness })),
          orgScoped: scope.organizationIds.length + scope.tenantIds.length > 0,
        } as object,
      },
    }).catch(() => undefined);

    return {
      ...snap,
      projectionNote: includeEstimated
        ? `${EXEC_BILLING_PROJECTION_ENV} is ON — Pharmacy/Lab estimated aggregates included (not authoritative contracted MRR)`
        : `${EXEC_BILLING_PROJECTION_ENV} is OFF (safe default) — estimated aggregates omitted; authoritative partner rows + UNAVAILABLE slots still returned`,
      verticalSummary: summariseVerticalSor(),
      ingress: productBillingIngressCatalogue(),
    };
  }

  private async loadOverview(kind: Extract<ProductKind, 'PHARMACY' | 'LAB'>): Promise<{
    prices: OverviewPriceFact[];
    organisations: OverviewOrgCount[];
  } | null> {
    try {
      const o = await this.products.overview(kind);
      return {
        prices: o.prices.map((p) => ({
          edition: p.edition,
          marketCode: p.marketCode,
          interval: p.interval,
          currency: p.currency,
          amount: p.amount,
          validFrom: p.validFrom,
          validTo: p.validTo,
          priceVersion: p.priceVersion,
        })),
        organisations: o.organisations.map((x) => ({
          edition: x.edition,
          marketCode: x.marketCode,
          count: x.count,
        })),
      };
    } catch {
      return null;
    }
  }
}
