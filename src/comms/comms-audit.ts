import { auditChain } from '@kiorly/engines';
import { Prisma } from '@kiorly/prisma-client';
import type { PrismaService } from '../prisma/prisma.service';

/** Checkpoint chain id of the communication audit trail (separate from the whole-log chain `kiorly` in ops/audit-integrity). */
export const COMMS_AUDIT_CHAIN = 'comms';
const PAGE = 500;

/**
 * ADR-101 E48: a tamper-evident hash chain over the communication audit records only (AuditLog rows whose action starts with `comms.`: request accepted or
 * refused, routing, attempts, finals, opt-outs, template and sender decisions). Uses the shared @kiorly/engines auditChain (same seal and verify as the
 * Pharmacy, the Lab and the platform's whole-log chain); this file is only the storage port. An edit, a delete or a back-dated insert of a comms row inside a
 * sealed range is detected and the failing segment named. Rows carry ids and codes only (never contact points or text), so the chain holds no personal data.
 */
class CommsAuditStore implements auditChain.AuditStore {
  constructor(private readonly prisma: PrismaService) {}
  private cp(r: { seq: number; upToAt: Date; upToId: string; rowCount: number; chainHash: string; prevChainHash: string }): auditChain.Checkpoint { return { seq: r.seq, upToAt: r.upToAt, upToId: r.upToId, rowCount: r.rowCount, chainHash: r.chainHash, prevChainHash: r.prevChainHash }; }
  async checkpoints(orgId: string) { return (await this.prisma.auditChainCheckpoint.findMany({ where: { orgId }, orderBy: { seq: 'asc' } })).map((r) => this.cp(r)); }
  async latestCheckpoint(orgId: string) { const r = await this.prisma.auditChainCheckpoint.findFirst({ where: { orgId }, orderBy: { seq: 'desc' } }); return r ? this.cp(r) : null; }
  async *rows(_orgId: string, after: auditChain.Cursor | null, upTo: auditChain.Cursor | null): AsyncIterable<auditChain.ChainRow> {
    let cur = after;
    for (;;) {
      const where: Prisma.AuditLogWhereInput = { action: { startsWith: 'comms.' }, AND: [
        ...(cur ? [{ OR: [{ createdAt: { gt: cur.at } }, { createdAt: cur.at, id: { gt: cur.id } }] }] : []),
        ...(upTo ? [{ OR: [{ createdAt: { lt: upTo.at } }, { createdAt: upTo.at, id: { lte: upTo.id } }] }] : []),
      ] };
      const page = await this.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: PAGE });
      for (const r of page) yield { id: r.id, orgId: COMMS_AUDIT_CHAIN, actorId: r.actor, action: r.action, entityType: r.resource, entityId: r.resourceId ?? '', meta: r.metadata ?? null, at: r.createdAt };
      if (page.length < PAGE) return;
      const last = page[page.length - 1]!; cur = { at: last.createdAt, id: last.id };
    }
  }
  async insertCheckpoint(orgId: string, cp: auditChain.Checkpoint) {
    try { await this.prisma.auditChainCheckpoint.create({ data: { orgId, ...cp } }); return 'CREATED' as const; }
    catch (e) { if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return 'CONFLICT' as const; throw e; }
  }
}

export class CommsAuditChain {
  private readonly store: CommsAuditStore;
  constructor(private readonly prisma: PrismaService) { this.store = new CommsAuditStore(prisma); }
  /** Seals comms audit rows older than the margin. Safe to run from several instances (a unique (chain, seq) clash is a no-op). */
  async seal(actor: string, marginMs = 60_000, now?: () => Date) {
    const r = await auditChain.sealAudit(this.store, COMMS_AUDIT_CHAIN, { marginMs, now });
    if (r.sealed) await this.prisma.auditLog.create({ data: { actor, action: 'comms.audit_seal', resource: 'AuditChainCheckpoint', resourceId: `${COMMS_AUDIT_CHAIN}:${r.seq}`, metadata: { rows: r.rows, upTo: r.upTo.toISOString() } } });
    return r;
  }
  verify(now?: () => Date) { return auditChain.verifyAudit(this.store, COMMS_AUDIT_CHAIN, now); }
}
