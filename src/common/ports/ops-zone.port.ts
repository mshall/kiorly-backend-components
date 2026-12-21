import type { Prisma } from '@kiorly/prisma-client';

/**
 * Ports the ops control center (SHARED admin API) uses to reach zone services (service separation R3). The zones provide the adapters with
 * `useExisting`; the ops controller injects by token and imports no zone code. Return values are the services' own (typed `any` here on purpose:
 * the controller passes them straight through to the response, whose shape the DTO decorators and the OpenAPI export own).
 */
export const OPS_BOOKINGS = Symbol('OPS_BOOKINGS');
export interface OpsBookingsPort {
  opsList(q: { status?: string; clinicId?: string; sub?: string; take?: number; markets?: string[]; providerScopeWhere?: Prisma.ProviderWhereInput }): Promise<any>;
  opsTimeline(id: string, markets?: string[], providerScopeWhere?: Prisma.ProviderWhereInput): Promise<any>;
  reconcileNightly(now?: Date): Promise<any>;
  liquidity(days?: number, markets?: string[]): Promise<any>;
}
export const OPS_CATALOG = Symbol('OPS_CATALOG');
export interface OpsCatalogPort {
  opsList(q: { status?: string; q?: string; take?: number; page?: number; markets?: string[]; scopeWhere?: Prisma.ProviderWhereInput }): Promise<any>;
  syncOnce(opts?: { full?: boolean }): Promise<any>;
  homeGateMetric(min?: number): Promise<any>;
}
export const OPS_TRUST = Symbol('OPS_TRUST');
export interface OpsTrustPort {
  queue(status?: string): Promise<any>;
  resolve(actor: string, caseId: string, resolution: 'RESTORED' | 'KEPT_HIDDEN'): Promise<any>;
  complaints(status?: string): Promise<any>;
  resolveComplaint(id: string): Promise<any>;
}
export const OPS_CLINIC_CIRCUITS = Symbol('OPS_CLINIC_CIRCUITS');
export interface OpsClinicCircuitsPort { circuitStates(): unknown }
/** Presence only: the home-visit gate metric reports whether the safety console is wired. */
export const OPS_SAFETY_CONSOLE = Symbol('OPS_SAFETY_CONSOLE');
