import { DynamicModule, Global, Inject, Module, OnModuleInit, Optional, type Provider } from '@nestjs/common';
import { BOOKING_EVENT_READS, BOOKING_INTENT_READS, BOOKING_INTENT_TX, MARKETPLACE_OWNED_ACCESS, MARKETPLACE_OWNED_READS, PROVIDER_DIRECTORY_READS, PROVIDER_INDEX_WRITES, PROVIDER_OWNED_ACCESS, PROVIDER_OWNED_READS } from '../common/ports/owner-reads.port';
import { SVC, type ServiceKey } from '../common/ports/service-handles';
import { LAB_CLINIC_RELAY } from '../common/ports/lab-clinic-relay.port';
import { OPS_BOOKINGS, OPS_CATALOG } from '../common/ports/ops-zone.port';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads, type ZoneReadModel } from '../prisma/zone-reads';
import { HttpPortTransport } from './http-port-transport';
import { isPortRemote, type Env } from './port-config';
import { SERVICE_HANDLE_EXPOSURE, ZONE_READ_OWNER, zoneSlug, type OwnerZone } from './owner-port-catalogue';
import { OwnerPortRemote, ownerAccessCompensationRunner, remoteAccess, remoteBookingEventReads, remoteBookingIntentReads, remoteBookingIntentTx, remoteOwnedReads, remoteProviderDirectoryReads, remoteProviderIndexWrites, remoteServiceHandle, remoteZoneReader } from './owner-port-clients';
import { OWNER_ACCESS_FLOW, OwnerAccessFlow } from './owner-access-flow';
import { OwnerAccessOutbox, type OwnerAccessIntentPrisma } from './owner-access-outbox';
import { ServicePortsModule } from './service-ports.module';
import type { PortName } from './port-contract';

const TOKENS = { PROVIDER: { reads: PROVIDER_OWNED_READS, access: PROVIDER_OWNED_ACCESS }, MARKETPLACE: { reads: MARKETPLACE_OWNED_READS, access: MARKETPLACE_OWNED_ACCESS } } as const;
const OWNER_CLIENTS_ENV = Symbol('OWNER_CLIENTS_ENV');
const ZONES: Array<Exclude<OwnerZone, 'PLATFORM'>> = ['PROVIDER', 'MARKETPLACE']; // PLATFORM has no owned tokens (read-only ZoneReads zone)

/**
 * Stage 4 client bindings (default OFF: the service entry points add this module only when a port is remote). Where an owner zone is another service, this
 * global module binds the owner tokens (PROVIDER_OWNED_READS/ACCESS, MARKETPLACE_OWNED_READS/ACCESS, exposed SVC handles) to signed-HTTP clients, and makes
 * ZoneReads fall back to a remote reader. A module that still imports the owner's module keeps the in-process binding (a module's own provider wins over a global one).
 */
@Global() @Module({})
export class OwnerClientsModule implements OnModuleInit {
  constructor(private readonly zoneReads: ZoneReads, @Inject(OWNER_CLIENTS_ENV) private readonly env: Env, @Optional() private readonly remote?: OwnerPortRemote) {}
  static register(env: Env = process.env): DynamicModule {
    const remoteOn = (p: string) => isPortRemote(p as PortName, env);
    const providers: Provider[] = [
      { provide: OwnerPortRemote, inject: [HttpPortTransport], useFactory: (t: HttpPortTransport) => new OwnerPortRemote(t) },
      // DS-5f durable intent outbox: same gate as the flow itself (this module is added only when a port is remote; flags OFF => no module, no outbox, no worker)
      {
        provide: OwnerAccessOutbox,
        inject: [PrismaService, OwnerPortRemote],
        useFactory: (prisma: PrismaService, remote: OwnerPortRemote) => new OwnerAccessOutbox(prisma as unknown as OwnerAccessIntentPrisma, ownerAccessCompensationRunner(remote)),
      },
      { provide: OWNER_ACCESS_FLOW, inject: [OwnerAccessOutbox], useFactory: (outbox: OwnerAccessOutbox) => new OwnerAccessFlow(outbox) }, // DS-5f: non-transaction-bound flow + durable compensation for tx-bound owner access call sites
    ];
    const exports: unknown[] = [OwnerPortRemote, OwnerAccessOutbox, OWNER_ACCESS_FLOW];
    const bind = (token: unknown, factory: (r: OwnerPortRemote) => unknown) => { providers.push({ provide: token as symbol, inject: [OwnerPortRemote], useFactory: factory }); exports.push(token); };
    for (const zone of ZONES) {
      const z = zoneSlug(zone);
      if (remoteOn(`owner-read-${z}`)) { bind(TOKENS[zone].reads, (r) => remoteOwnedReads(r, zone)); bind(TOKENS[zone].access, (r) => remoteAccess(r, zone)); }
    }
    for (const [key, ex] of Object.entries(SERVICE_HANDLE_EXPOSURE)) if (remoteOn(`service-handle-${zoneSlug(ex.zone)}`)) bind(ex.token ?? SVC[key as ServiceKey], (r) => remoteServiceHandle(r, key));
    // LAB_CLINIC_RELAY is the same owner's lab handle seen through its own token: the two relay commands are exposed on the lab handle (keys in the catalogue).
    if (remoteOn('service-handle-provider')) {
      bind(LAB_CLINIC_RELAY, (r) => remoteServiceHandle(r, 'lab'));
      // The ops control centre reaches the booking core and the catalogue through the ops tokens; remotely they are the same owner handles (OPS_TRUST belongs to the marketplace, OPS_CLINIC_CIRCUITS is the shared KiorlyModule).
      bind(OPS_BOOKINGS, (r) => remoteServiceHandle(r, 'booking'));
      bind(OPS_CATALOG, (r) => remoteServiceHandle(r, 'catalog'));
    }
    // DS-5c: the three single-token owner ports switch independently (each has its own REMOTE flag, default OFF = the local binding stays in use).
    if (remoteOn('owner-booking-event-reads')) bind(BOOKING_EVENT_READS, (r) => remoteBookingEventReads(r));
    if (remoteOn('owner-booking-intent-reads')) bind(BOOKING_INTENT_READS, (r) => remoteBookingIntentReads(r));
    if (remoteOn('owner-booking-intent-tx')) bind(BOOKING_INTENT_TX, (r) => remoteBookingIntentTx(r));
    if (remoteOn('owner-provider-directory-reads')) bind(PROVIDER_DIRECTORY_READS, (r) => remoteProviderDirectoryReads(r));
    if (remoteOn('owner-provider-index-writes')) bind(PROVIDER_INDEX_WRITES, (r) => remoteProviderIndexWrites(r));
    return { module: OwnerClientsModule, imports: [ServicePortsModule], providers: [...providers, { provide: OWNER_CLIENTS_ENV, useValue: env }], exports: exports as never[] };
  }
  onModuleInit() {
    if (!this.remote) return;
    const cache = new Map<string, unknown>();
    this.zoneReads.useRemote((model: ZoneReadModel) => {
      const owner = ZONE_READ_OWNER[model];
      if (!owner) return undefined; // an unknown model has no owner: ZoneReads.of answers the typed 503, never an empty read
      if (!isPortRemote(`owner-read-${zoneSlug(owner)}` as PortName, this.env)) return undefined;
      let r = cache.get(model); if (!r) cache.set(model, (r = remoteZoneReader(this.remote!, model)));
      return r;
    });
  }
}
