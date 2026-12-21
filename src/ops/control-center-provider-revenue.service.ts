/**
 * Customer Revenue Intelligence slice 1: orchestration for the Provider 360 `revenue` block.
 * Plain async function (no new Nest provider): the Provider 360 service passes its own partner client and audit writer.
 * Reads only the existing signed per-organisation billing door; never writes; no clinical data.
 */
import type { AuthUser } from '../common/auth';
import {
  PROV_REVENUE_ENV,
  authorizeRevenueView,
  buildProviderRevenueBlock,
  historyFrom,
  providerRevenueEnabled,
  revenueDoorKind,
  unavailableRevenueSource,
  type ProviderRevenueBlock,
  type RevenueOrgRef,
  type RevenueSourceRead,
} from './control-center-provider-revenue';
import type { ProductPartnerReadClient } from './product-billing-projection.client';

export type RevenueAudit = (action: string, metadata: Record<string, unknown>) => Promise<unknown>;

/** Map one signed-read outcome onto the pure module's source shape (failure stays UNAVAILABLE, never zero). */
export function toRevenueSource(o: Awaited<ReturnType<ProductPartnerReadClient['billing']>>): RevenueSourceRead {
  if (!o.ok) return unavailableRevenueSource(o.reasonCode);
  return {
    ok: true,
    reasonCode: null,
    freshness: o.freshness,
    fetchedAt: o.fetchedAt,
    asOf: o.data.asOf,
    rows: o.data.rows,
    droppedRows: o.data.droppedRows,
    noBillingSor: o.data.noBillingSor,
  };
}

/**
 * Returns the block, or `undefined` when the flag is OFF or the caller lacks the finance scope / row tuple
 * (the key is then omitted from the profile; the denial is audited with a reason code, no figures).
 */
export async function revenueBlockForProfile(
  deps: { partners: Pick<ProductPartnerReadClient, 'billing'>; audit: RevenueAudit; history?: (org: RevenueOrgRef) => Promise<Array<NonNullable<Parameters<typeof historyFrom>[0]>[number] & { vertical?: string; market?: string | null }>> },
  user: Pick<AuthUser, 'roles' | 'assignments'>,
  org: RevenueOrgRef,
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProviderRevenueBlock | undefined> {
  if (!providerRevenueEnabled(env)) return undefined;
  const auth = authorizeRevenueView(user, org, now);
  if (!auth.allow) {
    await deps.audit('provider_360.revenue_denied', { reason: auth.reason, flag: PROV_REVENUE_ENV });
    return undefined;
  }
  const door = revenueDoorKind(org.product);
  const source = door ? toRevenueSource(await deps.partners.billing(door, org.market)) : null;
  // Same assignment-preserving row check as the live rows: a seat that cannot see this country or vertical cannot see its history either.
  const histRows = deps.history && org.canonicalOrgId ? await deps.history(org).catch(() => null) : null;
  const history = historyFrom(histRows ? histRows.filter((h) => auth.rowAllowed({ country: h.market ?? null, vertical: (h.vertical ?? 'CLINIC') as never })) : null);
  const block = buildProviderRevenueBlock({ org, source, auth, now, history });
  await deps.audit('provider_360.revenue_viewed', {
    status: block.status,
    reasons: block.statusReasons,
    door: block.source.door,
    freshness: block.source.freshness,
    subscriptions: block.subscriptions.length,
  });
  return block;
}
