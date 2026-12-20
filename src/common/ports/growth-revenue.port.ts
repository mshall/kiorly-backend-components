/** Kiorly revenue facts from charge events (charges only, never booking value). The growth zone provides the adapter; the shared commissions module records through it. */
export interface GrowthRevenuePort { recordFromEvent(type: string, data: Record<string, any>, occurredAt?: string): Promise<boolean> }
export const GROWTH_REVENUE = 'GROWTH_REVENUE_PORT';
