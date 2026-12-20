import { Module } from '@nestjs/common';
import { StatusAdminController, StatusPublicController, SupportAdminController } from './status.controller';
import { StatusService } from './status.service';
import { SupportService } from './support.service';

@Module({ controllers: [StatusPublicController, StatusAdminController, SupportAdminController], providers: [StatusService, SupportService], exports: [StatusService, SupportService] })
export class StatusModule {}
