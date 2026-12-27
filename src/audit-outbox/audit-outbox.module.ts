import { Injectable, Module, OnModuleInit, Inject } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import type { DatabaseName } from '../common/consumer-inputs';
import { CrossDbEvents, DataSplitModule, OutboxModule } from '../outbox/outbox-public';
import { PrismaService } from '../prisma/prisma.service';
import { AuditDrainState, auditPendingBefore } from './audit-drain-watermark';
import { AuditProfileName, resolveAuditProfile } from './audit-event.contract';
import { registerAuditOwner } from './audit-owner-apply';

/**
 * Two entry points so neither process carries the other's secrets or database client (plan B6).
 *  - `AuditOutboxProducerModule`: for the service that does NOT own the audit table (Marketplace). Provides `AuditDrain` over the producer's own PrismaService. No owner database, no subscriber.
 *  - `AuditOutboxOwnerModule.forRoot({ ownerDb, profile })`: for the audit kernel. Imports DataSplitModule and OutboxModule (CrossDbEvents needs OutboxService) and registers the apply handler on init for the given profile (default `tenant`; the Marketplace producer needs `actor`, otherwise every actor event is rejected and ends DEAD).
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
export const AUDIT_OWNER_PROFILE = 'KIORLY_AUDIT_OWNER_PROFILE';

@Injectable()
export class AuditOwnerRegistrar implements OnModuleInit {
  constructor(private readonly crossDb: CrossDbEvents, @Inject(AUDIT_OWNER_DB) private readonly ownerDb: DatabaseName, @Inject(AUDIT_OWNER_PROFILE) private readonly profile: AuditProfileName) {}
  onModuleInit(): void { registerAuditOwner(this.crossDb, { ownerDb: this.ownerDb, profile: this.profile }); }
}

@Module({})
export class AuditOutboxOwnerModule {
  static forRoot(opts: { ownerDb: DatabaseName; profile?: string }): DynamicModule {
    if (!opts?.ownerDb) throw new Error('AuditOutboxOwnerModule.forRoot: ownerDb is required');
    const profile = resolveAuditProfile(opts.profile); // throws on an unknown profile; undefined = tenant
    return { module: AuditOutboxOwnerModule, imports: [DataSplitModule, OutboxModule], providers: [{ provide: AUDIT_OWNER_DB, useValue: opts.ownerDb }, { provide: AUDIT_OWNER_PROFILE, useValue: profile }, AuditOwnerRegistrar] };
  }
}
