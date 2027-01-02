import { Module, type DynamicModule } from '@nestjs/common';
import { isPortServed } from '../common/ports/port-config';
import { ServicePortsModule } from '../service-ports/service-ports-public';
import { PayAdminOwnerPortHandlers } from './pay-admin-owner-port-handlers';
import { PAY_ADMIN_OWNER_LOCAL_HANDLERS, type PayAdminLocalHandlers } from './pay-admin-owner-local-handlers';

/**
 * Owner-serving composition only. Bare import registers nothing; use forOwner from the owner root that imports PayModule and the owner commission host
 * (`CommissionsOwnerHostModule.forRoot()`) or `CommissionsModule`. Note (N4, q240f, activation): `FinanceDocumentsModule` statically imports `CommissionsModule`,
 * so an owner root that also mounts `FinanceDocumentsModule` next to the host is refused at boot by `CommissionsOwnerHostExclusivityGuard` (fail-closed); resolve
 * this before the owner app root is built.
 */
@Module({})
export class PayAdminOwnerPortModule {
  static forOwner(local: { inject?: any[]; useFactory: (...deps: any[]) => Promise<PayAdminLocalHandlers> | PayAdminLocalHandlers }): DynamicModule {
    const env = process.env;
    const serves = isPortServed('pay-admin-owner', env);
    if (!serves) return { module: PayAdminOwnerPortModule, imports: [], providers: [], exports: [] };
    return {
      module: PayAdminOwnerPortModule,
      imports: serves ? [ServicePortsModule] : [],
      providers: [{ provide: PAY_ADMIN_OWNER_LOCAL_HANDLERS, useFactory: local.useFactory, inject: local.inject ?? [] }, PayAdminOwnerPortHandlers],
      exports: [PAY_ADMIN_OWNER_LOCAL_HANDLERS, PayAdminOwnerPortHandlers],
    };
  }
}
