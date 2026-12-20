/**
 * IDP-05 Control Center projection — thin DTO/types mirrored from Passport `@kiorly/idp-provider`
 * (Account PR #67 / `cursor/cc-idp-multi-provider-1a69` @ b90a9c9).
 *
 * Seam (documented): marketplace must not import Account packages (module boundaries).
 * Keep this file narrowly in sync with `@kiorly/idp-provider` public types for modes,
 * backends, and the capability summary. Passport remains the branded IdP governance SoR;
 * this module is a Control Center read/ops shell over a local projection until IDP-08
 * wires live Admin/OIDC probes.
 *
 * Founder rules: Cognito + Keycloak both supported; default COGNITO_ONLY; no forced cutover;
 * no silent failover; no Terraform/cloud credentials or shell access embedded here.
 */

export type IdpBackendKind = 'cognito' | 'keycloak';

/** Operating modes (IDP-04) — mirrored. Default keeps Cognito continuation. */
export type IdpOperatingMode =
  | 'COGNITO_ONLY'
  | 'KEYCLOAK_ONLY'
  | 'COEXISTENCE'
  | 'MIGRATION_IN_PROGRESS'
  | 'ROLLBACK_IN_PROGRESS';

export const DEFAULT_IDP_OPERATING_MODE: IdpOperatingMode = 'COGNITO_ONLY';

export type CapabilitySupport = 'native' | 'compensating' | 'unsupported' | 'partial';

export type IdpCapability =
  | 'auth_initiation'
  | 'oidc_discovery'
  | 'auth_code_pkce'
  | 'token_validation'
  | 'jwks'
  | 'refresh'
  | 'logout'
  | 'session_revocation'
  | 'session_list'
  | 'backchannel_logout_native'
  | 'provisioning'
  | 'activation'
  | 'suspension'
  | 'recovery'
  | 'mfa_enroll'
  | 'mfa_verify'
  | 'step_up'
  | 'federation_external_mapping'
  | 'migration_eligibility'
  | 'health_checks'
  | 'capability_discovery'
  | 'phone_otp_custom_auth'
  | 'admin_user_export'
  | 'scim_inbound';

export interface CapabilityEntry {
  capability: IdpCapability;
  support: CapabilitySupport;
  notes: string;
}

/** Non-secret provider endpoint summary for Control Center. */
export interface ProviderEndpointSummary {
  kind: IdpBackendKind;
  /** Issuer URL when configured; never invent production host literals (ADR-059). */
  issuer: string | null;
  enabled: boolean;
  poolOrRealm: string | null;
  region: string | null;
  /** Secret REFERENCE only (env: / aws-sm: / huawei-csms:) — never plaintext. */
  clientSecretRef: string | null;
}

export interface MultiProviderConfigSummary {
  schemaVersion: 1;
  defaultOperatingMode: IdpOperatingMode;
  /** Resolved environment key for this projection (local | test | …). */
  environment: string;
  operatingMode: IdpOperatingMode;
  primary: IdpBackendKind;
  secondary: IdpBackendKind | null;
  silentFailoverOnAuthFailure: false;
  providers: ProviderEndpointSummary[];
  trustedIssuers: string[];
  audiences: string[];
  notes: string[];
  /** Pointer to Passport package / Account docs. */
  contractSeam: {
    package: '@kiorly/idp-provider';
    accountRef: 'mshall/kiorly-account#67';
    accountSha: 'b90a9c9';
    docs: 'Docs/MULTI_PROVIDER_IDENTITY.md (Account) · Docs/CONTROL_CENTER.md (Marketplace IDP-05)';
  };
}

/** Directed edges of allowed operating-mode changes (IDP-04; operator-driven; never auto). */
export const ALLOWED_MODE_TRANSITIONS: ReadonlyArray<readonly [IdpOperatingMode, IdpOperatingMode]> = [
  ['COGNITO_ONLY', 'COEXISTENCE'],
  ['COEXISTENCE', 'MIGRATION_IN_PROGRESS'],
  ['COEXISTENCE', 'COGNITO_ONLY'],
  ['COEXISTENCE', 'KEYCLOAK_ONLY'],
  ['MIGRATION_IN_PROGRESS', 'KEYCLOAK_ONLY'],
  ['MIGRATION_IN_PROGRESS', 'ROLLBACK_IN_PROGRESS'],
  ['MIGRATION_IN_PROGRESS', 'COEXISTENCE'],
  ['ROLLBACK_IN_PROGRESS', 'COEXISTENCE'],
  ['ROLLBACK_IN_PROGRESS', 'COGNITO_ONLY'],
  ['KEYCLOAK_ONLY', 'ROLLBACK_IN_PROGRESS'],
  ['KEYCLOAK_ONLY', 'COEXISTENCE'],
] as const;

const MODE_EDGE_SET = new Set(ALLOWED_MODE_TRANSITIONS.map(([a, b]) => `${a}->${b}`));

export function isValidModeTransition(from: IdpOperatingMode, to: IdpOperatingMode): boolean {
  if (from === to) return true;
  return MODE_EDGE_SET.has(`${from}->${to}`);
}

export function resolvePrimaryProvider(mode: IdpOperatingMode): IdpBackendKind {
  switch (mode) {
    case 'COGNITO_ONLY':
    case 'ROLLBACK_IN_PROGRESS':
    case 'COEXISTENCE':
    case 'MIGRATION_IN_PROGRESS':
      return 'cognito';
    case 'KEYCLOAK_ONLY':
      return 'keycloak';
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

export function resolveSecondaryProvider(mode: IdpOperatingMode): IdpBackendKind | null {
  switch (mode) {
    case 'COGNITO_ONLY':
    case 'KEYCLOAK_ONLY':
      return null;
    case 'COEXISTENCE':
    case 'MIGRATION_IN_PROGRESS':
    case 'ROLLBACK_IN_PROGRESS':
      return 'keycloak';
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

/** Honest capability highlights (not full parity). Full matrix lives in `@kiorly/idp-provider`. */
export const CAPABILITY_HIGHLIGHTS: Record<IdpBackendKind, CapabilityEntry[]> = {
  cognito: [
    { capability: 'phone_otp_custom_auth', support: 'native', notes: 'CUSTOM_AUTH + OTP sender' },
    { capability: 'backchannel_logout_native', support: 'unsupported', notes: 'Passport @kiorly/backchannel compensates' },
    { capability: 'health_checks', support: 'native', notes: 'DescribeUserPool / discovery GET' },
    { capability: 'oidc_discovery', support: 'native', notes: 'User-pool domain well-known' },
  ],
  keycloak: [
    { capability: 'phone_otp_custom_auth', support: 'partial', notes: 'Needs custom authenticator SPI' },
    { capability: 'backchannel_logout_native', support: 'native', notes: 'OIDC back-channel logout' },
    { capability: 'health_checks', support: 'native', notes: 'Health + realm discovery' },
    { capability: 'oidc_discovery', support: 'native', notes: 'Realm well-known' },
  ],
};

/**
 * Local non-secret projection for Control Center. Issuers come from env refs only —
 * never hardcode production hosts (ADR-059). Keycloak stays registered but disabled by default.
 */
export function buildMultiProviderConfigSummary(env: NodeJS.ProcessEnv = process.env): MultiProviderConfigSummary {
  const environment = (env.KX_ENV ?? env.NODE_ENV ?? 'local').toLowerCase() === 'production' ? 'production' : 'local';
  const cognitoIssuer = (env.IDP_COGNITO_ISSUER ?? env.PASSPORT_ISSUER ?? '').trim() || null;
  const keycloakIssuer = (env.IDP_KEYCLOAK_ISSUER ?? '').trim() || null;
  const mode = DEFAULT_IDP_OPERATING_MODE;
  const localIssuer = 'http://localhost:4400';
  return {
    schemaVersion: 1,
    defaultOperatingMode: DEFAULT_IDP_OPERATING_MODE,
    environment,
    operatingMode: mode,
    primary: resolvePrimaryProvider(mode),
    secondary: resolveSecondaryProvider(mode),
    silentFailoverOnAuthFailure: false,
    providers: [
      {
        kind: 'cognito',
        issuer: cognitoIssuer ?? (environment === 'local' ? localIssuer : null),
        enabled: true,
        poolOrRealm: (env.IDP_COGNITO_USER_POOL_ID ?? '').trim() || null,
        region: (env.IDP_COGNITO_REGION ?? '').trim() || null,
        clientSecretRef: (env.IDP_COGNITO_CLIENT_SECRET_REF ?? 'env:KX_COGNITO_CLIENT_SECRET').trim(),
      },
      {
        kind: 'keycloak',
        issuer: keycloakIssuer ?? (environment === 'local' ? 'http://127.0.0.1:8088/realms/kiorly-consumer' : null),
        enabled: false,
        poolOrRealm: (env.IDP_KEYCLOAK_REALM ?? '').trim() || null,
        region: null,
        clientSecretRef: (env.IDP_KEYCLOAK_CLIENT_SECRET_REF ?? 'huawei-csms:/kiorly/eg/passport/keycloak-client').trim(),
      },
    ],
    trustedIssuers: [cognitoIssuer, environment === 'local' ? localIssuer : null].filter((x): x is string => !!x),
    audiences: ['kiorex-api'],
    notes: [
      'Cognito continues until a separately approved migration (no forced cutover).',
      'Keycloak is supported but disabled by default in this projection.',
      'Live OIDC probe and bidirectional migration engine are IDP-08 (not this shell).',
      'No cloud credentials or shell access are exposed through Control Center.',
    ],
    contractSeam: {
      package: '@kiorly/idp-provider',
      accountRef: 'mshall/kiorly-account#67',
      accountSha: 'b90a9c9',
      docs: 'Docs/MULTI_PROVIDER_IDENTITY.md (Account) · Docs/CONTROL_CENTER.md (Marketplace IDP-05)',
    },
  };
}
