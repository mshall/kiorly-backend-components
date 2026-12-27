import { Module } from '@nestjs/common';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';
import { CommsModule } from '../comms/comms-public';

/** The shared receiver (the five public POST receivers; the two inbox admin routes are in `WebhooksInboxAdminModule`, P12-31, which uses the exported service): no zone module is imported. Every zone registers its routes on the global WebhookRouteRegistry (common/ports/webhook-routes). */
@Module({ imports: [CommsModule], controllers: [WebhooksController], providers: [WebhooksService], exports: [WebhooksService] })
export class WebhooksModule {}
