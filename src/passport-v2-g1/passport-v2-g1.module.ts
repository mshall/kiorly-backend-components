import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { PassportV2HubController } from './hub/hub.controller';
import { PassportV2HubService } from './hub/hub.service';

/** PASSPORT_NETWORK_02 V2 g1: s21 Messaging Hub events. The SDK (s01) and certification (s26) are pure libraries under sdk/ and certification/ with no Nest dependency. */
@Module({ imports: [PrismaModule], controllers: [PassportV2HubController], providers: [PassportV2HubService], exports: [PassportV2HubService] })
export class PassportV2G1Module {}
