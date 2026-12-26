// Verbatim copies of every hand-written canonical JSON function found on origin/main on 27 Dec 2026 (W607), kept ONLY so the
// differential suite can prove byte equality (or list the differences) against the shared implementation. Never import this from product code.
// Sources: Clinic f2c7428d2, Marketplace c0007b1a, Provider 5ddaa42, this package c90df74. Only the function names were made unique.
/* eslint-disable */
const isObjMkt = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isObjProv = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Clinic apps/api/src/enterprise-org/policy-publish.core.ts
export function clinicPolicyPublish(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(clinicPolicyPublish).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${clinicPolicyPublish(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// Clinic apps/api/src/feature-flags/kiorly-flag-snapshot.ts (also re-implemented as a golden reference in this package's flag-snapshot contract spec)
export function clinicFlagSnapshot(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => clinicFlagSnapshot(v ?? null)).join(",")}]`;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${clinicFlagSnapshot(rec[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// Clinic apps/api/src/growth/acquisition-contract.ts
export function clinicAcquisition(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string": return JSON.stringify(value);
    case "boolean": return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : clinicAcquisition(v))).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${clinicAcquisition(obj[k])}`).join(",")}}`;
    }
    default: throw new TypeError(`canonicalJson: unsupported ${typeof value}`);
  }
}

// Clinic apps/api/src/kiorly/commercial-policy.ts
export function clinicCommercialPolicy(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(clinicCommercialPolicy).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${clinicCommercialPolicy(o[k])}`).join(",")}}`;
}

// Clinic apps/api/src/nurse/vertical-v1.service.ts
export function clinicNurseVertical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(clinicNurseVertical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${clinicNurseVertical(o[k])}`).join(",")}}`;
}

// Marketplace apps/api/src/diagnostics/lab-orders.service.ts
export function marketplaceLabOrders(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(marketplaceLabOrders).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().filter((k) => (v as any)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${marketplaceLabOrders((v as any)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

// Marketplace apps/api/src/seo-settings/seo-settings.schema.ts (named stableJson)
export function marketplaceSeoStableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(marketplaceSeoStableJson).join(',')}]`;
  if (isObjMkt(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${marketplaceSeoStableJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

// Provider apps/api/src/provider-sites/site-model.ts (sortDeep + JSON.stringify)
function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (isObjProv(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep(v[k])]));
  return v;
}
export const providerSiteModel = (m: unknown): string => JSON.stringify(sortDeep(m));

// This package src/country-policy/country-policy-audit.ts
export function bcCountryPolicyAudit(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(bcCountryPolicyAudit).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${bcCountryPolicyAudit(o[k])}`).join(',')}}`;
}

// This package src/enterprise-ops/governed-action.ts
export function bcGovernedAction(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(bcGovernedAction).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${bcGovernedAction(o[k])}`).join(',')}}`;
}

// This package src/ops/idp-payload-digest.ts
export function bcIdpPayloadDigest(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(bcIdpPayloadDigest).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${bcIdpPayloadDigest(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

// This package src/sync-contract/fingerprint.ts
export function bcSyncFingerprint(value: unknown, depth = 0): string {
  if (depth > 64) throw new Error('SYNC_FINGERPRINT_TOO_DEEP');
  if (value === null || value === undefined) return 'null';
  switch (typeof value) {
    case 'string': return JSON.stringify(value);
    case 'boolean': return value ? 'true' : 'false';
    case 'number': if (!Number.isFinite(value)) throw new Error('SYNC_FINGERPRINT_NUMBER'); return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v) => bcSyncFingerprint(v, depth + 1)).join(',')}]`;
      const o = value as Record<string, unknown>;
      return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${bcSyncFingerprint(o[k], depth + 1)}`).join(',')}}`;
    }
    default: throw new Error('SYNC_FINGERPRINT_TYPE');
  }
}

// This package src/ops/control-center-cms-publish.ts (named stableJson)
export function bcCmsPublishStableJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(bcCmsPublishStableJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${bcCmsPublishStableJson(o[k])}`).join(',')}}`;
}

// This package src/passport-v2-g1/sdk/idempotency.ts (named stableStringify)
export function bcIdempotencyStableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(bcIdempotencyStableStringify).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${bcIdempotencyStableStringify((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

export const LEGACY_COPIES: ReadonlyArray<{ id: string; repo: string; path: string; fn: (v: unknown) => string }> = [
  { id: 'clinicPolicyPublish', repo: 'Clinic', path: 'apps/api/src/enterprise-org/policy-publish.core.ts', fn: clinicPolicyPublish },
  { id: 'clinicFlagSnapshot', repo: 'Clinic', path: 'apps/api/src/feature-flags/kiorly-flag-snapshot.ts', fn: clinicFlagSnapshot },
  { id: 'clinicAcquisition', repo: 'Clinic', path: 'apps/api/src/growth/acquisition-contract.ts', fn: clinicAcquisition },
  { id: 'clinicCommercialPolicy', repo: 'Clinic', path: 'apps/api/src/kiorly/commercial-policy.ts', fn: clinicCommercialPolicy },
  { id: 'clinicNurseVertical', repo: 'Clinic', path: 'apps/api/src/nurse/vertical-v1.service.ts', fn: clinicNurseVertical },
  { id: 'marketplaceLabOrders', repo: 'Marketplace', path: 'apps/api/src/diagnostics/lab-orders.service.ts', fn: marketplaceLabOrders },
  { id: 'marketplaceSeoStableJson', repo: 'Marketplace', path: 'apps/api/src/seo-settings/seo-settings.schema.ts', fn: marketplaceSeoStableJson },
  { id: 'providerSiteModel', repo: 'Provider', path: 'apps/api/src/provider-sites/site-model.ts', fn: providerSiteModel },
  { id: 'bcCountryPolicyAudit', repo: 'backend-components', path: 'src/country-policy/country-policy-audit.ts', fn: bcCountryPolicyAudit },
  { id: 'bcGovernedAction', repo: 'backend-components', path: 'src/enterprise-ops/governed-action.ts', fn: bcGovernedAction },
  { id: 'bcIdpPayloadDigest', repo: 'backend-components', path: 'src/ops/idp-payload-digest.ts', fn: bcIdpPayloadDigest },
  { id: 'bcSyncFingerprint', repo: 'backend-components', path: 'src/sync-contract/fingerprint.ts', fn: (v) => bcSyncFingerprint(v) },
  { id: 'bcCmsPublishStableJson', repo: 'backend-components', path: 'src/ops/control-center-cms-publish.ts', fn: bcCmsPublishStableJson },
  { id: 'bcIdempotencyStableStringify', repo: 'backend-components', path: 'src/passport-v2-g1/sdk/idempotency.ts', fn: bcIdempotencyStableStringify },
];
