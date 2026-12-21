/** The webhook route tells the cross-product (growth) package about Clinic events (type and ids only are read). Never throws. The growth zone provides the adapter. */
export interface CrossProductEventPort { onKiorlyEvent(env: { type: string; data?: Record<string, unknown> | null }): Promise<{ offered: number }> }
export const CROSS_PRODUCT_EVENTS = 'GROWTH_CROSS_PRODUCT_EVENTS';
