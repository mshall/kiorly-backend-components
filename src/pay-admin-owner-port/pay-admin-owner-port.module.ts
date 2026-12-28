import { Module, type DynamicModule } from '@nestjs/common';
import { isPortServed } from '../common/ports/port-config';
import { ServicePortsModule } from '../service-ports/service-ports-public';
import { PayAdminOwnerPortHandlers } from './pay-admin-owner-port-handlers';
import { PAY_ADMIN_OWNER_LOCAL_HANDLERS, type PayAdminLocalHandlers } from './pay-admin-owner-local-handlers';

/** Owner-serving composition only. Bare import registers nothing; use forOwner from the owner root that imports PayModule and CommissionsModule. */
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
