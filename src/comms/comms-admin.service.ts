import { Inject, Injectable, Optional } from '@nestjs/common';
import { CommsAuditChain } from './comms-audit';
import { AUDIT_CHAIN_OWNER, type AuditChainOwnerLike } from '../outbox/audit-chain/audit-chain-public';
import { COMMS_OPS_REGISTERED_PURPOSES, COMMS_PURPOSES, COMMS_VARIABLE_TYPES, templateOfKey } from '@kiorly/contracts';
import { PhiGuard } from '@kiorly/contracts/notify';
import { ApiError } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { cfg } from '../common/config';
import { looksLikeSecretValue, parseSecretRef } from '../channel-config/channel-config-public';
import { COMMS_TEMPLATES, templateOf, type CommsTemplate, type CommsVarType } from './comms-templates';

const VAR_TYPES = Object.keys(COMMS_VARIABLE_TYPES) as CommsVarType[];
/** Same refusal as the CommunicationRequested schema: a variable key that looks personal or clinical can never be declared. */
const FORBIDDEN_KEY = /([Nn]ame|[Pp]hone|[Ee]mail|[Aa]ddress|[Dd]iagnos|[Rr]esult|[Ff]inding|[Mm]edication|[Dd]rug|[Nn]otes?|[Tt]ext|[Bb]ody)/;
const KEY = /^(kiorly|clinic|pharmacy|lab|radiology|dental)(\.[a-z0-9_]+){1,4}$/;
const phi = new PhiGuard();
const bad = (code: string, message: string, details: string[] = []) => new ApiError(422, code, message, { details });
const PURPOSE_CODES = new Set<string>(COMMS_PURPOSES.map((p) => p.code));

/**
 * ADR-101 step 7: hub templates and sender profiles, maker-checker (a super admin proposes, a DIFFERENT super admin approves; every step audited).
 * An ACTIVE template version wins over the built-in registry for its key; products register their own keys and variables here.
 */
@Injectable()
export class CommsAdminService {
  constructor(private readonly prisma: PrismaService, @Optional() @Inject(AUDIT_CHAIN_OWNER) private readonly chainOwner?: AuditChainOwnerLike) {}

  private chain?: CommsAuditChain;
  /** E48 / P12-30: hash chain over the comms.* audit rows (comms-audit.ts). Uses the owner chain bound by AuditChainOwnerModule.forRoot({ producers }); unbound = fail-closed local owner (seal DRAIN_UNAVAILABLE). */
  get auditChain(): CommsAuditChain { return (this.chain ??= new CommsAuditChain(this.prisma, this.chainOwner)); }

  private audit(actor: string, action: string, id: string, metadata: Record<string, unknown> = {}) {
    return this.prisma.auditLog.create({ data: { actor, action: `comms.${action}`, resource: 'Comms', resourceId: id, metadata: metadata as never } });
  }

  /** The template in force for a key: the ACTIVE table version, else the built-in registry. */
  async resolve(key: string): Promise<CommsTemplate | undefined> {
    const row = await this.prisma.commsTemplate.findFirst({ where: { key, status: 'ACTIVE' }, orderBy: { version: 'desc' } });
    if (!row) return templateOf(key);
    return { key: row.key, version: row.version, purposes: row.purposes, variables: row.variables as Record<string, CommsVarType>, required: row.required, text: { en: row.textEn, ar: row.textAr }, subject: { en: row.subjectEn, ar: row.subjectAr } };
  }

  // ─────────────── templates ───────────────

  async proposeTemplate(actor: string, b: Record<string, any>) {
    const errs: string[] = [];
    if (typeof b.key !== 'string' || !KEY.test(b.key)) errs.push('/key');
    const purposes: string[] = Array.isArray(b.purposes) ? b.purposes : [];
    if (!purposes.length || purposes.some((p) => !PURPOSE_CODES.has(p))) errs.push('/purposes');
    const vars = b.variables && typeof b.variables === 'object' && !Array.isArray(b.variables) ? b.variables as Record<string, string> : {};
    for (const [k, t] of Object.entries(vars)) if (!/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(k) || FORBIDDEN_KEY.test(k) || !VAR_TYPES.includes(t as CommsVarType)) errs.push(`/variables/${k}`);
    const required: string[] = Array.isArray(b.required) ? b.required : [];
    for (const r of required) if (!(r in vars)) errs.push(`/required/${r}`);
    for (const f of ['textEn', 'textAr', 'subjectEn', 'subjectAr']) if (typeof b[f] !== 'string' || !b[f].trim() || b[f].length > (f.startsWith('text') ? 1000 : 120)) errs.push(`/${f}`);
    if (errs.length) throw bad('VALIDATION_FAILED', 'Template refused', errs);
    // contracts 1.33.0: one key per purpose per product. The table carries new WORDING of a catalogue key (same purpose, variables and required list),
    // or a key for an ops-registered purpose (MARKETING, CONVERSATIONAL_REPLY). A product's ad-hoc key is refused.
    const cat = templateOfKey(b.key) as { purpose: string; variables: Record<string, string>; required: readonly string[] } | undefined;
    const opsOnly = purposes.every((p) => (COMMS_OPS_REGISTERED_PURPOSES as readonly string[]).includes(p));
    if (cat) {
      const same = purposes.length === 1 && purposes[0] === cat.purpose && JSON.stringify(Object.entries(vars).sort()) === JSON.stringify(Object.entries(cat.variables).sort()) && JSON.stringify([...required].sort()) === JSON.stringify([...cat.required].sort());
      if (!same) throw bad('TEMPLATE_VARIABLE_NOT_ALLOWED', 'A catalogue key keeps its purpose, variables and required list (contracts COMMS_TEMPLATE_CATALOGUE); only the wording changes', ['/purposes', '/variables', '/required']);
    } else if (!opsOnly) throw bad('TEMPLATE_UNKNOWN', 'Not a catalogue key: products use templateKeyFor(product, purpose); only MARKETING and CONVERSATIONAL_REPLY templates are registered by ops', ['/key']);
    for (const f of ['textEn', 'textAr']) for (const m of String(b[f]).matchAll(/\{(\w+)\??/g)) if (!(m[1]! in vars)) errs.push(`/${f} {${m[1]}} is not declared`);
    if (errs.length) throw bad('TEMPLATE_VARIABLE_NOT_ALLOWED', 'Placeholders must be declared variables', errs);
    const hits = [...phi.scan('SMS', { text: `${b.textEn}\n${b.textAr}` } as never)];
    if (hits.length) throw bad('PHI_NOT_ALLOWED', 'Template text looks clinical or identifying', hits);
    const last = await this.prisma.commsTemplate.findFirst({ where: { key: b.key }, orderBy: { version: 'desc' } });
    const builtin = COMMS_TEMPLATES.find((x) => x.key === b.key);
    const version = Math.max(last?.version ?? 0, builtin?.version ?? 0) + 1;
    const row = await this.prisma.commsTemplate.create({ data: { key: b.key, version, purposes, variables: vars, required, textEn: b.textEn.trim(), textAr: b.textAr.trim(), subjectEn: b.subjectEn.trim(), subjectAr: b.subjectAr.trim(), status: 'PENDING', createdBy: actor } });
    await this.audit(actor, 'template_proposed', row.id, { key: row.key, version });
    return row;
  }

  async decideTemplate(actor: string, id: string, decision: unknown, note?: unknown) {
    const row = await this.prisma.commsTemplate.findUnique({ where: { id } });
    if (!row) throw new ApiError(404, 'TEMPLATE_UNKNOWN', 'No such template version');
    if (row.status !== 'PENDING') throw new ApiError(409, 'TEMPLATE_NOT_PENDING', `This version is ${row.status}`);
    if (decision !== 'APPROVE' && decision !== 'REJECT') throw new ApiError(400, 'VALIDATION_FAILED', 'decision is APPROVE or REJECT');
    if (row.createdBy === actor) throw new ApiError(403, 'TWO_PERSON_RULE', 'A different super admin must decide');
    const text = typeof note === 'string' ? note.trim().slice(0, 300) : null;
    if (decision === 'REJECT') {
      if (!text || text.length < 3) throw new ApiError(400, 'VALIDATION_FAILED', 'A reason is required to reject');
      const r = await this.prisma.commsTemplate.update({ where: { id }, data: { status: 'REJECTED', approvedBy: actor, decisionNote: text } });
      await this.audit(actor, 'template_rejected', id, { key: row.key, version: row.version });
      return r;
    }
    const r = await this.prisma.$transaction(async (tx) => {
      await tx.commsTemplate.updateMany({ where: { key: row.key, status: 'ACTIVE' }, data: { status: 'RETIRED' } });
      return tx.commsTemplate.update({ where: { id }, data: { status: 'ACTIVE', approvedBy: actor, decisionNote: text } });
    });
    await this.audit(actor, 'template_approved', id, { key: row.key, version: row.version });
    return r;
  }

  listTemplates(q: { key?: string; status?: string }) {
    return this.prisma.commsTemplate.findMany({ where: { ...(q.key ? { key: q.key } : {}), ...(q.status ? { status: q.status } : {}) }, orderBy: [{ key: 'asc' }, { version: 'desc' }], take: 200 });
  }

  // ─────────────── sender profiles ───────────────

  async proposeSender(actor: string, b: Record<string, any>) {
    const errs: string[] = [];
    if (typeof b.orgId !== 'string' || !b.orgId || b.orgId.length > 128) errs.push('/orgId');
    if (b.market !== undefined && !/^[A-Z]{2}$/.test(String(b.market))) errs.push('/market');
    if (b.emailFromName !== undefined && (typeof b.emailFromName !== 'string' || !b.emailFromName.trim() || b.emailFromName.length > 60 || /[<>@"\r\n]/.test(b.emailFromName))) errs.push('/emailFromName');
    if (b.replyTo !== undefined && (typeof b.replyTo !== 'string' || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(b.replyTo) || b.replyTo.length > 254)) errs.push('/replyTo');
    if (b.smsSenderId !== undefined && !/^[A-Za-z0-9 ]{3,11}$/.test(String(b.smsSenderId))) errs.push('/smsSenderId');
    if (b.whatsappMode !== undefined && b.whatsappMode !== 'SHARED') errs.push('/whatsappMode'); // OWN (one WABA per organisation) is a later option
    if (errs.length) throw bad('VALIDATION_FAILED', 'Sender profile refused', errs);
    const row = await this.prisma.commsSenderProfile.create({ data: { orgId: b.orgId, market: b.market ?? 'EG', emailFromName: b.emailFromName?.trim(), replyTo: b.replyTo, smsSenderId: b.smsSenderId, whatsappMode: 'SHARED', status: 'PENDING', createdBy: actor } });
    await this.audit(actor, 'sender_proposed', row.id, { orgId: row.orgId, market: row.market });
    return row;
  }

  async decideSender(actor: string, id: string, decision: unknown, note?: unknown) {
    const row = await this.prisma.commsSenderProfile.findUnique({ where: { id } });
    if (!row) throw new ApiError(404, 'SENDER_PROFILE_UNKNOWN', 'No such sender profile');
    if (row.status !== 'PENDING') throw new ApiError(409, 'SENDER_PROFILE_NOT_PENDING', `This profile is ${row.status}`);
    if (decision !== 'APPROVE' && decision !== 'REJECT') throw new ApiError(400, 'VALIDATION_FAILED', 'decision is APPROVE or REJECT');
    if (row.createdBy === actor) throw new ApiError(403, 'TWO_PERSON_RULE', 'A different super admin must decide');
    const text = typeof note === 'string' ? note.trim().slice(0, 300) : null;
    if (decision === 'REJECT') { const r = await this.prisma.commsSenderProfile.update({ where: { id }, data: { status: 'REJECTED', approvedBy: actor, decisionNote: text } }); await this.audit(actor, 'sender_rejected', id); return r; }
    const r = await this.prisma.$transaction(async (tx) => {
      await tx.commsSenderProfile.updateMany({ where: { orgId: row.orgId, market: row.market, status: 'ACTIVE' }, data: { status: 'RETIRED' } });
      return tx.commsSenderProfile.update({ where: { id }, data: { status: 'ACTIVE', approvedBy: actor, decisionNote: text } });
    });
    await this.audit(actor, 'sender_approved', id, { orgId: row.orgId });
    return r;
  }

  activeSender(orgId: string, market: string) { return this.prisma.commsSenderProfile.findFirst({ where: { orgId, market, status: 'ACTIVE' } }); }
  listSenders(q: { orgId?: string; status?: string }) { return this.prisma.commsSenderProfile.findMany({ where: { ...(q.orgId ? { orgId: q.orgId } : {}), ...(q.status ? { status: q.status } : {}) }, orderBy: { createdAt: 'desc' }, take: 200 }); }

  // ─────────────── product configuration (callbacks, lookup, allow-lists) ───────────────

  static readonly PRODUCTS = ['kiorly-clinic', 'kiorly-pharmacy', 'kiorly-lab', 'kiorly-radiology', 'kiorly-dental'] as const;
  private urlOk(u: unknown) {
    if (typeof u !== 'string' || u.length > 300) return false;
    try { const x = new URL(u); return x.protocol === 'https:' || (!cfg().isProd && x.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(x.hostname)); } catch { return false; }
  }
  private refOk(r: unknown) { return typeof r === 'string' && !!parseSecretRef(r) && !looksLikeSecretValue(r); }
  /** Sets where the hub calls a product back and which organisations it may send for. Secrets by reference only (a value is refused, names only in the error). Audited without values. */
  async setProductConfig(actor: string, product: string, b: Record<string, any>) {
    if (!(CommsAdminService.PRODUCTS as readonly string[]).includes(product)) throw new ApiError(404, 'UNKNOWN_PRODUCT', 'Not a product that sends through the hub');
    const errs: string[] = [];
    const data: Record<string, unknown> = {};
    if (b.callbackUrl !== undefined) { if (b.callbackUrl === null || this.urlOk(b.callbackUrl)) data.callbackUrl = b.callbackUrl; else errs.push('/callbackUrl'); }
    if (b.lookupBaseUrl !== undefined) { if (b.lookupBaseUrl === null || this.urlOk(b.lookupBaseUrl)) data.lookupBaseUrl = b.lookupBaseUrl; else errs.push('/lookupBaseUrl'); }
    for (const f of ['callbackSecretRef', 'hubKeySecretRef'] as const) if (b[f] !== undefined) { if (b[f] === null || this.refOk(b[f])) data[f] = b[f]; else errs.push(`/${f}`); }
    if (b.replyRouting !== undefined) { if (typeof b.replyRouting === 'boolean') data.replyRouting = b.replyRouting; else errs.push('/replyRouting'); } // the product serves {callbackUrl}/replies
    if (b.hubKeyId !== undefined) { if (b.hubKeyId === null || (typeof b.hubKeyId === 'string' && /^[A-Za-z0-9_.-]{3,80}$/.test(b.hubKeyId))) data.hubKeyId = b.hubKeyId; else errs.push('/hubKeyId'); }
    if (b.orgIds !== undefined) { if (Array.isArray(b.orgIds) && b.orgIds.length <= 5000 && b.orgIds.every((x: unknown) => typeof x === 'string' && x.length > 0 && x.length <= 128)) data.orgIds = [...new Set(b.orgIds as string[])]; else errs.push('/orgIds'); }
    if (b.allowedIps !== undefined) { if (Array.isArray(b.allowedIps) && b.allowedIps.length <= 50 && b.allowedIps.every((x: unknown) => typeof x === 'string' && /^[0-9a-fA-F:.]{3,45}$/.test(x))) data.allowedIps = b.allowedIps; else errs.push('/allowedIps'); }
    if (errs.length) throw bad('VALIDATION_FAILED', 'Product configuration refused (secrets by reference only: aws-sm:/..., huawei-csms:/..., env:NAME)', errs);
    const row = await this.prisma.commsProductConfig.upsert({ where: { product }, create: { product, ...data }, update: data });
    await this.audit(actor, 'product_config', product, { fields: Object.keys(data), orgCount: row.orgIds.length });
    return this.presentConfig(row);
  }
  presentConfig(r: { product: string; callbackUrl: string | null; replyRouting?: boolean; lookupBaseUrl: string | null; hubKeyId: string | null; callbackSecretRef: string | null; hubKeySecretRef: string | null; callbackSecretEnc: string | null; hubKeySecretEnc: string | null; orgIds: string[]; allowedIps: string[]; updatedAt: Date }) {
    return { product: r.product, callbackUrl: r.callbackUrl, replyRouting: !!r.replyRouting, lookupBaseUrl: r.lookupBaseUrl, hubKeyId: r.hubKeyId, callbackSecretRef: r.callbackSecretRef, hubKeySecretRef: r.hubKeySecretRef, callbackSecretSet: !!(r.callbackSecretRef || r.callbackSecretEnc), hubKeySecretSet: !!(r.hubKeySecretRef || r.hubKeySecretEnc), orgIds: r.orgIds, allowedIps: r.allowedIps, updatedAt: r.updatedAt.toISOString() };
  }
  async productConfigs() { return (await this.prisma.commsProductConfig.findMany({ orderBy: { product: 'asc' } })).map((r) => this.presentConfig(r)); }

  // ─────────────── ops view ───────────────

  /** Communications for the ops page: ids, codes, states and attempt channels only; never contact points, variables or text. */
  async communications(q: { product?: string; orgId?: string; state?: string; take?: number }) {
    const rows = await this.prisma.communication.findMany({ where: { ...(q.product ? { product: q.product } : {}), ...(q.orgId ? { orgId: q.orgId } : {}), ...(q.state ? { state: q.state } : {}) }, include: { attempts: { orderBy: { attemptNo: 'asc' } } }, orderBy: { createdAt: 'desc' }, take: Math.min(q.take ?? 100, 500) });
    return rows.map((c) => ({ id: c.id, product: c.product, orgId: c.orgId, purpose: c.purpose, templateKey: c.templateKey, state: c.state, failureCode: c.failureCode, dryRun: c.dryRun, plannedChannels: c.plannedChannels, attempts: c.attempts.map((a) => ({ channel: a.channel, status: a.status, provider: a.provider, failureCode: a.failureCode, at: a.at.toISOString() })), createdAt: c.createdAt.toISOString() }));
  }

  /** Shadow mode parity (dryRun): what the hub would have done per product and purpose, to compare with the product's legacy sender before cut-over. */
  async shadowParity(q: { product: string; from: Date; to: Date }) {
    const rows = await this.prisma.communication.groupBy({ by: ['purpose', 'state', 'failureCode'], where: { product: q.product, dryRun: true, createdAt: { gte: q.from, lt: q.to } }, _count: { _all: true } });
    const out = new Map<string, { purpose: string; total: number; wouldSend: number; suppressed: Record<string, number> }>();
    for (const r of rows) {
      const o = out.get(r.purpose) ?? { purpose: r.purpose, total: 0, wouldSend: 0, suppressed: {} };
      o.total += r._count._all;
      if (r.state === 'SUPPRESSED') o.suppressed[r.failureCode ?? 'DEDUPED'] = (o.suppressed[r.failureCode ?? 'DEDUPED'] ?? 0) + r._count._all; else o.wouldSend += r._count._all;
      out.set(r.purpose, o);
    }
    return { product: q.product, from: q.from.toISOString(), to: q.to.toISOString(), purposes: [...out.values()] };
  }
}
