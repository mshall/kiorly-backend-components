import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { localeSupportFromFlags, type LocaleSupport, type ReviewStatus } from '@kiorly/contracts/i18n';
import { smsSegments } from '@kiorly/contracts/notify';
import type { AuthUser } from '../common/auth';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../common/errors';
import { FlagsService } from '../control-plane/flags-service-public';
import { COMMS_OWNER_PORT, isCommsTemplateKey, type CommsOwnerPort } from '../common/ports/comms-owner-port';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import {
  canTransition, checkTranslation, CMS_ENTITIES, commsKeyCandidates, directionOf, effectiveMessagingStatus, emailHtml, initialReviewFor, isCriticalDomain, isTranslationLanguage,
  OPEN_LIFECYCLES, renderability, sourceRevisionOf, toContractStatus, TRANSLATION_ENTITIES, TRANSLATION_LANGUAGES, truncateForPush,
  type NotRenderableReason, type SourceItem, type TranslationEntity, type TranslationLanguage, type TranslationReview, type VendorStatus,
} from './content-i18n.core';
import { staticSource, staticSources } from './content-i18n.sources';

type Row = Awaited<ReturnType<PrismaService['contentTranslation']['findFirstOrThrow']>>;

/** Switches. Everything defaults OFF: nothing here changes what a user sees until a person turns a language ON (flags) and messaging ON (env), and a MACHINE_DRAFT is never shown anyway. */
export const cmsTranslationsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.KX_I18N_CMS_TRANSLATIONS === 'true';
export const messagingFrEsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.I18N_MESSAGING_FR_ES === 'true';

/** One resolved translation as the runtime sees it. */
export interface ResolvedTranslation {
  language: TranslationLanguage; text: string; version: number; storedReview: TranslationReview; domain: string; vendorStatus: VendorStatus | null;
  origin: 'DB' | 'SEED'; id: string | null; sourceRevision: string; stale: boolean;
  /** May be shown (published, current, reviewed enough for its domain). */
  renderable: boolean; reason?: NotRenderableReason;
  /** The status handed to the notify layer: the stored status when renderable, MACHINE_DRAFT (never sent) otherwise. */
  effectiveReview: ReviewStatus;
}
/** All the fr and es text of one source record, by field. Absent language = no translation exists. */
export type TranslationOverlay = Partial<Record<TranslationLanguage, Record<string, ResolvedTranslation>>>;

const SAMPLE: Record<string, string> = { doctor: 'Dr. Salma Hassan', time: 'Mon 23 Nov, 6:45 PM', date: '23 Nov 2026', org: 'Nile Clinic', code: '482913', link: 'https://kiorly.example/o/abc', money: '699.00 EGP', amount: '120.00 EGP', until: '8:00 PM', alternatives: 'Dr. Omar Nabil', assignee: 'Mona', minutes: '25', patient: 'Hana', status: 'on the way', count: '3', pharmacy: 'Nile Pharmacy', clinician: 'Dr. Salma Hassan', reference: 'PO-1042', at: '23 Nov 2026 6:45 PM', kindLabel: 'Clinic' };

@Injectable()
export class ContentI18nService {
  private readonly log = new Logger('content-i18n');
  private cache = new Map<string, { at: number; rows: Row[] }>();
  constructor(private readonly prisma: PrismaService, private readonly flags: FlagsService, private readonly zoneReads: ZoneReads, @Optional() @Inject(COMMS_OWNER_PORT) private readonly comms?: CommsOwnerPort | null) {}

  private ttl(): number { const v = Number(process.env.CONTENT_I18N_CACHE_MS); return Number.isFinite(v) && v >= 0 ? v : 10_000; }
  invalidate(): void { this.cache.clear(); }

  /** Every row of an entity (all keys, fields, languages, versions). Small by construction (a few hundred), cached for a few seconds. */
  private async rowsOf(entity: string): Promise<Row[]> {
    const hit = this.cache.get(entity);
    if (hit && Date.now() - hit.at < this.ttl()) return hit.rows;
    const rows = await this.prisma.contentTranslation.findMany({ where: { entity }, orderBy: [{ entityKey: 'asc' }, { field: 'asc' }, { language: 'asc' }, { version: 'asc' }] });
    this.cache.set(entity, { at: Date.now(), rows });
    return rows;
  }

  // ── switches ───────────────────────────────────────────────────────────────

  /**
   * The LocaleSupport rollout map for a scope: a language is selectable when its flag is ON, and usable for MESSAGING only when the explicit messaging switch is also ON.
   * Fails closed to ar and en on any evaluation error.
   */
  async messagingSupport(ctx: { market?: string; orgId?: string } = {}): Promise<LocaleSupport> {
    const on: Record<string, boolean> = {};
    for (const key of ['platform.i18n_fr', 'platform.i18n_es']) on[key] = await this.flags.isEnabled(key, { ...(ctx.market ? { market: ctx.market } : {}), ...(ctx.orgId ? { orgId: ctx.orgId } : {}) }).catch(() => false);
    return localeSupportFromFlags((k) => on[k] === true, { messaging: messagingFrEsEnabled() });
  }

  // ── sources ────────────────────────────────────────────────────────────────

  /**
   * The CURRENT source texts of a field: in-code sources, or the database for the dynamic ones (an ops-edited hub template, a CMS document, an SEO setting).
   * `undefined` = the record or field does not exist (a translation of it cannot be saved or shown).
   */
  async sourceOf(entity: string, entityKey: string, field: string): Promise<SourceItem | undefined> {
    if (entity === 'COMMS_TEMPLATE') {
      const generic = staticSource(entity, commsKeyCandidates(entityKey).at(-1)!, field) ?? staticSource(entity, entityKey, field);
      // W1 comms owner-port slice: the ACTIVE hub template (an ops-edited comms-owned row) is read through the comms owner port (LOCAL or REMOTE),
      // never through a local Prisma delegate on the comms-owned table. No port wired or no ACTIVE row -> the in-code generic source only.
      // Generic in-code sources are keyed `*.<name>`; an odd editor key is not sent to the port (it would answer 400) and falls through to 404.
      const active = this.comms && isCommsTemplateKey(entityKey) ? (await this.comms.activeTemplate({ key: entityKey })).template : null;
      if (active && generic) {
        const en = field === 'subject' ? active.subjectEn ?? generic.en : active.textEn;
        const ar = field === 'subject' ? active.subjectAr ?? generic.ar : active.textAr;
        return { ...generic, entityKey, en, ar };
      }
      return generic ? { ...generic, entityKey } : undefined;
    }
    if (entity === 'SEO_SETTING') return this.seoSource(entityKey, field);
    if (entity === 'CMS_DOCUMENT') return this.cmsSource(entityKey, field);
    return staticSource(entity, entityKey, field);
  }

  /** `<surface>:routes:<route>` or `<surface>:entities:<type:slug>`; field `title` or `description`; source = the ACTIVE META section's English text. */
  private async seoSource(entityKey: string, field: string): Promise<SourceItem | undefined> {
    const m = /^([a-z-]+):(routes|entities):(.+)$/.exec(entityKey);
    if (!m || (field !== 'title' && field !== 'description')) return undefined;
    const v = await this.zoneReads.of('SeoSettingVersion').findFirst({ where: { surface: m[1]!, section: 'META', status: 'ACTIVE' }, orderBy: { version: 'desc' } });
    const entry = ((v?.payload as { routes?: Record<string, unknown>; entities?: Record<string, unknown> } | null)?.[m[2] as 'routes' | 'entities'] ?? {})[m[3]!] as { en?: Record<string, string>; ar?: Record<string, string> } | undefined;
    const en = entry?.en?.[field]; if (!en) return undefined;
    return { entity: 'SEO_SETTING', entityKey, field, en, ar: entry?.ar?.[field] ?? null, domain: 'seo', kind: 'plain', maxLength: field === 'title' ? 120 : 320 };
  }

  /** `<type>:<slug>:<market>`; field = a text key of `locales.en` of the PUBLISHED (else current) version. LEGAL documents are the `legal` domain (critical). */
  private async cmsSource(entityKey: string, field: string): Promise<SourceItem | undefined> {
    const [type, slug, market] = entityKey.split(':');
    if (!type || !slug || !market || !CMS_TRANSLATABLE.has(field)) return undefined;
    const doc = await this.prisma.cmsContentDocument.findUnique({ where: { type_slug_market: { type, slug, market } } });
    if (!doc) return undefined;
    const ver = await this.prisma.cmsContentVersion.findUnique({ where: { documentId_version: { documentId: doc.id, version: doc.publishedVersion ?? doc.currentVersion } } });
    const loc = (ver?.payload as { locales?: Record<string, Record<string, unknown>> } | null)?.locales;
    const en = loc?.en?.[field]; if (typeof en !== 'string' || !en.trim()) return undefined;
    const ar = loc?.ar?.[field];
    return { entity: 'CMS_DOCUMENT', entityKey, field, en, ar: typeof ar === 'string' ? ar : null, domain: type === 'LEGAL' ? 'legal' : 'marketing', kind: /Html$/.test(field) ? 'html' : 'plain', maxLength: /Html$/.test(field) ? 20_000 : 600 };
  }

  // ── authoring (draft, review, approve, publish, rollback, withdraw) ─────────

  private assertWriter(u: AuthUser, entity: string): void {
    if (CMS_ENTITIES.includes(entity as TranslationEntity) && !cmsTranslationsEnabled()) throw forbidden('FEATURE_DISABLED', 'CMS and SEO translations are switched off', { key: 'KX_I18N_CMS_TRANSLATIONS' });
    if (!u.roles.some((r) => WRITE_ROLES.includes(r))) throw forbidden('FORBIDDEN', 'Not allowed to edit translations');
  }
  private async audit(actor: string, action: string, row: Pick<Row, 'id' | 'entity' | 'entityKey' | 'field' | 'language' | 'version'>, extra: Record<string, unknown> = {}) {
    await this.prisma.auditLog.create({ data: { actor, action: `content_i18n.${action}`, resource: 'ContentTranslation', resourceId: row.id, metadata: { entity: row.entity, entityKey: row.entityKey, field: row.field, language: row.language, version: row.version, ...extra } as never } });
    this.invalidate();
  }

  /** Save a new version as DRAFT. Source texts are read here (never from the caller), so the revision and the domain cannot be forged. */
  async saveDraft(u: AuthUser, b: { entity?: unknown; entityKey?: unknown; field?: unknown; language?: unknown; text?: unknown; note?: unknown; vendorStatus?: unknown }) {
    const entity = String(b.entity ?? ''), entityKey = String(b.entityKey ?? ''), field = String(b.field ?? ''), language = b.language;
    if (!(TRANSLATION_ENTITIES as readonly string[]).includes(entity)) throw badRequest('ENTITY_UNKNOWN', 'unknown entity');
    if (!isTranslationLanguage(language)) throw badRequest('LANGUAGE_NOT_TRANSLATABLE', 'only fr and es are stored here; ar and en stay on the source record');
    this.assertWriter(u, entity);
    if (typeof b.text !== 'string') throw badRequest('TEXT_REQUIRED', 'text is required');
    const src = await this.sourceOf(entity, entityKey, field);
    if (!src) throw notFound('SOURCE_NOT_FOUND', 'no such translatable field');
    if (src.verbatim) throw unprocessable('VERBATIM_NOT_TRANSLATABLE', 'this text is a licence notice shown verbatim');
    const issues = checkTranslation(src.en, b.text, { kind: src.kind ?? 'plain', maxLength: src.maxLength });
    if (issues.length) throw unprocessable('TRANSLATION_INVALID', 'The translation failed validation', { issues });
    const vendor = b.vendorStatus === undefined ? undefined : String(b.vendorStatus);
    if (vendor !== undefined && vendor !== 'VENDOR_APPROVAL_PENDING') throw forbidden('VENDOR_STATUS_NOT_SETTABLE', 'vendor approval is recorded by the vendor process, never by an editor');
    const row = await this.prisma.$transaction(async (tx) => {
      const last = await tx.contentTranslation.findFirst({ where: { entity, entityKey, field, language }, orderBy: { version: 'desc' } });
      await tx.contentTranslation.updateMany({ where: { entity, entityKey, field, language, lifecycle: { in: ['DRAFT', 'IN_REVIEW', 'APPROVED'] } }, data: { lifecycle: 'WITHDRAWN', withdrawnAt: new Date(), note: 'replaced by a newer draft' } });
      return tx.contentTranslation.create({ data: {
        entity, entityKey, field, language, version: (last?.version ?? 0) + 1, text: b.text as string, domain: src.domain, reviewStatus: initialReviewFor(src.domain), lifecycle: 'DRAFT', origin: 'EDITOR',
        sourceRevision: sourceRevisionOf(src), authorSub: u.sub, note: typeof b.note === 'string' ? b.note.slice(0, 500) : null, ...(src.channels?.includes('WHATSAPP') ? { vendorStatus: 'VENDOR_APPROVAL_PENDING' } : {}),
      } });
    });
    await this.audit(u.sub, 'draft', row);
    return this.present(row, sourceRevisionOf(src));
  }

  private async load(id: string): Promise<Row> { const r = await this.prisma.contentTranslation.findUnique({ where: { id } }); if (!r) throw notFound('TRANSLATION_NOT_FOUND', 'translation version not found'); return r; }
  private async currentRevision(r: Row): Promise<string | undefined> { const s = await this.sourceOf(r.entity, r.entityKey, r.field); return s ? sourceRevisionOf(s) : undefined; }
  private move(r: Row, to: string): void { if (!canTransition(r.lifecycle, to)) throw conflict('INVALID_TRANSITION', `cannot go from ${r.lifecycle} to ${to}`); }

  async submit(u: AuthUser, id: string) {
    const r = await this.load(id); this.assertWriter(u, r.entity); this.move(r, 'IN_REVIEW');
    if (r.authorSub !== u.sub) throw forbidden('NOT_AUTHOR', 'only the author submits a draft');
    const up = await this.prisma.contentTranslation.update({ where: { id }, data: { lifecycle: 'IN_REVIEW', submittedAt: new Date() } });
    await this.audit(u.sub, 'submit', up);
    return this.present(up);
  }

  /**
   * A DIFFERENT person records the review outcome. `reviewStatus` is HUMAN_REVIEWED (a native reader) or NATIVE_CRITICAL_APPROVED (a native reader plus the domain owner:
   * required before a critical text can ever be shown). A stale draft (its source changed since) cannot be approved: it must be saved again against the new source.
   */
  async approveVersion(u: AuthUser, id: string, b: { reviewStatus?: unknown; note?: unknown }) {
    const r = await this.load(id); this.assertWriter(u, r.entity); this.move(r, 'APPROVED');
    if (r.authorSub === u.sub) throw forbidden('SELF_APPROVAL', 'a different person must approve');
    const status = String(b?.reviewStatus ?? '');
    if (status !== 'HUMAN_REVIEWED' && status !== 'NATIVE_CRITICAL_APPROVED') throw badRequest('REVIEW_STATUS_INVALID', 'reviewStatus must be HUMAN_REVIEWED or NATIVE_CRITICAL_APPROVED');
    if (status === 'NATIVE_CRITICAL_APPROVED' && !u.roles.some((x) => CRITICAL_APPROVER_ROLES.includes(x))) throw forbidden('CRITICAL_APPROVER_REQUIRED', 'critical copy needs the domain owner (clinical lead, finance or counsel) to sign it');
    const cur = await this.currentRevision(r);
    if (cur === undefined) throw conflict('SOURCE_GONE', 'the source field no longer exists');
    if (cur !== r.sourceRevision) throw conflict('STALE_SOURCE', 'the source text changed after this translation was written; save it again against the current source');
    const up = await this.prisma.contentTranslation.update({ where: { id }, data: { lifecycle: 'APPROVED', reviewStatus: status, approverSub: u.sub, reviewerSub: u.sub, approvedAt: new Date(), ...(typeof b?.note === 'string' ? { note: b.note.slice(0, 500) } : {}) } });
    await this.audit(u.sub, 'approve', up, { reviewStatus: status });
    return this.present(up, cur);
  }

  async rejectVersion(u: AuthUser, id: string, note?: unknown) {
    const r = await this.load(id); this.assertWriter(u, r.entity);
    if (r.lifecycle !== 'IN_REVIEW') throw conflict('INVALID_TRANSITION', 'only a translation in review can be rejected');
    if (r.authorSub === u.sub) throw forbidden('SELF_APPROVAL', 'a different person decides');
    const up = await this.prisma.contentTranslation.update({ where: { id }, data: { lifecycle: 'WITHDRAWN', withdrawnAt: new Date(), note: typeof note === 'string' ? note.slice(0, 500) : 'rejected' } });
    await this.audit(u.sub, 'reject', up);
    return this.present(up);
  }

  /** Publish an APPROVED version: the previous PUBLISHED version of the field becomes SUPERSEDED in the same transaction (one published row per field and language). */
  async publish(u: AuthUser, id: string) {
    const r = await this.load(id); this.assertWriter(u, r.entity); this.move(r, 'PUBLISHED');
    const cur = await this.currentRevision(r);
    if (cur === undefined || cur !== r.sourceRevision) throw conflict('STALE_SOURCE', 'the source text changed since approval; save and approve it again');
    const up = await this.prisma.$transaction(async (tx) => {
      await tx.contentTranslation.updateMany({ where: { entity: r.entity, entityKey: r.entityKey, field: r.field, language: r.language, lifecycle: 'PUBLISHED' }, data: { lifecycle: 'SUPERSEDED' } });
      return tx.contentTranslation.update({ where: { id }, data: { lifecycle: 'PUBLISHED', publishedAt: new Date() } });
    });
    await this.audit(u.sub, 'publish', up);
    return this.present(up, cur);
  }

  /**
   * Roll back: publish a NEW version carrying the text and review status of an earlier one that was once approved. Refused when that text was written against a source
   * that has since changed (it would go live stale). Nothing is deleted; the superseded version stays in the history.
   */
  async rollback(u: AuthUser, b: { entity?: unknown; entityKey?: unknown; field?: unknown; language?: unknown; toVersion?: unknown; note?: unknown }) {
    const entity = String(b.entity ?? ''), entityKey = String(b.entityKey ?? ''), field = String(b.field ?? ''), language = String(b.language ?? ''), toVersion = Number(b.toVersion);
    if (!isTranslationLanguage(language) || !Number.isInteger(toVersion) || toVersion < 1) throw badRequest('INVALID_INPUT', 'entity, entityKey, field, language and toVersion are required');
    this.assertWriter(u, entity);
    const target = await this.prisma.contentTranslation.findUnique({ where: { entity_entityKey_field_language_version: { entity, entityKey, field, language, version: toVersion } } });
    if (!target) throw notFound('TRANSLATION_NOT_FOUND', 'translation version not found');
    if (!['PUBLISHED', 'SUPERSEDED', 'APPROVED'].includes(target.lifecycle)) throw conflict('ROLLBACK_TARGET_NOT_APPROVED', 'only a version that was approved can be restored');
    const cur = await this.currentRevision(target);
    if (cur === undefined || cur !== target.sourceRevision) throw conflict('STALE_SOURCE', 'that version was written for an older source text and cannot go live again');
    const row = await this.prisma.$transaction(async (tx) => {
      const last = await tx.contentTranslation.findFirstOrThrow({ where: { entity, entityKey, field, language }, orderBy: { version: 'desc' } });
      await tx.contentTranslation.updateMany({ where: { entity, entityKey, field, language, lifecycle: 'PUBLISHED' }, data: { lifecycle: 'SUPERSEDED' } });
      await tx.contentTranslation.updateMany({ where: { entity, entityKey, field, language, lifecycle: { in: OPEN_LIFECYCLES as never } }, data: { lifecycle: 'WITHDRAWN', withdrawnAt: new Date(), note: 'withdrawn by rollback' } });
      return tx.contentTranslation.create({ data: {
        entity, entityKey, field, language, version: last.version + 1, text: target.text, domain: target.domain, reviewStatus: target.reviewStatus, lifecycle: 'PUBLISHED', origin: 'ROLLBACK',
        sourceRevision: target.sourceRevision, sourceLanguage: target.sourceLanguage, vendorStatus: target.vendorStatus, authorSub: target.authorSub, approverSub: target.approverSub, reviewerSub: target.reviewerSub,
        approvedAt: new Date(), publishedAt: new Date(), rolledBackFromVersion: toVersion, note: typeof b.note === 'string' ? b.note.slice(0, 500) : `rollback to version ${toVersion}`,
      } });
    });
    await this.audit(u.sub, 'rollback', row, { toVersion });
    return this.present(row, cur);
  }

  /** Take the published translation back: recipients get the approved source language again. The version stays in the history. */
  async withdraw(u: AuthUser, b: { entity?: unknown; entityKey?: unknown; field?: unknown; language?: unknown; note?: unknown }) {
    const entity = String(b.entity ?? ''), entityKey = String(b.entityKey ?? ''), field = String(b.field ?? ''), language = String(b.language ?? '');
    this.assertWriter(u, entity);
    const cur = await this.prisma.contentTranslation.findFirst({ where: { entity, entityKey, field, language, lifecycle: 'PUBLISHED' } });
    if (!cur) throw notFound('NOT_PUBLISHED', 'nothing is published for this field and language');
    const up = await this.prisma.contentTranslation.update({ where: { id: cur.id }, data: { lifecycle: 'WITHDRAWN', withdrawnAt: new Date(), note: typeof b.note === 'string' ? b.note.slice(0, 500) : 'withdrawn' } });
    await this.audit(u.sub, 'withdraw', up);
    return this.present(up);
  }

  /**
   * Vendor step recorded by a human after the vendor decided (WhatsApp / Meta). Nothing is submitted from here; this only stores the outcome. A rejected or approved status
   * is the only way a translation becomes usable on WhatsApp.
   */
  async recordVendorStatus(u: AuthUser, id: string, status: unknown) {
    const r = await this.load(id); this.assertWriter(u, r.entity);
    if (typeof status !== 'string' || !['VENDOR_APPROVAL_PENDING', 'VENDOR_APPROVED', 'VENDOR_REJECTED'].includes(status)) throw badRequest('VENDOR_STATUS_INVALID', 'unknown vendor status');
    if (r.vendorStatus === null) throw conflict('NOT_A_VENDOR_TEXT', 'this field is not a WhatsApp template body');
    const up = await this.prisma.contentTranslation.update({ where: { id }, data: { vendorStatus: status } });
    await this.audit(u.sub, 'vendor_status', up, { status });
    return this.present(up);
  }

  /** Preview of a draft or any version: rendered with sample values, with the per-channel facts that matter (SMS encoding and segments, push length, direction, e-mail HTML). Writes nothing. */
  async preview(id: string, vars: Record<string, string | number> = {}) {
    const r = await this.load(id);
    const src = await this.sourceOf(r.entity, r.entityKey, r.field);
    const values = { ...SAMPLE, ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, String(v)])) };
    const fill = (t: string) => t.replace(/\{(\w+)\?\s?([^{}]*(?:\{\w+\}[^{}]*)*)\}/g, (_m, n: string, inner: string) => (values[n] ? ` ${inner}` : '')).replace(/\{(\w+)\}/g, (_m, n: string) => values[n] ?? '').replace(/\s+([.,])/g, '$1').replace(/\s{2,}/g, ' ').trim();
    const text = fill(r.text), en = src ? fill(src.en) : null;
    return {
      id: r.id, language: r.language, direction: directionOf(r.language), text, source: en, stale: src ? sourceRevisionOf(src) !== r.sourceRevision : null,
      channels: {
        sms: { ...smsSegments(text), ...(en ? { sourceSegments: smsSegments(en).segments } : {}) },
        push: truncateForPush(text), whatsapp: { vendorStatus: r.vendorStatus, sent: false },
        email: { plain: text, html: emailHtml(text, directionOf(r.language), 'Kiorly') },
      },
      issues: src ? checkTranslation(src.en, r.text, { kind: src.kind ?? 'plain', maxLength: src.maxLength }) : [{ code: 'SOURCE_GONE', message: 'the source field no longer exists' }],
    };
  }

  // ── backfill and staleness ─────────────────────────────────────────────────

  /**
   * Copy the in-code seeds into the table as version 1, PUBLISHED, origin SEED, with their review status (MACHINE_DRAFT or NEEDS_NATIVE_REVIEW: never shown for messaging).
   * Idempotent and non-destructive: a field and language that already has ANY row (an editor's draft, a published edit, a withdrawn seed) is never touched.
   * `dryRun` only counts. A seed whose source changed in code after it was copied is reported as `seedBehind`, never overwritten.
   */
  async backfill(opts: { dryRun?: boolean; entity?: TranslationEntity } = {}) {
    const items = staticSources(opts.entity);
    let inserted = 0, existing = 0, seedBehind = 0;
    const existingRows = await this.prisma.contentTranslation.findMany({ where: opts.entity ? { entity: opts.entity } : {}, select: { entity: true, entityKey: true, field: true, language: true, origin: true, sourceRevision: true } });
    const have = new Map(existingRows.map((r) => [`${r.entity}|${r.entityKey}|${r.field}|${r.language}`, r]));
    for (const it of items) for (const lang of TRANSLATION_LANGUAGES) {
      const seed = it[lang]; if (!seed || it.verbatim) continue;
      const id = `${it.entity}|${it.entityKey}|${it.field}|${lang}`;
      const cur = have.get(id);
      if (cur) { existing++; if (cur.origin === 'SEED' && cur.sourceRevision !== sourceRevisionOf(it)) seedBehind++; continue; }
      if (!opts.dryRun) {
        await this.prisma.contentTranslation.create({ data: {
          entity: it.entity, entityKey: it.entityKey, field: it.field, language: lang, version: 1, text: seed.text, domain: it.domain, reviewStatus: seed.review, lifecycle: 'PUBLISHED', origin: 'SEED',
          sourceRevision: sourceRevisionOf(it), authorSub: 'system:seed', vendorStatus: seed.vendorStatus ?? null, publishedAt: new Date(), note: 'backfilled from code (machine draft)',
        } });
      }
      inserted++;
    }
    this.invalidate();
    return { dryRun: !!opts.dryRun, candidates: items.length * TRANSLATION_LANGUAGES.length, inserted, existing, seedBehind };
  }

  /** Published translations whose source changed since they were written (`stale`), and fields with no translation at all (`missing`). */
  async staleReport(entity?: TranslationEntity) {
    const rows = await this.prisma.contentTranslation.findMany({ where: { lifecycle: 'PUBLISHED', ...(entity ? { entity } : {}) } });
    const stale: Array<ReturnType<ContentI18nService['brief']>> = [];
    for (const r of rows) { const cur = await this.currentRevision(r); if (cur !== undefined && cur !== r.sourceRevision) stale.push(this.brief(r)); }
    const pub = new Set(rows.map((r) => `${r.entity}|${r.entityKey}|${r.field}|${r.language}`));
    const missing = staticSources(entity).flatMap((i) => (i.verbatim ? [] : TRANSLATION_LANGUAGES.filter((l) => !pub.has(`${i.entity}|${i.entityKey}|${i.field}|${l}`)).map((l) => ({ entity: i.entity, entityKey: i.entityKey, field: i.field, language: l }))));
    return { stale, missing };
  }

  // ── runtime ────────────────────────────────────────────────────────────────

  /**
   * The effective fr and es text of one source record: for each field and language, the PUBLISHED database version, else the in-code seed when the database holds NO row for
   * it (so a withdrawn translation really falls back to the source and is not revived from code). Candidate keys let `clinic.otp` use a product row, else `*.otp`.
   */
  async overlayFor(entity: TranslationEntity, entityKey: string, fields: readonly string[]): Promise<TranslationOverlay> {
    const rows = await this.rowsOf(entity);
    const keys = entity === 'COMMS_TEMPLATE' ? commsKeyCandidates(entityKey) : [entityKey];
    const out: TranslationOverlay = {};
    for (const field of fields) {
      const src = await this.sourceOf(entity, entityKey, field);
      const rev = src ? sourceRevisionOf(src) : undefined;
      for (const lang of TRANSLATION_LANGUAGES) {
        let found: ResolvedTranslation | undefined; let decided = false;
        for (const key of keys) {
          const mine = rows.filter((r) => r.entityKey === key && r.field === field && r.language === lang);
          if (mine.length) { decided = true; const pub = mine.find((r) => r.lifecycle === 'PUBLISHED'); if (pub) found = this.resolved(pub, rev); break; }
        }
        if (!decided) {
          for (const key of keys) {
            const seedItem = staticSource(entity, key, field);
            const seed = seedItem?.[lang];
            if (seedItem && seed && !seedItem.verbatim) { found = this.resolvedSeed(lang, seed, seedItem, rev); break; }
          }
        }
        if (found) (out[lang] ??= {})[field] = found;
      }
    }
    return out;
  }

  private resolved(r: Row, currentRev: string | undefined): ResolvedTranslation {
    const rn = renderability(r, currentRev);
    return { language: r.language as TranslationLanguage, text: r.text, version: r.version, storedReview: r.reviewStatus as TranslationReview, domain: r.domain, vendorStatus: (r.vendorStatus as VendorStatus | null) ?? null, origin: 'DB', id: r.id, sourceRevision: r.sourceRevision,
      stale: currentRev !== undefined && currentRev !== r.sourceRevision, renderable: rn.ok, ...(rn.ok ? {} : { reason: rn.reason }), effectiveReview: effectiveMessagingStatus(r, currentRev) };
  }
  private resolvedSeed(lang: TranslationLanguage, seed: NonNullable<SourceItem['fr']>, item: SourceItem, currentRev: string | undefined): ResolvedTranslation {
    const base = { reviewStatus: seed.review, domain: item.domain, sourceRevision: sourceRevisionOf(item) };
    const rn = renderability(base, currentRev);
    return { language: lang, text: seed.text, version: 1, storedReview: seed.review, domain: item.domain, vendorStatus: seed.vendorStatus ?? null, origin: 'SEED', id: null, sourceRevision: base.sourceRevision,
      stale: currentRev !== undefined && currentRev !== base.sourceRevision, renderable: rn.ok, ...(rn.ok ? {} : { reason: rn.reason }), effectiveReview: effectiveMessagingStatus(base, currentRev) };
  }

  /**
   * Reviewed French and Spanish SEO meta text of a surface (W2-CMS-1): published rows only, each checked against the CURRENT English and Arabic META text (a changed source makes
   * the row stale and it disappears), and the `seo` domain rule (HUMAN_REVIEWED or better, so a machine draft is never indexable). Keys: `routes:<route>`, `entities:<type:slug>`.
   */
  async seoTranslations(surface: string): Promise<Partial<Record<'fr' | 'es', Record<string, { title?: string; description?: string }>>>> {
    const rows = await this.prisma.contentTranslation.findMany({ where: { entity: 'SEO_SETTING', lifecycle: 'PUBLISHED', entityKey: { startsWith: `${surface}:` } } });
    const out: Partial<Record<'fr' | 'es', Record<string, { title?: string; description?: string }>>> = {};
    for (const r of rows) {
      const src = await this.seoSource(r.entityKey, r.field);
      if (!src || !renderability(r, sourceRevisionOf(src)).ok) continue;
      const lang = r.language as 'fr' | 'es';
      const key = r.entityKey.slice(surface.length + 1);
      ((out[lang] ??= {})[key] ??= {})[r.field as 'title' | 'description'] = r.text;
    }
    return out;
  }

  /**
   * One exact version of a translation, for a communication that pinned it: usable while it is published or superseded (a newer version replaced it, which is not a defect),
   * never when withdrawn or rejected, and never when its source text changed since it was written. Null = not usable.
   */
  async pinnedText(entity: TranslationEntity, entityKey: string, field: string, language: TranslationLanguage, version: number): Promise<{ text: string; storedReview: TranslationReview } | null> {
    const keys = entity === 'COMMS_TEMPLATE' ? commsKeyCandidates(entityKey) : [entityKey];
    for (const key of keys) {
      const row = await this.prisma.contentTranslation.findUnique({ where: { entity_entityKey_field_language_version: { entity, entityKey: key, field, language, version } } });
      if (!row) continue;
      if (row.lifecycle !== 'PUBLISHED' && row.lifecycle !== 'SUPERSEDED') return null;
      const src = await this.sourceOf(entity, entityKey, field);
      return renderability({ reviewStatus: row.reviewStatus, domain: row.domain, sourceRevision: row.sourceRevision }, src ? sourceRevisionOf(src) : undefined).ok ? { text: row.text, storedReview: row.reviewStatus as TranslationReview } : null;
    }
    return null;
  }

  /** A language is usable for WhatsApp only when the vendor approved that exact template text: nothing is submitted from here, so until a human records VENDOR_APPROVED it is blocked. */
  whatsappUsable(t: ResolvedTranslation): boolean { return t.vendorStatus === 'VENDOR_APPROVED'; }

  // ── ops views ──────────────────────────────────────────────────────────────

  async list(q: { entity?: string; entityKey?: string; language?: string; lifecycle?: string; take?: number }) {
    const rows = await this.prisma.contentTranslation.findMany({
      where: { ...(q.entity ? { entity: q.entity } : {}), ...(q.entityKey ? { entityKey: q.entityKey } : {}), ...(q.language ? { language: q.language } : {}), ...(q.lifecycle ? { lifecycle: q.lifecycle } : {}) },
      orderBy: [{ entity: 'asc' }, { entityKey: 'asc' }, { field: 'asc' }, { language: 'asc' }, { version: 'desc' }], take: Math.min(Math.max(Number(q.take) || 200, 1), 500),
    });
    return rows.map((r) => this.brief(r));
  }
  async history(entity: string, entityKey: string, field: string, language: string) {
    const rows = await this.prisma.contentTranslation.findMany({ where: { entity, entityKey, field, language }, orderBy: { version: 'desc' } });
    return rows.map((r) => this.brief(r));
  }
  async coverage() {
    const items = staticSources();
    const rows = await this.prisma.contentTranslation.findMany({ where: { lifecycle: 'PUBLISHED' } });
    const byKey = new Map(rows.map((r) => [`${r.entity}|${r.entityKey}|${r.field}|${r.language}`, r]));
    const out: Record<string, Record<string, Record<string, number>>> = {};
    for (const it of items) for (const l of TRANSLATION_LANGUAGES) {
      if (it.verbatim) continue;
      const r = byKey.get(`${it.entity}|${it.entityKey}|${it.field}|${l}`);
      const status = r ? r.reviewStatus : it[l] ? `${it[l]!.review}(code)` : 'MISSING';
      const bucket = ((out[it.entity] ??= {})[l] ??= {}); bucket[status] = (bucket[status] ?? 0) + 1;
    }
    return out;
  }

  private brief(r: Row) {
    return { id: r.id, entity: r.entity, entityKey: r.entityKey, field: r.field, language: r.language, version: r.version, lifecycle: r.lifecycle, reviewStatus: r.reviewStatus, domain: r.domain, origin: r.origin, vendorStatus: r.vendorStatus, authorSub: r.authorSub, approverSub: r.approverSub, rolledBackFromVersion: r.rolledBackFromVersion, createdAt: r.createdAt.toISOString(), publishedAt: r.publishedAt?.toISOString() ?? null };
  }
  private present(r: Row, currentRev?: string) { return { ...this.brief(r), text: r.text, sourceRevision: r.sourceRevision, ...(currentRev !== undefined ? { stale: currentRev !== r.sourceRevision } : {}), critical: isCriticalDomain(r.domain), contractStatus: toContractStatus(r.reviewStatus) }; }
}

/** Text keys of a CMS document's `locales.en` block that may be translated (the CMS_TEMPLATES field names that carry words, not hrefs, ids or numbers). */
const CMS_TRANSLATABLE: ReadonlySet<string> = new Set(['title', 'summary', 'bodyHtml', 'ctaLabel', 'seoTitle', 'seoDescription', 'question', 'answerHtml']);
export const WRITE_ROLES: readonly string[] = ['super_admin', 'platform_owner', 'marketplace_super_admin', 'ops_admin', 'marketing', 'kiorly_marketing'];
/** Who may sign critical copy as NATIVE_CRITICAL_APPROVED: the domain owners (clinical lead, finance, counsel) hold these seats; platform owners as break-glass. */
export const CRITICAL_APPROVER_ROLES: readonly string[] = ['super_admin', 'platform_owner', 'clinical_lead', 'finance', 'counsel'];
