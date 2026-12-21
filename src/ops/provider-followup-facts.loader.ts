/**
 * R11-05 / R11-09 — Authoritative follow-up fact loader.
 *
 * Execution and the durable scheduler MUST use this function. Client facts are never
 * accepted here. Missing SoR slices stay unavailable; timestamps are never invented.
 */
import type { AuthUser } from '../common/auth';
import type { ZoneReads } from '../prisma/zone-reads';
import type { ActivitySignalPort } from './activity-signal.port';
import { ControlCenterCustomerSuccessService } from './control-center-customer-success.service';
import {
  partnerKindForVertical,
  pickOrgSubscriptionProjection,
  ProductPartnerReadClient,
  type ProductBillingKind,
} from './product-billing-projection.client';
import type { FollowupEvalFacts } from './provider-followup';
import {
  buildExecutionProvenance,
  earliestCredentialExpiry,
  mapOrgSourcesToFollowupFacts,
  mapProspectToFollowupFacts,
  type FollowupFactProvenanceSource,
  type FollowupFactsProvenance,
} from './provider-followup-facts';

export type FollowupResolvedTarget = {
  targetRef: string;
  targetKind: 'ORG' | 'PROSPECT';
  market: string;
};

export type FollowupFactLoaderDeps = {
  zoneReads: ZoneReads;
  cs: ControlCenterCustomerSuccessService;
  activitySignals: ActivitySignalPort;
  partners: ProductPartnerReadClient;
};

const OPEN_OPS = ['OPEN', 'IN_PROGRESS', 'WAITING_PROVIDER', 'AWAITING_APPROVAL'] as const;

export async function loadAuthoritativeFollowupFacts(
  deps: FollowupFactLoaderDeps,
  u: AuthUser,
  target: FollowupResolvedTarget,
  now: Date,
): Promise<{ facts: FollowupEvalFacts; provenance: FollowupFactsProvenance }> {
  if (target.targetKind === 'PROSPECT') {
    const prospect = await deps.zoneReads.of('GrowthProviderProspect').findUniqueOrThrow({ where: { id: target.targetRef } });
    const mapped = mapProspectToFollowupFacts({ prospect });
    return {
      facts: mapped.facts,
      provenance: buildExecutionProvenance({
        targetRef: target.targetRef,
        targetKind: 'PROSPECT',
        targetMarket: target.market,
        sources: mapped.sources,
        now,
      }),
    };
  }

  const { facts: [cs] } = await deps.cs.packageScopedFacts(u, now, target.targetRef);
  if (!cs) {
    throw Object.assign(new Error('TARGET_NOT_FOUND'), { code: 'TARGET_NOT_FOUND' });
  }

  let billing: Awaited<ReturnType<typeof pickOrgSubscriptionProjection>> = null;
  let billingAvailable = false;
  const kind = partnerKindForVertical(cs.product ?? cs.connection?.kind);
  if (kind) {
    const read = await deps.partners.billing(kind as ProductBillingKind, cs.market);
    if (read.ok) {
      billingAvailable = true;
      billing = pickOrgSubscriptionProjection(
        { subscriptions: read.data.rows },
        cs.canonicalOrgId ?? cs.orgRef,
        undefined,
        [cs.orgRef, cs.canonicalOrgId].filter((x): x is string => !!x),
      );
    }
  }

  const activity = await deps.activitySignals.getOrgActivitySignal({
    orgRef: cs.orgRef,
    productKey: cs.product,
    canonicalOrgId: cs.canonicalOrgId,
  });

  const mapped = mapOrgSourcesToFollowupFacts({
    cs,
    billing,
    billingAvailable,
    activity,
    now,
  });

  const extraSources: FollowupFactProvenanceSource[] = [...mapped.sources];
  const facts: FollowupEvalFacts = { ...mapped.facts };

  try {
    const app = await deps.zoneReads.of('ProviderApplication').findFirst({
      where: { orgRef: cs.orgRef },
      select: { record: true },
      orderBy: { updatedAt: 'desc' },
    });
    if (!app) {
      facts.credentialFactsAvailable = false;
      facts.credentialExpiresOn = null;
      extraSources.push('UNAVAILABLE');
    } else {
      facts.credentialFactsAvailable = true;
      facts.credentialExpiresOn = earliestCredentialExpiry(app.record);
      extraSources.push('PROVIDER_APPLICATION_CREDENTIALS');
    }
  } catch {
    facts.credentialFactsAvailable = false;
    facts.credentialExpiresOn = null;
    extraSources.push('UNAVAILABLE');
  }

  try {
    const cases = await deps.zoneReads.of('ProviderOpsCase').findMany({
      where: { orgRef: cs.orgRef, status: { in: [...OPEN_OPS] } },
      select: { slaDueAt: true, slaBreachedAt: true, slaPausedAt: true },
      take: 50,
    });
    facts.supportSlaAvailable = true;
    facts.supportSlaBreached = cases.some((c) => {
      if (c.slaPausedAt) return false;
      if (c.slaBreachedAt) return true;
      return c.slaDueAt.getTime() < now.getTime();
    });
    extraSources.push('PROVIDER_OPS_SLA');
  } catch {
    facts.supportSlaAvailable = false;
    facts.supportSlaBreached = false;
    extraSources.push('UNAVAILABLE');
  }

  return {
    facts,
    provenance: buildExecutionProvenance({
      targetRef: target.targetRef,
      targetKind: 'ORG',
      targetMarket: target.market,
      sources: extraSources,
      now,
    }),
  };
}
