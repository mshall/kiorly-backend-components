import { Global, Inject, Module, Optional, type OnModuleInit } from '@nestjs/common';
import {
  PAY_ADMIN_OWNER_CLIENT, PAY_ADMIN_OWNER_ENV, PAY_ADMIN_OWNER_PORT_NAME, assertPayAdminOwnerBootEnv, payAdminOwnerRemoteMode,
} from '../common/ports/pay-admin-owner-port';
import { peerUrl, portSecrets } from '../common/ports/port-config';
import { HttpPortTransport, PORT_DEFS } from '../service-ports/service-ports-public';
import { PayAdminOwnerClient } from './pay-admin-owner-client';

export { PAY_ADMIN_OWNER_CLIENT, PAY_ADMIN_OWNER_ENV } from '../common/ports/pay-admin-owner-port';

/** Narrow direct transport adapter (never PortClients, never durable outbox queue). */
export function buildPayAdminOwnerClientFromEnv(env: Record<string, string | undefined> = process.env): PayAdminOwnerClient {
  const transport = new HttpPortTransport({ env });
  return new PayAdminOwnerClient({
    remote: {
      call: (port, op, input, key) => (port === PAY_ADMIN_OWNER_PORT_NAME ? transport.call(PORT_DEFS['pay-admin-owner'], op, input, key) : Promise.reject(new Error('unknown pay admin owner port'))),
    },
  });
}

@Global()
@Module({
  providers: [
    { provide: PAY_ADMIN_OWNER_ENV, useFactory: () => process.env },
    { provide: PAY_ADMIN_OWNER_CLIENT, useFactory: (env: Record<string, string | undefined>) => buildPayAdminOwnerClientFromEnv(env), inject: [PAY_ADMIN_OWNER_ENV] },
  ],
  exports: [PAY_ADMIN_OWNER_CLIENT],
})
export class PayAdminOwnerClientModule implements OnModuleInit {
  constructor(@Optional() @Inject(PAY_ADMIN_OWNER_ENV) private readonly env: Record<string, string | undefined> = process.env) {}

  onModuleInit(): void {
    const env = this.env ?? process.env;
    assertPayAdminOwnerBootEnv(env);
    if (payAdminOwnerRemoteMode(env)) {
      const missing: string[] = [];
      if (!peerUrl('SHARED', env)) missing.push('SEPARATION_PEER_SHARED_URL');
      if (!portSecrets(env).length) missing.push('SEPARATION_PORT_SECRET (secret reference, 32+ characters)');
      if (missing.length) throw new Error(`SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE=true is on but not configured: ${missing.join(', ')}`);
    }
  }
}
