import { Module } from '@nestjs/common';
import { ChannelConfigController } from './channel-config.controller';
import { ChannelConfigService } from './channel-config.service';
import { DeadLetterService } from './dead-letter.service';

@Module({ controllers: [ChannelConfigController], providers: [ChannelConfigService, DeadLetterService], exports: [DeadLetterService, ChannelConfigService] })
export class ChannelConfigModule {}
