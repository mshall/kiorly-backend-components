import { Injectable, Logger } from '@nestjs/common';
import { PARTNER_API_PATH } from '@kiorly/contracts';
import { cfg } from '../common/config';
import { ApiError, unavailable } from '../common/errors';
import { partnerRequest, PartnerHttpError, PartnerTransientError } from '../common/partner-http';

/** Pharmacy + Lab (built) and Dental (R10-15 / COM-15 signed commercial admin; empty until founder publishes). */
import type { ProductKind, ProductPlansOverview, ProductPriceRow } from '../common/ports/product-plans.port';
export type { ProductKind, ProductPlansOverview, ProductPriceRow };

/** Dental SaaS catalogue editions (Dental SoR — not Pharmacy/Lab PRO/CHAIN). */
export const DENTAL_PLAN_EDITIONS = ['LITE', 'DENTAL_PRO'] as const;


/**
 * Signed, platform-level door to the plan prices of Pharmacy, Lab, and Dental (the products own the rows).
 * One credential pair (KIORLY_PLANS_ADMIN_CLIENT_KEY/SECRET); host from the partner / plans-admin URL.
 * Dental path is Dental's partner prefix `/api/v1/marketplace/v1/plans` (not Pharmacy's bare `/marketplace/v1/plans`).
 * Dental stays NO_ACTIVE_PRICE until founder publishes — this client never invents amounts.
 */
@Injectable()
export class ProductPlansClient {
  private readonly log = new Logger('product-plans');

  configured(kind?: ProductKind): boolean {
    const c = cfg();
    if (!c.plansAdminClientKey || c.plansAdminClientSecret.length < 24) return false;
    if (!kind) return true;
    return !!this.baseUrl(kind);
  }

  private baseUrl(kind: ProductKind): string {
    const c = cfg();
    if (kind === 'PHARMACY') return c.plansAdminPharmacyUrl || c.pharmacyBaseUrl;
    if (kind === 'LAB') return c.plansAdminLabUrl || c.labBaseUrl;
    return c.plansAdminDentalUrl || c.dentalBaseUrl || '';
  }

  private conn(kind: ProductKind) {
    const c = cfg();
    return { baseUrl: this.baseUrl(kind), clientKey: c.plansAdminClientKey, clientSecret: c.plansAdminClientSecret, timeoutMs: Math.min(c.partnerTimeoutMs, 6000) };
  }

  private path(kind: ProductKind, rest: string) {
    // Discoverable product routes — do not invent contract names.
    // Pharmacy: PARTNER_API_PATH.pharmacy + /plans → /marketplace/v1/plans
    // Lab: PARTNER_API_PATH.lab + /plans → /api/v1/integration/v1/plans
    // Dental: /api/v1/marketplace/v1/plans (same prefix as Dental billing-subscriptions HMAC door)
    if (kind === 'DENTAL') return `/api/v1/marketplace/v1/plans${rest}`;
    const root = kind === 'LAB' ? PARTNER_API_PATH.lab : PARTNER_API_PATH.pharmacy;
    return `${root}/plans${rest}`;
  }

  private async call<T>(kind: ProductKind, method: string, rest: string, body?: unknown): Promise<T> {
    if (!this.configured(kind)) throw unavailable('PRODUCT_PRICES_NOT_CONFIGURED', 'The price connection to this product is not configured; nothing was changed.');
    try {
      return (await partnerRequest<T>(this.conn(kind), { method, path: this.path(kind, rest), body })).data;
    } catch (e) {
      if (e instanceof PartnerHttpError) {
        const b = (e.body ?? {}) as { code?: string; message?: string; details?: unknown };
        throw new ApiError(e.status === 404 || e.status === 401 ? 503 : e.status, e.status === 404 ? 'PRODUCT_PRICES_UNAVAILABLE' : e.status === 401 ? 'PRODUCT_PRICES_REJECTED' : String(b.code ?? `PRODUCT_${e.status}`), typeof b.message === 'string' ? b.message : 'The product refused the request', b.details && typeof b.details === 'object' ? { details: b.details } : {});
      }
      if (e instanceof PartnerTransientError) throw unavailable('PRODUCT_UNAVAILABLE', 'The product is not reachable right now; nothing was changed. Try again in a moment.', { retryable: true, kind: e.kind });
      throw e;
    }
  }

  private cache = new Map<ProductKind, { at: number; value: ProductPlansOverview }>();
  invalidate() { this.cache.clear(); }
  /** For the public site: cached 60 s, the last good copy for up to a day when the product is down, null when never reachable (the site then shows no price, never an invented one). */
  async cachedOverview(kind: ProductKind): Promise<ProductPlansOverview | null> {
    const hit = this.cache.get(kind);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    if (!this.configured(kind)) return null;
    try {
      const value = await this.overview(kind);
      this.cache.set(kind, { at: Date.now(), value });
      return value;
    } catch (e) {
      this.log.warn(`${kind} prices unavailable: ${(e as Error).message}`);
      return hit && Date.now() - hit.at < 24 * 3_600_000 ? hit.value : null;
    }
  }

  overview(kind: ProductKind) { return this.call<ProductPlansOverview>(kind, 'GET', ''); }
  price<T = any>(kind: ProductKind, body: Record<string, unknown>) { return this.call<T>(kind, 'POST', '/prices', body); }
}
