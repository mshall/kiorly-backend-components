/**
 * Port: the signed, platform-level read of plan prices at Pharmacy, Lab and Dental (the products own the rows). The site-plans module provides the adapter
 * (ProductPlansClient); the ops control center and billing reads consume it by token and import no provider-zone code (service separation R3).
 */
export type ProductKind = 'PHARMACY' | 'LAB' | 'DENTAL';
export interface ProductPriceRow { id: string; edition: string; marketCode: string; interval: string; currency: string; amount: string; validFrom: string; validTo: string | null; priceVersion: number; proposalId: string | null; proposedBy: string | null; publishedBy: string | null; createdAt: string }
export interface ProductPlansOverview { editions: string[]; prices: ProductPriceRow[]; organisations: Array<{ edition: string; marketCode: string; count: number }> }
export interface ProductPlansReadPort {
  configured(kind?: ProductKind): boolean;
  overview(kind: ProductKind): Promise<ProductPlansOverview>;
}
export const PRODUCT_PLANS_READ = Symbol('PRODUCT_PLANS_READ');
