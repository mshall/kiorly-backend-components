/** Port: the public availability decision of a market (shared status page and market list read it; the availability zone provides the adapter). */
export const AVAILABILITY_DECISIONS = Symbol('AVAILABILITY_DECISIONS');
export interface AvailabilityDecisionsPort { publicDecision(market: string, o?: Record<string, unknown>): Promise<Record<string, any>> }
