import { Module } from '@nestjs/common';
import { EngagementModule } from '../engagement/engagement-public';
import { OutboxModule } from '../outbox/outbox-public';
import { PatientModule } from '../patient/patient-public';
import { PayModule } from '../pay/pay-public';
import { HttpPortTransport } from './http-port-transport';
import { OwnerPortHandlers } from './owner-port-handlers';
import { PortClients } from './port-clients';
import { PortRegistry } from './port-registry';
import { PortServerController } from './port-server';
import { KvPortStateStore, PortStateStore } from './port-state-store';
import { NotifyDirectHandlers } from './notify-direct-handlers';
import { NotifyRouteInstaller } from './notify-route';
import { SharedPortHandlers } from './shared-port-handlers';
import { OwnerPrivacyPortWiring } from './owner-privacy-port-wiring';
import { RelationshipOwnerPortWiring } from './relationship-owner-port-wiring';

/** Not in AppModule: the monolith has no remote ports. The service entry points add it (service-bootstrap). */
@Module({
  imports: [OutboxModule, PatientModule, PayModule, EngagementModule],
  controllers: [PortServerController],
  providers: [PortRegistry, { provide: PortStateStore, useClass: KvPortStateStore }, { provide: HttpPortTransport, useFactory: () => new HttpPortTransport() }, PortClients, SharedPortHandlers, NotifyDirectHandlers, OwnerPortHandlers, NotifyRouteInstaller, OwnerPrivacyPortWiring, RelationshipOwnerPortWiring],
  exports: [PortRegistry, PortClients, PortStateStore, HttpPortTransport],
})
export class ServicePortsModule {}
