import { Global, Inject, Module, Optional, type OnModuleInit } from '@nestjs/common';
import { payAdminOwnerRemoteMode } from '../common/ports/pay-admin-owner-port';
import { peerUrl, portSecrets } from '../common/ports/port-config';
import { HttpPortTransport, PORT_DEFS } from '../service-ports/service-ports-public';
import { PayIngressOwnerClient } from './pay-ingress-owner-client';
import {
  PAY_INGRESS_OWNER_CLIENT, PAY_INGRESS_OWNER_ENV, PAY_INGRESS_OWNER_PORT_NAME, assertPayIngressOwnerBootEnv,
} from './pay-ingress-owner-contract';

type Env = Record<string, string | undefined>;

/**
 * The caller-side wiring reuses the existing pay-admin-owner caller mode (the same predicate the Marketplace ingress guard routes on) and the signed
 * HttpPortTransport: no new flag, and nothing is required while that mode is off. A missing SHARED peer URL or pair secret refuses the start when the
 * caller mode is on (names only), exactly like the pay-admin-owner client. The module provides the client token only; binding it to the Marketplace
 * guard's `PSP_INGRESS_OWNER` symbol is a one-line provider in the owning composition (no local fallback exists).
 */
export function assertPayIngressOwnerClientConfig(env: Env = process.env): boolean {
  assertPayIngressOwnerBootEnv(env);
  const remote = payAdminOwnerRemoteMode(env);
  if (!remote) return false;
  const missing: string[] = [];
  if (!peerUrl('SHARED', env)) missing.push('SEPARATION_PEER_SHARED_URL');
  if (!portSecrets(env).length) missing.push('SEPARATION_PORT_SECRET (secret reference, 32+ characters)');
  if (missing.length) throw new Error(`pay-ingress-owner remote is on but not configured: ${missing.join(', ')}`);
  return true;
}

/** Builds the strictly REMOTE client over the signed transport of this port (dedicated adapter; never PortClients, never a durable outbox queue). */
export function buildPayIngressOwnerClientFromEnv(env: Env = process.env): PayIngressOwnerClient {
  const transport = new HttpPortTransport({ env });
  return new PayIngressOwnerClient({
    remote: {
      call: (port, op, input, key) => (port === PAY_INGRESS_OWNER_PORT_NAME ? transport.call(PORT_DEFS[PAY_INGRESS_OWNER_PORT_NAME], op, input, key) : Promise.reject(new Error('unknown pay ingress owner port'))),
    },
  });
}

@Global()
@Module({
  providers: [
    { provide: PAY_INGRESS_OWNER_ENV, useFactory: () => process.env },
    { provide: PAY_INGRESS_OWNER_CLIENT, useFactory: (env: Env) => buildPayIngressOwnerClientFromEnv(env), inject: [PAY_INGRESS_OWNER_ENV] },
  ],
  exports: [PAY_INGRESS_OWNER_CLIENT],
})
export class PayIngressOwnerClientModule implements OnModuleInit {
  constructor(@Optional() @Inject(PAY_INGRESS_OWNER_ENV) private readonly env: Env = process.env) {}

  onModuleInit(): void {
    assertPayIngressOwnerClientConfig(this.env ?? process.env);
  }
}
