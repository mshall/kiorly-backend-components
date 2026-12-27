import { Module, type Provider } from '@nestjs/common';
import { COMMISSION_NETTING_PORT } from '../common/commission-netting-port';
import { CommissionClaimsService } from './commission-claims.service';
import { COMMISSION_COLLECTOR, MockCommissionCollector, RealCommissionCollector, collectorForMode } from './commission-collector';
import { CommissionCollectionService } from './commission-collection.service';
import { CommissionConfigService } from './commission-config.service';
import { CommissionQueryService } from './commission-query.service';
import { CommissionPolicyService } from './commission-policy.service';
import { CommissionSettlementService } from './commission-settlement.service';
import { CommissionRateService } from './commission-rate.service';
import { CommissionPartnerStatementService } from './commission-partner-statement.service';
import { MarketplaceCommissionService } from './marketplace-commission.service';
import { CommissionWebhookRoutes } from './commission-webhook.routes';

/**
 * Single source for the shared commission domain provider definitions (P12-16 PR-4 split).
 * Excludes the PAYOUT_ROUTE_GATE_PORT and COUNSEL_GATE_PORT bindings (bound by each entry module) and COUNSEL_RECORD_SOURCE.
 * Entry modules spread `commissionCoreProviders()` in their own `providers` array so optional token injection into
 * `CommissionCollectionService` resolves within one module injector; entry modules are never mounted together in one process.
 */
export function commissionCoreProviders(): Provider[] {
  return [
    CommissionClaimsService, CommissionConfigService, CommissionPolicyService, CommissionSettlementService, CommissionPartnerStatementService, CommissionRateService, CommissionQueryService, CommissionCollectionService, MockCommissionCollector, RealCommissionCollector, MarketplaceCommissionService,
    { provide: COMMISSION_COLLECTOR, useFactory: collectorForMode, inject: [MockCommissionCollector, RealCommissionCollector] },
    { provide: COMMISSION_NETTING_PORT, useExisting: CommissionCollectionService },
    CommissionWebhookRoutes,
  ];
}

export const COMMISSION_CORE_EXPORTS = [
  CommissionClaimsService, CommissionConfigService, CommissionPolicyService, CommissionRateService, CommissionQueryService, CommissionCollectionService, COMMISSION_NETTING_PORT, CommissionPartnerStatementService, MarketplaceCommissionService,
];

/** Standalone core module for consumers that want only the core providers and compose their own controllers/ports (never import together with an entry module). */
@Module({ controllers: [], providers: commissionCoreProviders(), exports: COMMISSION_CORE_EXPORTS })
export class CommissionsCoreModule {}
