/** Public interface of the relationship registry, credentials and contextual authorization (identity-access). */
export { RelationshipsModule } from './relationships.module';
export { IdentitySupport } from './identity-support.service';
export type { Ref } from './identity-support.service';
export { CredentialsService } from './credentials.service';
export { ProviderCredentialsHandle } from './provider-credentials.handle';
export { decide } from './authorization';
export type { AccessContext, Decision } from './authorization';
export { RELATIONSHIP_TYPES, PERMISSIONS, ENTITY_KINDS } from './relationship-rules';
export type { Permission, RelationshipType, EntityKind } from './relationship-rules';
