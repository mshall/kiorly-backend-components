import type { ReadinessCheck } from './readiness-check';

/**
 * E2-T2 schema gate: the process is not ready while the database lacks a migration this release needs (`SCHEMA_BEHIND`), so a new image can never serve
 * on an old schema. An unreadable migration table is `NOT_READY`, never ok. Pure: the required list, the loader and the clock are arguments.
 */
export interface SchemaGateOptions {
  /** Migration names this release requires. Must not be empty: a gate that checks nothing is a fake green. */
  required: readonly string[];
  loadApplied: () => Promise<readonly string[]>;
  now: () => number;
  /** A positive answer is reused for this long. Negative answers are never cached. Default 0 (no cache). */
  ttlMs?: number;
}

export function createSchemaGateCheck(o: SchemaGateOptions): ReadinessCheck {
  if (!o.required || o.required.length === 0) throw new Error('createSchemaGateCheck needs at least one required migration');
  const ttl = o.ttlMs ?? 0;
  let okAt = -Infinity;
  return {
    name: 'schema',
    async check() {
      // `0 <= age < ttl`: a clock that steps backwards invalidates the cache instead of stretching it.
      if (ttl > 0) { const age = o.now() - okAt; if (age >= 0 && age < ttl) return { ok: true }; }
      let applied: readonly string[];
      try {
        applied = await o.loadApplied();
      } catch {
        return { ok: false, code: 'NOT_READY' };
      }
      const have = new Set(applied);
      if (o.required.some((m) => !have.has(m))) return { ok: false, code: 'SCHEMA_BEHIND' };
      if (ttl > 0) okAt = o.now();
      return { ok: true };
    },
  };
}

/** Names of the finished, not rolled back migrations (Prisma's own table). Reads names only. */
export function prismaAppliedMigrations(prisma: { $queryRaw: (q: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> }): () => Promise<string[]> {
  return async () => {
    const rows = (await prisma.$queryRaw`SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`) as Array<{ migration_name: string }>;
    return rows.map((r) => r.migration_name);
  };
}
