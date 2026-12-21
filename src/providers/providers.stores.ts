import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { providers } from '@kiorly/engines';
const { sanitizeAudit } = providers;
type AuditEvent = providers.AuditEvent; type AuditSink = providers.AuditSink; type IdempotencyStore = providers.IdempotencyStore; type ReplayStore = providers.ReplayStore; type OtpRecord = providers.OtpRecord; type OtpStore = providers.OtpStore;

const isUnique = (e: unknown) => (e as { code?: string })?.code === 'P2002';

@Injectable()
export class PrismaAuditSink implements AuditSink {
  constructor(private readonly prisma: PrismaService) {}
  async record(e: AuditEvent) { const s = sanitizeAudit(e); await this.prisma.providerAudit.create({ data: { direction: s.direction, family: s.family, adapterId: s.adapterId, mode: s.mode, provenance: s.provenance, operation: s.operation, tenantId: s.tenantId, outcome: s.outcome, errorCode: s.errorCode, httpStatus: s.httpStatus, attempts: s.attempts ?? 1, durationMs: s.durationMs ?? 0, idempotencyKey: s.idempotencyKey, correlationId: s.correlationId, vendorRef: s.vendorRef } }); }
}

@Injectable()
export class PrismaIdempotency implements IdempotencyStore {
  constructor(private readonly prisma: PrismaService) {}
  async begin(k: Parameters<IdempotencyStore['begin']>[0]) {
    try { await this.prisma.providerIdempotency.create({ data: { ...k, state: 'IN_FLIGHT' } }); return { isNew: true as const }; }
    catch (e) {
      if (!isUnique(e)) throw e;
      const where = { tenantId_family_adapterId_keyHash: k };
      const cur = await this.prisma.providerIdempotency.findUnique({ where });
      if (cur && cur.state === 'FAILED') { const r = await this.prisma.providerIdempotency.updateMany({ where: { ...k, state: 'FAILED' }, data: { state: 'IN_FLIGHT' } }); if (r.count === 1) return { isNew: true as const }; }
      const now = await this.prisma.providerIdempotency.findUnique({ where });
      return { isNew: false as const, record: { state: (now?.state ?? 'IN_FLIGHT') as 'IN_FLIGHT' | 'DONE' | 'FAILED', vendorRef: now?.vendorRef ?? undefined } };
    }
  }
  async finish(k: Parameters<IdempotencyStore['finish']>[0], state: 'DONE' | 'FAILED', vendorRef?: string) { await this.prisma.providerIdempotency.updateMany({ where: k, data: { state, vendorRef } }); }
}

@Injectable()
export class PrismaReplay implements ReplayStore {
  constructor(private readonly prisma: PrismaService) {}
  async firstSeen(k: Parameters<ReplayStore['firstSeen']>[0]) {
    try { await this.prisma.providerWebhookReceipt.create({ data: { family: k.family, adapterId: k.adapterId, eventHash: k.eventHash, tenantId: k.tenantId } }); return true; }
    catch (e) { if (isUnique(e)) return false; throw e; }
  }
}

@Injectable()
export class PrismaOtpStore implements OtpStore {
  constructor(private readonly prisma: PrismaService) {}
  async create(tenantId: string, refHash: string, r: OtpRecord) { await this.prisma.providerOtp.create({ data: { tenantId, refHash, phoneHash: r.phoneHash, codeHash: r.codeHash, attempts: r.attempts, state: r.state, expiresAt: new Date(r.expiresAt) } }); }
  async get(tenantId: string, refHash: string) { const r = await this.prisma.providerOtp.findUnique({ where: { tenantId_refHash: { tenantId, refHash } } }); return r ? { phoneHash: r.phoneHash, codeHash: r.codeHash, attempts: r.attempts, state: r.state as OtpRecord['state'], expiresAt: r.expiresAt.getTime() } : null; }
  async update(tenantId: string, refHash: string, p: Partial<OtpRecord>) { await this.prisma.providerOtp.update({ where: { tenantId_refHash: { tenantId, refHash } }, data: { ...(p.attempts !== undefined ? { attempts: p.attempts } : {}), ...(p.state ? { state: p.state } : {}) } }); }
}
