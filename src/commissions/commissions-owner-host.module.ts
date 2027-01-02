import { Inject, Injectable, Module, type DynamicModule, type OnModuleInit } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { COUNSEL_RECORD_SOURCE, isCounselSourceShape } from '../common/counsel-source-binding';
import { DataClients } from '../prisma/data-split/data-clients';
import { ReplicaCounselRecordSource, type CounselRecordSource, type ReplicaSnapshotReader } from './counsel-record-source';
import { CommissionsOwnerRuntimeModule } from './commissions-owner-runtime.module';
import { CommissionsModule } from './commissions.module';
import { CommissionPolicyGovernanceModule } from './commission-policy-governance.module';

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
 * exclusive: `commissions-core.module.ts`). M1 (q240r): that exclusivity is ENFORCED at boot by `CommissionsOwnerHostExclusivityGuard` (providers below):
 * `onModuleInit` reads the Nest `ModulesContainer` and refuses to boot when another commission entry module is mounted (CommissionsModule,
 * CommissionPolicyGovernanceModule, or a second CommissionsOwnerRuntimeModule), so a co-mounted graph fails closed instead of duplicating policy services,
 * routes and per-module provider instances. The EXISTING entry modules are untouched; the refusal lives in the host only.
 *
 * L3 (q240r wording): "default OFF fails closed" holds when NOTHING else supplies `COUNSEL_RECORD_SOURCE` globally; a real-mode composition still refuses a
 * source of the wrong kind (`assertCounselBoot` / `isCounselSourceShape`). L4 (q240r, CODE-READ): the snapshot age bound depends on the publisher sending a
 * newer version within `COUNSEL_MAX_AGE_MS`, or the real gates close; publisher cadence stays an activation check in the publisher convergence work.
 */
export const COUNSEL_SOURCE_FLAG = 'COUNSEL_RECORD_SOURCE_REPLICA';

/** Fixed refusal prefix for a co-mounted commission entry module (M1, q240r). */
export const HOST_EXCLUSIVITY_REFUSAL = 'CommissionsOwnerHostModule: refused to boot with a second commission entry module mounted';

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

/** True when `meta` is `entry` or a subclass of it (N1, q240f): a subclass of an entry module inherits the same module metadata and must be refused like the entry itself. */
const isEntryModule = (meta: unknown, entry: new (...args: any[]) => unknown): boolean =>
  typeof meta === 'function' && (meta === entry || entry.prototype.isPrototypeOf((meta as { prototype?: unknown }).prototype ?? null));

/** Refusal label: the exact entry name, or `Name (subclass of Entry)` for a subclass (N1, q240f). */
const entryLabel = (meta: unknown, entry: unknown): string => {
  const name = (meta as { name?: string } | null)?.name ?? 'unknown';
  const entryName = (entry as { name?: string } | null)?.name ?? 'unknown';
  return meta === entry ? entryName : `${name} (subclass of ${entryName})`;
};

/**
 * M1 (q240r) + N1/N2/N3 (q240f): refuses a co-mounted second commission entry module at `onModuleInit`. Host's own runtime import is one
 * `CommissionsOwnerRuntimeModule` entry; any `CommissionsModule`, `CommissionPolicyGovernanceModule`, or a second `CommissionsOwnerRuntimeModule` entry — or a
 * subclass of any of them, matched by prototype chain, not class identity (N1) — fails the boot closed.
 * Scope (N2/N3, CODE-READ): the guard runs once during `onModuleInit`; a module loaded later through `LazyModuleLoader` is accepted, and that lazy loading does
 * not rebind already-resolved Pay ports or add HTTP routes (Nest semantics). A second installed copy of this package has different class identities and is not
 * detected here; the single-copy rule is enforced at activation (N3).
 */
@Injectable()
export class CommissionsOwnerHostExclusivityGuard implements OnModuleInit {
  constructor(@Inject(ModulesContainer) private readonly modules: ModulesContainer) {}

  onModuleInit(): void {
    let runtimes = 0;
    const runtimeNames: string[] = [];
    const second: string[] = [];
    for (const mod of this.modules.values()) {
      const meta = (mod as unknown as { metatype?: unknown }).metatype;
      if (isEntryModule(meta, CommissionsModule)) second.push(entryLabel(meta, CommissionsModule));
      else if (isEntryModule(meta, CommissionPolicyGovernanceModule)) second.push(entryLabel(meta, CommissionPolicyGovernanceModule));
      else if (isEntryModule(meta, CommissionsOwnerRuntimeModule)) {
        runtimes += 1;
        runtimeNames.push(entryLabel(meta, CommissionsOwnerRuntimeModule));
      }
    }
    if (second.length > 0 || runtimes > 1) {
      if (runtimes > 1) second.push(`CommissionsOwnerRuntimeModule x${runtimes} (${runtimeNames.join(', ')})`);
      throw new Error(`${HOST_EXCLUSIVITY_REFUSAL} (${second.join(', ')}); the owner root mounts EITHER CommissionsOwnerHostModule.forRoot() OR one of CommissionsModule / CommissionPolicyGovernanceModule / the runtime module, never two`);
    }
  }
}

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
      providers: [CommissionsOwnerHostExclusivityGuard],
      exports: [CommissionsOwnerRuntimeModule],
    };
  }
}
