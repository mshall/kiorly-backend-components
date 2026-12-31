import { Module, type DynamicModule } from '@nestjs/common';
import { COUNSEL_RECORD_SOURCE, isCounselSourceShape } from '../common/counsel-source-binding';
import { DataClients } from '../prisma/data-split/data-clients';
import { ReplicaCounselRecordSource, type CounselRecordSource, type ReplicaSnapshotReader } from './counsel-record-source';
import { CommissionsOwnerRuntimeModule } from './commissions-owner-runtime.module';

/**
 * Q-118 D-4 (P12-16 PR-4): the named owner host module that sits next to `CommissionsOwnerRuntimeModule`.
 *
 * The owner app root imports `CommissionsOwnerHostModule.forRoot()` EXPLICITLY (it is never relied on as an unnamed `@Global()` provider). It bundles:
 *  - `CommissionsOwnerRuntimeModule` in its explicit host form (`withHost`), which imports the `COUNSEL_RECORD_SOURCE` REPLICA binding below, so
 *    `OwnerCounselGateService` resolves the source through a real module import instead of a global provider;
 *  - `CommissionsOwnerCounselSourceModule`, the own-side `COUNSEL_RECORD_SOURCE` binding (`ReplicaCounselRecordSource`, `sourceKind` `REPLICA` only), following
 *    the Marketplace `CounselSourceModule` pattern: default OFF, exact `COUNSEL_RECORD_SOURCE_REPLICA=true` to register; a snapshot older than `COUNSEL_MAX_AGE_MS`
 *    (or unreadable / unparsable) is `UNAVAILABLE` and closes the real gates. Value-blind: no counsel value, default or wording is set here.
 *  - the runtime's port surface (`PAYOUT_ROUTE_GATE_PORT`, `COMMISSION_NETTING_PORT`, `COLLECTION_GATE_PORT`, `COUNSEL_RECORD_SOURCE`) re-exported to the owner composition.
 *
 * Why `forRoot()` returns `global: true`: the real Pay engine (`PayModule`) is itself `@Global()` and its imports are pinned to `[ProvidersModule]` (P12-16 COM-3:
 * Pay and commissions never import each other), so a sibling non-global module's exports are NOT visible to `PayService`/`PayPayoutService` (MEASURED: with a
 * non-global host their `routeGate`, `netting` and `counselSource` stay undefined). Marking the host form global is the explicit, reviewed way the owner root's
 * import publishes those ports to the Pay engine (same precedent as `AuditChainOwnerModule.forRoot`). Without the owner root importing this module, nothing is
 * bound and the boot test proves the real-mode refusal / unbound ports.
 *
 * The owner composition mounts EITHER this host module OR `CommissionsModule` / `CommissionPolicyGovernanceModule`, never two of them (entry modules are mutually
 * exclusive: `commissions-core.module.ts`).
 */
export const COUNSEL_SOURCE_FLAG = 'COUNSEL_RECORD_SOURCE_REPLICA';

/** Exact `true` only (Marketplace `CounselSourceModule` pattern). Any other value, or unset, registers nothing. */
export const isCounselSourceFlagOn = (env: NodeJS.ProcessEnv = process.env): boolean => env[COUNSEL_SOURCE_FLAG] === 'true';

/** Structural view of the one `ReplicaRecord` delegate the owner reader uses, so tests need no database. */
export interface ReplicaRecordDelegate {
  findUnique(args: { where: { model_recordId: { model: string; recordId: string } } }): Promise<{ payload: unknown; version: bigint | number; deleted: boolean; updatedAt: Date | string | null } | null>;
}

/**
 * Reads one `ReplicaRecord` row WITH its `updatedAt` (the owner's own apply time, which `ReplicaService.get` does not return and the counsel age bound needs).
 * A deleted row reads as no row; errors propagate so `ReplicaCounselRecordSource.read` turns any throw into a closed `UNAVAILABLE`.
 */
export function replicaSnapshotReader(delegate: ReplicaRecordDelegate): ReplicaSnapshotReader {
  return async (model, recordId) => {
    const r = await delegate.findUnique({ where: { model_recordId: { model, recordId } } });
    if (!r || r.deleted) return null;
    return { data: r.payload, version: Number(r.version), updatedAt: r.updatedAt };
  };
}

/** Builds the owner `REPLICA` counsel source over the PLATFORM database's `ReplicaRecord` snapshot (the table the counsel publisher already feeds). */
export function buildReplicaCounselSource(clients: Pick<DataClients, 'platform'>): CounselRecordSource {
  const delegate = (clients.platform as unknown as { replicaRecord?: ReplicaRecordDelegate }).replicaRecord;
  if (!delegate || typeof delegate.findUnique !== 'function') throw new Error('CommissionsOwnerCounselSourceModule: the PLATFORM data client has no replicaRecord delegate');
  return new ReplicaCounselRecordSource(replicaSnapshotReader(delegate));
}

export interface CommissionsOwnerCounselSourceOptions {
  /** Environment for the `COUNSEL_RECORD_SOURCE_REPLICA` flag (default `process.env`). Ignored when an explicit `source` is given. */
  env?: NodeJS.ProcessEnv;
  /**
   * Explicit binding for the owner root / tests: a bound `CounselRecordSource` of kind `REPLICA` (any other kind is refused at composition time).
   * When set, the flag is not consulted.
   */
  source?: CounselRecordSource;
}

/** Non-global binding module: provides + exports `COUNSEL_RECORD_SOURCE` (REPLICA only) when enabled, and registers nothing when OFF. */
@Module({})
export class CommissionsOwnerCounselSourceModule {
  static forRoot(options: CommissionsOwnerCounselSourceOptions = {}): DynamicModule {
    const opts = options ?? {};
    if (opts.source !== undefined) {
      if (!isCounselSourceShape(opts.source)) throw new Error('CommissionsOwnerCounselSourceModule.forRoot: source must be a CounselRecordSource (a read function and a sourceKind)');
      if (opts.source.sourceKind !== 'REPLICA') throw new Error(`CommissionsOwnerCounselSourceModule.forRoot: REFUSED sourceKind "${String(opts.source.sourceKind)}"; the owner host binds COUNSEL_RECORD_SOURCE to the REPLICA snapshot source only`);
      return { module: CommissionsOwnerCounselSourceModule, providers: [{ provide: COUNSEL_RECORD_SOURCE, useValue: opts.source }], exports: [COUNSEL_RECORD_SOURCE] };
    }
    if (!isCounselSourceFlagOn(opts.env ?? process.env)) return { module: CommissionsOwnerCounselSourceModule, providers: [], exports: [] };
    return {
      module: CommissionsOwnerCounselSourceModule,
      providers: [{ provide: COUNSEL_RECORD_SOURCE, inject: [DataClients], useFactory: buildReplicaCounselSource }],
      exports: [COUNSEL_RECORD_SOURCE],
    };
  }
}

export interface CommissionsOwnerHostOptions extends CommissionsOwnerCounselSourceOptions {}

/**
 * The D-4 owner host module. The owner app root imports `CommissionsOwnerHostModule.forRoot()` explicitly:
 * `@Module({ imports: [CommissionsOwnerHostModule.forRoot(), PayModule, ...] }) class OwnerAppRoot {}`.
 * With the binding enabled (flag ON or an explicit REPLICA `source`), the composition binds the REPLICA counsel source, mounts the owner commission runtime and
 * exports the runtime port surface; in REAL mode the Pay engine's boot assertion is clean. With the binding OFF (default), the runtime module's non-optional
 * `COUNSEL_RECORD_SOURCE` fails the composition closed naming the token.
 */
@Module({})
export class CommissionsOwnerHostModule {
  static forRoot(options: CommissionsOwnerHostOptions = {}): DynamicModule {
    const counselSource = CommissionsOwnerCounselSourceModule.forRoot(options ?? {});
    const runtime = CommissionsOwnerRuntimeModule.withHost([counselSource]);
    return {
      module: CommissionsOwnerHostModule,
      global: true,
      imports: [runtime],
      exports: [CommissionsOwnerRuntimeModule],
    };
  }
}
