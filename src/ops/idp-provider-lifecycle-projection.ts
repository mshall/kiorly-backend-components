import type { ProviderLifecycleRecord, IdpProviderLifecycleState } from './idp-provider-lifecycle';
import type { PassportIdpConfigRow } from './passport-idp-control-plane.client';

/** Passport provider-config states → IDP-07 projection (Passport is SoR). */
const PASSPORT_STATE_MAP: Record<string, IdpProviderLifecycleState | null> = {
  DRAFT: 'DRAFT',
  VALIDATED: 'VALIDATED',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  APPROVED: 'APPROVED',
  ACTIVE: 'ACTIVE',
  PAUSED: 'ACTIVE',
  SUPERSEDED: 'SUPERSEDED',
  REJECTED: 'REJECTED',
  ROLLED_BACK: 'ROLLED_BACK',
};

export function mapPassportConfigToLifecycle(row: PassportIdpConfigRow): ProviderLifecycleRecord {
  const mapped = PASSPORT_STATE_MAP[row.state] ?? null;
  const state: IdpProviderLifecycleState = mapped ?? 'DRAFT';
  const note =
    row.state === 'PAUSED'
      ? 'Paused in Passport (still treated as active for Control Center projection)'
      : null;
  return {
    id: row.id,
    provider: row.provider === 'keycloak' ? 'keycloak' : 'cognito',
    revision: row.revision,
    state,
    makerSub: row.makerSub,
    checkerSub: row.checkerSub,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : new Date().toISOString(),
    updatedBy: row.checkerSub ?? row.makerSub ?? 'passport',
    note,
  };
}

export function lifecycleFromPassportConfigs(configs: PassportIdpConfigRow[]): ProviderLifecycleRecord[] {
  return configs
    .map(mapPassportConfigToLifecycle)
    .sort((a, b) => a.provider.localeCompare(b.provider) || b.revision - a.revision || a.id.localeCompare(b.id));
}