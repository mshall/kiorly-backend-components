import { Module } from '@nestjs/common';
import { OrganizationRegistryModule } from '../organization-registry/organization-registry-public';
import { ProductAuthorizeController } from './product-authorize.controller';
import { IdentityLifecycleService } from './lifecycle.service';
import { ClaimsService } from './claims.service';
import { CredentialsService } from './credentials.service';
import { IdentitySupport } from './identity-support.service';
import { RelationshipsController } from './relationships.controller';
import { RelationshipsService } from './relationships.service';

/** OutboxModule, PrismaModule and the flag read surface (`FlagsService`, from ControlPlaneModule on the owner process or SnapshotFlagsModule elsewhere) are global. */
@Module({
  imports: [OrganizationRegistryModule],
  controllers: [RelationshipsController, ProductAuthorizeController],
  providers: [IdentitySupport, RelationshipsService, CredentialsService, ClaimsService, IdentityLifecycleService],
  exports: [IdentitySupport, CredentialsService],
})
export class RelationshipsModule {}
