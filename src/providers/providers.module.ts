import { Module } from '@nestjs/common';
import { ProvidersController } from './providers.controller';
import { ProvidersService } from './providers.service';
import { PrismaAuditSink, PrismaIdempotency, PrismaOtpStore, PrismaReplay } from './providers.stores';

@Module({ controllers: [ProvidersController], providers: [ProvidersService, PrismaAuditSink, PrismaIdempotency, PrismaReplay, PrismaOtpStore], exports: [ProvidersService] })
export class ProvidersModule {}
