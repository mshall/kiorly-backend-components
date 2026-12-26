import { DynamicModule, Module, Provider } from '@nestjs/common';
import { FlagSnapshotConsumer, FileFlagSnapshotStore, flagSnapshotCacheFile, flagSnapshotConfigFromEnv } from '../flag-snapshot/flag-snapshot-public';
import type { FlagSnapshotConsumerConfig, FlagSnapshotRuntime, FlagSnapshotStore } from '../flag-snapshot/flag-snapshot-public';
import { FlagsService } from './flags.service';
import { snapshotFlagsCodeDefaults, SNAPSHOT_FLAGS_CONSUMER, SnapshotFlagsService } from './snapshot-flags.service';

export interface SnapshotFlagsModuleOptions {
  /** Product whose signed snapshot this process consumes (for example the Marketplace product name). */
  product: string;
  /** Ready-made consumer (tests, embedders). When given, `config`, `store` and `runtime` are ignored. */
  consumer?: FlagSnapshotConsumer;
  /** Explicit config; default: the shared `KIORLY_FLAGS_*` variables (`flagSnapshotConfigFromEnv`). */
  config?: FlagSnapshotConsumerConfig;
  /** Last-known-good store; default: the atomic file store (`KIORLY_FLAGS_CACHE_FILE`). A DB store needs its own owned table: a separate decision. */
  store?: FlagSnapshotStore;
  runtime?: FlagSnapshotRuntime;
  /** Also answer the `FlagsService` token with this read path, so `FlagGuard`, `MarketService` and `BootstrapService` need no change. Default true. */
  provideFlagsService?: boolean;
}

/**
 * Composition-root choice (no environment switch): a process that does NOT own the flag tables imports this module INSTEAD of `ControlPlaneModule`.
 * Never import both into one process (two providers for `FlagsService`). The owner process keeps `ControlPlaneModule`.
 */
@Module({})
export class SnapshotFlagsModule {
  static forRoot(o: SnapshotFlagsModuleOptions): DynamicModule {
    const consumer: Provider = {
      provide: SNAPSHOT_FLAGS_CONSUMER,
      useFactory: () =>
        o.consumer ??
        new FlagSnapshotConsumer({
          store: o.store ?? new FileFlagSnapshotStore(flagSnapshotCacheFile()),
          config: o.config ?? flagSnapshotConfigFromEnv(process.env, { product: o.product }),
          ...(o.runtime ? { runtime: o.runtime } : {}),
          // COLD: the catalogue code defaults (ordinary ON, launch-locked closed); an unknown key is closed in SnapshotFlagsService
          codeDefaults: snapshotFlagsCodeDefaults(),
        }),
    };
    const providers: Provider[] = [consumer, SnapshotFlagsService];
    const exports: Array<string | typeof SnapshotFlagsService | typeof FlagsService> = [SNAPSHOT_FLAGS_CONSUMER, SnapshotFlagsService];
    if (o.provideFlagsService !== false) {
      providers.push({ provide: FlagsService, useExisting: SnapshotFlagsService });
      exports.push(FlagsService);
    }
    return { module: SnapshotFlagsModule, global: true, providers, exports };
  }
}
