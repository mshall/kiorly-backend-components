import { Injectable } from '@nestjs/common';
import { LOINC_REQUIRED_NOTICE, REFERENCE_CATALOGUE_KINDS, REFERENCE_FEED_DEFAULT_PAGE, REFERENCE_FEED_MAX_PAGE, normaliseSearchText, signReferenceFeedPage, type ReferenceCatalogueKind, type ReferenceFeedPage } from '@kiorly/contracts';
import type { AuthUser } from '../common/auth';
import { ApiError, badRequest, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { CATALOGUE_DEFAULTS } from './reference-defaults';
import './reference-defaults.i18n';
import { ContentI18nService } from '../content-i18n/content-i18n-public';

type Row = Record<string, any>;
const isKind = (k: string): k is ReferenceCatalogueKind => (REFERENCE_CATALOGUE_KINDS as readonly string[]).includes(k);
const MAX_PAGE = 100;
const EXPORT_MAX_ROWS = 100_000;
const EXPORT_PER_HOUR = 5;
/** Which product may pull which catalogue (control-plane product key). Tenant data never travels either way. */
export const FEED_PRODUCTS: Record<ReferenceCatalogueKind, string[]> = { DRUG_EG: ['kiorly-pharmacy'], LAB_LOINC: ['kiorly-lab'], RAD_LOINC_PLAYBOOK: ['kiorly-radiology'], DENTAL_PROCEDURE_CURATED: ['kiorly-dental'] };

export interface ItemFilters { q?: string; form?: string; group?: string; lifecycle?: string; status?: string; hasArabic?: string; hasGtin?: string; cursor?: string; limit?: string }

@Injectable()
export class ReferenceCatalogueService {
  constructor(private readonly prisma: PrismaService, private readonly content: ContentI18nService) {}

  /**
   * French and Spanish name and attribution of a catalogue (W2-MP-CONTENT): only text that may be shown (published, current, reviewed enough for its domain: the name is UI copy,
   * the attribution is legal wording and needs NATIVE_CRITICAL_APPROVED), each with its version and review status. Licence notices (LOINC, RadLex) are verbatim and never appear here.
   * The signed feed contract (`info`) is unchanged.
   */
  async translations(kind: string) {
    if (!isKind(kind)) throw badRequest('UNKNOWN_CATALOGUE', 'Unknown catalogue kind');
    const ov = await this.content.overlayFor('REFERENCE_CATALOGUE', kind, ['name', 'attribution']);
    const out: Record<string, Record<string, { text: string; version: number; review: string }>> = {};
    for (const [lang, fields] of Object.entries(ov)) for (const [field, t] of Object.entries(fields ?? {})) if (t.renderable) (out[lang] ??= {})[field] = { text: t.text, version: t.version, review: t.storedReview };
    return out;
  }

  private async cat(kind: string) {
    if (!isKind(kind)) throw badRequest('UNKNOWN_CATALOGUE', 'Unknown catalogue kind');
    return this.ensure(kind);
  }

  /** The row is configuration: recreate it from the defaults when it is missing (never changes an existing row). */
  async ensure(kind: ReferenceCatalogueKind) {
    const c = await this.prisma.referenceCatalogue.findUnique({ where: { kind } });
    if (c) return c;
    await this.prisma.referenceCatalogue.createMany({ data: [CATALOGUE_DEFAULTS[kind]], skipDuplicates: true });
    const again = await this.prisma.referenceCatalogue.findUnique({ where: { kind } });
    if (!again) throw notFound('CATALOGUE_NOT_FOUND', 'Catalogue not found');
    return again;
  }

  info(c: Row) {
    return {
      kind: c.kind as ReferenceCatalogueKind, name: c.name as string, nameAr: (c.nameAr as string | null) ?? null, licenceCode: (c.licenceCode as never) ?? null, attributionText: c.attributionText as string, exportAllowed: !!c.exportAllowed,
      snapshotSeq: c.currentSnapshotSeq as number, asOf: c.asOf ? (c.asOf as Date).toISOString().slice(0, 10) : null, sourceName: (c.sourceName as string | null) ?? null, sourceVersion: (c.sourceVersion as string | null) ?? null, itemCount: c.itemCount as number,
    };
  }

  async overview(u: AuthUser) {
    await Promise.all(REFERENCE_CATALOGUE_KINDS.map((k) => this.ensure(k)));
    const order = (k: string) => (REFERENCE_CATALOGUE_KINDS as readonly string[]).indexOf(k);
    const cats = (await this.prisma.referenceCatalogue.findMany()).sort((a, b) => order(a.kind) - order(b.kind)); // contract order: medicines, lab tests, then imaging and dental (1.70.0)
    const pending = await this.prisma.referenceImport.groupBy({ by: ['catalogueId'], where: { status: 'PENDING_APPROVAL' }, _count: { _all: true } });
    return {
      catalogues: cats.map((c) => ({ ...this.info(c), pendingApprovals: pending.find((p) => p.catalogueId === c.id)?._count._all ?? 0 })),
      capabilities: { canImport: u.roles.includes('super_admin') || u.roles.includes('kiorly_admin'), canApprove: u.roles.includes('super_admin'), you: u.sub },
      loincNotice: LOINC_REQUIRED_NOTICE,
    };
  }

  /** Keyset pagination on (sortKey, itemKey): the cursor is the last row's pair, so a deep page costs the same as the first. Search is token AND over the normalised text (pg_trgm index). */
  async items(kind: string, f: ItemFilters) {
    const c = await this.cat(kind);
    const { where, params } = this.filter(c.id, f);
    const limit = Math.min(MAX_PAGE, Math.max(1, Number(f.limit) || 50));
    if (f.cursor) {
      let cur: [string, string];
      try { cur = JSON.parse(Buffer.from(f.cursor, 'base64url').toString('utf8')); if (!Array.isArray(cur) || cur.length !== 2) throw new Error(); } catch { throw badRequest('BAD_CURSOR', 'Bad cursor'); }
      params.push(String(cur[0]), String(cur[1]));
      where.push(`("sortKey", "itemKey") > ($${params.length - 1}, $${params.length})`);
    }
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(`SELECT id, "itemKey", version, status, code, "nameEn", "nameAr", subtitle, form, "groupKey", lifecycle, "sortKey", payload, "snapshotSeq", "effectiveFrom", "sourceName", "sourceAsOf", "sourceVersion", "licenceCode" FROM "ReferenceItem" WHERE ${where.join(' AND ')} ORDER BY "sortKey", "itemKey" LIMIT ${limit + 1}`, ...params);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      catalogue: this.info(c),
      items: page.map((r) => this.itemView(r)),
      nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.sortKey, last.itemKey])).toString('base64url') : null,
    };
  }

  private filter(catalogueId: string, f: ItemFilters) {
    const where = ['"catalogueId" = $1', '"isCurrent"']; const params: unknown[] = [catalogueId];
    const eq = (col: string, v?: string) => { if (v) { params.push(v); where.push(`"${col}" = $${params.length}`); } };
    eq('form', f.form); eq('groupKey', f.group); eq('lifecycle', f.lifecycle);
    if (f.status === 'WITHDRAWN') where.push(`status = 'WITHDRAWN'`); else if (f.status !== 'ALL') where.push(`status = 'ACTIVE'`);
    if (f.hasArabic === 'true') where.push(`"nameAr" IS NOT NULL`);
    if (f.hasGtin === 'true') where.push(`payload->>'gtin' IS NOT NULL`);
    for (const tok of normaliseSearchText(f.q).split(' ').filter(Boolean).slice(0, 8)) { params.push(`%${tok.replace(/[\\%_]/g, '\\$&')}%`); where.push(`"searchText" LIKE $${params.length}`); }
    return { where, params };
  }

  itemView(r: Row) {
    return { itemKey: r.itemKey, version: r.version, status: r.status, code: r.code, nameEn: r.nameEn, nameAr: r.nameAr ?? null, subtitle: r.subtitle ?? null, form: r.form ?? null, group: r.groupKey ?? null, lifecycle: r.lifecycle ?? null, payload: r.payload, snapshotSeq: r.snapshotSeq, effectiveFrom: r.effectiveFrom, source: { name: r.sourceName, asOf: (r.sourceAsOf as Date).toISOString().slice(0, 10), licenceCode: r.licenceCode, sourceVersion: r.sourceVersion ?? null } };
  }

  async facets(kind: string) {
    const c = await this.cat(kind);
    const one = async (col: string) => (await this.prisma.$queryRawUnsafe<Array<{ v: string }>>(`SELECT DISTINCT "${col}" AS v FROM "ReferenceItem" WHERE "catalogueId" = $1 AND "isCurrent" AND "${col}" IS NOT NULL ORDER BY 1 LIMIT 200`, c.id)).map((x) => x.v);
    return { form: await one('form'), group: await one('groupKey'), lifecycle: await one('lifecycle') };
  }

  async item(kind: string, itemKey: string) {
    const c = await this.cat(kind);
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(`SELECT i.*, im."sourceName" AS "importSource", im."licenceEvidenceRef" AS "importEvidence" FROM "ReferenceItem" i LEFT JOIN "ReferenceImport" im ON im.id = i."importId" WHERE i."catalogueId" = $1 AND i."itemKey" = $2 ORDER BY i.version DESC`, c.id, itemKey);
    if (!rows.length) throw notFound('ITEM_NOT_FOUND', 'Item not found');
    return { catalogue: this.info(c), current: this.itemView(rows[0]!), history: rows.map((r) => ({ ...this.itemView(r), importId: r.importId, effectiveTo: r.effectiveTo, evidenceRef: r.importEvidence })) };
  }

  async setExportAllowed(u: AuthUser, kind: string, value: unknown, reason: unknown) {
    const c = await this.cat(kind);
    if (typeof value !== 'boolean') throw badRequest('BAD_VALUE', 'exportAllowed must be true or false');
    const why = typeof reason === 'string' ? reason.trim().slice(0, 500) : '';
    if (why.length < 5) throw badRequest('REASON_REQUIRED', 'Give the reason (for example the counsel decision it follows)');
    await this.prisma.referenceCatalogue.update({ where: { id: c.id }, data: { exportAllowed: value } });
    await this.prisma.auditLog.create({ data: { actor: u.sub, action: 'reference.export_allowed_changed', resource: 'ReferenceCatalogue', resourceId: c.id, metadata: { value, reason: why } as never } });
    return this.info({ ...c, exportAllowed: value });
  }

  /** CSV of the current filter with the licence and attribution block on top (`#` lines). Refused when the licence record does not allow redistribution; audited; five per hour per person. */
  async exportCsv(u: AuthUser, kind: string, f: ItemFilters): Promise<{ name: string; body: string }> {
    const c = await this.cat(kind);
    if (!c.exportAllowed) throw forbidden('EXPORT_NOT_ALLOWED', 'Export is switched off for this catalogue until its licence record allows it');
    if (c.currentSnapshotSeq === 0) throw notFound('CATALOGUE_EMPTY', 'Nothing has been imported yet');
    const recent = await this.prisma.auditLog.count({ where: { actor: u.sub, action: 'reference.export', createdAt: { gt: new Date(Date.now() - 3_600_000) } } });
    if (recent >= EXPORT_PER_HOUR) throw new ApiError(429, 'EXPORT_RATE_LIMITED', 'Too many exports; try again later');
    const { where, params } = this.filter(c.id, f);
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM "ReferenceItem" WHERE ${where.join(' AND ')} ORDER BY "sortKey", "itemKey" LIMIT ${EXPORT_MAX_ROWS}`, ...params);
    const q = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return /[",\r\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"` : s; };
    const info = this.info(c);
    const head = [`# ${info.name}`, `# Snapshot ${info.snapshotSeq}, as of ${info.asOf ?? 'n/a'}${info.sourceVersion ? `, version ${info.sourceVersion}` : ''}, source: ${info.sourceName ?? 'n/a'}, licence: ${info.licenceCode ?? 'n/a'}`, ...c.attributionText.split(/\r?\n/).map((l: string) => `# ${l}`)];
    const cols = c.kind === 'DRUG_EG' ? ['edaRegNo', 'tradeNameEn', 'tradeNameAr', 'genericName', 'strength', 'dosageForm', 'packDetails', 'applicant', 'manufacturer', 'productType', 'registrationStatus', 'regExpiry', 'status', 'version', 'asOf']
      : c.kind === 'RAD_LOINC_PLAYBOOK' ? ['loincNum', 'longCommonName', 'nameAr', 'rpid', 'modality', 'anatomicRegion', 'anatomicFocus', 'laterality', 'loincStatus', 'status', 'version', 'asOf']
      : c.kind === 'DENTAL_PROCEDURE_CURATED' ? ['procedureCode', 'nameEn', 'nameAr', 'category', 'toothScope', 'surfacesRequired', 'status', 'version', 'asOf']
      : ['loincNum', 'longCommonName', 'nameAr', 'component', 'system', 'class', 'exampleUcumUnits', 'loincStatus', 'externalCopyrightNotice', 'status', 'version', 'asOf'];
    const lines = [...head, cols.join(',')];
    for (const r of rows) lines.push(cols.map((k) => q(k === 'status' ? r.status : k === 'version' ? r.version : k === 'asOf' ? (r.sourceAsOf as Date).toISOString().slice(0, 10) : r.payload?.[k])).join(','));
    await this.prisma.auditLog.create({ data: { actor: u.sub, action: 'reference.export', resource: 'ReferenceCatalogue', resourceId: c.id, metadata: { rows: rows.length, snapshotSeq: info.snapshotSeq } as never } });
    return { name: `${c.kind.toLowerCase()}-snapshot-${info.snapshotSeq}.csv`, body: lines.join('\r\n') + '\r\n' };
  }

  // ───────────── feed (products pull) ─────────────

  async feedCatalogues(product: string) {
    const kinds = REFERENCE_CATALOGUE_KINDS.filter((k) => FEED_PRODUCTS[k].includes(product));
    await Promise.all(kinds.map((k) => this.ensure(k)));
    const cats = await this.prisma.referenceCatalogue.findMany({ where: { kind: { in: [...kinds] } } });
    return { items: cats.map((c) => this.info(c)) };
  }

  async feedPage(product: string, secret: string, kind: string, q: { since?: string; after?: string; limit?: string }): Promise<ReferenceFeedPage> {
    if (!isKind(kind)) throw badRequest('UNKNOWN_CATALOGUE', 'Unknown catalogue kind');
    if (!FEED_PRODUCTS[kind].includes(product)) throw forbidden('FEED_NOT_FOR_PRODUCT', 'This product does not use this catalogue');
    const since = q.since === undefined || q.since === '' ? 0 : Number(q.since);
    if (!Number.isInteger(since) || since < 0) throw badRequest('BAD_SINCE', 'since must be a whole number, 0 or more');
    const limit = q.limit === undefined || q.limit === '' ? REFERENCE_FEED_DEFAULT_PAGE : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > REFERENCE_FEED_MAX_PAGE) throw badRequest('BAD_LIMIT', `limit must be between 1 and ${REFERENCE_FEED_MAX_PAGE}`);
    if (q.after !== undefined && q.after.length > 200) throw badRequest('BAD_AFTER', 'after is too long');
    const c = await this.cat(kind);
    const params: unknown[] = [c.id, since];
    let afterSql = '';
    if (q.after) { params.push(q.after); afterSql = ` AND "itemKey" > $3`; }
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(`SELECT "itemKey", version, status, code, "nameEn", "nameAr", payload, "snapshotSeq", "effectiveFrom", "sourceName", "sourceAsOf", "sourceVersion", "licenceCode" FROM "ReferenceItem" WHERE "catalogueId" = $1 AND "isCurrent" AND "snapshotSeq" > $2${afterSql} ORDER BY "itemKey" LIMIT ${limit + 1}`, ...params);
    const page = rows.slice(0, limit);
    const body: Omit<ReferenceFeedPage, 'signature'> = {
      contract: 'kiorex.reference-feed.v1', kind, catalogue: this.info(c), since, snapshotSeq: c.currentSnapshotSeq,
      items: page.map((r) => ({ itemKey: r.itemKey, version: r.version, status: r.status, code: r.code, nameEn: r.nameEn, nameAr: r.nameAr ?? null, snapshotSeq: r.snapshotSeq, effectiveFrom: (r.effectiveFrom as Date).toISOString(), source: { name: r.sourceName, asOf: (r.sourceAsOf as Date).toISOString().slice(0, 10), licenceCode: r.licenceCode, sourceVersion: r.sourceVersion ?? null }, payload: kind === 'LAB_LOINC' ? { ...r.payload, loincVersion: r.sourceVersion ?? null } : r.payload })),
      nextAfter: rows.length > limit ? page[page.length - 1]!.itemKey : null,
      generatedAt: new Date().toISOString(),
    };
    return signReferenceFeedPage(secret, body);
  }
}
