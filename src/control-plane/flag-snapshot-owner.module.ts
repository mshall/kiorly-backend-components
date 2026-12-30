import { Module } from '@nestjs/common';
import { FlagSnapshotOwnerController } from './flag-snapshot-owner.controller';
import { OutboxModule } from '../outbox/outbox-public';
import { FlagsService } from './flags.service';
import { ProductKeyGuard } from './product-key.guard';

/**
 * Q-794 (REG-FC-SNAPSHOT-CONTAINER-DB, Option 1): the snapshot-only OWNER module. A process that owns the kernel flag tables but must not serve the flag
 * console mounts this INSTEAD of `ControlPlaneModule` (the same `FlagsService` token: never import both into one process, and never into the Marketplace role,
 * which keeps `SnapshotFlagsModule`).
 *
 * What it is: `GET control/v1/flags/snapshot` behind `ProductKeyGuard`, over the owner read path of `FlagsService` (`productSecret` + `snapshot`).
 * What it is not: no flag-write, gate, sweep, product, approvals, admin-options or actor-directory controller (so no route depends on `JwtAuthGuard`/`AuthModule`),
 * no `FlagDefinitionSyncService` (no flag-definition write at start-up), and no global `FlagGuard`.
 *
 * Dependencies: `FlagsService` takes `PrismaService` and `OutboxService`. This module declares `OutboxModule` itself (Q-737 Option 1 item 1), so the only things the entry
 * mounts outside are the kernel database providers of the global `PrismaModule` (`PrismaService`, `DataClients`, which the global `DataSplitModule` under `OutboxModule` needs).
 * The boot test mounts the real `OutboxModule` with only those stand-ins.
 * Read-mostly settings belong to the entry and are REQUIRED for that promise: `JOBS_ENABLED=false` (otherwise `FlagsService` starts its 30 s sweep timer and
 * `OutboxService` starts its relay) and `PRISMA_MIGRATE_ON_BOOT=false`. The boot test runs with both and asserts zero database calls at start-up.
 * Not `@Global()`: unlike `ControlPlaneModule`/`SnapshotFlagsModule`, any module that injects `FlagsService` must import this module (it exports `FlagsService`).
 * The one write a served snapshot makes is the same `lastFetchedVersion`/`lastFetchedAt` touch on the caller's `ProductRegistration` row that the owner route makes today.
 */
@Module({ imports: [OutboxModule], controllers: [FlagSnapshotOwnerController], providers: [FlagsService, ProductKeyGuard], exports: [FlagsService] })
export class FlagSnapshotOwnerModule {}
