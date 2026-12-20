import {
  EmpiInvariantError,
  type EmpiAuditEntry,
  type EmpiChallenge,
  type EmpiDocumentBinding,
  type EmpiMasterRecord,
  type EmpiMergeLineage,
  type EmpiPersistence,
  type EmpiProviderLocalMapping,
} from '@kiorly/patient-identity';
import { Prisma } from '@kiorly/prisma-client';

/** The slice of PrismaClient this store needs (PrismaService satisfies it). */
export interface EmpiDb {
  $queryRaw<T = unknown>(q: Prisma.Sql): Promise<T>;
  $executeRaw(q: Prisma.Sql): Promise<number>;
  $transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, opts?: { isolationLevel?: Prisma.TransactionIsolationLevel }): Promise<T>;
}

type Q = Pick<EmpiDb, '$queryRaw' | '$executeRaw'>;

const pgCode = (e: unknown): string | undefined => {
  const any = e as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string; kind?: string } } }; cause?: { originalCode?: string; code?: string } };
  return any?.cause?.originalCode ?? any?.cause?.code ?? any?.meta?.driverAdapterError?.cause?.originalCode ?? any?.meta?.code ?? any?.code;
};
const constraintOf = (e: unknown): string => {
  const s = JSON.stringify(e, Object.getOwnPropertyNames(e as object)) + String((e as Error)?.message);
  return s;
};
const isUnique = (e: unknown) => pgCode(e) === '23505' || /unique constraint|duplicate key/i.test(String((e as Error)?.message));
const isRetryable = (e: unknown) => ['40001', '40P01'].includes(pgCode(e) ?? '') || /deadlock detected|could not serialize|P2034/i.test(String((e as Error)?.message));

/** Retries serialization failures and deadlocks (bounded) so concurrent workers converge. */
export async function retrying<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i + 1 >= attempts || !isRetryable(e)) throw e;
      await new Promise((r) => setTimeout(r, 5 * 2 ** i + Math.random() * 10));
    }
  }
}

/**
 * Durable EmpiPersistence on PostgreSQL. Every invariant is a database constraint or a conditional
 * single-statement update, so it holds across replicas, restarts and parallel workers. No process-local locks.
 */
export class PrismaEmpiPersistence implements EmpiPersistence {
  constructor(private readonly db: EmpiDb, private readonly attempts = 5) {}

  /**
   * The same store bound to a transaction the caller already holds: every statement, including merge/unmerge, joins it, so the caller's
   * other writes commit or roll back with them. No inner retry (a failed statement aborts the transaction); retry the whole transaction.
   */
  static within(tx: Prisma.TransactionClient): PrismaEmpiPersistence {
    return new PrismaEmpiPersistence({
      $queryRaw: <T>(q: Prisma.Sql) => tx.$queryRaw(q) as Promise<T>,
      $executeRaw: (q: Prisma.Sql) => tx.$executeRaw(q),
      $transaction: <T>(fn: (t: Prisma.TransactionClient) => Promise<T>) => fn(tx),
    }, 1);
  }

  async getMaster(kupid: string): Promise<EmpiMasterRecord | null> {
    const r = await this.db.$queryRaw<EmpiMasterRecord[]>(Prisma.sql`SELECT "kupid","status","mergedIntoKupid","createdAt" FROM "EmpiMaster" WHERE "kupid"=${kupid}`);
    const row = r[0];
    return row ? { kupid: row.kupid, status: row.status, createdAt: row.createdAt, ...(row.mergedIntoKupid ? { mergedIntoKupid: row.mergedIntoKupid } : {}) } : null;
  }

  async insertMaster(row: EmpiMasterRecord): Promise<void> {
    try {
      await this.db.$executeRaw(Prisma.sql`INSERT INTO "EmpiMaster"("kupid","status","mergedIntoKupid","createdAt") VALUES (${row.kupid},${row.status},${row.mergedIntoKupid ?? null},${row.createdAt})`);
    } catch (e) {
      if (isUnique(e)) throw new EmpiInvariantError('MASTER_EXISTS', 'duplicate kupid');
      throw e;
    }
  }

  private mapping(r: Record<string, unknown>): EmpiProviderLocalMapping {
    const o = r as unknown as EmpiProviderLocalMapping;
    const out: EmpiProviderLocalMapping = { mappingId: o.mappingId, kupid: o.kupid, orgRef: o.orgRef, localPatientRef: o.localPatientRef, status: o.status, linkedAt: o.linkedAt, assuranceAtLink: o.assuranceAtLink, matchOutcome: o.matchOutcome, resolutionState: o.resolutionState };
    if (o.revokedAt) out.revokedAt = o.revokedAt;
    if (o.revokeReason) out.revokeReason = o.revokeReason;
    if (o.revokedBy) out.revokedBy = o.revokedBy;
    return out;
  }

  async getActiveMapping(orgRef: string, localPatientRef: string) {
    const r = await this.db.$queryRaw<Record<string, unknown>[]>(Prisma.sql`SELECT * FROM "EmpiMapping" WHERE "orgRef"=${orgRef} AND "localPatientRef"=${localPatientRef} AND "status"='ACTIVE'`);
    return r[0] ? this.mapping(r[0]) : null;
  }
  async findOpenMapping(orgRef: string, localPatientRef: string) {
    const r = await this.db.$queryRaw<Record<string, unknown>[]>(Prisma.sql`SELECT * FROM "EmpiMapping" WHERE "orgRef"=${orgRef} AND "localPatientRef"=${localPatientRef} AND "status" IN ('ACTIVE','SUSPENDED')`);
    return r[0] ? this.mapping(r[0]) : null;
  }
  async getMapping(mappingId: string) {
    const r = await this.db.$queryRaw<Record<string, unknown>[]>(Prisma.sql`SELECT * FROM "EmpiMapping" WHERE "mappingId"=${mappingId}`);
    return r[0] ? this.mapping(r[0]) : null;
  }
  async listMappingsForKupid(kupid: string) {
    const r = await this.db.$queryRaw<Record<string, unknown>[]>(Prisma.sql`SELECT * FROM "EmpiMapping" WHERE "kupid"=${kupid} ORDER BY "linkedAt"`);
    return r.map((x) => this.mapping(x));
  }

  async insertMapping(row: EmpiProviderLocalMapping): Promise<void> {
    try {
      // The master row is share-locked in the same statement, so a concurrent merge of that master cannot slip between check and insert.
      const n = await this.db.$executeRaw(Prisma.sql`
        WITH m AS (SELECT "kupid" FROM "EmpiMaster" WHERE "kupid"=${row.kupid} AND "status"='ACTIVE' FOR SHARE)
        INSERT INTO "EmpiMapping"("mappingId","kupid","orgRef","localPatientRef","status","linkedAt","assuranceAtLink","matchOutcome","resolutionState")
        SELECT ${row.mappingId},m."kupid",${row.orgRef},${row.localPatientRef},${row.status},${row.linkedAt},${row.assuranceAtLink},${row.matchOutcome},${row.resolutionState} FROM m`);
      if (n === 0) throw new EmpiInvariantError('MASTER_NOT_ACTIVE', 'master identity missing or not active');
    } catch (e) {
      if (e instanceof EmpiInvariantError) throw e;
      if (isUnique(e)) throw new EmpiInvariantError(/pkey|mappingId/.test(constraintOf(e)) ? 'MAPPING_EXISTS' : 'LOCAL_ALREADY_MAPPED', 'active or suspended mapping exists');
      throw e;
    }
  }

  async suspendMapping(mappingId: string, _at: string): Promise<void> {
    const n = await this.db.$executeRaw(Prisma.sql`UPDATE "EmpiMapping" SET "status"='SUSPENDED' WHERE "mappingId"=${mappingId} AND "status"='ACTIVE'`);
    if (n === 0) throw new EmpiInvariantError('MAPPING_NOT_FOUND', 'mapping missing or not active');
  }

  async revokeMapping(mappingId: string, at: string, reason: string, operatorRef: string): Promise<boolean> {
    const n = await this.db.$executeRaw(Prisma.sql`UPDATE "EmpiMapping" SET "status"='REVOKED',"revokedAt"=${at},"revokeReason"=${reason},"revokedBy"=${operatorRef} WHERE "mappingId"=${mappingId} AND "status" IN ('ACTIVE','SUSPENDED')`);
    return n === 1;
  }

  private doc(o: Record<string, unknown>): EmpiDocumentBinding {
    const d = o as unknown as EmpiDocumentBinding;
    const out: EmpiDocumentBinding = { documentId: d.documentId, kupid: d.kupid, namespace: d.namespace, documentType: d.documentType, valueBlindIndex: d.valueBlindIndex };
    if (d.issuingCountry) out.issuingCountry = d.issuingCountry;
    if (d.validUntil) out.validUntil = d.validUntil;
    if (d.revokedAt) out.revokedAt = d.revokedAt;
    return out;
  }
  async getDocument(namespace: string, valueBlindIndex: string) {
    const r = await this.db.$queryRaw<Record<string, unknown>[]>(Prisma.sql`SELECT * FROM "EmpiDocumentBinding" WHERE "namespace"=${namespace} AND "valueBlindIndex"=${valueBlindIndex} AND "revokedAt" IS NULL`);
    return r[0] ? this.doc(r[0]) : null;
  }
  async getDocumentById(documentId: string) {
    const r = await this.db.$queryRaw<Record<string, unknown>[]>(Prisma.sql`SELECT * FROM "EmpiDocumentBinding" WHERE "documentId"=${documentId}`);
    return r[0] ? this.doc(r[0]) : null;
  }
  async insertDocument(row: EmpiDocumentBinding): Promise<void> {
    try {
      const n = await this.db.$executeRaw(Prisma.sql`
        WITH m AS (SELECT "kupid" FROM "EmpiMaster" WHERE "kupid"=${row.kupid} AND "status"='ACTIVE' FOR SHARE)
        INSERT INTO "EmpiDocumentBinding"("documentId","kupid","namespace","documentType","valueBlindIndex","issuingCountry","validUntil","revokedAt")
        SELECT ${row.documentId},m."kupid",${row.namespace},${row.documentType},${row.valueBlindIndex},${row.issuingCountry ?? null},${row.validUntil ?? null},${row.revokedAt ?? null} FROM m`);
      if (n === 0) throw new EmpiInvariantError('MASTER_NOT_ACTIVE', 'master identity missing or not active');
    } catch (e) {
      if (e instanceof EmpiInvariantError) throw e;
      if (isUnique(e)) throw new EmpiInvariantError(/pkey|documentId/.test(constraintOf(e)) ? 'DOCUMENT_EXISTS' : 'DOCUMENT_CONFLICT', 'active binding exists for this document');
      throw e;
    }
  }
  async revokeDocument(documentId: string, at: string): Promise<boolean> {
    return (await this.db.$executeRaw(Prisma.sql`UPDATE "EmpiDocumentBinding" SET "revokedAt"=${at} WHERE "documentId"=${documentId} AND "revokedAt" IS NULL`)) === 1;
  }

  async getChallenge(challengeId: string): Promise<EmpiChallenge | null> {
    const r = await this.db.$queryRaw<EmpiChallenge[]>(Prisma.sql`SELECT * FROM "EmpiChallenge" WHERE "challengeId"=${challengeId}`);
    const c = r[0];
    if (!c) return null;
    const out: EmpiChallenge = { challengeId: c.challengeId, kupid: c.kupid, orgRef: c.orgRef, purpose: c.purpose, audience: c.audience, expiresAt: c.expiresAt };
    if (c.tokenHash) out.tokenHash = c.tokenHash;
    if (c.consumedAt) out.consumedAt = c.consumedAt;
    if (c.revokedAt) out.revokedAt = c.revokedAt;
    return out;
  }
  async insertChallenge(row: EmpiChallenge): Promise<void> {
    await this.db.$executeRaw(Prisma.sql`INSERT INTO "EmpiChallenge"("challengeId","kupid","orgRef","purpose","audience","tokenHash","expiresAt") VALUES (${row.challengeId},${row.kupid},${row.orgRef},${row.purpose},${row.audience},${row.tokenHash ?? null},${row.expiresAt})`);
  }
  /** Atomic single-use consume: one conditional UPDATE, so exactly one concurrent caller sees a row. */
  async consumeChallenge(challengeId: string, at: string): Promise<boolean> {
    return (await this.db.$executeRaw(Prisma.sql`UPDATE "EmpiChallenge" SET "consumedAt"=${at} WHERE "challengeId"=${challengeId} AND "consumedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" > ${at}`)) === 1;
  }

  /**
   * Merge: both rows are locked in a fixed (kupid) order so crossing merges cannot deadlock, statuses are
   * checked under the lock, then the source flips to MERGED and the lineage row is written, all in one transaction.
   */
  async merge(l: EmpiMergeLineage): Promise<void> {
    await retrying(() =>
      this.db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ kupid: string; status: string }[]>(Prisma.sql`SELECT "kupid","status" FROM "EmpiMaster" WHERE "kupid" IN (${l.sourceKupid},${l.survivorKupid}) ORDER BY "kupid" FOR UPDATE`);
        const src = rows.find((r) => r.kupid === l.sourceKupid);
        const dst = rows.find((r) => r.kupid === l.survivorKupid);
        if (!src || src.status !== 'ACTIVE') throw new EmpiInvariantError('MERGE_SOURCE_INACTIVE', 'source not active');
        if (!dst || dst.status !== 'ACTIVE') throw new EmpiInvariantError('MERGE_SURVIVOR_INACTIVE', 'survivor not active');
        await tx.$executeRaw(Prisma.sql`UPDATE "EmpiMaster" SET "status"='MERGED',"mergedIntoKupid"=${l.survivorKupid} WHERE "kupid"=${l.sourceKupid}`);
        await tx.$executeRaw(Prisma.sql`INSERT INTO "EmpiMergeLineage"("mergeId","sourceKupid","survivorKupid","at","operatorRef","approverRef","reason") VALUES (${l.mergeId},${l.sourceKupid},${l.survivorKupid},${l.at},${l.operatorRef},${l.approverRef},${l.reason})`);
      }), this.attempts,
    ).catch((e) => {
      if (e instanceof EmpiInvariantError) throw e;
      if (isUnique(e)) throw new EmpiInvariantError(/pkey|mergeId/.test(constraintOf(e)) ? 'MERGE_ID_CONFLICT' : 'MERGE_SOURCE_INACTIVE', 'merge id reused or source already merged');
      throw e;
    });
  }

  async unmerge(mergeId: string, at: string, operatorRef: string, reason: string): Promise<boolean> {
    return retrying(() =>
      this.db.$transaction(async (tx) => {
        const l = await tx.$queryRaw<{ sourceKupid: string; survivorKupid: string }[]>(Prisma.sql`SELECT "sourceKupid","survivorKupid" FROM "EmpiMergeLineage" WHERE "mergeId"=${mergeId} AND "undoneAt" IS NULL FOR UPDATE`);
        if (!l[0]) return false;
        const n = await tx.$executeRaw(Prisma.sql`UPDATE "EmpiMaster" SET "status"='ACTIVE',"mergedIntoKupid"=NULL WHERE "kupid"=${l[0].sourceKupid} AND "status"='MERGED' AND "mergedIntoKupid"=${l[0].survivorKupid}`);
        if (n !== 1) return false;
        await tx.$executeRaw(Prisma.sql`UPDATE "EmpiMergeLineage" SET "undoneAt"=${at},"undoneBy"=${operatorRef},"undoReason"=${reason} WHERE "mergeId"=${mergeId}`);
        return true;
      }), this.attempts,
    );
  }
  async getLineage(mergeId: string): Promise<EmpiMergeLineage | null> {
    const r = await this.db.$queryRaw<EmpiMergeLineage[]>(Prisma.sql`SELECT * FROM "EmpiMergeLineage" WHERE "mergeId"=${mergeId}`);
    return r[0] ?? null;
  }
  async appendAudit(e: EmpiAuditEntry): Promise<void> {
    await this.db.$executeRaw(Prisma.sql`INSERT INTO "EmpiAudit"("at","action","kupid","refId","operatorRef","approverRef","reason") VALUES (${e.at},${e.action},${e.kupid ?? null},${e.refId ?? null},${e.operatorRef ?? null},${e.approverRef ?? null},${e.reason ?? null})`);
  }
}
export type { Q as EmpiQuery };
