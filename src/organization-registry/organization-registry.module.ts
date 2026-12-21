import { Module } from '@nestjs/common';
import { IdentityGovernanceService } from './identity-governance.service';
import { IdentityMigrationService } from './identity-migration.service';
import { IdentityQueuesService } from './identity-queues.service';
import { IdentityController } from './identity.controller';
import { IdentityResolverController } from './identity-resolver.controller';
import { OrganizationRegistryService } from './organization-registry.service';
import { OrganizationOverviewController } from './organization-overview.controller';
import { OrganizationOverviewService } from './organization-overview.service';

@Module({
  imports: [],
  controllers: [IdentityController, IdentityResolverController, OrganizationOverviewController],
  providers: [OrganizationRegistryService, IdentityGovernanceService, IdentityMigrationService, IdentityQueuesService, OrganizationOverviewService],
  exports: [OrganizationRegistryService],
})
export class OrganizationRegistryModule {}
