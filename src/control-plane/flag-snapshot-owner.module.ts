import { Module } from '@nestjs/common';
import { FlagSnapshotOwnerController } from './flag-snapshot-owner.controller';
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
 * Outside dependencies: the global `PrismaService` (kernel database) and `OutboxService`, which `FlagsService` takes in its constructor. Both are global providers the entry already mounts (`PrismaModule`, `OutboxModule`); the entry must mount them
 * (a boot test with stand-ins for exactly these two proves nothing else is needed).
 * Process settings that keep it read-mostly belong to the entry, not here: `JOBS_ENABLED=false` (no 30 s sweep timer), `PRISMA_MIGRATE_ON_BOOT=false`.
 * The one write a served snapshot makes is the same `lastFetchedVersion`/`lastFetchedAt` touch on the caller's `ProductRegistration` row that the owner route makes today.
 */
@Module({ controllers: [FlagSnapshotOwnerController], providers: [FlagsService, ProductKeyGuard], exports: [FlagsService] })
export class FlagSnapshotOwnerModule {}
