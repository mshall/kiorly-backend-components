import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { badRequest, conflict, notFound } from '../common/errors';
import { APPROVAL_JUSTIFICATIONS, APPROVAL_KINDS, APPROVAL_SCOPES, effectiveStatus } from './approval-gate';
import { canonicalFlagKey } from './flag-catalogue';

export interface CreateApprovalInput {
  kind: string; subjectKey: string; scope: string; scopeId?: string; market?: string;
  approvedOn: string; justificationCategory: string; justificationNote?: string; expiresAt?: string; externalRef?: string;
}
type Row = NonNullable<Awaited<ReturnType<PrismaService['approvalRecord']['findFirst']>>>;
const TICKET_RE = /^[A-Za-z0-9._:-]+$/;

@Injectable()
export class ApprovalsService {
  constructor(private readonly prisma: PrismaService) {}

  view(r: Row, now = new Date()) {
    return {
      id: r.id, ticketNo: r.ticketNo, kind: r.kind, subjectKey: r.subjectKey, scope: r.scope, scopeId: r.scopeId, market: r.market,
      requestedBy: r.requestedBy, approverSub: r.approverSub, approverName: r.approverName, approvedOn: r.approvedOn.toISOString(),
      justificationCategory: r.justificationCategory, justificationNote: r.justificationNote, status: effectiveStatus(r, now),
      expiresAt: r.expiresAt?.toISOString() ?? null, externalRef: r.externalRef, revokedAt: r.revokedAt?.toISOString() ?? null, revokedBy: r.revokedBy,
      revokeReason: r.revokeReason, createdBy: r.createdBy, createdAt: r.createdAt.toISOString(),
    };
  }

  /** The approver is always the signed-in principal (never typed). Creating a ticket never records a gate or changes a flag. */
  async create(actor: { sub: string; name?: string; email?: string }, b: CreateApprovalInput, now = new Date()) {
    if (!(APPROVAL_KINDS as readonly string[]).includes(b.kind)) throw badRequest('APPROVAL_KIND_INVALID', 'Unknown approval kind');
    if (!(APPROVAL_SCOPES as readonly string[]).includes(b.scope)) throw badRequest('APPROVAL_SCOPE_INVALID', 'Unknown scope');
    if (!(APPROVAL_JUSTIFICATIONS as readonly string[]).includes(b.justificationCategory)) throw badRequest('APPROVAL_JUSTIFICATION_INVALID', 'Unknown justification category');
    const key = canonicalFlagKey((b.subjectKey ?? '').trim());
    const def = await this.prisma.flagDefinition.findUnique({ where: { key } });
    if (!def) throw notFound('FLAG_NOT_FOUND', `Unknown flag ${b.subjectKey}`);
    if (b.kind === 'LAUNCH_GATE' && !def.launchLocked) throw badRequest('NOT_LAUNCH_LOCKED', `${key} is not launch-locked`);
    if (!def.scopes.includes(b.scope)) throw badRequest('APPROVAL_SCOPE_INVALID', `${key} does not support scope ${b.scope}`, { allowed: def.scopes });
    const scopeId = b.scope === 'GLOBAL' ? '' : (b.scope === 'MARKET' ? (b.market ?? b.scopeId ?? '').toUpperCase() : (b.scopeId ?? '')).trim();
    if (b.scope !== 'GLOBAL' && !scopeId) throw badRequest('APPROVAL_SCOPE_ID_REQUIRED', 'A market, organisation or cohort is required for this scope');
    if (b.scope === 'MARKET' && !/^[A-Z]{2}$/.test(scopeId)) throw badRequest('APPROVAL_MARKET_INVALID', 'Market must be a two-letter code');
    const approvedOn = new Date(b.approvedOn);
    if (Number.isNaN(approvedOn.getTime())) throw badRequest('APPROVAL_DATE_INVALID', 'approvedOn is not a date');
    if (approvedOn.getTime() > now.getTime() + 24 * 3600_000) throw badRequest('APPROVAL_DATE_FUTURE', 'approvedOn cannot be in the future');
    const expiresAt = b.expiresAt ? new Date(b.expiresAt) : null;
    if (expiresAt && (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime())) throw badRequest('APPROVAL_EXPIRY_INVALID', 'expiresAt must be a future date');
    const note = (b.justificationNote ?? '').trim();
    if (note.length > 500) throw badRequest('APPROVAL_NOTE_TOO_LONG', 'Note is limited to 500 characters');
    if (b.justificationCategory === 'OTHER' && !note) throw badRequest('APPROVAL_NOTE_REQUIRED', 'A note is required when the category is OTHER');
    let externalRef: string | null = (b.externalRef ?? '').trim() || null;
    if (externalRef) {
      if (externalRef.length > 500 || /[\u0000-\u001f]/.test(externalRef)) throw badRequest('APPROVAL_REF_INVALID', 'externalRef is not valid');
      try { new URL(externalRef); } catch { throw badRequest('APPROVAL_REF_INVALID', 'externalRef must be a URL (any scheme) or empty'); }
    }
    const approverName = (actor.name ?? actor.email ?? actor.sub).slice(0, 200);
    const year = now.getUTCFullYear();
    for (let attempt = 0; attempt < 5; attempt++) {
      const last = await this.prisma.approvalRecord.findFirst({ where: { ticketNo: { startsWith: `APR-${year}-` } }, orderBy: { ticketNo: 'desc' } });
      const n = last ? Number(last.ticketNo.split('-')[2]) + 1 + attempt : 1 + attempt;
      const ticketNo = `APR-${year}-${String(n).padStart(4, '0')}`;
      try {
        const row = await this.prisma.approvalRecord.create({ data: {
          ticketNo, kind: b.kind, subjectKey: key, scope: b.scope, scopeId, market: b.scope === 'MARKET' ? scopeId : null, requestedBy: actor.sub,
          approverSub: actor.sub, approverName, approvedOn, justificationCategory: b.justificationCategory, justificationNote: note, expiresAt, externalRef, createdBy: actor.sub,
        } });
        await this.prisma.approvalAudit.create({ data: { ticketId: row.id, ticketNo, event: 'CREATED', actor: actor.sub, detail: `${b.kind} ${key} ${b.scope}${scopeId ? `:${scopeId}` : ''} ${b.justificationCategory}` } });
        return this.view(row, now);
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') continue; // ticket number taken by a concurrent create
        throw e;
      }
    }
    throw conflict('APPROVAL_NUMBER_CONFLICT', 'Could not allocate a ticket number, retry');
  }

  /** The only mutation after create. Reason required. A revoked ticket cannot satisfy a new gate; evidence already recorded keeps its own audit trail. */
  async revoke(actor: string, id: string, reason: string, now = new Date()) {
    const r = (reason ?? '').trim();
    if (!r || r.length > 500) throw badRequest('APPROVAL_REVOKE_REASON', 'A reason (max 500 characters) is required');
    const t = await this.prisma.approvalRecord.findUnique({ where: { id } });
    if (!t) throw notFound('APPROVAL_TICKET_NOT_FOUND', 'No such approval ticket');
    if (t.status === 'REVOKED') throw conflict('APPROVAL_ALREADY_REVOKED', `Approval ticket ${t.ticketNo} is already revoked`);
    const row = await this.prisma.approvalRecord.update({ where: { id }, data: { status: 'REVOKED', revokedAt: now, revokedBy: actor, revokeReason: r } });
    await this.prisma.approvalAudit.create({ data: { ticketId: id, ticketNo: t.ticketNo, event: 'REVOKED', actor, detail: r } });
    return this.view(row, now);
  }

  async list(f: { flag?: string; status?: string; approver?: string; kind?: string; from?: string; to?: string; scope?: string; limit?: number }, allow: (flagKey: string) => boolean, now = new Date()) {
    const rows = await this.prisma.approvalRecord.findMany({
      where: {
        ...(f.flag ? { subjectKey: canonicalFlagKey(f.flag) } : {}), ...(f.kind ? { kind: f.kind } : {}), ...(f.scope ? { scope: f.scope } : {}),
        ...(f.approver ? { OR: [{ approverSub: f.approver }, { approverName: { contains: f.approver, mode: 'insensitive' as const } }] } : {}),
        ...(f.from || f.to ? { approvedOn: { ...(f.from ? { gte: new Date(f.from) } : {}), ...(f.to ? { lte: new Date(f.to) } : {}) } } : {}),
      },
      orderBy: { createdAt: 'desc' }, take: Math.min(Math.max(f.limit ?? 200, 1), 1000),
    });
    return rows.filter((r) => allow(r.subjectKey)).map((r) => this.view(r, now)).filter((v) => !f.status || v.status === f.status);
  }

  async audit(ticketId: string) {
    return (await this.prisma.approvalAudit.findMany({ where: { ticketId }, orderBy: { createdAt: 'asc' } })).map((a) => ({ id: a.id, event: a.event, actor: a.actor, detail: a.detail, createdAt: a.createdAt.toISOString() }));
  }

  toCsv(rows: Record<string, unknown>[]): string {
    const cols = ['ticketNo', 'kind', 'subjectKey', 'scope', 'scopeId', 'status', 'approverName', 'approverSub', 'approvedOn', 'justificationCategory', 'justificationNote', 'expiresAt', 'externalRef', 'requestedByName', 'requestedBy', 'createdAt', 'revokedAt', 'revokedByName', 'revokedBy', 'revokeReason'];
    const esc = (v: unknown) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; };
    return [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
  }
}
export { TICKET_RE as APPROVAL_TICKET_RE };
