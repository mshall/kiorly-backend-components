import { Inject, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { assignmentsFromLegacyRoles, internalRole, type RoleAssignment } from '../auth/auth-public';
import type { AuthUser } from '../common/auth';
import { badRequest, forbidden, notFound } from '../common/errors';
import { ContentI18nService } from '../content-i18n/content-i18n-public';
import { PrismaService } from '../prisma/prisma.service';
import { CAPABILITY_BY_KEY } from './help-capabilities';
import {
  NATIVE_ENTITY, SOURCE_LANGUAGE, TRANSLATABLE_FIELDS, languageChain, markdownToSections, sectionsToMarkdown,
  type HelpArticleSource, type HelpBundle, type HelpLangContent,
} from './help-content';
import { availabilityOf, canReadArticle, capabilitiesOf, effectiveSeats, type CustomRoleDef, type EffectiveSeat } from './help-authz';
import { searchDocs, type SearchDoc } from './help-search';

export const HELP_BUNDLE = Symbol('HELP_BUNDLE');
export const HELP_MEDIA = Symbol('HELP_MEDIA');
export type HelpMediaStore = Record<string, { contentType: string; base64: string }>;

const REVIEWED = new Set(['HUMAN_REVIEWED', 'NATIVE_CRITICAL_APPROVED', 'SOURCE_APPROVED']);
const FEEDBACK_KINDS = ['unclear', 'wrong', 'outdated', 'missing', 'helpful', 'other'] as const;
/** Things a feedback comment must never carry: contact details, long digit runs, tokens and card-like numbers. The comment is refused, not silently edited. */
export function sensitiveInComment(s: string): string | null {
  if (/[\w.+-]+@[\w-]+\.[\w.-]+/.test(s)) return 'an e-mail address';
  if (/\+?\d[\d\s().-]{7,}\d/.test(s)) return 'a phone or account number';
  if (/\b[A-Za-z0-9_-]{28,}\b/.test(s) || /bearer\s+\S+/i.test(s) || /eyJ[A-Za-z0-9_-]{10,}/.test(s) || /\b(?:sk|pk|rk|whsec|ghp|gho|xox[abp]|AKIA)[-_][A-Za-z0-9_-]{8,}/i.test(s) || /\bAKIA[0-9A-Z]{12,}\b/.test(s)) return 'a token or key';
  if (/\b(?:\d[ -]?){13,19}\b/.test(s)) return 'a card number';
  return null;
}

@Injectable()
export class HelpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly i18n: ContentI18nService,
    @Inject(HELP_BUNDLE) private readonly bundle: HelpBundle,
    @Inject(HELP_MEDIA) private readonly media: HelpMediaStore,
  ) {}

  // ── principal ──────────────────────────────────────────────────────────────

  /** Effective seats of the caller, evaluated now (never cached across requests, so a removed seat loses access on the next call). */
  async seatsOf(u: Pick<AuthUser, 'roles' | 'assignments'>): Promise<EffectiveSeat[]> {
    const assignments: RoleAssignment[] = u.assignments?.length ? u.assignments : assignmentsFromLegacyRoles(u.roles ?? []);
    const unknown = [...new Set(assignments.map((a) => a.role).filter((r) => r && !internalRole(r)))];
    let customRoles = new Map<string, CustomRoleDef>();
    if (unknown.length) {
      const rows = await this.prisma.controlCenterCustomRole.findMany({ where: { key: { in: unknown } } });
      customRoles = new Map(rows.map((r) => [r.key, { key: r.key, baseRole: r.baseRole, permissions: r.permissions, status: r.status }]));
    }
    return effectiveSeats(assignments, customRoles);
  }

  private async archivedIds(): Promise<Set<string>> {
    const rows = await this.prisma.helpArticleControl.findMany({ orderBy: { createdAt: 'asc' } });
    const state = new Map<string, string>();
    for (const r of rows) state.set(r.articleId, r.status);
    return new Set([...state].filter(([, s]) => s === 'ARCHIVED').map(([id]) => id));
  }

  /** Every article this caller may read: published as shipped, not archived, and authorized by ONE effective seat. */
  async visible(u: Pick<AuthUser, 'roles' | 'assignments'>): Promise<{ seats: EffectiveSeat[]; articles: HelpArticleSource[] }> {
    const seats = await this.seatsOf(u);
    if (!seats.length) return { seats, articles: [] };
    const archived = await this.archivedIds();
    const articles = this.bundle.articles.filter((a) => a.status === 'published' && !archived.has(a.articleId) && canReadArticle(a, seats));
    return { seats, articles };
  }

  // ── localisation ───────────────────────────────────────────────────────────

  /** One language of an article: the shipped text, overridden by a PUBLISHED, non-stale reviewed row of the existing translation workflow (fr and es). */
  private async localized(a: HelpArticleSource, lang: string | undefined) {
    const chain = languageChain(lang, this.bundle.languages).filter((l) => a.content[l]);
    const served = chain[0] ?? SOURCE_LANGUAGE;
    let content: HelpLangContent = a.content[served]!;
    let review = a.reviewStatus[served] ?? 'MACHINE_DRAFT';
    let origin: 'SHIPPED' | 'DB' = 'SHIPPED';
    if (served === 'fr' || served === 'es') {
      const ov = await this.i18n.overlayFor(NATIVE_ENTITY, a.articleId, TRANSLATABLE_FIELDS).catch(() => ({}));
      const mine = (ov as Record<string, Record<string, { origin: string; stale: boolean; text: string; storedReview: string }>>)[served];
      const t = mine?.title; const s = mine?.summary; const b = mine?.body;
      if (t?.origin === 'DB' && !t.stale && s?.origin === 'DB' && !s.stale && b?.origin === 'DB' && !b.stale) {
        content = { title: t.text, summary: s.text, sections: markdownToSections(b.text) };
        review = [t, s, b].every((x) => x.storedReview === 'NATIVE_CRITICAL_APPROVED') ? 'NATIVE_CRITICAL_APPROVED' : 'HUMAN_REVIEWED';
        origin = 'DB';
      }
    }
    const meta = this.bundle.languages[served];
    return {
      requestedLanguage: (lang ?? SOURCE_LANGUAGE).toLowerCase().split(/[-_]/)[0]!,
      language: served,
      dir: meta?.dir ?? 'ltr',
      content,
      translation: {
        origin, review,
        notice: served !== SOURCE_LANGUAGE && !REVIEWED.has(review) ? (a.humanReviewRequired ? 'MACHINE_DRAFT_HUMAN_REVIEW_REQUIRED' : 'MACHINE_DRAFT') : null,
        fallback: ((lang ?? SOURCE_LANGUAGE).toLowerCase().split(/[-_]/)[0]) !== served,
      },
    };
  }

  private summaryOf(a: HelpArticleSource, loc: Awaited<ReturnType<HelpService['localized']>>) {
    return {
      articleId: a.articleId, featureId: a.featureId, kind: a.kind, workspace: a.workspace, route: a.route, roleFamily: a.roleFamily ?? null,
      title: loc.content.title, summary: loc.content.summary, language: loc.language, dir: loc.dir, languages: a.languages,
      availability: availabilityOf(a), version: a.version, lastVerified: a.lastVerified, domain: a.domain, humanReviewRequired: a.humanReviewRequired,
      translation: loc.translation, testScenarioId: a.testScenarioId,
    };
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  async catalogue(u: AuthUser, lang?: string) {
    const { seats, articles } = await this.visible(u);
    const items = [];
    for (const a of articles) items.push(this.summaryOf(a, await this.localized(a, lang)));
    items.sort((x, y) => x.kind.localeCompare(y.kind) || x.title.localeCompare(y.title));
    return {
      language: languageChain(lang, this.bundle.languages)[0], languages: Object.entries(this.bundle.languages).map(([code, m]) => ({ code, dir: m.dir, review: m.review })),
      appVersion: this.bundle.appVersion,
      // The generated index for a seat (custom roles included): what this person holds, and every article that follows from it.
      effectiveCapabilities: capabilitiesOf(seats).filter((k) => !k.startsWith('help.guide.')),
      guides: items.filter((i) => i.kind === 'guide'),
      articles: items,
    };
  }

  async article(u: AuthUser, id: string, lang?: string) {
    const { articles } = await this.visible(u);
    const a = articles.find((x) => x.articleId === id);
    if (!a) throw notFound('ARTICLE_NOT_FOUND', 'No such help article'); // unauthorized and unknown are indistinguishable
    const loc = await this.localized(a, lang);
    const related = articles.filter((r) => a.related.includes(r.articleId)).map((r) => ({ articleId: r.articleId, title: (r.content[loc.language] ?? r.content[SOURCE_LANGUAGE]!).title }));
    return {
      ...this.summaryOf(a, loc),
      sections: loc.content.sections,
      requires: { capabilities: a.requires.capabilities },
      supportedRoles: a.supportedRoles, // informational: typical users, never an authorization input
      appVersion: this.bundle.appVersion, lastVerifiedAppVersion: a.lastVerifiedAppVersion,
      media: a.media.filter((m) => `${a.articleId}/${m.file}` in this.media).map((m) => ({ id: m.id, file: m.file, url: `/admin/internal/help/articles/${a.articleId}/media/${m.file}`, alt: m.alt[loc.language] ?? m.alt[SOURCE_LANGUAGE] ?? '', callouts: m.callouts.map((c) => ({ n: c.n, label: c.label[loc.language] ?? c.label[SOURCE_LANGUAGE] ?? '' })) })),
      related,
    };
  }

  async search(u: AuthUser, q: string, lang?: string) {
    const query = String(q ?? '').trim().slice(0, 120);
    if (query.length < 2) return { query, language: languageChain(lang, this.bundle.languages)[0], matches: [] };
    const { articles } = await this.visible(u);
    const docs: SearchDoc[] = [];
    for (const a of articles) {
      const loc = await this.localized(a, lang);
      docs.push({ articleId: a.articleId, lang: loc.language, content: loc.content });
      if (loc.language !== SOURCE_LANGUAGE && a.content[SOURCE_LANGUAGE]) docs.push({ articleId: a.articleId, lang: SOURCE_LANGUAGE, content: a.content[SOURCE_LANGUAGE] });
    }
    const best = new Map<string, ReturnType<typeof searchDocs>[number]>();
    for (const h of searchDocs(docs, query, 60)) if (!best.has(h.articleId)) best.set(h.articleId, h);
    const byId = new Map(articles.map((a) => [a.articleId, a]));
    const matches = [...best.values()].slice(0, 20).map((h) => {
      const a = byId.get(h.articleId)!;
      return { articleId: a.articleId, featureId: a.featureId, kind: a.kind, title: (a.content[h.lang] ?? a.content[SOURCE_LANGUAGE]!).title, snippet: h.snippet, sectionId: h.sectionId, matchedLanguage: h.lang, score: h.score };
    });
    return { query, language: languageChain(lang, this.bundle.languages)[0], matches };
  }

  /** Contextual help for a console page: the authorized articles whose route matches. A pattern route (`/x/:orgRef`) matches any value. */
  async context(u: AuthUser, route: string, lang?: string) {
    const path = String(route ?? '').split('?')[0]!.replace(/\/+$/, '') || '/';
    const rx = (r: string) => new RegExp(`^${r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\:[A-Za-z]+/g, '[^/]+')}$`);
    const { articles } = await this.visible(u);
    const out = [];
    for (const a of articles) {
      if (!a.route || !rx(a.route).test(path)) continue;
      out.push(this.summaryOf(a, await this.localized(a, lang)));
    }
    return { route: path, articles: out };
  }

  async mediaFor(u: AuthUser, id: string, file: string) {
    const { articles } = await this.visible(u);
    const a = articles.find((x) => x.articleId === id);
    const m = a?.media.find((x) => x.file === file);
    const blob = m ? this.media[`${id}/${file}`] : undefined;
    if (!a || !m || !blob) throw notFound('MEDIA_NOT_FOUND', 'No such help media');
    return { contentType: blob.contentType, bytes: Buffer.from(blob.base64, 'base64'), etag: createHash('sha256').update(blob.base64).digest('hex').slice(0, 16) };
  }

  /** Export of exactly what the caller may read (markdown inside JSON). Audited; nothing unauthorized, no media bytes, no operational data. */
  async exportFor(u: AuthUser, lang?: string) {
    const { articles } = await this.visible(u);
    const out = [];
    for (const a of articles) {
      const loc = await this.localized(a, lang);
      out.push({ ...this.summaryOf(a, loc), markdown: `# ${loc.content.title}\n\n> ${loc.content.summary}\n\n${sectionsToMarkdown(loc.content.sections)}\n` });
    }
    await this.audit(u, 'export', 'help', { count: out.length, language: lang ?? SOURCE_LANGUAGE });
    return { generatedFor: 'caller', appVersion: this.bundle.appVersion, count: out.length, articles: out };
  }

  // ── feedback (routed to the existing support ticket infrastructure) ────────

  async feedback(u: AuthUser, b: { articleId?: unknown; kind?: unknown; comment?: unknown; language?: unknown; appVersion?: unknown }) {
    const { seats, articles } = await this.visible(u);
    const a = articles.find((x) => x.articleId === String(b.articleId ?? ''));
    if (!a) throw notFound('ARTICLE_NOT_FOUND', 'No such help article');
    const kind = String(b.kind ?? '');
    if (!(FEEDBACK_KINDS as readonly string[]).includes(kind)) throw badRequest('FEEDBACK_KIND', `kind must be one of ${FEEDBACK_KINDS.join(', ')}`);
    const comment = typeof b.comment === 'string' ? b.comment.replace(/[\u0000-\u001F\u007F]/g, ' ').trim() : '';
    if (comment.length > 500) throw badRequest('FEEDBACK_TOO_LONG', 'at most 500 characters');
    const bad = comment ? sensitiveInComment(comment) : null;
    if (bad) throw badRequest('FEEDBACK_SENSITIVE', `The comment looks like it contains ${bad}. Describe the problem without personal or secret data.`);
    const language = languageChain(typeof b.language === 'string' ? b.language : undefined, this.bundle.languages)[0]!;
    const recent = await this.prisma.controlCenterSupportTicket.count({ where: { createdBy: u.sub, subject: { startsWith: '[Help feedback]' }, createdAt: { gt: new Date(Date.now() - 3_600_000) } } });
    if (recent >= 20) throw forbidden('FEEDBACK_RATE_LIMIT', 'Too much feedback in the last hour');
    // Product scope of the ticket: the article's workspace, else the product of the first concrete seat that can read it, else global (break-glass visibility only).
    const seatScope = seats.map((s) => s.assignment.productScope).find((p) => p === 'marketplace' || p === 'business');
    const productScope = a.workspace !== 'any' && a.workspace !== 'global' ? a.workspace : seatScope ?? 'global';
    const ticket = await this.prisma.controlCenterSupportTicket.create({
      data: {
        subject: `[Help feedback] ${a.featureId} ${kind}`.slice(0, 120), status: 'OPEN', priority: 'LOW', market: 'EG', productScope, queue: 'GENERAL', createdBy: u.sub,
        note: [`articleId=${a.articleId}`, `featureId=${a.featureId}`, `articleVersion=${a.version}`, `appVersion=${this.bundle.appVersion}`, `clientAppVersion=${String(b.appVersion ?? '').slice(0, 40)}`, `language=${language}`, `kind=${kind}`, comment ? `comment=${comment}` : null].filter(Boolean).join('\n'),
      },
    });
    await this.audit(u, 'feedback', ticket.id, { articleId: a.articleId, kind });
    return { ok: true, ticketId: ticket.id, queue: 'GENERAL' };
  }

  // ── governance: archive / restore (text lifecycle for fr and es lives in the existing translation workflow) ──

  private async requireGovern(u: AuthUser) {
    const seats = await this.seatsOf(u);
    if (!capabilitiesOf(seats).includes('help.govern')) throw forbidden('FORBIDDEN', 'Not allowed to govern help articles');
  }

  async governance(u: AuthUser) {
    await this.requireGovern(u);
    const rows = await this.prisma.helpArticleControl.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
    const archived = await this.archivedIds();
    return {
      workflow: {
        source: 'Shipped articles are authored in Docs/help and reviewed in a pull request (draft, review, approve); the release is the publish; a revert is the rollback.',
        translations: `fr and es edits use the existing translation workflow: POST /admin/content-translations/drafts with entity ${NATIVE_ENTITY}, then submit, a different person approves, publish, rollback or withdraw.`,
        archive: 'Archive hides an article from every reader immediately and is reversible (restore). Both are audited.',
        publicCms: 'Help articles are never read by the public CMS or the public site; the CMS content types and surfaces contain no administrative help.',
      },
      articles: this.bundle.articles.map((a) => ({ articleId: a.articleId, version: a.version, shippedStatus: a.status, archived: archived.has(a.articleId), reviewStatus: a.reviewStatus, humanReviewRequired: a.humanReviewRequired, lastVerified: a.lastVerified })),
      history: rows,
    };
  }

  async setArchived(u: AuthUser, id: string, archive: boolean, reason: unknown) {
    await this.requireGovern(u);
    if (!this.bundle.articles.some((a) => a.articleId === id)) throw notFound('ARTICLE_NOT_FOUND', 'No such help article');
    const why = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';
    if (why.length < 5) throw badRequest('REASON_REQUIRED', 'a reason of at least 5 characters is required');
    const archived = (await this.archivedIds()).has(id);
    if (archive === archived) throw badRequest('NO_CHANGE', archive ? 'already archived' : 'not archived');
    const row = await this.prisma.helpArticleControl.create({ data: { articleId: id, status: archive ? 'ARCHIVED' : 'RESTORED', reason: why, actorSub: u.sub } });
    await this.audit(u, archive ? 'archive' : 'restore', id, { reason: why });
    return row;
  }

  private audit(u: AuthUser, action: string, resourceId: string, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({ data: { actor: u.sub, action: `help.${action}`, resource: 'HelpArticle', resourceId, metadata: metadata as object } }).catch(() => undefined);
  }

  /** Test seam: the capabilities a seat list holds (explanation only). */
  capabilityKeys(): string[] { return [...CAPABILITY_BY_KEY.keys()]; }
}
