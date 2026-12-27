import { Module } from '@nestjs/common';
import { OutboxModule } from '../outbox/outbox-public';
import { CommissionPolicyController } from './commission-policy.controller';
import { CommissionPolicyService } from './commission-policy.service';
import { commissionCoreProviders } from './commissions-core.module';

/**
 * Governance-only composition for Marketplace (`admin/commissions/policy` 4 maker-checker routes stay on Marketplace when CommissionsModule unmounts).
 * Mount this OR `CommissionsModule` in a process, never both with `CommissionsOwnerRuntimeModule` as the same route scope.
 */
@Module({
  imports: [OutboxModule],
  controllers: [CommissionPolicyController],
  providers: [...commissionCoreProviders()],
  exports: [CommissionPolicyService],
})
export class CommissionPolicyGovernanceModule {}
