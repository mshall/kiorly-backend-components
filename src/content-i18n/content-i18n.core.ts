/**
 * Pure rules of the four-language content layer (W2-MP-CONTENT, programme KIORLY_I18N_FR_ES). No I/O, no Nest, no Prisma: everything here is unit-testable.
 *
 * The model in one paragraph: the ar and en text of a record stays where it always was (columns, constants, JSON), so older clients keep working. French and Spanish
 * live as VERSIONED rows keyed by (entity, entityKey, field, language) with a review status, the revision of the source text they were translated from (so a changed
 * source marks them STALE), an author and an approver. A translation is only SHOWN when it is published, not stale and its review status is enough for the domain
 * of the text (contract fallback policy: messaging needs HUMAN_REVIEWED, financial, consent, clinical and legal copy needs NATIVE_CRITICAL_APPROVED). Otherwise the
 * recipient gets the approved source language and a notice that it is not in the language they asked for.
 */
import { createHash } from 'node:crypto';
import { isEligible, REVIEW_RANK, type ContentDomain, type ReviewStatus } from '@kiorly/contracts/i18n';

export const TRANSLATION_ENTITIES = ['NOTIFY_TEMPLATE', 'COMMS_TEMPLATE', 'REFERENCE_CATALOGUE', 'CMS_DOCUMENT', 'SEO_SETTING', 'HELP_ARTICLE'] as const;
export type TranslationEntity = (typeof TRANSLATION_ENTITIES)[number];
/** HELP_ARTICLE (Workstream F): administrative Help Center articles; internal documentation, never public, never in CMS_ENTITIES. */
/** Entities whose authoring is switched by the CMS flag (default OFF): marketing-edited content. Template and catalogue text is Kiorly-owned code copy. */
export const CMS_ENTITIES: readonly TranslationEntity[] = ['CMS_DOCUMENT', 'SEO_SETTING'];

export const TRANSLATION_LANGUAGES = ['fr', 'es'] as const;
export type TranslationLanguage = (typeof TRANSLATION_LANGUAGES)[number];
export const isTranslationLanguage = (v: unknown): v is TranslationLanguage => typeof v === 'string' && (TRANSLATION_LANGUAGES as readonly string[]).includes(v);

/** Review statuses as stored. NEEDS_NATIVE_REVIEW = a machine draft of critical (consent, financial, clinical, legal) copy that a native reviewer AND the domain owner must read. */
export const TRANSLATION_REVIEWS = ['MACHINE_DRAFT', 'NEEDS_NATIVE_REVIEW', 'HUMAN_REVIEWED', 'NATIVE_CRITICAL_APPROVED'] as const;
export type TranslationReview = (typeof TRANSLATION_REVIEWS)[number];
export const LIFECYCLES = ['DRAFT', 'IN_REVIEW', 'APPROVED', 'PUBLISHED', 'SUPERSEDED', 'WITHDRAWN'] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];
export const VENDOR_STATUSES = ['VENDOR_APPROVAL_PENDING', 'VENDOR_APPROVED', 'VENDOR_REJECTED'] as const;
export type VendorStatus = (typeof VENDOR_STATUSES)[number];

/** Domains that are critical: wrong or unreviewed words can hurt a patient, a consent or a payment. Mirrors DOMAIN_POLICY[...].critical of the contract. */
export const CRITICAL_DOMAINS: readonly ContentDomain[] = ['clinical', 'consent', 'financial', 'legal'];
export const isCriticalDomain = (d: string): boolean => (CRITICAL_DOMAINS as readonly string[]).includes(d);
export const isContentDomain = (d: unknown): d is ContentDomain => typeof d === 'string' && ['ui', 'marketing', 'seo', 'error', 'messaging', 'clinical', 'consent', 'financial', 'legal'].includes(d);

/** The contract knows four statuses; NEEDS_NATIVE_REVIEW ranks as a machine draft (never shown). */
export const toContractStatus = (r: string): ReviewStatus => (r === 'HUMAN_REVIEWED' || r === 'NATIVE_CRITICAL_APPROVED' ? r : 'MACHINE_DRAFT');
export const reviewRank = (r: string): number => REVIEW_RANK[toContractStatus(r)];

/** The status a freshly written machine draft gets: critical copy is flagged for native review, everything else is a plain machine draft. */
export const initialReviewFor = (domain: string): TranslationReview => (isCriticalDomain(domain) ? 'NEEDS_NATIVE_REVIEW' : 'MACHINE_DRAFT');

/**
 * Source revision: the fingerprint of the source text a translation was made from (English and Arabic together, NFC-normalised). Any edit of either source changes it,
 * so the translation is STALE until a person re-reads it. SHA-256, first 16 hex characters (64 bits: collisions are irrelevant for change detection).
 */
export function sourceRevision(src: { en: string; ar?: string | null }): string {
  const norm = (s: string | null | undefined) => (s ?? '').normalize('NFC');
  return createHash('sha256').update(JSON.stringify([norm(src.en), norm(src.ar)])).digest('hex').slice(0, 16);
}

export interface RenderableRow { reviewStatus: string; domain: string; sourceRevision: string; lifecycle?: string }
export type NotRenderableReason = 'NOT_PUBLISHED' | 'STALE' | 'NEEDS_NATIVE_REVIEW' | 'UNREVIEWED';
/**
 * May this translation be shown to a person? Published (when `lifecycle` is given), not stale against the CURRENT source revision, and a review status that is enough
 * for the domain. NEEDS_NATIVE_REVIEW and every critical domain below NATIVE_CRITICAL_APPROVED answer NEEDS_NATIVE_REVIEW so the caller can show the fallback notice.
 */
export function renderability(row: RenderableRow, currentRevision: string | undefined): { ok: true } | { ok: false; reason: NotRenderableReason } {
  if (row.lifecycle !== undefined && row.lifecycle !== 'PUBLISHED') return { ok: false, reason: 'NOT_PUBLISHED' };
  if (currentRevision !== undefined && row.sourceRevision !== currentRevision) return { ok: false, reason: 'STALE' };
  const domain: ContentDomain = isContentDomain(row.domain) ? row.domain : 'messaging';
  if (isEligible(toContractStatus(row.reviewStatus), domain)) return { ok: true };
  return { ok: false, reason: row.reviewStatus === 'NEEDS_NATIVE_REVIEW' || isCriticalDomain(domain) ? 'NEEDS_NATIVE_REVIEW' : 'UNREVIEWED' };
}

/**
 * The status to hand the notify layer for a language: the row's own status when it may be shown, MACHINE_DRAFT (never sent) when it may not. The layer then applies
 * its messaging rule (HUMAN_REVIEWED or better); the domain rule above has already been applied here, so a critical template can only reach the layer as
 * NATIVE_CRITICAL_APPROVED.
 */
export function effectiveMessagingStatus(row: RenderableRow, currentRevision: string | undefined): ReviewStatus {
  return renderability(row, currentRevision).ok ? toContractStatus(row.reviewStatus) : 'MACHINE_DRAFT';
}

// ── lifecycle ────────────────────────────────────────────────────────────────

const TRANSITIONS: Record<Lifecycle, readonly Lifecycle[]> = {
  DRAFT: ['IN_REVIEW', 'WITHDRAWN'],
  IN_REVIEW: ['APPROVED', 'DRAFT', 'WITHDRAWN'],
  APPROVED: ['PUBLISHED', 'WITHDRAWN'],
  PUBLISHED: ['SUPERSEDED', 'WITHDRAWN'],
  SUPERSEDED: [],
  WITHDRAWN: [],
};
export const canTransition = (from: string, to: string): boolean => (TRANSITIONS[from as Lifecycle] ?? []).includes(to as Lifecycle);
export const OPEN_LIFECYCLES: readonly Lifecycle[] = ['DRAFT', 'IN_REVIEW', 'APPROVED'];

// ── text checks ──────────────────────────────────────────────────────────────

/** Names of every `{name}` and `{name? ...}` placeholder in a text, sorted, de-duplicated. */
export function placeholdersOf(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\??/g)].map((m) => m[1]!))].sort();
}
/** Tags of an HTML-ish text in order (`<a>`, `</a>`, `<br>`), attributes ignored: a translation may not add, drop or reorder markup. */
export function tagsOf(text: string): string[] {
  return [...text.matchAll(/<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9]*)[^>]*>/g)].map((m) => `${m[1]}${m[2]!.toLowerCase()}`);
}
/** URLs and numbers that carry meaning must survive translation unchanged (links, STOP keyword is checked by the caller's glossary). */
export function urlsOf(text: string): string[] { return [...text.matchAll(/https?:\/\/[^\s<>"')]+/g)].map((m) => m[0]).sort(); }

export interface TranslationIssue { code: string; message: string }
// Unicode bidi controls, zero-width characters and C0 controls (except tab, LF) do not belong in a translation: they hide text or flip display order.
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u0008\u000B-\u001F\u007F​-‏‪-‮⁦-⁩﻿]/;

export interface CheckOptions { kind?: 'plain' | 'html'; maxLength?: number; allowSameAsSource?: boolean }
/** Hard checks on a translation against its source (English). Placeholder parity, markup parity, no hidden characters, no empty text, length cap. */
export function checkTranslation(source: string, translated: string, o: CheckOptions = {}): TranslationIssue[] {
  const out: TranslationIssue[] = [];
  if (typeof translated !== 'string' || !translated.trim()) return [{ code: 'EMPTY', message: 'the translation is empty' }];
  if (translated !== translated.normalize('NFC')) out.push({ code: 'NOT_NFC', message: 'the text must be Unicode NFC (composed accents)' });
  if (HIDDEN.test(translated)) out.push({ code: 'HIDDEN_CHARACTERS', message: 'bidirectional controls, zero-width or control characters are not allowed' });
  if (translated.includes('�')) out.push({ code: 'REPLACEMENT_CHARACTER', message: 'the text contains U+FFFD (a corrupted character)' });
  if (/Ã[\u0080-¿]|â€|Â[\u0080-¿]/.test(translated)) out.push({ code: 'MOJIBAKE', message: 'the text looks double-encoded (UTF-8 read as Latin-1)' });
  const max = o.maxLength ?? 2000;
  if (translated.length > max) out.push({ code: 'TOO_LONG', message: `at most ${max} characters` });
  const a = placeholdersOf(source).join(','), b = placeholdersOf(translated).join(',');
  if (a !== b) out.push({ code: 'PLACEHOLDERS', message: `placeholders must match the source: expected {${a}} got {${b}}` });
  if (urlsOf(source).join('|') !== urlsOf(translated).join('|')) out.push({ code: 'URLS', message: 'links must be copied unchanged' });
  if (o.kind === 'html') { if (tagsOf(source).join(',') !== tagsOf(translated).join(',')) out.push({ code: 'MARKUP', message: 'the markup (tags and their order) must match the source' }); }
  else if (/[<>]/.test(translated) && !/[<>]/.test(source)) out.push({ code: 'MARKUP', message: 'plain text only (no < or >)' });
  if (!o.allowSameAsSource && translated.trim() === source.trim() && /[A-Za-z]{4,}/.test(source) && placeholdersOf(source).length === 0 && !/^[A-Z0-9 ._:/-]+$/.test(source)) out.push({ code: 'SAME_AS_SOURCE', message: 'identical to the English source: probably not translated' });
  return out;
}

/** Truncate for a push notification body without cutting a word, a placeholder value or a surrogate pair. Returns the text and whether it was cut. */
export function truncateForPush(text: string, max = 178): { text: string; truncated: boolean } {
  const chars = [...text];
  if (chars.length <= max) return { text, truncated: false };
  const cut = chars.slice(0, max - 1).join('');
  const lastSpace = cut.lastIndexOf(' ');
  return { text: `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,.;:]+$/, '')}…`, truncated: true };
}

/** One page of text direction facts used by the preview: ar is rtl, the others ltr. */
export const directionOf = (lang: string): 'rtl' | 'ltr' => (lang === 'ar' ? 'rtl' : 'ltr');

/** Escape text for an HTML e-mail body. */
export function escapeHtml(s: string): string { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
/**
 * Plain-text to e-mail HTML: escapes, keeps line breaks, and turns a bare https link into an anchor and a call-to-action button. The button is the link itself, its
 * label comes from the caller (translated). No other markup is ever produced, so a translation cannot inject HTML.
 */
export function emailHtml(text: string, dir: 'rtl' | 'ltr', ctaLabel?: string): string {
  const esc = escapeHtml(text);
  const links = [...text.matchAll(/https?:\/\/[^\s<>"')]+/g)].map((m) => m[0]);
  const linked = esc.replace(/https?:\/\/[^\s<>"')]+/g, (u) => `<a href="${escapeHtml(u)}">${escapeHtml(u)}</a>`).replace(/\n/g, '<br>');
  const button = ctaLabel && links[0] ? `<p><a href="${escapeHtml(links[0])}" style="display:inline-block;padding:10px 18px;border-radius:6px;background:#4338ca;color:#ffffff;text-decoration:none">${escapeHtml(ctaLabel)}</a></p>` : '';
  return `<div dir="${dir}"><p>${linked}</p>${button}</div>`;
}

// ── seeds and sources ────────────────────────────────────────────────────────

/** One in-code translation (a seed). The text is what git holds; the database only ever gets it through backfill, and is never overwritten by it. */
export interface TranslationSeed { language: TranslationLanguage; text: string; review: TranslationReview; vendorStatus?: VendorStatus }
/** One translatable field of one source record, with its source texts and the seeds that ship in code. */
export interface SourceItem {
  entity: TranslationEntity; entityKey: string; field: string;
  en: string; ar?: string | null;
  domain: ContentDomain;
  kind?: 'plain' | 'html';
  /** Not translated on purpose (a licence notice that must be shown verbatim): no translation may be saved for it. */
  verbatim?: boolean;
  /** Which channels render this field (drives the preview and the WhatsApp vendor rule). */
  channels?: readonly string[];
  fr?: Omit<TranslationSeed, 'language'>;
  es?: Omit<TranslationSeed, 'language'>;
  maxLength?: number;
}
export const sourceRevisionOf = (i: Pick<SourceItem, 'en' | 'ar'>): string => sourceRevision({ en: i.en, ar: i.ar });
export const itemId = (i: { entity: string; entityKey: string; field: string }): string => `${i.entity}|${i.entityKey}|${i.field}`;

/** Comms templates are keyed by `<product>.<name>`; a seed keyed `*.<name>` applies to every product prefix unless a product-specific key exists. */
export function commsKeyCandidates(key: string): string[] {
  const dot = key.indexOf('.');
  return dot > 0 ? [key, `*${key.slice(dot)}`] : [key];
}
