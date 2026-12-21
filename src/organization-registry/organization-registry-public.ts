/**
 * Canonical identity for other server modules (relationships, professional OS, surgical, agency):
 *  - OrganizationRegistryService.canonicalId(type, id) follows merges to the surviving record;
 *  - OrganizationRegistryService.resolveMapping(type, product, localId, sourceOrgRef) turns a product-local id into the canonical id.
 * Organization = MasterOrganization, facility = RegistryFacility, branch = RegistryBranch, practitioner = RegistryPractitioner, worker = WorkforceIdentity.
 * An id from here grants no access, membership or privilege.
 */
export { OrganizationRegistryModule } from './organization-registry.module';
export { OrganizationRegistryService } from './organization-registry.service';
export { ENTITY_TYPES, MAPPING_PRODUCTS, ORG_CLASSIFICATIONS, PROFESSIONS, WORKFORCE_CATEGORIES, TABLE } from './identity.types';
export type { EntityType } from './identity.types';
export { IDENTITY_ROLES, mayManage } from './identity-access';
