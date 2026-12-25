import type { AdapterCapabilities, AdapterHealth, IssueRequest, IssueResult, IssuerAdapter, WalletOperation } from './types';
import {
  WALLET_DEVICE_CLASSES, WALLET_TEMPLATE_IDS,
  type WalletDeviceClass, type WalletResult, type WalletTemplateId,
} from './vocabulary';

export interface WalletKmsSeam {
  sign(params: never): Promise<unknown>;
}

export type WalletIssuerSkeletonKind = 'apple' | 'google' | 'huawei';
export type WalletSkeletonSigningMethod = 'kms_p256' | 'kms_rsa' | 'provider_api' | 'external_secret';

export interface WalletIssuerAdapterConfig {
  readonly issuerId?: string;
  readonly kms?: WalletKmsSeam;
  readonly certificateExpiresAtIso?: string;
  readonly signingMethod?: WalletSkeletonSigningMethod;
  readonly isEnabled?: () => boolean;
  readonly now?: () => number;
}

export const WALLET_PROVIDER_FLAG_KEYS: Readonly<Record<WalletIssuerSkeletonKind, string>> = Object.freeze({
  apple: 'kuxf.wallet_apple',
  google: 'kuxf.wallet_google',
  huawei: 'kuxf.wallet_huawei',
});

export const WALLET_CERTIFICATE_ALERT_DAYS = [60, 30, 14, 7] as const;
export type WalletCertificateAlertBand = 'missing' | 'expired' | 'alert_7' | 'alert_14' | 'alert_30' | 'alert_60' | 'ok';

export function walletCertificateAlert(daysToExpiry: number | undefined): WalletCertificateAlertBand {
  if (daysToExpiry === undefined || !Number.isFinite(daysToExpiry)) return 'missing';
  if (daysToExpiry <= 0) return 'expired';
  if (daysToExpiry <= 7) return 'alert_7';
  if (daysToExpiry <= 14) return 'alert_14';
  if (daysToExpiry <= 30) return 'alert_30';
  if (daysToExpiry <= 60) return 'alert_60';
  return 'ok';
}

const PLANNED_TEMPLATE_IDS = [
  'patient_identity_ref', 'passport_ref', 'appointment', 'membership', 'loyalty', 'provider_identification', 'facility_access', 'event_service',
] as const;

const PROVIDER_SPEC: Readonly<Record<WalletIssuerSkeletonKind, {
  readonly deviceClass: WalletDeviceClass;
  readonly templates: readonly WalletTemplateId[];
  readonly defaultSigning: WalletSkeletonSigningMethod;
}>> = Object.freeze({
  apple: Object.freeze({ deviceClass: 'ios', templates: PLANNED_TEMPLATE_IDS, defaultSigning: 'kms_p256' }),
  google: Object.freeze({ deviceClass: 'android', templates: PLANNED_TEMPLATE_IDS, defaultSigning: 'kms_rsa' }),
  huawei: Object.freeze({ deviceClass: 'huawei', templates: Object.freeze([] as readonly WalletTemplateId[]), defaultSigning: 'provider_api' }),
});

const ISO_EXPIRY_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const REGION_RE = /^[A-Z]{2}$/;
const DAY_MS = 86_400_000;
const VERSIONS = Object.freeze([1]);
const ISSUE_OPS: readonly WalletOperation[] = Object.freeze(['issue' as const]);

interface ParsedCert {
  readonly validIso: boolean;
  readonly expiryMs: number | null;
  readonly iso: string | null;
}

function parseCert(raw: string | undefined): ParsedCert {
  if (raw === undefined) return { validIso: false, expiryMs: null, iso: null };
  if (typeof raw !== 'string' || !ISO_EXPIRY_RE.test(raw)) return { validIso: false, expiryMs: null, iso: null };
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return { validIso: false, expiryMs: null, iso: null };
  return { validIso: true, expiryMs: ms, iso: raw };
}

function createSkeleton(kind: WalletIssuerSkeletonKind, config: WalletIssuerAdapterConfig = {}): IssuerAdapter {
  const spec = PROVIDER_SPEC[kind];
  const cert = parseCert(config.certificateExpiresAtIso);
  const templateSet = new Set<string>(spec.templates);
  const nowFn = (): number => {
    try {
      if (config.now) {
        const n = config.now();
        if (Number.isFinite(n)) return n;
      }
    } catch { /* fall through */ }
    return Date.now();
  };
  const enabled = (): boolean => {
    try {
      return config.isEnabled ? config.isEnabled() !== false : true;
    } catch {
      return false;
    }
  };
  const daysToExpiry = (): number | undefined => {
    if (!cert.validIso || cert.expiryMs === null) return undefined;
    return Math.floor((cert.expiryMs - nowFn()) / DAY_MS);
  };

  const types: AdapterCapabilities['types'] = Object.freeze(
    Object.fromEntries(spec.templates.map((t) => [t, Object.freeze({ versions: VERSIONS, operations: ISSUE_OPS })])),
  );
  const capabilities: AdapterCapabilities = Object.freeze({
    types,
    regions: Object.freeze([] as readonly string[]),
    deviceClasses: Object.freeze([spec.deviceClass]),
    signing: Object.freeze({
      method: config.signingMethod ?? spec.defaultSigning,
      ...(cert.validIso && cert.iso !== null ? { certificateExpiry: cert.iso } : {}),
      rotation: 'manual',
    }),
    evidence: 'FIXTURE_TESTED',
  });

  const adapter: IssuerAdapter = {
    id: kind,
    describe: (): AdapterCapabilities => capabilities,
    health: async (): Promise<AdapterHealth> => {
      const d = daysToExpiry();
      return Object.freeze({
        configured: false,
        ...(d !== undefined ? { certificateDaysToExpiry: d } : {}),
        evidence: 'FIXTURE_TESTED',
      });
    },
    async issue(req: IssueRequest): Promise<WalletResult<IssueResult>> {
      if (
        !req || typeof req !== 'object'
        || typeof req.passId !== 'string' || req.passId.length === 0
        || typeof req.ref !== 'string' || req.ref.length === 0
        || !(WALLET_TEMPLATE_IDS as readonly string[]).includes(req.templateId)
        || !REGION_RE.test(String(req.region))
        || !(WALLET_DEVICE_CLASSES as readonly string[]).includes(req.deviceClass)
        || !Number.isInteger(req.templateVersion) || req.templateVersion < 1
      ) {
        return { ok: false, code: 'INVALID' };
      }
      if (req.deviceClass !== spec.deviceClass) return { ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_CLASS_UNSUPPORTED' };
      if (!templateSet.has(req.templateId) || req.templateVersion !== 1) return { ok: false, code: 'UNSUPPORTED', reason: 'TEMPLATE_UNSUPPORTED' };
      if (!enabled()) return { ok: false, code: 'NOT_CONFIGURED', reason: 'PROVIDER_DISABLED' };
      if (config.certificateExpiresAtIso !== undefined) {
        if (!cert.validIso || cert.expiryMs === null) return { ok: false, code: 'NOT_CONFIGURED', reason: 'CERTIFICATE_INVALID' };
        if (cert.expiryMs <= nowFn()) return { ok: false, code: 'NOT_CONFIGURED', reason: 'CERTIFICATE_EXPIRED' };
      }
      const hasIssuer = typeof config.issuerId === 'string' && config.issuerId.trim().length > 0;
      const hasKms = config.kms !== undefined && typeof (config.kms as { readonly sign?: unknown }).sign === 'function';
      if (!hasIssuer || !hasKms) return { ok: false, code: 'NOT_CONFIGURED', reason: 'ISSUER_NOT_CONFIGURED' };
      return { ok: false, code: 'NOT_CONFIGURED', reason: 'TRANSPORT_UNVERIFIED' };
    },
  };
  return adapter;
}

export function createAppleIssuerAdapter(config: WalletIssuerAdapterConfig = {}): IssuerAdapter {
  return createSkeleton('apple', config);
}

export function createGoogleIssuerAdapter(config: WalletIssuerAdapterConfig = {}): IssuerAdapter {
  return createSkeleton('google', config);
}

export function createHuaweiIssuerAdapter(config: WalletIssuerAdapterConfig = {}): IssuerAdapter {
  return createSkeleton('huawei', config);
}
