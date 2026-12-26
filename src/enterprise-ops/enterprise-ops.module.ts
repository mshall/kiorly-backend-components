import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth-public';
import { OrganizationRegistryModule } from '../organization-registry/organization-registry-public';
import { ReliabilityModule } from '../reliability/reliability-public';
import { EnterpriseOpsController } from './enterprise-ops.controller';
import { EnterpriseAppliersService } from './enterprise-appliers.service';
import { GovernedActionService } from './governed-action.service';
import { EnterpriseOpsService } from './enterprise-ops.service';

@Module({
  imports: [AuthModule, OrganizationRegistryModule, ReliabilityModule],
  controllers: [EnterpriseOpsController],
  providers: [GovernedActionService, EnterpriseAppliersService, EnterpriseOpsService],
  exports: [GovernedActionService, EnterpriseOpsService],
})
export class EnterpriseOpsModule {}