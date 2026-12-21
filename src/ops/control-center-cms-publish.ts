/**
 * ENT-02 — Enterprise CMS publishing depth (Control Center content hub).
 *
 * Extends the existing CMS hub (/control-center/content + SEO / growth landing / plans) with a real
 * Draft → … → Publish → Verify → Rollback workflow. This is NOT a second CMS: it stores editorial
 * documents that the existing SEO/static pipeline can stage, and links back to the hub surfaces.
 *
 * Pure rules only (no Nest, no Prisma, no clock side effects beyond injected `now`).
 */

export const CMS_PUBLISH_ENABLE_ENV = 'CONTROL_CENTER_CMS_PUBLISH_ENABLED';

/** OFF by default: only an explicit true / 1 / on enables the publishing workflow. */
export function cmsPublishEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[CMS_PUBLISH_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function cmsPublishDenial(env: NodeJS.ProcessEnv = process.env): {
  code: 'FEATURE_DISABLED'; key: string; scope: 'env'; message: string;
} | null {
  if (cmsPublishEnabled(env)) return null;
  return {
    code: 'FEATURE_DISABLED',
    key: CMS_PUBLISH_ENABLE_ENV,
    scope: 'env',
    message: `CMS publishing is off (set ${CMS_PUBLISH_ENABLE_ENV}=true to enable)`,
  };
}

// ── roles ──────────────────────────────────────────────────────────────────────────────────────

const BREAK_GLASS = ['platform_owner', 'super_admin'] as const;
/** Read catalogue, drafts, history, staging, compare. */
export const CMS_READ_ROLES: readonly string[] = [
  ...BREAK_GLASS, 'marketplace_super_admin', 'business_super_admin', 'growth_admin', 'marketing', 'kiorly_marketing', 'legal', 'kiorly_legal',
];
/** Create / edit drafts, validate, preview, submit for review, schedule, withdraw own draft. */
export const CMS_WRITE_ROLES: readonly string[] = [
  ...BREAK_GLASS, 'marketplace_super_admin', 'business_super_admin', 'growth_admin', 'marketing', 'kiorly_marketing', 'legal', 'kiorly_legal',
];
/** Approve / reject (maker-checker) and publish / verify / rollback. */
export const CMS_APPROVE_ROLES: readonly string[] = [
  ...BREAK_GLASS, 'marketplace_super_admin', 'business_super_admin', 'legal', 'kiorly_legal',
];

export interface CmsCapabilities { read: boolean; write: boolean; approve: boolean }
export function cmsCapabilities(roles: readonly string[]): CmsCapabilities {
  const has = (list: readonly string[]) => roles.some((r) => list.includes(r));
  return { read: has(CMS_READ_ROLES), write: has(CMS_WRITE_ROLES), approve: has(CMS_APPROVE_ROLES) };
}

// ── content types + templates ──────────────────────────────────────────────────────────────────

export const CMS_CONTENT_TYPES = [
  'MARKETPLACE_PAGE', 'BUSINESS_PAGE', 'VERTICAL_PAGE', 'COUNTRY_PAGE',
  'BANNER', 'FAQ', 'HELP', 'ANNOUNCEMENT', 'LEGAL', 'SEO',
] as const;
export type CmsContentType = (typeof CMS_CONTENT_TYPES)[number];

export const CMS_LOCALES = ['en', 'ar'] as const;
export type CmsLocale = (typeof CMS_LOCALES)[number];

/** Constrained templates: only these keys may appear; free HTML is refused except sanitized bodyHtml. */
export const CMS_TEMPLATES: Record<CmsContentType, readonly string[]> = {
  MARKETPLACE_PAGE: ['title', 'summary', 'bodyHtml', 'ctaLabel', 'ctaHref', 'seoTitle', 'seoDescription'],
  BUSINESS_PAGE: ['title', 'summary', 'bodyHtml', 'ctaLabel', 'ctaHref', 'seoTitle', 'seoDescription'],
  VERTICAL_PAGE: ['title', 'summary', 'bodyHtml', 'vertical', 'seoTitle', 'seoDescription'],
  COUNTRY_PAGE: ['title', 'summary', 'bodyHtml', 'countryCode', 'seoTitle', 'seoDescription'],
  BANNER: ['title', 'bodyHtml', 'ctaLabel', 'ctaHref', 'priority'],
  FAQ: ['question', 'answerHtml', 'category'],
  HELP: ['title', 'bodyHtml', 'category', 'seoTitle'],
  ANNOUNCEMENT: ['title', 'bodyHtml', 'severity', 'ctaLabel', 'ctaHref'],
  LEGAL: ['title', 'bodyHtml', 'effectiveDate', 'seoTitle'],
  SEO: ['seoTitle', 'seoDescription', 'canonicalPath', 'noindex'],
};

export const CMS_SURFACES = ['marketplace', 'business', 'shared'] as const;
export type CmsSurface = (typeof CMS_SURFACES)[number];

/** Control Center workspace that governs a CMS surface (CMS-01..03). `shared` = Global Content Governance. */
export type CmsWorkspace = 'marketplace' | 'business' | 'global';

export function workspaceForCmsSurface(surface: CmsSurface): CmsWorkspace {
  if (surface === 'marketplace') return 'marketplace';
  if (surface === 'business') return 'business';
  return 'global';
}

export function defaultSurfaceFor(type: CmsContentType): CmsSurface {
  if (type === 'BUSINESS_PAGE' || type === 'HELP') return 'business';
  if (type === 'LEGAL' || type === 'ANNOUNCEMENT' || type === 'FAQ') return 'shared';
  return 'marketplace';
}

/**
 * CMS-10 product-specific surface ABAC (mirrors SEO kiorly-marketplace / kiorly-site isolation).
 * Marketplace editors cannot mutate Business content and vice versa.
 * Global `shared` surface is Content Governance — permission-based (legal / break-glass), not unrestricted product supers.
 */
export const CMS_SURFACE_ACCESS: Record<CmsSurface, {
  read: readonly string[];
  write: readonly string[];
  approve: readonly string[];
}> = {
  marketplace: {
    read: [...BREAK_GLASS, 'marketplace_super_admin', 'growth_admin', 'marketing', 'legal'],
    write: [...BREAK_GLASS, 'marketplace_super_admin', 'growth_admin', 'marketing', 'legal'],
    approve: [...BREAK_GLASS, 'marketplace_super_admin', 'legal'],
  },
  business: {
    read: [...BREAK_GLASS, 'business_super_admin', 'kiorly_marketing', 'kiorly_legal'],
    write: [...BREAK_GLASS, 'business_super_admin', 'kiorly_marketing', 'kiorly_legal'],
    approve: [...BREAK_GLASS, 'business_super_admin', 'kiorly_legal'],
  },
  shared: {
    read: [...BREAK_GLASS, 'legal', 'kiorly_legal', 'marketplace_super_admin', 'business_super_admin', 'growth_admin', 'marketing', 'kiorly_marketing'],
    write: [...BREAK_GLASS, 'legal', 'kiorly_legal'],
    approve: [...BREAK_GLASS, 'legal', 'kiorly_legal'],
  },
};

export function cmsCanAccessSurface(
  roles: readonly string[],
  surface: CmsSurface,
  need: keyof CmsCapabilities,
): boolean {
  const row = CMS_SURFACE_ACCESS[surface];
  return roles.some((r) => row[need].includes(r));
}

export function allowedCmsSurfaces(
  roles: readonly string[],
  need: keyof CmsCapabilities = 'read',
): CmsSurface[] {
  return CMS_SURFACES.filter((s) => cmsCanAccessSurface(roles, s, need));
}

// ── page-builder blocks (constrained; no arbitrary JS / unsafe HTML) ───────────────────────────

/** R10-08 constrained catalogue — headings/text/images/buttons/links + FAQ/testimonials/pricing. */
export const CMS_PAGE_BLOCKS = [
  'hero', 'heading', 'richText', 'cta', 'button', 'link', 'image', 'faqList', 'testimonials', 'pricing', 'seo',
] as const;
export type CmsPageBlockType = (typeof CMS_PAGE_BLOCKS)[number];

export interface CmsPageBlock {
  id?: string;
  type: CmsPageBlockType;
  props: Record<string, unknown>;
}

const BLOCK_ID_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const ASSET_ID_RE = /^cmsa_[A-Za-z0-9_-]+$/;
const HTTPS_OR_PATH_PROP = /^(https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\w./-]*)?|\/[a-z0-9][a-z0-9/_-]*)?$/i;

/** Bilingual string prop: plain string (EN) or `{ en?, ar? }`. */
function normalizeLocaleString(
  v: unknown,
  path: string,
  issues: CmsIssue[],
  opts: { html?: boolean; max?: number } = {},
): string | { en?: string; ar?: string } | undefined {
  const max = opts.max ?? 2000;
  if (typeof v === 'string') {
    if (opts.html) {
      const { html, issues: hi } = sanitizeConstrainedHtml(v, path);
      issues.push(...hi.filter((x) => x.code !== 'TAG_STRIPPED'));
      if (hi.some((x) => x.code === 'UNSAFE_HTML' || x.code === 'UNSAFE_HREF' || x.code === 'HTML_NOT_STRING')) return undefined;
      return html;
    }
    return v.trim().slice(0, max);
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const out: { en?: string; ar?: string } = {};
    for (const loc of ['en', 'ar'] as const) {
      const raw = (v as Record<string, unknown>)[loc];
      if (raw == null) continue;
      if (typeof raw !== 'string') {
        issues.push({ path: `${path}.${loc}`, code: 'BLOCK_PROP_VALUE', message: 'locale value must be a string' });
        continue;
      }
      if (opts.html) {
        const { html, issues: hi } = sanitizeConstrainedHtml(raw, `${path}.${loc}`);
        issues.push(...hi.filter((x) => x.code !== 'TAG_STRIPPED'));
        if (hi.some((x) => x.code === 'UNSAFE_HTML' || x.code === 'UNSAFE_HREF' || x.code === 'HTML_NOT_STRING')) continue;
        out[loc] = html;
      } else {
        out[loc] = raw.trim().slice(0, max);
      }
    }
    return out;
  }
  issues.push({ path, code: 'BLOCK_PROP_VALUE', message: 'text props must be a string or {en,ar}' });
  return undefined;
}

function normalizeHref(v: unknown, path: string, issues: CmsIssue[]): string | undefined {
  if (typeof v !== 'string') {
    issues.push({ path, code: 'BLOCK_PROP_VALUE', message: 'href must be a string' });
    return undefined;
  }
  const s = v.trim();
  if (s && !HTTPS_OR_PATH_PROP.test(s)) {
    issues.push({ path, code: 'UNSAFE_HREF', message: 'links must be https:// or a site-relative path' });
    return undefined;
  }
  return s.slice(0, 500);
}

function normalizeFaqItems(raw: unknown, path: string, issues: CmsIssue[]): Array<{ question: string | { en?: string; ar?: string }; answerHtml: string | { en?: string; ar?: string } }> {
  if (!Array.isArray(raw)) {
    issues.push({ path, code: 'BLOCK_ITEMS', message: 'faqList.items must be an array' });
    return [];
  }
  if (raw.length > 30) issues.push({ path, code: 'BLOCK_ITEMS', message: 'at most 30 FAQ items' });
  const out: Array<{ question: string | { en?: string; ar?: string }; answerHtml: string | { en?: string; ar?: string } }> = [];
  for (let i = 0; i < Math.min(raw.length, 30); i++) {
    const item = raw[i];
    const p = `${path}[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      issues.push({ path: p, code: 'BLOCK_ITEM', message: 'each FAQ item must be an object' });
      continue;
    }
    const q = normalizeLocaleString((item as { question?: unknown }).question, `${p}.question`, issues, { max: 240 });
    const a = normalizeLocaleString((item as { answerHtml?: unknown }).answerHtml, `${p}.answerHtml`, issues, { html: true });
    if (q == null || a == null) continue;
    out.push({ question: q, answerHtml: a });
  }
  return out;
}

function normalizeTestimonialItems(raw: unknown, path: string, issues: CmsIssue[]): Array<{ quote: string | { en?: string; ar?: string }; author: string | { en?: string; ar?: string }; role?: string | { en?: string; ar?: string } }> {
  if (!Array.isArray(raw)) {
    issues.push({ path, code: 'BLOCK_ITEMS', message: 'testimonials.items must be an array' });
    return [];
  }
  if (raw.length > 20) issues.push({ path, code: 'BLOCK_ITEMS', message: 'at most 20 testimonials' });
  const out: Array<{ quote: string | { en?: string; ar?: string }; author: string | { en?: string; ar?: string }; role?: string | { en?: string; ar?: string } }> = [];
  for (let i = 0; i < Math.min(raw.length, 20); i++) {
    const item = raw[i];
    const p = `${path}[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      issues.push({ path: p, code: 'BLOCK_ITEM', message: 'each testimonial must be an object' });
      continue;
    }
    const quote = normalizeLocaleString((item as { quote?: unknown }).quote, `${p}.quote`, issues, { max: 800 });
    const author = normalizeLocaleString((item as { author?: unknown }).author, `${p}.author`, issues, { max: 120 });
    const role = (item as { role?: unknown }).role == null
      ? undefined
      : normalizeLocaleString((item as { role?: unknown }).role, `${p}.role`, issues, { max: 120 });
    if (quote == null || author == null) continue;
    out.push({ quote, author, ...(role != null ? { role } : {}) });
  }
  return out;
}

function normalizePricingItems(raw: unknown, path: string, issues: CmsIssue[]): Array<{
  name: string | { en?: string; ar?: string };
  priceLabel: string | { en?: string; ar?: string };
  features?: string | { en?: string; ar?: string };
  ctaLabel?: string | { en?: string; ar?: string };
  ctaHref?: string;
}> {
  if (!Array.isArray(raw)) {
    issues.push({ path, code: 'BLOCK_ITEMS', message: 'pricing.items must be an array' });
    return [];
  }
  if (raw.length > 12) issues.push({ path, code: 'BLOCK_ITEMS', message: 'at most 12 pricing tiers' });
  const out: Array<{
    name: string | { en?: string; ar?: string };
    priceLabel: string | { en?: string; ar?: string };
    features?: string | { en?: string; ar?: string };
    ctaLabel?: string | { en?: string; ar?: string };
    ctaHref?: string;
  }> = [];
  for (let i = 0; i < Math.min(raw.length, 12); i++) {
    const item = raw[i];
    const p = `${path}[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      issues.push({ path: p, code: 'BLOCK_ITEM', message: 'each pricing tier must be an object' });
      continue;
    }
    const name = normalizeLocaleString((item as { name?: unknown }).name, `${p}.name`, issues, { max: 120 });
    const priceLabel = normalizeLocaleString((item as { priceLabel?: unknown }).priceLabel, `${p}.priceLabel`, issues, { max: 80 });
    const features = (item as { features?: unknown }).features == null
      ? undefined
      : normalizeLocaleString((item as { features?: unknown }).features, `${p}.features`, issues, { html: true });
    const ctaLabel = (item as { ctaLabel?: unknown }).ctaLabel == null
      ? undefined
      : normalizeLocaleString((item as { ctaLabel?: unknown }).ctaLabel, `${p}.ctaLabel`, issues, { max: 80 });
    const ctaHref = (item as { ctaHref?: unknown }).ctaHref == null
      ? undefined
      : normalizeHref((item as { ctaHref?: unknown }).ctaHref, `${p}.ctaHref`, issues);
    if (name == null || priceLabel == null) continue;
    out.push({
      name,
      priceLabel,
      ...(features != null ? { features } : {}),
      ...(ctaLabel != null ? { ctaLabel } : {}),
      ...(ctaHref != null ? { ctaHref } : {}),
    });
  }
  return out;
}

/** Normalize one constrained block (type-specific props). */
export function normalizePageBlock(raw: unknown, path: string): { ok: boolean; issues: CmsIssue[]; block?: CmsPageBlock } {
  const issues: CmsIssue[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, issues: [{ path, code: 'BLOCK_OBJECT', message: 'each block must be an object' }] };
  }
  const type = String((raw as { type?: unknown }).type ?? '');
  if (!(CMS_PAGE_BLOCKS as readonly string[]).includes(type)) {
    return { ok: false, issues: [{ path: `${path}.type`, code: 'BLOCK_TYPE', message: `block type must be one of ${CMS_PAGE_BLOCKS.join(', ')}` }] };
  }
  const idRaw = (raw as { id?: unknown }).id;
  let id: string | undefined;
  if (idRaw != null) {
    if (typeof idRaw !== 'string' || !BLOCK_ID_RE.test(idRaw)) {
      issues.push({ path: `${path}.id`, code: 'BLOCK_ID', message: 'block id must be kebab/snake alphanumeric ≤40' });
    } else id = idRaw;
  }
  const propsIn = (raw as { props?: unknown }).props;
  if (propsIn != null && (typeof propsIn !== 'object' || Array.isArray(propsIn))) {
    return { ok: false, issues: [{ path: `${path}.props`, code: 'BLOCK_PROPS', message: 'props must be an object' }] };
  }
  const src = (propsIn ?? {}) as Record<string, unknown>;
  const props: Record<string, unknown> = {};

  const takeText = (key: string, opts?: { html?: boolean; max?: number }) => {
    if (!(key in src)) return;
    const n = normalizeLocaleString(src[key], `${path}.props.${key}`, issues, opts);
    if (n !== undefined) props[key] = n;
  };
  const takeHref = (key: string) => {
    if (!(key in src)) return;
    const n = normalizeHref(src[key], `${path}.props.${key}`, issues);
    if (n !== undefined) props[key] = n;
  };
  const takeAsset = (key: string) => {
    if (!(key in src)) return;
    const v = src[key];
    if (v == null || v === '') return; // optional until an asset is picked
    if (typeof v !== 'string' || !ASSET_ID_RE.test(v)) {
      issues.push({ path: `${path}.props.${key}`, code: 'BLOCK_ASSET', message: 'assetId must be a cmsa_* DAM id' });
      return;
    }
    props[key] = v;
  };

  switch (type as CmsPageBlockType) {
    case 'hero':
      takeText('heading', { max: 160 });
      takeText('subheading', { max: 320 });
      takeText('ctaLabel', { max: 80 });
      takeHref('ctaHref');
      takeAsset('imageAssetId');
      takeText('imageAlt', { max: 180 });
      break;
    case 'heading':
      takeText('text', { max: 160 });
      if ('level' in src) {
        const level = Number(src.level);
        if (level !== 2 && level !== 3) issues.push({ path: `${path}.props.level`, code: 'BLOCK_PROP_VALUE', message: 'heading level must be 2 or 3' });
        else props.level = level;
      } else props.level = 2;
      break;
    case 'richText':
      takeText('bodyHtml', { html: true });
      takeText('html', { html: true }); // alias
      break;
    case 'cta':
    case 'button':
      takeText('label', { max: 80 });
      takeHref('href');
      break;
    case 'link':
      takeText('label', { max: 120 });
      takeHref('href');
      break;
    case 'image':
      takeAsset('assetId');
      takeText('alt', { max: 180 });
      takeHref('href');
      break;
    case 'faqList':
      if ('items' in src) props.items = normalizeFaqItems(src.items, `${path}.props.items`, issues);
      else issues.push({ path: `${path}.props.items`, code: 'BLOCK_ITEMS', message: 'faqList requires items[]' });
      break;
    case 'testimonials':
      if ('items' in src) props.items = normalizeTestimonialItems(src.items, `${path}.props.items`, issues);
      else issues.push({ path: `${path}.props.items`, code: 'BLOCK_ITEMS', message: 'testimonials requires items[]' });
      break;
    case 'pricing':
      if ('items' in src) props.items = normalizePricingItems(src.items, `${path}.props.items`, issues);
      else issues.push({ path: `${path}.props.items`, code: 'BLOCK_ITEMS', message: 'pricing requires items[]' });
      takeText('currencyNote', { max: 120 });
      break;
    case 'seo':
      takeText('seoTitle', { max: 160 });
      takeText('seoDescription', { max: 320 });
      break;
    default:
      break;
  }

  // Refuse unknown prop keys (no arbitrary JS payload smuggling).
  const allowedKeys = new Set(Object.keys(props));
  for (const k of Object.keys(src)) {
    if (!allowedKeys.has(k) && !(type === 'richText' && (k === 'html' || k === 'bodyHtml'))) {
      // richText may map html→bodyHtml; still reject other unknowns
      if (type === 'richText' && k === 'html') continue;
      issues.push({ path: `${path}.props.${k}`, code: 'BLOCK_PROP_KEY', message: `prop "${k}" is not allowed on ${type}` });
    }
  }

  const blocking = issues.filter((i) => i.code !== 'TAG_STRIPPED');
  if (blocking.length) return { ok: false, issues: blocking };
  return { ok: true, issues: [], block: { ...(id ? { id } : {}), type: type as CmsPageBlockType, props } };
}

/** Validate constrained page-builder blocks. Rejects unknown block types and unsafe HTML/script. */
export function validatePageBlocks(raw: unknown, path = 'blocks'): { ok: boolean; issues: CmsIssue[]; blocks: CmsPageBlock[] } {
  const issues: CmsIssue[] = [];
  if (raw == null) return { ok: true, issues, blocks: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, issues: [{ path, code: 'BLOCKS_ARRAY', message: 'blocks must be an array of constrained block objects' }], blocks: [] };
  }
  if (raw.length > 40) {
    issues.push({ path, code: 'BLOCKS_TOO_MANY', message: 'at most 40 page-builder blocks' });
  }
  const blocks: CmsPageBlock[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < Math.min(raw.length, 40); i++) {
    const n = normalizePageBlock(raw[i], `${path}[${i}]`);
    issues.push(...n.issues);
    if (n.block) {
      if (n.block.id) {
        if (seenIds.has(n.block.id)) issues.push({ path: `${path}[${i}].id`, code: 'BLOCK_ID_DUP', message: 'block ids must be unique in a document' });
        seenIds.add(n.block.id);
      }
      blocks.push(n.block);
    }
  }
  const blocking = issues.filter((i) => i.code !== 'TAG_STRIPPED');
  return { ok: blocking.length === 0, issues: blocking, blocks };
}

/** R10-08 editor ops — add / remove / reorder / duplicate / update against a validated block list. */
export type CmsBlockOp =
  | { op: 'add'; block: unknown; index?: number }
  | { op: 'remove'; index: number }
  | { op: 'reorder'; from: number; to: number }
  | { op: 'duplicate'; index: number }
  | { op: 'update'; index: number; block?: unknown; props?: unknown; type?: unknown };

export function applyPageBlockOps(
  current: unknown,
  ops: unknown,
): { ok: boolean; issues: CmsIssue[]; blocks: CmsPageBlock[] } {
  const base = validatePageBlocks(current);
  if (!base.ok) return base;
  if (!Array.isArray(ops)) {
    return { ok: false, issues: [{ path: 'ops', code: 'OPS_ARRAY', message: 'ops must be an array' }], blocks: base.blocks };
  }
  if (ops.length > 40) {
    return { ok: false, issues: [{ path: 'ops', code: 'OPS_TOO_MANY', message: 'at most 40 block ops per request' }], blocks: base.blocks };
  }
  let blocks = [...base.blocks];
  const issues: CmsIssue[] = [];
  for (let i = 0; i < ops.length; i++) {
    const raw = ops[i];
    const p = `ops[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      issues.push({ path: p, code: 'OP_OBJECT', message: 'each op must be an object' });
      continue;
    }
    const op = String((raw as { op?: unknown }).op ?? '');
    if (op === 'add') {
      const n = normalizePageBlock((raw as { block?: unknown }).block, `${p}.block`);
      issues.push(...n.issues);
      if (!n.block) continue;
      const idx = (raw as { index?: unknown }).index;
      const at = idx == null ? blocks.length : Number(idx);
      if (!Number.isInteger(at) || at < 0 || at > blocks.length) {
        issues.push({ path: `${p}.index`, code: 'OP_INDEX', message: 'add index out of range' });
        continue;
      }
      if (!n.block.id) n.block.id = `b${Date.now().toString(36)}${i}`;
      blocks.splice(at, 0, n.block);
    } else if (op === 'remove') {
      const idx = Number((raw as { index?: unknown }).index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= blocks.length) {
        issues.push({ path: `${p}.index`, code: 'OP_INDEX', message: 'remove index out of range' });
        continue;
      }
      blocks.splice(idx, 1);
    } else if (op === 'reorder') {
      const from = Number((raw as { from?: unknown }).from);
      const to = Number((raw as { to?: unknown }).to);
      if (!Number.isInteger(from) || from < 0 || from >= blocks.length || !Number.isInteger(to) || to < 0 || to >= blocks.length) {
        issues.push({ path: p, code: 'OP_INDEX', message: 'reorder from/to out of range' });
        continue;
      }
      const [moved] = blocks.splice(from, 1);
      blocks.splice(to, 0, moved!);
    } else if (op === 'duplicate') {
      const idx = Number((raw as { index?: unknown }).index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= blocks.length) {
        issues.push({ path: `${p}.index`, code: 'OP_INDEX', message: 'duplicate index out of range' });
        continue;
      }
      const copy: CmsPageBlock = {
        ...JSON.parse(JSON.stringify(blocks[idx])),
        id: `b${Date.now().toString(36)}d${i}`,
      };
      blocks.splice(idx + 1, 0, copy);
    } else if (op === 'update') {
      const idx = Number((raw as { index?: unknown }).index);
      if (!Number.isInteger(idx) || idx < 0 || idx >= blocks.length) {
        issues.push({ path: `${p}.index`, code: 'OP_INDEX', message: 'update index out of range' });
        continue;
      }
      const cur = blocks[idx]!;
      const nextRaw = (raw as { block?: unknown }).block != null
        ? (raw as { block: unknown }).block
        : {
            id: cur.id,
            type: (raw as { type?: unknown }).type ?? cur.type,
            props: (raw as { props?: unknown }).props != null
              ? { ...cur.props, ...((raw as { props: Record<string, unknown> }).props) }
              : cur.props,
          };
      const n = normalizePageBlock(nextRaw, `${p}.block`);
      issues.push(...n.issues);
      if (n.block) blocks[idx] = { ...n.block, id: n.block.id ?? cur.id };
    } else {
      issues.push({ path: `${p}.op`, code: 'OP_UNKNOWN', message: 'op must be add|remove|reorder|duplicate|update' });
    }
    if (blocks.length > 40) {
      issues.push({ path: p, code: 'BLOCKS_TOO_MANY', message: 'at most 40 page-builder blocks' });
      blocks = blocks.slice(0, 40);
    }
  }
  if (issues.length) return { ok: false, issues, blocks: base.blocks };
  const final = validatePageBlocks(blocks);
  return final;
}

/** Collect DAM asset ids referenced by page-builder blocks (for safe-delete checks). */
export function collectDamAssetIdsFromBlocks(blocks: unknown): string[] {
  const ids = new Set<string>();
  if (!Array.isArray(blocks)) return [];
  const walk = (v: unknown) => {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if ((k === 'assetId' || k === 'imageAssetId') && typeof val === 'string' && ASSET_ID_RE.test(val)) ids.add(val);
      else walk(val);
    }
  };
  walk(blocks);
  return [...ids];
}

// ── media library validation (public assets only; no clinical attachments) ─────────────────────

export const CMS_MEDIA_ALLOWED_MIME = [
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf',
] as const;
export type CmsMediaMime = (typeof CMS_MEDIA_ALLOWED_MIME)[number];
/** 5 MiB hard cap for public CMS assets. */
export const CMS_MEDIA_MAX_BYTES = 5 * 1024 * 1024;
const CLINICAL_MIME_HINT = /dicom|hl7|fhir|clinical|phi|x-ray|radiolog|patholog|ecg|ehr/i;
const CLINICAL_NAME_HINT = /\.(dcm|hl7|fhir)$|clinical|patient.?scan|radiolog|patholog|dicom/i;

/**
 * Validate media metadata for the CMS media library. Refuses clinical attachments as public assets.
 * Does not store blobs — MIME + size + filename hygiene only.
 */
export function validateCmsMediaMeta(input: {
  mimeType?: unknown;
  byteSize?: unknown;
  filename?: unknown;
  clinicalAttachment?: unknown;
}): { ok: boolean; issues: CmsIssue[]; mimeType?: CmsMediaMime; byteSize?: number; filename?: string } {
  const issues: CmsIssue[] = [];
  if (input.clinicalAttachment === true) {
    issues.push({ path: 'clinicalAttachment', code: 'CLINICAL_FORBIDDEN', message: 'clinical attachments cannot be published as public CMS assets' });
  }
  const mime = typeof input.mimeType === 'string' ? input.mimeType.trim().toLowerCase() : '';
  if (!mime || !(CMS_MEDIA_ALLOWED_MIME as readonly string[]).includes(mime)) {
    issues.push({
      path: 'mimeType',
      code: 'MIME_NOT_ALLOWED',
      message: `mimeType must be one of ${CMS_MEDIA_ALLOWED_MIME.join(', ')}`,
    });
  } else if (CLINICAL_MIME_HINT.test(mime)) {
    issues.push({ path: 'mimeType', code: 'CLINICAL_FORBIDDEN', message: 'clinical MIME types are not allowed as public CMS assets' });
  }
  const size = Number(input.byteSize);
  if (!Number.isInteger(size) || size < 1) {
    issues.push({ path: 'byteSize', code: 'SIZE_REQUIRED', message: 'byteSize must be a positive integer' });
  } else if (size > CMS_MEDIA_MAX_BYTES) {
    issues.push({ path: 'byteSize', code: 'SIZE_TOO_LARGE', message: `byteSize must be ≤ ${CMS_MEDIA_MAX_BYTES}` });
  }
  const filename = typeof input.filename === 'string' ? input.filename.trim() : '';
  if (!filename || filename.length > 180 || /[\\/\0]/.test(filename) || filename.includes('..')) {
    issues.push({ path: 'filename', code: 'FILENAME_INVALID', message: 'filename must be 1..180 chars without path separators' });
  } else if (CLINICAL_NAME_HINT.test(filename)) {
    issues.push({ path: 'filename', code: 'CLINICAL_FORBIDDEN', message: 'filename looks clinical and cannot be a public CMS asset' });
  }
  const ok = issues.length === 0;
  return {
    ok,
    issues,
    ...(ok ? { mimeType: mime as CmsMediaMime, byteSize: size, filename } : {}),
  };
}

// ── workflow states (Final Directive §37 ENT-02) ───────────────────────────────────────────────

export const CMS_WORKFLOW_STATES = [
  'DRAFT', 'VALIDATED', 'PREVIEWED', 'IN_REVIEW', 'APPROVED', 'SCHEDULED', 'PUBLISHED', 'VERIFIED',
  'REJECTED', 'WITHDRAWN', 'SUPERSEDED',
] as const;
export type CmsWorkflowState = (typeof CMS_WORKFLOW_STATES)[number];

/** Human-readable pipeline order for the hub UI (terminal states excluded). */
export const CMS_PIPELINE: readonly CmsWorkflowState[] = [
  'DRAFT', 'VALIDATED', 'PREVIEWED', 'IN_REVIEW', 'APPROVED', 'SCHEDULED', 'PUBLISHED', 'VERIFIED',
];

type Transition = { from: readonly CmsWorkflowState[]; to: CmsWorkflowState; action: string; needsApprove?: boolean };

export const CMS_TRANSITIONS: readonly Transition[] = [
  { from: ['DRAFT', 'REJECTED'], to: 'VALIDATED', action: 'validate' },
  { from: ['VALIDATED'], to: 'PREVIEWED', action: 'preview' },
  { from: ['PREVIEWED'], to: 'IN_REVIEW', action: 'submit' },
  { from: ['IN_REVIEW'], to: 'APPROVED', action: 'approve', needsApprove: true },
  { from: ['IN_REVIEW'], to: 'REJECTED', action: 'reject', needsApprove: true },
  { from: ['APPROVED'], to: 'SCHEDULED', action: 'schedule' },
  { from: ['APPROVED', 'SCHEDULED'], to: 'PUBLISHED', action: 'publish', needsApprove: true },
  { from: ['PUBLISHED'], to: 'VERIFIED', action: 'verify', needsApprove: true },
  { from: ['DRAFT', 'VALIDATED', 'PREVIEWED', 'IN_REVIEW', 'APPROVED', 'SCHEDULED'], to: 'WITHDRAWN', action: 'withdraw' },
];

export function canTransition(from: CmsWorkflowState, action: string): Transition | null {
  return CMS_TRANSITIONS.find((t) => t.action === action && (t.from as readonly string[]).includes(from)) ?? null;
}

export function isEditableStatus(status: CmsWorkflowState): boolean {
  return status === 'DRAFT' || status === 'REJECTED';
}

// ── HTML / payload safety ──────────────────────────────────────────────────────────────────────

const ALLOWED_TAGS = new Set(['p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'h2', 'h3', 'a']);
const FORBIDDEN_ATTR = /on\w+|style|srcdoc|formaction|xlink:href/i;
const TRACKING_HINT = /google-analytics|googletagmanager|facebook\.net|hotjar|segment\.|mixpanel|doubleclick|gtag\(|fbq\(/i;

export interface CmsIssue { path: string; code: string; message: string }

/** Strip scripts, event handlers, tracking hosts, and non-allowlisted tags. Returns sanitized HTML + issues. */
export function sanitizeConstrainedHtml(input: unknown, path: string): { html: string; issues: CmsIssue[] } {
  const issues: CmsIssue[] = [];
  if (input == null || input === '') return { html: '', issues };
  if (typeof input !== 'string') {
    issues.push({ path, code: 'HTML_NOT_STRING', message: 'body must be a string' });
    return { html: '', issues };
  }
  if (TRACKING_HINT.test(input) || /<script[\s>]/i.test(input) || /javascript:/i.test(input)) {
    issues.push({ path, code: 'UNSAFE_HTML', message: 'scripts, javascript: URLs and tracking snippets are not allowed' });
  }
  // remove script/style/iframe/object/embed entirely
  let html = input
    .replace(/<\s*(script|style|iframe|object|embed|link|meta|base|form|input|button|textarea|select)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(script|style|iframe|object|embed|link|meta|base|form|input|button|textarea|select)[^>]*\/?\s*>/gi, '');
  // drop event-handler / style attributes
  html = html.replace(/\s([a-zA-Z_:][-a-zA-Z0-9_:]*)\s*=\s*(".*?"|'.*?'|[^\s>]+)/g, (m, name: string) => {
    if (FORBIDDEN_ATTR.test(name)) return '';
    if (String(name).toLowerCase() === 'href') {
      const v = m.split('=').slice(1).join('=').trim().replace(/^['"]|['"]$/g, '');
      if (!/^(https:\/\/|\/[a-z0-9/_-]*)/i.test(v)) {
        issues.push({ path, code: 'UNSAFE_HREF', message: 'links must be https:// or a site-relative path' });
        return '';
      }
    }
    return m;
  });
  // unwrap disallowed tags (keep inner text)
  html = html.replace(/<\/?([a-z0-9]+)(\s[^>]*)?>/gi, (full, tag: string) => {
    if (ALLOWED_TAGS.has(tag.toLowerCase())) return full;
    issues.push({ path, code: 'TAG_STRIPPED', message: `tag <${tag}> is not in the constrained template allow-list` });
    return '';
  });
  if (html.length > 20_000) {
    issues.push({ path, code: 'HTML_TOO_LONG', message: 'HTML must be at most 20000 characters' });
    html = html.slice(0, 20_000);
  }
  return { html: html.trim(), issues: issues.filter((i) => i.code !== 'TAG_STRIPPED' || issues.some((x) => x.code === 'UNSAFE_HTML')) };
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const VERTICALS = new Set(['clinic', 'pharmacy', 'lab', 'dental', 'radiology', 'nurse', 'marketplace']);
const SEVERITIES = new Set(['info', 'warning', 'critical']);
const HTTPS_OR_PATH = /^(https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\w./-]*)?|\/[a-z0-9][a-z0-9/_-]*)?$/i;

export interface CmsLocalePayload {
  title?: string;
  summary?: string;
  bodyHtml?: string;
  question?: string;
  answerHtml?: string;
  ctaLabel?: string;
  ctaHref?: string;
  seoTitle?: string;
  seoDescription?: string;
  canonicalPath?: string;
  noindex?: boolean;
  vertical?: string;
  countryCode?: string;
  category?: string;
  priority?: number;
  severity?: string;
  effectiveDate?: string;
}

export interface CmsDocumentPayload {
  locales: Partial<Record<CmsLocale, CmsLocalePayload>>;
  /** Optional constrained page-builder blocks (page types only). */
  blocks?: CmsPageBlock[];
}

const PAGE_TYPES_WITH_BLOCKS: ReadonlySet<CmsContentType> = new Set([
  'MARKETPLACE_PAGE', 'BUSINESS_PAGE', 'VERTICAL_PAGE', 'COUNTRY_PAGE',
]);

/** Validate + normalize a document payload against the constrained template for its type. */
export function validateCmsPayload(type: CmsContentType, raw: unknown): { ok: boolean; issues: CmsIssue[]; payload: CmsDocumentPayload } {
  const issues: CmsIssue[] = [];
  const allowed = new Set(CMS_TEMPLATES[type]);
  const locales: CmsDocumentPayload['locales'] = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, issues: [{ path: 'payload', code: 'PAYLOAD_OBJECT', message: 'payload must be an object with locales.en / locales.ar' }], payload: { locales: {} } };
  }
  let blocks: CmsPageBlock[] | undefined;
  if ('blocks' in (raw as object)) {
    if (!PAGE_TYPES_WITH_BLOCKS.has(type)) {
      issues.push({ path: 'blocks', code: 'BLOCKS_NOT_ALLOWED', message: `page-builder blocks are not allowed on content type ${type}` });
    } else {
      const vb = validatePageBlocks((raw as { blocks?: unknown }).blocks);
      issues.push(...vb.issues);
      if (vb.ok) blocks = vb.blocks;
    }
  }
  const locIn = (raw as { locales?: unknown }).locales;
  if (!locIn || typeof locIn !== 'object' || Array.isArray(locIn)) {
    return { ok: false, issues: [{ path: 'locales', code: 'LOCALES_REQUIRED', message: 'locales.en and/or locales.ar required' }], payload: { locales: {} } };
  }
  for (const locale of CMS_LOCALES) {
    const block = (locIn as Record<string, unknown>)[locale];
    if (block == null) continue;
    if (typeof block !== 'object' || Array.isArray(block)) {
      issues.push({ path: `locales.${locale}`, code: 'LOCALE_OBJECT', message: 'locale block must be an object' });
      continue;
    }
    const out: CmsLocalePayload = {};
    for (const [k, v] of Object.entries(block as Record<string, unknown>)) {
      if (!allowed.has(k)) {
        issues.push({ path: `locales.${locale}.${k}`, code: 'FIELD_NOT_IN_TEMPLATE', message: `field "${k}" is not allowed on template ${type}` });
        continue;
      }
      if (k === 'bodyHtml' || k === 'answerHtml') {
        const { html, issues: hi } = sanitizeConstrainedHtml(v, `locales.${locale}.${k}`);
        issues.push(...hi.filter((i) => i.code !== 'TAG_STRIPPED'));
        if (hi.some((i) => i.code === 'UNSAFE_HTML' || i.code === 'UNSAFE_HREF' || i.code === 'HTML_NOT_STRING')) continue;
        (out as Record<string, unknown>)[k] = html;
        continue;
      }
      if (k === 'noindex') {
        if (typeof v !== 'boolean') issues.push({ path: `locales.${locale}.noindex`, code: 'BOOL_REQUIRED', message: 'noindex must be boolean' });
        else out.noindex = v;
        continue;
      }
      if (k === 'priority') {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 100) issues.push({ path: `locales.${locale}.priority`, code: 'PRIORITY_RANGE', message: 'priority must be 0..100' });
        else out.priority = n;
        continue;
      }
      if (typeof v !== 'string') {
        issues.push({ path: `locales.${locale}.${k}`, code: 'STRING_REQUIRED', message: `${k} must be a string` });
        continue;
      }
      const s = v.trim();
      if (k === 'ctaHref' || k === 'canonicalPath') {
        if (s && !HTTPS_OR_PATH.test(s)) issues.push({ path: `locales.${locale}.${k}`, code: 'BAD_URL', message: `${k} must be https:// or a site-relative path` });
        else (out as Record<string, string>)[k] = s.slice(0, 500);
        continue;
      }
      if (k === 'countryCode') {
        const cc = s.toUpperCase();
        if (!COUNTRY_RE.test(cc)) issues.push({ path: `locales.${locale}.countryCode`, code: 'COUNTRY_CODE', message: 'countryCode must be ISO-3166 alpha-2' });
        else out.countryCode = cc;
        continue;
      }
      if (k === 'vertical') {
        if (!VERTICALS.has(s.toLowerCase())) issues.push({ path: `locales.${locale}.vertical`, code: 'VERTICAL', message: `vertical must be one of ${[...VERTICALS].join(', ')}` });
        else out.vertical = s.toLowerCase();
        continue;
      }
      if (k === 'severity') {
        if (!SEVERITIES.has(s.toLowerCase())) issues.push({ path: `locales.${locale}.severity`, code: 'SEVERITY', message: 'severity must be info|warning|critical' });
        else out.severity = s.toLowerCase();
        continue;
      }
      if (k === 'effectiveDate') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) issues.push({ path: `locales.${locale}.effectiveDate`, code: 'DATE', message: 'effectiveDate must be YYYY-MM-DD' });
        else out.effectiveDate = s;
        continue;
      }
      const max = k === 'seoDescription' || k === 'summary' ? 320 : k === 'question' || k === 'title' || k === 'seoTitle' ? 160 : 120;
      if (s.length > max) issues.push({ path: `locales.${locale}.${k}`, code: 'TOO_LONG', message: `${k} max ${max} characters` });
      else (out as Record<string, string>)[k] = s;
    }
    // required fields per type (at least title or question)
    if (type === 'FAQ') {
      if (!out.question) issues.push({ path: `locales.${locale}.question`, code: 'REQUIRED', message: 'question is required' });
      if (!out.answerHtml) issues.push({ path: `locales.${locale}.answerHtml`, code: 'REQUIRED', message: 'answerHtml is required' });
    } else if (type === 'SEO') {
      if (!out.seoTitle && !out.seoDescription) issues.push({ path: `locales.${locale}`, code: 'REQUIRED', message: 'seoTitle or seoDescription required' });
    } else if (!out.title) {
      issues.push({ path: `locales.${locale}.title`, code: 'REQUIRED', message: 'title is required' });
    }
    locales[locale] = out;
  }
  if (!locales.en && !locales.ar) issues.push({ path: 'locales', code: 'LOCALES_EMPTY', message: 'at least one of locales.en or locales.ar is required' });
  // blocking issues exclude TAG_STRIPPED-only noise (already filtered)
  const blocking = issues.filter((i) => i.code !== 'TAG_STRIPPED');
  return {
    ok: blocking.length === 0,
    issues: blocking,
    payload: { locales, ...(blocks && blocks.length ? { blocks } : {}) },
  };
}

export function assertSlug(slug: unknown): string {
  const s = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
  if (!SLUG_RE.test(s) || s.length < 2 || s.length > 80) {
    throw Object.assign(new Error('slug must be 2..80 kebab-case characters'), { code: 'INVALID_SLUG' });
  }
  return s;
}

export function assertContentType(type: unknown): CmsContentType {
  const t = String(type ?? '').toUpperCase();
  if (!(CMS_CONTENT_TYPES as readonly string[]).includes(t)) {
    throw Object.assign(new Error(`type must be one of ${CMS_CONTENT_TYPES.join(', ')}`), { code: 'INVALID_TYPE' });
  }
  return t as CmsContentType;
}

export function assertSurface(surface: unknown, type: CmsContentType): CmsSurface {
  if (surface == null || surface === '') return defaultSurfaceFor(type);
  const s = String(surface).toLowerCase();
  if (!(CMS_SURFACES as readonly string[]).includes(s)) {
    throw Object.assign(new Error(`surface must be one of ${CMS_SURFACES.join(', ')}`), { code: 'INVALID_SURFACE' });
  }
  return s as CmsSurface;
}

/** Field-level comparison of two locale payloads (for history / review UI). */
export function comparePayloads(a: CmsDocumentPayload, b: CmsDocumentPayload): Array<{ path: string; before: unknown; after: unknown }> {
  const diffs: Array<{ path: string; before: unknown; after: unknown }> = [];
  for (const locale of CMS_LOCALES) {
    const left = (a.locales[locale] ?? {}) as Record<string, unknown>;
    const right = (b.locales[locale] ?? {}) as Record<string, unknown>;
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const k of keys) {
      if (JSON.stringify(left[k] ?? null) !== JSON.stringify(right[k] ?? null)) {
        diffs.push({ path: `locales.${locale}.${k}`, before: left[k] ?? null, after: right[k] ?? null });
      }
    }
  }
  if (stableJson(a.blocks ?? []) !== stableJson(b.blocks ?? [])) {
    diffs.push({ path: 'blocks', before: a.blocks ?? [], after: b.blocks ?? [] });
  }
  return diffs;
}

export function stableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(',')}}`;
}

/** Hub catalogue: existing reused surfaces + this workflow (no second CMS). */
export const CMS_HUB_LINKS = [
  { id: 'seo', path: '/seo', kind: 'existing' as const },
  { id: 'kiorly-plans', path: '/kiorly-plans', kind: 'existing' as const },
  { id: 'landing-pages', path: '/growth/landing-pages', kind: 'existing' as const },
  { id: 'growth-seo', path: '/growth/seo', kind: 'existing' as const },
  { id: 'cms-publish', path: '/control-center/content', kind: 'workflow' as const },
] as const;
