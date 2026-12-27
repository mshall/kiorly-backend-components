import { Module } from '@nestjs/common';
import { ProvidersService } from './providers.service';
import { PrismaAuditSink, PrismaIdempotency, PrismaOtpStore, PrismaReplay } from './providers.stores';

/** The provider runtime (service and stores). The `admin/provider-adapters` controller moved to `ProvidersAdminModule` (P12-31): mount both for the same routes as before. */
@Module({ providers: [ProvidersService, PrismaAuditSink, PrismaIdempotency, PrismaReplay, PrismaOtpStore], exports: [ProvidersService] })
export class ProvidersModule {}
