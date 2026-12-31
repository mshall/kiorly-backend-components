import { Module, type DynamicModule, type ModuleMetadata, type Provider } from '@nestjs/common';
import { PAYOUT_ROUTE_GATE_PORT } from '../common/payout-route-gate-port';
import { OutboxModule } from '../outbox/outbox-public';
import { CommissionOpsController } from './commission-ops.controller';
import { CommissionRatesController } from './commission-rates.controller';
import { CommissionPartnerStatementController } from './commission-partner-statement.controller';
import { MarketplaceCommissionController } from './marketplace-commission.controller';
import { COLLECTION_GATE_PORT } from './collection-gate-port';
import { OwnerCounselGateService } from './owner-counsel-gate.service';
import { commissionCoreProviders, COMMISSION_CORE_EXPORTS } from './commissions-core.module';

const OWNER_RUNTIME_CONTROLLERS = [CommissionOpsController, CommissionRatesController, CommissionPartnerStatementController, MarketplaceCommissionController];
const OWNER_RUNTIME_PROVIDERS: Provider[] = [
  ...commissionCoreProviders(),
  OwnerCounselGateService,
  { provide: PAYOUT_ROUTE_GATE_PORT, useFactory: (g: OwnerCounselGateService) => ({ blockedReason: (orgRef: string, psp: string) => g.payoutRouteBlock(orgRef, psp) }), inject: [OwnerCounselGateService] },
  { provide: COLLECTION_GATE_PORT, useExisting: OwnerCounselGateService },
];
const OWNER_RUNTIME_EXPORTS: NonNullable<ModuleMetadata['exports']> = [...COMMISSION_CORE_EXPORTS, PAYOUT_ROUTE_GATE_PORT, COLLECTION_GATE_PORT, OwnerCounselGateService];

/**
 * Owner-composition entry module for the commission runtime (P12-16 PR-4): mounts runtime controllers and both narrow counsel gate ports
 * over one `OwnerCounselGateService` (`COUNSEL_RECORD_SOURCE` non-optional), and NEVER mounts `CommissionPolicyController` (governance write
 * routes `/admin/commissions/policy` stay on Marketplace). Mutually exclusive entry module: never co-mount with `CommissionsModule` or `CommissionPolicyGovernanceModule`
 * (each entry module has its own core provider spread so the local `COLLECTION_GATE_PORT` reaches `CommissionCollectionService`).
 * Host requirements: `COUNSEL_RECORD_SOURCE` must be exported by a `@Global()` host module (or a module imported here) — a provider placed only in the root
 * application module's own `providers` is NOT visible inside this module's injector. `PrismaService` likewise comes from global `PrismaModule`; `OutboxModule` is imported.
 *
 * Q-118 D-4: the owner app root must NOT rely on an unnamed `@Global()` module for those host requirements. It imports `CommissionsOwnerHostModule.forRoot()`
 * explicitly (see `commissions-owner-host.module.ts`), which mounts this module through `withHost(...)` with the REPLICA counsel binding imported HERE.
 */
@Module({
  imports: [OutboxModule],
  controllers: OWNER_RUNTIME_CONTROLLERS,
  providers: OWNER_RUNTIME_PROVIDERS,
  exports: OWNER_RUNTIME_EXPORTS,
})
export class CommissionsOwnerRuntimeModule {
  /**
   * D-4 explicit host form, used by `CommissionsOwnerHostModule.forRoot(...)`. Same controllers, providers and exports as the static module above, plus:
   *  - `hostImports` are imported INTO this module, so providers they export (the host's `COUNSEL_RECORD_SOURCE` REPLICA binding) reach
   *    `OwnerCounselGateService` through an explicit import — no `@Global()` module supplies them;
   *  - the imported host modules are re-exported (as modules) so the host's exports carry the source to the rest of the owner composition.
   * The static `@Module` form above is unchanged for every existing consumer and for `commission-split-slice-a.unit.spec.ts`.
   */
  static withHost(hostImports: NonNullable<ModuleMetadata['imports']>): DynamicModule {
    const hostModuleClasses = hostImports.map((h: any) => (h && typeof h === 'object' && 'module' in h ? h.module : h));
    return {
      module: CommissionsOwnerRuntimeModule,
      imports: [OutboxModule, ...hostImports],
      controllers: OWNER_RUNTIME_CONTROLLERS,
      providers: OWNER_RUNTIME_PROVIDERS,
      exports: [...OWNER_RUNTIME_EXPORTS, ...hostModuleClasses],
    };
  }
}
