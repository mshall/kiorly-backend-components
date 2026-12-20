import { forbidden } from '../common/errors';
import type { AuthUser } from '../common/auth';
import type { EntityType } from './identity.types';

/**
 * Separate stewardship per identity domain. Commercial operations roles (ops_admin, coordinator, finance, partners) are deliberately absent: an identity
 * registry is not a directory they may browse. Organization self-service (an organization's own representative) belongs to the membership work.
 */
export const DOMAIN_ROLE: Record<EntityType, string> = {
  PRACTITIONER: 'identity_provider_steward', ORGANIZATION: 'identity_org_steward', FACILITY: 'identity_org_steward', BRANCH: 'identity_org_steward', WORKFORCE: 'identity_workforce_steward',
};
export const IDENTITY_ROLES = ['super_admin', 'identity_provider_steward', 'identity_org_steward', 'identity_workforce_steward'];

export const mayManage = (u: AuthUser, t: EntityType) => u.roles.includes('super_admin') || u.roles.includes(DOMAIN_ROLE[t]);
export function assertDomain(u: AuthUser, t: EntityType) {
  if (!mayManage(u, t)) throw forbidden('IDENTITY_DOMAIN_DENIED', 'Your role does not cover this identity domain');
}
