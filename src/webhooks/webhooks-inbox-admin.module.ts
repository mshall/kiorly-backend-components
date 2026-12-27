import { Module } from '@nestjs/common';
import { WebhooksInboxAdminController } from './webhooks-inbox-admin.controller';
import { WebhooksModule } from './webhooks.module';

/**
 * The inbound dead-letter inbox admin routes (`GET /webhooks/inbox`, `POST /webhooks/inbox/replay`) without the shared receiver (P12-31).
 * Controller-only: it provides nothing and uses the one `WebhooksService` that `WebhooksModule` exports. `WebhooksModule` keeps the five public
 * receivers. A service that does not own the inbox excludes this root (S5 root exclusion); a monolith or the owner mounts it next to `WebhooksModule`.
 */
@Module({ imports: [WebhooksModule], controllers: [WebhooksInboxAdminController] })
export class WebhooksInboxAdminModule {}
