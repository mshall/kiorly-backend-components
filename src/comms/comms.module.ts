import { Module } from '@nestjs/common';
import { CommsController } from './comms.controller';
import { CommsProductGuard } from './comms.guard';
import { CommsService } from './comms.service';
import { CommsAdminService } from './comms-admin.service';
import { CommsAdminController } from './comms-admin.controller';
import { CommsWebhookRoutes } from './comms-webhook.routes';

@Module({ controllers: [CommsController, CommsAdminController], providers: [CommsService, CommsAdminService, CommsProductGuard, CommsWebhookRoutes], exports: [CommsService, CommsAdminService] })
export class CommsModule {}
