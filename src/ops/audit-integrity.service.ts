import { Injectable } from '@nestjs/common';
import { auditChain } from '@kiorly/engines';
import { Prisma } from '@kiorly/prisma-client';
import { PrismaService } from '../prisma/prisma.service';

export const AUDIT_ORG = 'kiorly'; // the whole-log chain label; the one-shot re-chain (audit-rechain.ts) moved every legacy checkpoint to it
const PAGE = 500;

/**
 * G-P1-04 / E48: the Kiorex AuditLog becomes tamper-evident through the shared @kiorly/engines auditChain (the same seal and verify the Pharmacy and Lab
 * use), instead of a local copy. This file is only the storage port. Seal writes a checkpoint over rows older than the margin; verify recomputes every
 * sealed segment and names the failing one. An edit, a delete or a back-dated insert inside a sealed range is detected.
 */
class PrismaAuditStore implements auditChain.AuditStore {
  constructor(private readonly prisma: PrismaService) {}
  private cp(r: { seq: number; upToAt: Date; upToId: string; rowCount: number; chainHash: string; prevChainHash: string }): auditChain.Checkpoint { return { seq: r.seq, upToAt: r.upToAt, upToId: r.upToId, rowCount: r.rowCount, chainHash: r.chainHash, prevChainHash: r.prevChainHash }; }
  async checkpoints(orgId: string) { return (await this.prisma.auditChainCheckpoint.findMany({ where: { orgId }, orderBy: { seq: 'asc' } })).map((r) => this.cp(r)); }
  async latestCheckpoint(orgId: string) { const r = await this.prisma.auditChainCheckpoint.findFirst({ where: { orgId }, orderBy: { seq: 'desc' } }); return r ? this.cp(r) : null; }
  async *rows(_orgId: string, after: auditChain.Cursor | null, upTo: auditChain.Cursor | null): AsyncIterable<auditChain.ChainRow> {
    let cur = after;
    for (;;) {
      const where: Prisma.AuditLogWhereInput = { AND: [
        ...(cur ? [{ OR: [{ createdAt: { gt: cur.at } }, { createdAt: cur.at, id: { gt: cur.id } }] }] : []),
        ...(upTo ? [{ OR: [{ createdAt: { lt: upTo.at } }, { createdAt: upTo.at, id: { lte: upTo.id } }] }] : []),
      ] };
      const page = await this.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: PAGE });
      for (const r of page) yield { id: r.id, orgId: AUDIT_ORG, actorId: r.actor, action: r.action, entityType: r.resource, entityId: r.resourceId ?? '', meta: r.metadata ?? null, at: r.createdAt };
      if (page.length < PAGE) return;
      const last = page[page.length - 1]!; cur = { at: last.createdAt, id: last.id };
    }
  }
  async insertCheckpoint(orgId: string, cp: auditChain.Checkpoint) {
    try { await this.prisma.auditChainCheckpoint.create({ data: { orgId, ...cp } }); return 'CREATED' as const; }
    catch (e) { if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return 'CONFLICT' as const; throw e; }
  }
}

@Injectable()
export class AuditIntegrityService {
  private readonly store: PrismaAuditStore;
  constructor(private readonly prisma: PrismaService) { this.store = new PrismaAuditStore(prisma); }

  async seal(actor: string, marginMs = 60_000, now?: () => Date) {
    const r = await auditChain.sealAudit(this.store, AUDIT_ORG, { marginMs, now });
    if (r.sealed) await this.prisma.auditLog.create({ data: { actor, action: 'audit.seal', resource: 'AuditChainCheckpoint', resourceId: String(r.seq), metadata: { rows: r.rows, upTo: r.upTo.toISOString() } } });
    return r;
  }
  verify(now?: () => Date) { return auditChain.verifyAudit(this.store, AUDIT_ORG, now); }
}
