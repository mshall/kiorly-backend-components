import { Module } from '@nestjs/common';
import { OutboxModule } from '../outbox/outbox-public';
import { CommissionPolicyController } from './commission-policy.controller';
import { CommissionPolicyService } from './commission-policy.service';
import { commissionCoreProviders } from './commissions-core.module';

/**
 * Governance-only composition for Marketplace (`admin/commissions/policy` 4 maker-checker routes stay on Marketplace when CommissionsModule unmounts).
 * Mutually exclusive entry module: mount AT MOST ONE of `CommissionsModule`, `CommissionPolicyGovernanceModule` or `CommissionsOwnerRuntimeModule`
 * in a process. Co-mounting with `CommissionsModule` registers duplicate `admin/commissions/policy` controller routes and two distinct
 * `CommissionPolicyService` instances (each entry module has its own core provider spread). `exports: []` per approved plan.
 */
@Module({
  imports: [OutboxModule],
  controllers: [CommissionPolicyController],
  providers: [...commissionCoreProviders()],
  exports: [],
})
export class CommissionPolicyGovernanceModule {}
