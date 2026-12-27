import { Module } from '@nestjs/common';
import { PAYOUT_ROUTE_GATE_PORT } from '../common/payout-route-gate-port';
import { OutboxModule } from '../outbox/outbox-public';
import { CommissionOpsController } from './commission-ops.controller';
import { CommissionRatesController } from './commission-rates.controller';
import { CommissionPartnerStatementController } from './commission-partner-statement.controller';
import { MarketplaceCommissionController } from './marketplace-commission.controller';
import { COLLECTION_GATE_PORT } from './collection-gate-port';
import { OwnerCounselGateService } from './owner-counsel-gate.service';
import { commissionCoreProviders, COMMISSION_CORE_EXPORTS } from './commissions-core.module';

/**
 * Owner-composition entry module for the commission runtime (P12-16 PR-4): mounts runtime controllers and both narrow counsel gate ports
 * over one `OwnerCounselGateService` (`COUNSEL_RECORD_SOURCE` non-optional), and NEVER mounts `CommissionPolicyController` (governance write
 * routes `/admin/commissions/policy` stay on Marketplace). Alternative to `CommissionsModule` — never import both in one process.
 */
@Module({
  imports: [OutboxModule],
  controllers: [CommissionOpsController, CommissionRatesController, CommissionPartnerStatementController, MarketplaceCommissionController],
  providers: [
    ...commissionCoreProviders(),
    OwnerCounselGateService,
    { provide: PAYOUT_ROUTE_GATE_PORT, useFactory: (g: OwnerCounselGateService) => ({ blockedReason: (orgRef: string, psp: string) => g.payoutRouteBlock(orgRef, psp) }), inject: [OwnerCounselGateService] },
    { provide: COLLECTION_GATE_PORT, useExisting: OwnerCounselGateService },
  ],
  exports: [...COMMISSION_CORE_EXPORTS, PAYOUT_ROUTE_GATE_PORT, COLLECTION_GATE_PORT, OwnerCounselGateService],
})
export class CommissionsOwnerRuntimeModule {}
