import { auditChain } from '@kiorly/engines';
import { Prisma } from '@kiorly/prisma-client';
import { PrismaService } from '../prisma/prisma.service';
import { LEGACY_ORG, NEW_ORG, toChainRow, type AuditRow, type Checkpoint, type RechainState, type RechainStore } from './audit-rechain';

const PAGE = 500;
const LIKE = '%kiorex%';

/** Postgres store for rechainAudit. The backup and progress tables are created on first use (not part of the Prisma schema: they exist only for the one-shot cutover). */
export class PrismaRechainStore implements RechainStore {
  constructor(private readonly prisma: PrismaService) {}

  async ensureTables() {
    await this.prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AuditRechainBackupRow" ("id" TEXT PRIMARY KEY, "actor" TEXT NOT NULL, "action" TEXT NOT NULL, "resource" TEXT NOT NULL, "resourceId" TEXT, "metadata" JSONB, "createdAt" TIMESTAMP(3) NOT NULL, "backedUpAt" TIMESTAMP(3) NOT NULL DEFAULT now())`);
    await this.prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AuditRechainBackupCheckpoint" ("orgId" TEXT NOT NULL, "seq" INTEGER NOT NULL, "upToAt" TIMESTAMP(3) NOT NULL, "upToId" TEXT NOT NULL, "rowCount" INTEGER NOT NULL, "chainHash" TEXT NOT NULL, "prevChainHash" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL, PRIMARY KEY ("orgId","seq"))`);
    await this.prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AuditRechainState" ("id" TEXT PRIMARY KEY, "status" TEXT NOT NULL, "doneSeq" INTEGER NOT NULL, "anchorTip" TEXT, "anchorRows" INTEGER, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now())`);
  }

  async getState(): Promise<RechainState> {
    await this.ensureTables();
    const r = await this.prisma.$queryRawUnsafe<Array<{ status: RechainState['status']; doneSeq: number; anchorTip: string | null; anchorRows: number | null }>>(`SELECT "status","doneSeq","anchorTip","anchorRows" FROM "AuditRechainState" WHERE "id"='audit'`);
    return r[0] ?? { status: 'NONE', doneSeq: 0, anchorTip: null, anchorRows: null };
  }
  async setState(s: RechainState) {
    await this.prisma.$executeRawUnsafe(`INSERT INTO "AuditRechainState" ("id","status","doneSeq","anchorTip","anchorRows","updatedAt") VALUES ('audit',$1,$2,$3,$4,now()) ON CONFLICT ("id") DO UPDATE SET "status"=$1,"doneSeq"=$2,"anchorTip"=COALESCE("AuditRechainState"."anchorTip",$3),"anchorRows"=COALESCE("AuditRechainState"."anchorRows",$4),"updatedAt"=now()`, s.status, s.doneSeq, s.anchorTip, s.anchorRows);
  }
  async backup() {
    await this.ensureTables();
    await this.prisma.$executeRawUnsafe(`INSERT INTO "AuditRechainBackupRow" ("id","actor","action","resource","resourceId","metadata","createdAt") SELECT "id","actor","action","resource","resourceId","metadata","createdAt" FROM "AuditLog" WHERE "actor" ILIKE $1 OR "action" ILIKE $1 OR "resource" ILIKE $1 OR "resourceId" ILIKE $1 OR "metadata"::text ILIKE $1 ON CONFLICT ("id") DO NOTHING`, LIKE);
    await this.prisma.$executeRawUnsafe(`INSERT INTO "AuditRechainBackupCheckpoint" ("orgId","seq","upToAt","upToId","rowCount","chainHash","prevChainHash","createdAt") SELECT "orgId","seq","upToAt","upToId","rowCount","chainHash","prevChainHash","createdAt" FROM "AuditChainCheckpoint" WHERE "orgId"=$1 ON CONFLICT ("orgId","seq") DO NOTHING`, LEGACY_ORG);
  }
  async checkpoints(): Promise<Checkpoint[]> {
    const l = await this.prisma.auditChainCheckpoint.findMany({ where: { orgId: { in: [LEGACY_ORG, NEW_ORG] } }, orderBy: { seq: 'asc' } });
    return l.map((r) => ({ seq: r.seq, upToAt: r.upToAt, upToId: r.upToId, rowCount: r.rowCount, chainHash: r.chainHash, prevChainHash: r.prevChainHash }));
  }
  async *rows(after: auditChain.Cursor | null, upTo: auditChain.Cursor | null): AsyncIterable<AuditRow> {
    let cur = after;
    for (;;) {
      const where: Prisma.AuditLogWhereInput = { AND: [
        ...(cur ? [{ OR: [{ createdAt: { gt: cur.at } }, { createdAt: cur.at, id: { gt: cur.id } }] }] : []),
        ...(upTo ? [{ OR: [{ createdAt: { lt: upTo.at } }, { createdAt: upTo.at, id: { lte: upTo.id } }] }] : []),
      ] };
      const page = await this.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: PAGE });
      for (const r of page) yield { id: r.id, actor: r.actor, action: r.action, resource: r.resource, resourceId: r.resourceId, metadata: r.metadata, createdAt: r.createdAt };
      if (page.length < PAGE) return;
      const last = page[page.length - 1]!; cur = { at: last.createdAt, id: last.id };
    }
  }
  private updates(rows: AuditRow[]) {
    return rows.map((r) => this.prisma.auditLog.update({ where: { id: r.id }, data: { actor: r.actor, action: r.action, resource: r.resource, resourceId: r.resourceId, metadata: (r.metadata ?? Prisma.JsonNull) as Prisma.InputJsonValue } }));
  }
  async applySegment(seq: number, changed: AuditRow[], cp: Checkpoint) {
    await this.prisma.$transaction([
      ...this.updates(changed),
      this.prisma.auditChainCheckpoint.updateMany({ where: { seq, orgId: { in: [LEGACY_ORG, NEW_ORG] } }, data: { orgId: NEW_ORG, chainHash: cp.chainHash, prevChainHash: cp.prevChainHash } }),
      this.prisma.$executeRawUnsafe(`UPDATE "AuditRechainState" SET "doneSeq"=$1,"updatedAt"=now() WHERE "id"='audit'`, seq),
    ]);
  }
  async applyRows(changed: AuditRow[]) { if (changed.length) await this.prisma.$transaction(this.updates(changed)); }
  async restore() {
    await this.ensureTables();
    await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(`UPDATE "AuditLog" a SET "actor"=b."actor","action"=b."action","resource"=b."resource","resourceId"=b."resourceId","metadata"=b."metadata" FROM "AuditRechainBackupRow" b WHERE a."id"=b."id"`),
      this.prisma.$executeRawUnsafe(`DELETE FROM "AuditChainCheckpoint" WHERE "orgId" IN ($1,$2)`, LEGACY_ORG, NEW_ORG),
      this.prisma.$executeRawUnsafe(`INSERT INTO "AuditChainCheckpoint" ("id","orgId","seq","upToAt","upToId","rowCount","chainHash","prevChainHash","createdAt") SELECT md5(random()::text || clock_timestamp()::text),"orgId","seq","upToAt","upToId","rowCount","chainHash","prevChainHash","createdAt" FROM "AuditRechainBackupCheckpoint"`),
      this.prisma.$executeRawUnsafe(`DELETE FROM "AuditRechainState" WHERE "id"='audit'`),
    ]);
  }
  asAuditStore(orgId: string): auditChain.AuditStore {
    const self = this;
    void orgId;
    return {
      checkpoints: async (o) => (await this.prisma.auditChainCheckpoint.findMany({ where: { orgId: o }, orderBy: { seq: 'asc' } })).map((r) => ({ seq: r.seq, upToAt: r.upToAt, upToId: r.upToId, rowCount: r.rowCount, chainHash: r.chainHash, prevChainHash: r.prevChainHash })),
      latestCheckpoint: async (o) => { const r = await this.prisma.auditChainCheckpoint.findFirst({ where: { orgId: o }, orderBy: { seq: 'desc' } }); return r ? { seq: r.seq, upToAt: r.upToAt, upToId: r.upToId, rowCount: r.rowCount, chainHash: r.chainHash, prevChainHash: r.prevChainHash } : null; },
      rows: (o, after, upTo) => (async function* () { for await (const r of self.rows(after, upTo)) yield toChainRow(r, o); })(),
      insertCheckpoint: async (o, cp) => { try { await this.prisma.auditChainCheckpoint.create({ data: { orgId: o, ...cp } }); return 'CREATED' as const; } catch (e) { if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return 'CONFLICT' as const; throw e; } },
    };
  }
}
