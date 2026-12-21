import { Injectable, Logger } from '@nestjs/common';
import { validateEvent } from '@kiorly/contracts';
import { WebhookRouteRegistry } from '../common/ports/webhook-routes';
import { CommsService } from './comms.service';

const PRODUCT_OF_SOURCE: Record<string, string> = { kiorly: 'kiorly-clinic', pharmacy: 'kiorly-pharmacy', lab: 'kiorly-lab', radiology: 'kiorly-radiology' };

/** ADR-101 step 6: a product's outbox asks the hub to send; only a contract-valid event from a signed product source is acted on. */
@Injectable()
export class CommsWebhookRoutes {
  private readonly log = new Logger('webhooks');
  constructor(registry: WebhookRouteRegistry, comms: CommsService) {
    registry.on('CommunicationRequested', (env, ctx) => {
      const v = validateEvent(env.type, env);
      if (!v.valid) { this.log.warn(`CommunicationRequested failed contract schema: ${((v as { errors?: string[] }).errors ?? []).slice(0, 2).join('; ')}`); return 'IGNORED'; }
      const product = PRODUCT_OF_SOURCE[ctx.source ?? 'kiorly'];
      return product ? comms.requestFromEvent(product, env.data ?? {}) : 'IGNORED';
    });
    registry.permitSourceEvents('radiology', ['CommunicationRequested']); // the signed radiology source may also ask the hub to send
  }
}
