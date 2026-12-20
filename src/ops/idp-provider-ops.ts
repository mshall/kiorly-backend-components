/**
 * IDP-05 Identity Provider Management Center — pure enablement + projection helpers (no Nest).
 *
 * OFF unless CONTROL_CENTER_IDENTITY_PROVIDERS_ENABLED=true.
 * Mutations also honour CONTROL_CENTER_ADMIN_WRITES_ENABLED (emergency gate inventory).
 */

import { controlCenterCapabilityDenial } from './control-center-enablement';
import {
  buildMultiProviderConfigSummary,
  CAPABILITY_HIGHLIGHTS,
  type MultiProviderConfigSummary,
} from './idp-provider-contract';
import {
  hasIdentityProviderPermission,
  IDENTITY_PROVIDER_PERMISSIONS,
  type IdentityProviderPermission,
  type IdpPrincipal,
} from './idp-provider-permissions';
import {
  type IdpProviderLifecycleState,
  type ProviderLifecycleRecord,
} from './idp-provider-lifecycle';

export const IDP_PROVIDER_OPS_ENABLE_ENV = 'CONTROL_CENTER_IDENTITY_PROVIDERS_ENABLED';

/** OFF by default — high-risk IdP ops surface. */
export function identityProviderOpsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[IDP_PROVIDER_OPS_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function identityProviderOpsDenial(
  env: NodeJS.ProcessEnv = process.env,
): { code: 'FEATURE_DISABLED'; key: string; scope: 'env'; message: string } | null {
  if (identityProviderOpsEnabled(env)) return null;
  return {
    code: 'FEATURE_DISABLED',
    key: IDP_PROVIDER_OPS_ENABLE_ENV,
    scope: 'env',
    message: `Identity Provider Management Center is off (set ${IDP_PROVIDER_OPS_ENABLE_ENV}=true to enable)`,
  };
}

/** Mutations freeze when admin-writes kill switch is off. */
export function identityProviderMutationDenial(
  env: NodeJS.ProcessEnv = process.env,
): ReturnType<typeof controlCenterCapabilityDenial> {
  return controlCenterCapabilityDenial('adminWrites', env);
}

export type IdpOpsCapabilities = {
  read: boolean;
  configure: boolean;
  validate: boolean;
  migrationPlan: boolean;
  migrationApply: boolean;
  rollbackPlan: boolean;
  rollbackExecute: boolean;
  auditRead: boolean;
};

export function idpOpsCapabilities(principal: IdpPrincipal): IdpOpsCapabilities {
  const has = (p: IdentityProviderPermission) => hasIdentityProviderPermission(principal, p);
  return {
    read: has(IDENTITY_PROVIDER_PERMISSIONS.READ),
    configure: has(IDENTITY_PROVIDER_PERMISSIONS.CONFIGURE),
    validate: has(IDENTITY_PROVIDER_PERMISSIONS.VALIDATE),
    migrationPlan: has(IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_PLAN),
    migrationApply: has(IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_APPLY),
    rollbackPlan: has(IDENTITY_PROVIDER_PERMISSIONS.ROLLBACK_PLAN),
    rollbackExecute: has(IDENTITY_PROVIDER_PERMISSIONS.ROLLBACK_EXECUTE),
    auditRead: has(IDENTITY_PROVIDER_PERMISSIONS.AUDIT_READ),
  };
}

/** Permission required for a lifecycle target (scaffolding map). */
export function permissionForLifecycleTarget(to: IdpProviderLifecycleState): IdentityProviderPermission {
  switch (to) {
    case 'PENDING_VALIDATION':
    case 'VALIDATED':
    case 'DRAFT':
      return IDENTITY_PROVIDER_PERMISSIONS.VALIDATE;
    case 'PENDING_APPROVAL':
    case 'APPROVED':
    case 'REJECTED':
    case 'SUPERSEDED':
      return IDENTITY_PROVIDER_PERMISSIONS.CONFIGURE;
    case 'ACTIVE':
      return IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_APPLY;
    case 'ROLLBACK_PENDING':
      return IDENTITY_PROVIDER_PERMISSIONS.ROLLBACK_PLAN;
    case 'ROLLBACK_IN_PROGRESS':
    case 'ROLLED_BACK':
      return IDENTITY_PROVIDER_PERMISSIONS.ROLLBACK_EXECUTE;
    default: {
      const _exhaustive: never = to;
      return _exhaustive;
    }
  }
}

export type IdpProviderOpsHub = {
  evidence: 'BUILT';
  enabled: boolean;
  summary: MultiProviderConfigSummary;
  capabilities: typeof CAPABILITY_HIGHLIGHTS;
  caller: IdpOpsCapabilities;
  lifecycle: ProviderLifecycleRecord[];
  stubs: {
    configuration: { path: string; status: 'STUB' | 'WIRED' | 'PARTIAL' };
    migrationCenter: { path: string; status: 'STUB' | 'WIRED' | 'PARTIAL'; engine: 'IDP-08' };
    securityHealth: { path: string; status: 'STUB' | 'WIRED' | 'PARTIAL'; oidcProbe: 'NOT_WIRED' | 'PASSPORT_CP' };
  };
  governance: {
    makerChecker: true;
    booleanToggleActivation: false;
    cognitoForcedCutover: false;
    productSupersAutoGrant: false;
  };
};

export function buildDefaultLifecycleProjection(nowIso: string): ProviderLifecycleRecord[] {
  return [
    {
      id: 'idp-cfg-cognito-1',
      provider: 'cognito',
      revision: 1,
      state: 'ACTIVE',
      makerSub: null,
      checkerSub: null,
      updatedAt: nowIso,
      updatedBy: 'system',
      note: 'Default Cognito continuation — Wave 1 projection (not a live Admin apply)',
    },
    {
      id: 'idp-cfg-keycloak-1',
      provider: 'keycloak',
      revision: 1,
      state: 'DRAFT',
      makerSub: null,
      checkerSub: null,
      updatedAt: nowIso,
      updatedBy: 'system',
      note: 'Keycloak registered but not activated — no forced cutover',
    },
  ];
}

export function buildIdpProviderOpsHub(
  principal: IdpPrincipal,
  lifecycle: ProviderLifecycleRecord[],
  env: NodeJS.ProcessEnv = process.env,
): IdpProviderOpsHub {
  return {
    evidence: 'BUILT',
    enabled: identityProviderOpsEnabled(env),
    summary: buildMultiProviderConfigSummary(env),
    capabilities: CAPABILITY_HIGHLIGHTS,
    caller: idpOpsCapabilities(principal),
    lifecycle,
    stubs: {
      configuration: { path: '/control-center/identity-providers/configuration', status: 'STUB' },
      migrationCenter: {
        path: '/control-center/identity-providers/migration',
        status: 'STUB',
        engine: 'IDP-08',
      },
      securityHealth: {
        path: '/control-center/identity-providers/security',
        status: 'STUB',
        oidcProbe: 'NOT_WIRED',
      },
    },
    governance: {
      makerChecker: true,
      booleanToggleActivation: false,
      cognitoForcedCutover: false,
      productSupersAutoGrant: false,
    },
  };
}
