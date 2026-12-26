import { Injectable, Module, OnModuleInit, Inject } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { DatabaseName } from '../common/consumer-inputs';
import { CrossDbEvents } from '../outbox/data-split/cross-db-events';
import { DataSplitModule } from '../outbox/data-split/data-split.module';
import { PrismaService } from '../prisma/prisma.service';
import { AuditDrainState, auditPendingBefore } from './audit-drain-watermark';
import { registerAuditOwner } from './audit-owner-apply';

/**
 * Two entry points so neither process carries the other's secrets or database client (plan B6).
 *  - `AuditOutboxProducerModule`: for the service that does NOT own the audit table (Marketplace). Provides `AuditDrain` over the producer's own PrismaService. No owner database, no subscriber.
 *  - `AuditOutboxOwnerModule.forRoot({ ownerDb })`: for the audit kernel. Imports DataSplitModule and registers the apply handler on init.
 * Neither module turns the extension on: that is `PrismaModule.register({ extend })` with `withAuditOutbox` (default mode off).
 */
@Injectable()
export class AuditDrain {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}
  /** Count of audit events not yet delivered for rows created up to the end of the UTC day. Reject = do not seal. */
  pendingUpTo(endOfDayUtc: Date): Promise<AuditDrainState> { return auditPendingBefore(this.prisma as never, endOfDayUtc); }
}

@Module({ providers: [AuditDrain], exports: [AuditDrain] })
export class AuditOutboxProducerModule {}

export const AUDIT_OWNER_DB = 'KIORLY_AUDIT_OWNER_DB';

@Injectable()
export class AuditOwnerRegistrar implements OnModuleInit {
  constructor(private readonly crossDb: CrossDbEvents, @Inject(AUDIT_OWNER_DB) private readonly ownerDb: DatabaseName) {}
  onModuleInit(): void { registerAuditOwner(this.crossDb, { ownerDb: this.ownerDb }); }
}

@Module({})
export class AuditOutboxOwnerModule {
  static forRoot(opts: { ownerDb: DatabaseName }): DynamicModule {
    if (!opts?.ownerDb) throw new Error('AuditOutboxOwnerModule.forRoot: ownerDb is required');
    return { module: AuditOutboxOwnerModule, imports: [DataSplitModule], providers: [{ provide: AUDIT_OWNER_DB, useValue: opts.ownerDb }, AuditOwnerRegistrar] };
  }
}
