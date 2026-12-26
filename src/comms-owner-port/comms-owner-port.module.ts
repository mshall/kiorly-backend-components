import { DynamicModule, Global, Module } from '@nestjs/common';
import { HttpPortTransport, ServicePortsModule, peerUrl, portSecrets, type Env } from '../service-ports/service-ports-public';
import { allowedCallers, isPortServed } from '../common/ports/port-config';
import { COMMS_OWNER_PORT, COMMS_OWNER_PORT_NAME, commsOwnerPortMode, type CommsOwnerPort } from '../common/ports/comms-owner-port';
import { LocalCommsOwnerPort, type CommsOwnerEngagement, type CommsOwnerStore } from './local-comms-owner-port';
import { CommsOwnerPortHandlers } from './comms-owner-port-handlers';
import { RemoteCommsOwnerPort } from './remote-comms-owner-port';

/** The owner's own providers (its EngagementService and a store over its Prisma client), built by the composition root. LOCAL mode only. */
export interface CommsOwnerLocalFactory { inject?: any[]; useFactory: (...deps: any[]) => { engagement: CommsOwnerEngagement; store: CommsOwnerStore } }

/** Start-up check of REMOTE mode (fail closed): the owner URL (SEPARATION_PEER_SHARED_URL) and the pair secret must exist, or the service refuses to boot instead of reading a switch it cannot route. Names only, never values. */
export function assertCommsOwnerPortConfig(env: Env = process.env): 'LOCAL' | 'REMOTE' {
  const mode = commsOwnerPortMode(env);
  if (mode === 'LOCAL') return mode;
  const missing: string[] = [];
  if (!peerUrl('SHARED', env)) missing.push('SEPARATION_PEER_SHARED_URL');
  if (!portSecrets(env).length) missing.push('SEPARATION_PORT_SECRET (secret reference, 32+ characters)');
  if (missing.length) throw new Error(`COMMS_OWNER_PORT_REMOTE=true is on but not configured: ${missing.join(', ')}`);
  return mode;
}

/**
 * Wires the CommsOwnerPort. `COMMS_OWNER_PORT_REMOTE` unset or false (the default): LOCAL, the owner of the tables builds the port from its own EngagementService and store (`local`) and serves it to others when
 * `SEPARATION_PORT_COMMS_OWNER_SERVE=true`. `true`: REMOTE, the service holds no comms tables and every read and switch goes to the owner. Nothing is routed by this module: consumers opt in by injecting COMMS_OWNER_PORT.
 */
@Global()
@Module({})
export class CommsOwnerPortModule {
  static register(options?: { env?: Env; local?: CommsOwnerLocalFactory; transport?: HttpPortTransport }): DynamicModule {
    const env = options?.env ?? process.env;
    const mode = assertCommsOwnerPortConfig(env);
    if (mode === 'REMOTE') {
      return { module: CommsOwnerPortModule, providers: [{ provide: COMMS_OWNER_PORT, useFactory: (): CommsOwnerPort => new RemoteCommsOwnerPort(options?.transport ?? new HttpPortTransport({ env })) }], exports: [COMMS_OWNER_PORT] };
    }
    if (!options?.local) throw new Error('CommsOwnerPortModule LOCAL needs `local` (the owner EngagementService and store factory)');
    const local = options.local;
    // The handlers register on the PortRegistry that ServicePortsModule provides; imported only where the port is served, so a service that does not serve it gets no port server and no new routes.
    const serves = isPortServed(COMMS_OWNER_PORT_NAME, env);
    // fail closed (finding F3): an empty allow-list means every holder of the pair secret is allowed, and `source` is a claim of the caller; serving this port needs an explicit caller list
    if (serves && !allowedCallers(env).length) throw new Error('SEPARATION_PORT_COMMS_OWNER_SERVE=true needs SEPARATION_PORT_ALLOWED_CALLERS (a non-empty caller list)');
    return {
      module: CommsOwnerPortModule, imports: serves ? [ServicePortsModule] : [],
      providers: [{ provide: COMMS_OWNER_PORT, inject: local.inject ?? [], useFactory: (...deps: any[]): CommsOwnerPort => { const d = local.useFactory(...deps); return new LocalCommsOwnerPort(d.engagement, d.store); } }, CommsOwnerPortHandlers],
      exports: [COMMS_OWNER_PORT],
    };
  }
}
