import { Module } from '@nestjs/common';
import { EngagementModule } from '../engagement/engagement-public';
import { MessagingModule } from '../messaging/messaging-public';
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
import { SharedPortHandlers } from './shared-port-handlers';

/** Not in AppModule: the monolith has no remote ports. The service entry points add it (service-bootstrap). */
@Module({
  imports: [MessagingModule, OutboxModule, PatientModule, PayModule, EngagementModule],
  controllers: [PortServerController],
  providers: [PortRegistry, { provide: PortStateStore, useClass: KvPortStateStore }, { provide: HttpPortTransport, useFactory: () => new HttpPortTransport() }, PortClients, SharedPortHandlers, NotifyDirectHandlers, OwnerPortHandlers],
  exports: [PortRegistry, PortClients, PortStateStore, HttpPortTransport],
})
export class ServicePortsModule {}
