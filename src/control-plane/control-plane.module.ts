import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ActorDirectoryController } from './actor-directory.controller';
import { ActorDirectoryService } from './actor-directory.service';
import { AdminOptionsController } from './admin-options.controller';
import { ApprovalsController } from './approvals.controller';
import { ApprovalsService } from './approvals.service';
import { ControlPlaneController } from './control-plane.controller';
import { FlagGuard } from './flag.guard';
import { FlagDefinitionSyncService } from './flag-definition-sync.service';
import { FlagsService } from './flags.service';
import { ProductKeyGuard } from './product-key.guard';

@Global()
@Module({ controllers: [ControlPlaneController, ApprovalsController, AdminOptionsController, ActorDirectoryController], providers: [FlagsService, FlagDefinitionSyncService, ApprovalsService, ActorDirectoryService, ProductKeyGuard, { provide: APP_GUARD, useClass: FlagGuard }], exports: [FlagsService, FlagDefinitionSyncService] })
export class ControlPlaneModule {}
