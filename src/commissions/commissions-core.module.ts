import { type Provider } from '@nestjs/common';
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
 * Shared commission domain provider factory (P12-16 PR-4 Slice A). Deliberately a FACTORY spread into each entry module's own
 * `providers` array, NOT a standalone `@Module` imported by entry modules:
 *  - Nest resolves a provider's optional constructor dependencies (including `CommissionCollectionService`'s tail `@Optional() @Inject(COLLECTION_GATE_PORT)`)
 *    inside the module injector that DECLARES the provider. If collection lived in a shared core module, a `COLLECTION_GATE_PORT` bound inside
 *    `CommissionsOwnerRuntimeModule` (or by a consumer of a standalone core module) would NOT reach `CommissionCollectionService.collectionGate`,
 *    silently falling back to legacy `policy.gate`.
 *  - Cost of this choice: each entry module creates its OWN provider instances. Entry modules (`CommissionsModule`, `CommissionPolicyGovernanceModule`,
 *    `CommissionsOwnerRuntimeModule`) are therefore STRICTLY MUTUALLY EXCLUSIVE: mount at most ONE of them in a process (never co-mount them).
 *    A standalone `CommissionsCoreModule` class is intentionally not exported so consumers cannot mount it expecting an importer-supplied port to reach collection.
 * Excludes the PAYOUT_ROUTE_GATE_PORT, COUNSEL_GATE_PORT and COLLECTION_GATE_PORT bindings (bound per entry module) and COUNSEL_RECORD_SOURCE.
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
