/**
 * R11-12 / R10-10 — public delivery rules for approved CLEAN CMS DAM media.
 *
 * Pure helpers (no Nest / Prisma). Quarantine, non-CLEAN, archived, and clinical
 * attachments never mint a public URL. Hosted CDN remains UNVERIFIED; purge uses
 * the existing CdnPurgePort and fails closed when the distribution id is unset.
 */
import { damIsPubliclyAuthorized } from './control-center-cms-dam-malware';

export const CMS_DAM_CDN_BASE_ENV = 'CMS_DAM_CDN_BASE_URL';
export const CMS_DAM_PUBLIC_PATH_PREFIX = '/api/v1/public/cms-dam';

/** Long-lived cache for versioned CLEAN bytes (immutable per version). */
export const DAM_PUBLIC_BYTES_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** Short cache for public metadata; replacement / archive must not stick. */
export const DAM_PUBLIC_META_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=300';
export const DAM_PUBLIC_DENY_CACHE_CONTROL = 'no-store';

export type DamPublicEligibilityInput = {
  scanStatus?: string | null;
  status?: string | null;
  clinicalAttachment?: unknown;
};

/** Only CLEAN + ACTIVE marketing assets may be delivered publicly. */
export function damPublicDeliveryEligible(input: DamPublicEligibilityInput): boolean {
  if (input.clinicalAttachment === true || input.clinicalAttachment === 'true' || input.clinicalAttachment === 1) {
    return false;
  }
  if (!damIsPubliclyAuthorized(input.scanStatus)) return false;
  return input.status === 'ACTIVE';
}

export function damPublicVersionSegment(version: unknown): number {
  const n = typeof version === 'number' ? version : Number(version);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

/** Version-aware origin path (CDN cache key changes when currentVersion changes). */
export function damPublicDeliveryPath(assetId: string, version: unknown): string {
  const id = encodeURIComponent(String(assetId ?? '').trim());
  const v = damPublicVersionSegment(version);
  return `${CMS_DAM_PUBLIC_PATH_PREFIX}/${id}/v/${v}`;
}

export function damPublicMetadataPath(assetId: string): string {
  return `${CMS_DAM_PUBLIC_PATH_PREFIX}/${encodeURIComponent(String(assetId ?? '').trim())}`;
}

/**
 * Resolve origin / CDN base for public URL minting.
 * Prefer CMS_DAM_CDN_BASE_URL when set; otherwise PUBLIC_BASE_URL (API origin).
 * Empty → relative path (still resolvable on the same host).
 */
export function damPublicDeliveryBase(env: NodeJS.ProcessEnv = process.env): string {
  const cdn = String(env[CMS_DAM_CDN_BASE_ENV] ?? '').trim().replace(/\/+$/, '');
  if (cdn) return cdn;
  return String(env.PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/, '');
}

/**
 * Mint a version-aware public URL only for CLEAN + ACTIVE marketing assets.
 * Returns null for quarantine / non-CLEAN / archived / clinical.
 */
export function damResolvePublicDeliveryUrl(input: DamPublicEligibilityInput & {
  assetId: string;
  version?: unknown;
  publicBaseUrl?: string | null;
}): string | null {
  if (!damPublicDeliveryEligible(input)) return null;
  const id = String(input.assetId ?? '').trim();
  if (!id || !/^cmsa_[A-Za-z0-9_-]+$/.test(id)) return null;
  const path = damPublicDeliveryPath(id, input.version ?? 1);
  const base = String(input.publicBaseUrl ?? damPublicDeliveryBase()).replace(/\/+$/, '');
  if (!base) return path;
  return `${base}${path}`;
}

export function damPublicPurgePaths(assetId: string, versions: readonly number[]): string[] {
  const id = String(assetId ?? '').trim();
  if (!id) return [];
  const paths = new Set<string>([
    damPublicMetadataPath(id),
    `${CMS_DAM_PUBLIC_PATH_PREFIX}/${encodeURIComponent(id)}/file`,
  ]);
  for (const v of versions) {
    paths.add(damPublicDeliveryPath(id, v));
  }
  return [...paths];
}

export function damPublicBytesCacheControl(eligible: boolean): string {
  return eligible ? DAM_PUBLIC_BYTES_CACHE_CONTROL : DAM_PUBLIC_DENY_CACHE_CONTROL;
}

export function damPublicMetaCacheControl(eligible: boolean): string {
  return eligible ? DAM_PUBLIC_META_CACHE_CONTROL : DAM_PUBLIC_DENY_CACHE_CONTROL;
}

/** Safe public image src: origin DAM path or https URL whose path is the DAM public prefix. */
export function damPublicImageSrcAllowed(src: unknown): src is string {
  if (typeof src !== 'string') return false;
  const s = src.trim();
  if (!s || s.length > 500) return false;
  if (s.startsWith(`${CMS_DAM_PUBLIC_PATH_PREFIX}/`)) return /^\/api\/v1\/public\/cms-dam\/cmsa_[A-Za-z0-9_-]+\/v\/\d+$/.test(s);
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return /^\/api\/v1\/public\/cms-dam\/cmsa_[A-Za-z0-9_-]+\/v\/\d+$/.test(u.pathname);
  } catch {
    return false;
  }
}

export type CmsDamCdnCapability = {
  purgeMode: 'mock' | 'real';
  distributionConfigured: boolean;
  failClosed: boolean;
  residual: string;
  needsHuman: string[];
};

/**
 * CDN purge capability for DAM. Real mode without a distribution id is fail-closed
 * (CdnPurgePort returns NOT_CONFIGURED). Hosted CDN delivery is never claimed PASS here.
 */
export function cmsDamCdnCapability(env: NodeJS.ProcessEnv = process.env): CmsDamCdnCapability {
  const purgeMode = String(env.SITE_CDN_PURGE_MODE ?? 'mock').trim() === 'real' ? 'real' : 'mock';
  const distributionId = String(env.SITE_CDN_DISTRIBUTION_ID ?? '').trim();
  const distributionConfigured = /^[A-Z0-9]{8,32}$/.test(distributionId);
  const failClosed = purgeMode === 'real' && !distributionConfigured;
  return {
    purgeMode,
    distributionConfigured,
    failClosed,
    residual: failClosed || purgeMode === 'mock'
      ? 'CDN purge uses createCdnPurgePort. Mock records locally; real mode without SITE_CDN_DISTRIBUTION_ID is NOT_CONFIGURED (fail closed). Hosted CDN delivery remains UNVERIFIED — do not claim PASS.'
      : 'CDN distribution id is set; hosted purge still UNVERIFIED until a Test-host invalidation is observed.',
    needsHuman: ['CDN purge'],
  };
}

export const CMS_DAM_DELIVERY_RESIDUAL =
  'R11-12 public DAM delivery serves CLEAN ACTIVE marketing assets only (version-aware URLs, Cache-Control, alt metadata). GuardDuty Malware Protection for S3 remains NEEDS_HUMAN (NH-CMS-DAM-GUARDDUTY). Hosted CDN PASS is UNVERIFIED.';
