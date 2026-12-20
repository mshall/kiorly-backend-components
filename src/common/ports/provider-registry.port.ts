import type { AuthUser } from '../auth';

/** Port: the provider registry operations the shared identity registry and relationships use (the provider-registry zone provides the adapter). Inputs are the zone's own DTO shapes. */
export const PROVIDER_REGISTRY = Symbol('PROVIDER_REGISTRY');
export interface ProviderRegistryPort {
  registerPractitioner(u: AuthUser, input: Record<string, any>): Promise<any>;
  registerFacility(u: AuthUser, input: Record<string, any>): Promise<any>;
  setStatus(u: AuthUser, kind: 'practitioner' | 'facility', id: string, status: 'VERIFIED' | 'SUSPENDED', reason: string): Promise<any>;
  linkAccount(db: any, practitionerId: string, accountSub: string): Promise<boolean>;
  requestAffiliation(u: AuthUser, practitionerId: string, facilityId: string, validTo?: string): Promise<any>;
  affiliationsFor(facilityId: string): Promise<any>;
  decideAffiliation(u: AuthUser, facilityId: string, affiliationId: string, decision: 'ACTIVE' | 'REJECTED'): Promise<any>;
  grantPrivilege(u: AuthUser, facilityId: string, affiliationId: string, input: { procedureId: string; evidenceRef: string; validTo?: string }): Promise<any>;
  endAffiliation(u: AuthUser, affiliationId: string, status: 'SUSPENDED' | 'REVOKED', reason: string): Promise<any>;
  check(q: { practitionerId: string; facilityId: string; procedureId: string | null; market: string }, at: Date): Promise<any>;
  assertEligible(db: any, q: { accountSub: string; facilityId: string; procedureId: string | null; market: string }, at: Date): Promise<any>;
}
