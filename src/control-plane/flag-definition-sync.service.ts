import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { FLAG_CATALOGUE } from './flag-catalogue';
import { DefinitionRow, DriftReport, driftOf, planSync } from './flag-definition-sync.core';
import { FlagsService } from './flags.service';

/** Advisory lock id: concurrent API tasks take turns, a task that cannot get the lock skips (the holder does the work). */
const LOCK_KEY = 'kiorly.flag-definition-sync';
const RETRY_MS = 60_000;
const RECHECK_MS = 10 * 60_000;

export interface SyncStatus {
  enabled: boolean; lastRunAt: string | null; lastOk: boolean | null; lastError: string | null; created: number; updated: number; drift: number | null; catalogueKeys: number | null; databaseDefinitions: number | null;
}

/**
 * Keeps FlagDefinition rows equal to the code catalogue so the Control Center lists every key without a manual seed or migration. Definitions only:
 * it never writes FlagValue, gate evidence, value audit rows or product keys. A failure is logged and retried; it never stops the API from starting.
 * Disabled under NODE_ENV=test unless FLAG_DEFINITION_SYNC=on (integration specs call syncNow() directly); FLAG_DEFINITION_SYNC=off disables it anywhere.
 */
@Injectable()
export class FlagDefinitionSyncService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('flag-definition-sync');
  private timer?: NodeJS.Timeout;
  private status: SyncStatus = { enabled: false, lastRunAt: null, lastOk: null, lastError: null, created: 0, updated: 0, drift: null, catalogueKeys: null, databaseDefinitions: null };
  constructor(private readonly prisma: PrismaService, private readonly flags: FlagsService) {}

  static enabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
    const v = (env.FLAG_DEFINITION_SYNC ?? '').toLowerCase();
    if (v === 'off' || v === '0' || v === 'false') return false;
    if (v === 'on' || v === '1' || v === 'true') return true;
    return env.NODE_ENV !== 'test';
  }

  onApplicationBootstrap() {
    this.status.enabled = FlagDefinitionSyncService.enabledByEnv();
    if (!this.status.enabled) return;
    void this.cycle(); // never awaited: a slow or failing sync must not hold up or crash boot
  }
  onModuleDestroy() { if (this.timer) clearTimeout(this.timer); }

  private async cycle() {
    const r = await this.syncNow();
    this.timer = setTimeout(() => void this.cycle(), r.ok ? RECHECK_MS : RETRY_MS);
    this.timer.unref();
  }

  getStatus(): SyncStatus { return { ...this.status }; }

  private async existing(): Promise<DefinitionRow[]> {
    const rows = await this.prisma.flagDefinition.findMany();
    return rows.map((r) => ({ key: r.key, description: r.description, product: r.product, class: r.class, scopes: r.scopes, dependsOn: r.dependsOn, launchLocked: r.launchLocked, moneyPath: r.moneyPath, whenOff: r.whenOff, gateHint: r.gateHint, gateIds: r.gateIds, edition: r.edition }));
  }

  /** Read-only comparison of the catalogue with the database (no write). */
  async drift(): Promise<DriftReport> {
    const rows = await this.existing();
    return driftOf(planSync(FLAG_CATALOGUE, rows), rows.length);
  }

  /** One idempotent pass under a transaction-scoped advisory lock. Safe to call repeatedly and from several tasks. */
  async syncNow(): Promise<{ ok: boolean; skipped?: boolean; created: number; updated: number; error?: string }> {
    this.status.lastRunAt = new Date().toISOString();
    try {
      const out = await this.prisma.$transaction(async (tx) => {
        const got = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtext(${LOCK_KEY})) AS ok`;
        if (!got[0]?.ok) return { skipped: true as const, created: [] as string[], updated: [] as string[] };
        const rows = (await tx.flagDefinition.findMany()).map((r) => ({ key: r.key, description: r.description, product: r.product, class: r.class, scopes: r.scopes, dependsOn: r.dependsOn, launchLocked: r.launchLocked, moneyPath: r.moneyPath, whenOff: r.whenOff, gateHint: r.gateHint, gateIds: r.gateIds, edition: r.edition }));
        const plan = planSync(FLAG_CATALOGUE, rows);
        if (plan.create.length) await tx.flagDefinition.createMany({ data: plan.create, skipDuplicates: true });
        for (const u of plan.update) {
          const { key, ...data } = u;
          await tx.flagDefinition.update({ where: { key }, data });
        }
        return { skipped: false as const, created: plan.create.map((c) => c.key), updated: plan.update.map((c) => c.key), total: rows.length + plan.create.length, catalogueKeys: plan.catalogueKeys };
      }, { timeout: 60_000, maxWait: 10_000 });
      if (out.skipped) { this.status.lastOk = true; this.status.lastError = null; return { ok: true, skipped: true, created: 0, updated: 0 }; }
      // The snapshot version moves only when a definition actually changed, so signed snapshots refresh and products are told once.
      const changed = [...out.created, ...out.updated];
      if (changed.length) await this.flags.bumpForDefinitions(changed);
      Object.assign(this.status, { lastOk: true, lastError: null, created: out.created.length, updated: out.updated.length, drift: 0, catalogueKeys: out.catalogueKeys, databaseDefinitions: out.total });
      if (changed.length) this.log.log(`definitions synced: ${out.created.length} created, ${out.updated.length} updated (${changed.slice(0, 20).join(', ')}${changed.length > 20 ? ', ...' : ''})`);
      return { ok: true, created: out.created.length, updated: out.updated.length };
    } catch (e) {
      const msg = (e as Error).message.slice(0, 300);
      this.status.lastOk = false; this.status.lastError = msg;
      this.log.error(`definition sync failed (will retry): ${msg}`);
      return { ok: false, created: 0, updated: 0, error: msg };
    }
  }
}
