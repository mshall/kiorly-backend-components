/**
 * Marketplace-owned growth reads the Provider consumes instead of reading the marketplace's tables (V21 P2 wave 1; contracts `growth.slug-projection.v1` and
 * `growth.widget-policy.v1`, `@kiorly/contracts` 2.1.0, openapi/kiorly-growth-owner.v1.openapi.json). Shapes are declared structurally here so the platform package does
 * not depend on an unreleased contracts version; the marketplace implementation and the contract tests keep the two aligned.
 */
export type GrowthOwnerSlugRow = { market: string; entityType: string; slug: string; entityId: string; version: number };
export interface GrowthOwnerSlugSnapshotInput { after?: string; limit?: number; market?: string; entityType?: string; slug?: string }
export interface GrowthOwnerSlugSnapshot { items: GrowthOwnerSlugRow[]; nextCursor: string | null; asOf: string }
export interface GrowthOwnerWidgetPolicyInput { market?: string; entityType?: string; entityId?: string }
export interface GrowthOwnerWidgetPolicyAnswer { version: number; publishedAt: string; scope: 'MARKET' | 'GLOBAL'; scopeId: string; versionId: string; policy: Record<string, unknown> }

/** Both methods are reads. `widgetPolicy` answers `null` when no ACTIVE WIDGET_POLICY is published (the caller uses its in-process default). */
export interface GrowthOwnerPort {
  slugSnapshot(input?: GrowthOwnerSlugSnapshotInput): Promise<GrowthOwnerSlugSnapshot>;
  widgetPolicy(input?: GrowthOwnerWidgetPolicyInput): Promise<GrowthOwnerWidgetPolicyAnswer | null>;
}

declare module './service-handles' {
  interface ServiceHandles {
    /** Served by the marketplace (it owns the growth slugs and the versioned growth config); read by the provider widget module. Fail closed: an unreachable marketplace is a typed 503 and the caller keeps its degraded answer (last slug projection, in-process policy default). */
    growthOwner: GrowthOwnerPort;
  }
}
