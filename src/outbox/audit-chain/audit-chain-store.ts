import { auditChain } from '@kiorly/engines';
import { AUDIT_CHAIN_COMMS, type AuditChainId } from './audit-chain-contract';

/**
 * P12-30 owner chain store: the @kiorly/engines AuditStore over the OWNER database, for one chain label.
 *  - rows: actor-shaped AuditLog (id, actor, action, resource, resourceId, metadata, createdAt); `kiorly` reads every row, `comms` only
 *    rows whose action starts with `comms.`. Order (createdAt, id); the row's canonical orgId is the chain label.
 *  - insertCheckpoint: `createMany({ skipDuplicates: true })` which the generated PostgreSQL client compiles to
 *    `INSERT ... ON CONFLICT DO NOTHING` (the row count maps to 'CREATED' | 'CONFLICT'). Unlike a plain create + caught P2002 this does NOT
 *    abort the surrounding owner transaction, so the engine's conflict retry loop can run inside it (design section 4.4 step 4).
 *  - No update, no delete, no truncate: this module can only append checkpoints and read rows.
 *
 * The db surface is structural: the owner root client for verify/latest, the interactive transaction client for seal.
 */

export interface AuditChainQueryDb {
  auditLog: {
    findMany(args: any): Promise<any[]>;
    count(args: any): Promise<number>;
  };
  auditChainCheckpoint: {
    findMany(args: any): Promise<any[]>;
    findFirst(args: any): Promise<any | null>;
    createMany(args: any): Promise<{ count: number }>;
  };
}

export interface AuditChainTxDb extends AuditChainQueryDb {
  auditLog: AuditChainQueryDb['auditLog'] & { create(args: any): Promise<any> };
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

export interface AuditChainDb extends AuditChainQueryDb {
  $transaction<T>(fn: (tx: AuditChainTxDb) => Promise<T>): Promise<T>;
}

interface CheckpointRow { seq: number; upToAt: Date; upToId: string; rowCount: number; chainHash: string; prevChainHash: string }

const PAGE = 500;

export class AuditChainStore implements auditChain.AuditStore {
  constructor(private readonly db: AuditChainQueryDb, private readonly chain: AuditChainId) {}

  private cp(r: CheckpointRow): auditChain.Checkpoint {
    return { seq: r.seq, upToAt: r.upToAt, upToId: r.upToId, rowCount: r.rowCount, chainHash: r.chainHash, prevChainHash: r.prevChainHash };
  }

  async checkpoints(orgId: string) {
    return (await this.db.auditChainCheckpoint.findMany({ where: { orgId }, orderBy: { seq: 'asc' } })).map((r) => this.cp(r));
  }

  async latestCheckpoint(orgId: string) {
    const r = await this.db.auditChainCheckpoint.findFirst({ where: { orgId }, orderBy: { seq: 'desc' } });
    return r ? this.cp(r) : null;
  }

  /** Rows covered by this chain: every AuditLog row for `kiorly`; only `comms.*` actions for `comms`. */
  private coverage(): Record<string, unknown> {
    return this.chain === AUDIT_CHAIN_COMMS ? { action: { startsWith: 'comms.' } } : {};
  }

  async *rows(orgId: string, after: auditChain.Cursor | null, upTo: auditChain.Cursor | null): AsyncIterable<auditChain.ChainRow> {
    let cur = after;
    for (;;) {
      const where: Record<string, unknown> = {
        ...this.coverage(),
        AND: [
          ...(cur ? [{ OR: [{ createdAt: { gt: cur.at } }, { createdAt: cur.at, id: { gt: cur.id } }] }] : []),
          ...(upTo ? [{ OR: [{ createdAt: { lt: upTo.at } }, { createdAt: upTo.at, id: { lte: upTo.id } }] }] : []),
        ],
      };
      const page = await this.db.auditLog.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: PAGE });
      for (const r of page) yield { id: r.id, orgId: this.chain, actorId: r.actor ?? null, action: r.action, entityType: r.resource, entityId: r.resourceId ?? '', meta: r.metadata ?? null, at: r.createdAt };
      if (page.length < PAGE) return;
      const last = page[page.length - 1]!; cur = { at: last.createdAt, id: last.id };
    }
  }

  /**
   * `INSERT ... ON CONFLICT DO NOTHING` through Prisma createMany skipDuplicates: rowcount 1 = CREATED, 0 = CONFLICT.
   * No exception is raised on the unique (orgId, seq) clash, so the PostgreSQL transaction stays usable for the engine's retry loop.
   */
  async insertCheckpoint(orgId: string, cp: auditChain.Checkpoint): Promise<'CREATED' | 'CONFLICT'> {
    const r = await this.db.auditChainCheckpoint.createMany({
      data: [{ orgId, seq: cp.seq, upToAt: cp.upToAt, upToId: cp.upToId, rowCount: cp.rowCount, chainHash: cp.chainHash, prevChainHash: cp.prevChainHash }],
      skipDuplicates: true,
    });
    return Number(r?.count ?? 0) > 0 ? 'CREATED' : 'CONFLICT';
  }

  /** Rows of this chain AFTER the latest checkpoint cursor that are at or before `cutoff` (unsealed rows beyond the seal margin). */
  async unsealedBefore(orgId: string, cutoff: Date): Promise<number> {
    const prev = await this.latestCheckpoint(orgId);
    const where: Record<string, unknown> = {
      ...this.coverage(),
      AND: [
        ...(prev ? [{ OR: [{ createdAt: { gt: prev.upToAt } }, { createdAt: prev.upToAt, id: { gt: prev.upToId } }] }] : []),
        { createdAt: { lte: cutoff } },
      ],
    };
    return this.db.auditLog.count({ where });
  }
}
