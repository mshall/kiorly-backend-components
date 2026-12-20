/**
 * R10-09 / R11-03 — Digital Asset Management for Enterprise CMS (Control Center content hub).
 *
 * Public marketing assets only (no clinical / PHI). Reuses platform ObjectStore + onboarding
 * MalwareScanner port. ClamAV Test adapter is the eng deliverable (fail-closed by default);
 * mock only when CMS_DAM_MALWARE_MODE=mock. Pure rules — no Nest/Prisma.
 */
import { createHash } from 'node:crypto';
import {
  CMS_MEDIA_ALLOWED_MIME,
  CMS_MEDIA_MAX_BYTES,
  CMS_SURFACES,
  type CmsSurface,
  validateCmsMediaMeta,
} from './control-center-cms-publish';
import { CMS_DAM_SCAN_STATUSES, type CmsDamScanStatus } from './control-center-cms-dam-malware';

export const CMS_DAM_STORAGE_PREFIX = 'control-center/cms-dam';
export const CMS_DAM_STORAGE_ENV = 'CONTROL_CENTER_CMS_DAM_STORAGE';
export const CMS_DAM_BUCKET_ENV = 'CONTROL_CENTER_CMS_DAM_S3_BUCKET';

/** Lifecycle status (browse/archive). Quarantine holds non-CLEAN scan outcomes off the public path. */
export const CMS_DAM_STATUSES = ['ACTIVE', 'ARCHIVED', 'QUARANTINED'] as const;
export type CmsDamStatus = (typeof CMS_DAM_STATUSES)[number];

export { CMS_DAM_SCAN_STATUSES };
export type { CmsDamScanStatus };

export const CMS_DAM_PRODUCTS = ['marketplace', 'business', 'shared'] as const;
export type CmsDamProduct = (typeof CMS_DAM_PRODUCTS)[number];

/** Same MIME allow-list as CMS media validate; hard size cap 5 MiB. */
export const CMS_DAM_ALLOWED_MIME = CMS_MEDIA_ALLOWED_MIME;
export const CMS_DAM_MAX_BYTES = CMS_MEDIA_MAX_BYTES;

const FOLDER_RE = /^\/?(?:[a-z0-9]+(?:-[a-z0-9]+)*)(?:\/[a-z0-9]+(?:-[a-z0-9]+)*){0,7}\/?$/;
const TAG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export type DamIssue = { path: string; code: string; message: string };

/** Magic-byte sniff for public DAM MIME (images + PDF). Never trust client Content-Type alone. */
export function sniffDamBytes(buf: Buffer): { sniffed: string; mime: string | null } {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { sniffed: 'jpeg', mime: 'image/jpeg' };
  }
  if (buf.length >= 8 && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return { sniffed: 'png', mime: 'image/png' };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') {
    return { sniffed: 'webp', mime: 'image/webp' };
  }
  if (buf.length >= 6 && buf.subarray(0, 3).toString() === 'GIF') {
    return { sniffed: 'gif', mime: 'image/gif' };
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('hex') === '25504446') {
    return { sniffed: 'pdf', mime: 'application/pdf' };
  }
  // Archives refused (no nested/archive scanning on public DAM path — R11-03).
  if (buf.length >= 4 && buf.subarray(0, 4).toString('hex') === '504b0304') return { sniffed: 'zip', mime: null };
  if (buf.length >= 2 && buf.subarray(0, 2).toString('hex') === '1f8b') return { sniffed: 'gzip', mime: null };
  if (buf.length >= 4 && buf.subarray(0, 4).toString('hex') === '52617221') return { sniffed: 'rar', mime: null };
  if (buf.length >= 6 && buf.subarray(0, 6).toString('hex') === '377abcaf271c') return { sniffed: '7z', mime: null };
  if (buf.length >= 262 && buf.subarray(257, 262).toString() === 'ustar') return { sniffed: 'tar', mime: null };
  // EXE / ELF refused early
  if (buf.length >= 2 && buf.subarray(0, 2).toString('hex') === '4d5a') return { sniffed: 'exe', mime: null };
  if (buf.length >= 4 && buf.subarray(0, 4).toString('hex') === '7f454c46') return { sniffed: 'exe', mime: null };
  return { sniffed: 'unknown', mime: null };
}

/** PDF active-content refusal (JS / Launch / EmbeddedFile) — same posture as onboarding import. */
export function damPdfHasActiveContent(buf: Buffer): boolean {
  if (buf.length < 5 || buf.subarray(0, 4).toString('hex') !== '25504446') return false;
  const head = buf.subarray(0, Math.min(buf.length, 2_000_000)).toString('latin1');
  return /\/(JavaScript|JS|Launch|EmbeddedFile)\b/.test(head);
}

export function decodeStrictBase64(contentBase64: string): { ok: true; bytes: Buffer } | { ok: false; code: string; message: string } {
  const compact = String(contentBase64 ?? '').replace(/\s+/g, '');
  if (!compact) return { ok: false, code: 'EMPTY', message: 'contentBase64 is empty' };
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    return { ok: false, code: 'BASE64_INVALID', message: 'contentBase64 must be strict RFC 4648 base64' };
  }
  const bytes = Buffer.from(compact, 'base64');
  // Round-trip check: Node skips illegal chars; reject drift.
  if (bytes.toString('base64').replace(/=+$/, '') !== compact.replace(/=+$/, '')) {
    return { ok: false, code: 'BASE64_INVALID', message: 'contentBase64 failed round-trip check' };
  }
  return { ok: true, bytes };
}

export function normalizeDamFolder(raw: unknown): { ok: true; folder: string } | { ok: false; issues: DamIssue[] } {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || s === '/') return { ok: true, folder: '/' };
  const normalized = `/${s.replace(/^\/+|\/+$/g, '').toLowerCase()}`;
  if (!FOLDER_RE.test(normalized) || normalized.includes('..')) {
    return { ok: false, issues: [{ path: 'folder', code: 'FOLDER_INVALID', message: 'folder must be kebab path segments under 8 levels' }] };
  }
  return { ok: true, folder: normalized };
}

export function normalizeDamTags(raw: unknown): { ok: true; tags: string[] } | { ok: false; issues: DamIssue[] } {
  if (raw == null) return { ok: true, tags: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, issues: [{ path: 'tags', code: 'TAGS_ARRAY', message: 'tags must be an array of strings' }] };
  }
  if (raw.length > 20) {
    return { ok: false, issues: [{ path: 'tags', code: 'TAGS_TOO_MANY', message: 'at most 20 tags' }] };
  }
  const tags: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const t = String(raw[i] ?? '').trim().toLowerCase();
    if (!TAG_RE.test(t)) {
      return { ok: false, issues: [{ path: `tags[${i}]`, code: 'TAG_INVALID', message: 'tag must be kebab/snake alphanumeric ≤32' }] };
    }
    if (!tags.includes(t)) tags.push(t);
  }
  return { ok: true, tags };
}

export function assertDamProduct(raw: unknown): CmsDamProduct {
  const s = String(raw ?? '').toLowerCase();
  if (!(CMS_DAM_PRODUCTS as readonly string[]).includes(s)) {
    throw Object.assign(new Error(`product must be one of ${CMS_DAM_PRODUCTS.join(', ')}`), { code: 'INVALID_PRODUCT' });
  }
  return s as CmsDamProduct;
}

export function assertDamMarket(raw: unknown): string {
  const m = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!/^[A-Z]{2}$/.test(m)) {
    throw Object.assign(new Error('market must be ISO-3166 alpha-2'), { code: 'INVALID_MARKET' });
  }
  return m;
}

/** product surface for DAM aligns with CMS surfaces (marketplace|business|shared). */
export function damProductToSurface(product: CmsDamProduct): CmsSurface {
  return product as CmsSurface;
}

export function cmsSurfaceIsDamProduct(surface: string): surface is CmsDamProduct {
  return (CMS_SURFACES as readonly string[]).includes(surface) && (CMS_DAM_PRODUCTS as readonly string[]).includes(surface);
}

export type DamUploadValidation = {
  ok: boolean;
  issues: DamIssue[];
  mimeType?: string;
  byteSize?: number;
  filename?: string;
  sha256?: string;
  sniffed?: string;
};

/**
 * Validate upload bytes: MIME allow-list, magic-byte signature, size, clinical refusal,
 * filename hygiene. Malware scan is async and done by the service via MalwareScanner port.
 */
export function validateDamUploadBytes(input: {
  filename?: unknown;
  declaredMime?: unknown;
  bytes: Buffer;
  clinicalAttachment?: unknown;
}): DamUploadValidation {
  const issues: DamIssue[] = [];
  const meta = validateCmsMediaMeta({
    mimeType: input.declaredMime,
    byteSize: input.bytes.length,
    filename: input.filename,
    clinicalAttachment: input.clinicalAttachment,
  });
  issues.push(...meta.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })));

  if (!input.bytes.length) {
    issues.push({ path: 'contentBase64', code: 'EMPTY', message: 'file bytes are empty' });
  } else if (input.bytes.length > CMS_DAM_MAX_BYTES) {
    issues.push({ path: 'byteSize', code: 'SIZE_TOO_LARGE', message: `byteSize must be ≤ ${CMS_DAM_MAX_BYTES}` });
  }

  const { sniffed, mime } = sniffDamBytes(input.bytes);
  if (sniffed === 'zip' || sniffed === 'gzip' || sniffed === 'rar' || sniffed === '7z' || sniffed === 'tar') {
    issues.push({
      path: 'contentBase64',
      code: 'ARCHIVE_FORBIDDEN',
      message: `archive type ${sniffed} is not allowed on the public DAM path`,
    });
  } else if (!mime || !(CMS_DAM_ALLOWED_MIME as readonly string[]).includes(mime)) {
    issues.push({ path: 'contentBase64', code: 'SIGNATURE_REJECTED', message: `file signature ${sniffed} is not an allowed public DAM type` });
  } else if (meta.mimeType && meta.mimeType !== mime) {
    issues.push({ path: 'mimeType', code: 'MIME_MISMATCH', message: `declared mime ${meta.mimeType} does not match signature ${mime}` });
  }

  if (mime === 'application/pdf' && damPdfHasActiveContent(input.bytes)) {
    issues.push({
      path: 'contentBase64',
      code: 'ACTIVE_CONTENT',
      message: 'PDF active content (JavaScript/Launch/EmbeddedFile) is refused for public DAM assets',
    });
  }

  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  const ok = issues.length === 0;
  return {
    ok,
    issues,
    ...(ok
      ? {
          mimeType: mime!,
          byteSize: input.bytes.length,
          filename: meta.filename,
          sha256,
          sniffed,
        }
      : { sniffed, sha256 }),
  };
}

export function damObjectKey(input: {
  product: string;
  market: string;
  assetId: string;
  version: number;
  ext: string;
}): string {
  const ext = input.ext.replace(/^\./, '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
  return `${CMS_DAM_STORAGE_PREFIX}/${input.product}/${input.market}/${input.assetId}/v${input.version}.${ext}`;
}

export function extForMime(mime: string): string {
  switch (mime) {
    case 'image/jpeg': return 'jpg';
    case 'image/png': return 'png';
    case 'image/webp': return 'webp';
    case 'image/gif': return 'gif';
    case 'application/pdf': return 'pdf';
    default: return 'bin';
  }
}

/**
 * Residual / capability note for ops catalogue.
 * ClamAV Test adapter is the eng deliverable (CMS_DAM_MALWARE_MODE=clamav, fail-closed).
 * GuardDuty Malware Protection for S3 remains NEEDS_HUMAN (NH-CMS-DAM-GUARDDUTY).
 */
export const CMS_DAM_MALWARE_RESIDUAL =
  'DAM publication scans via ClamAV Test adapter (CMS_DAM_MALWARE_MODE=clamav; fail-closed when unavailable). MockMalwareScanner is allowed only when CMS_DAM_MALWARE_MODE=mock for isolated tests. GuardDuty Malware Protection for S3 is NEEDS_HUMAN (NH-CMS-DAM-GUARDDUTY) — not wired in this slice.';
