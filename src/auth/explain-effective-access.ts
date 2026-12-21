import {
  LEGACY_BROAD_WORKSPACE_EXCEPTION,
  LEGACY_BROAD_WORKSPACE_ROLES,
  canAccessWorkspace,
  dashboardsOf,
  flagConsoleOf,
  internalRole,
  isPlatformOwner,
  legacyBroadWorkspaceEnabled,
  productScopeOf,
  scopesOf,
  type DashboardKey,
  type FlagConsole,
  type ProductScope,
} from './internal-roles';

export type WorkspaceGrant = {
  workspace: ProductScope;
  granted: boolean;
  /** Roles that independently authorize this workspace via productScope (or platform owner). */
  viaRoles: string[];
  /** True when access exists only because NX-CC-LEGACY-BROAD-WORKSPACE is still ON. */
  viaLegacyBroadException: boolean;
};

export type EffectiveAccessExplanation = {
  roles: string[];
  productScopes: ProductScope[];
  workspaces: WorkspaceGrant[];
  dashboards: Array<{ key: DashboardKey; brand: string; viaRole: string }>;
  flagConsole: FlagConsole | null;
  stepUpRoles: string[];
  legacyBroad: {
    exceptionId: typeof LEGACY_BROAD_WORKSPACE_EXCEPTION.id;
    enabled: boolean;
    matchingRoles: string[];
    retireWhen: string;
  };
  /** Human-readable answers for security review (§35). */
  answers: {
    whyWorkspaces: string[];
    whyStepUp: string[];
  };
};

/**
 * Explain effective Control Center access for a role set without Cartesian expansion:
 * each workspace/dashboard attribution lists the specific roles that grant it.
 */
export function explainEffectiveAccess(
  roles: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): EffectiveAccessExplanation {
  const internal = roles.filter((r) => internalRole(r));
  const productScopes = scopesOf(roles);
  const legacyMatching = roles.filter((r) => (LEGACY_BROAD_WORKSPACE_ROLES as readonly string[]).includes(r));
  const legacyOn = legacyBroadWorkspaceEnabled(env);
  const owner = isPlatformOwner(roles);

  const workspaces = (['global', 'marketplace', 'business'] as const).map((workspace): WorkspaceGrant => {
    const viaRoles = owner
      ? internal.filter((r) => ['platform_owner', 'super_admin'].includes(r))
      : internal.filter((r) => productScopeOf(r) === workspace);
    const viaLegacy = !owner && viaRoles.length === 0 && legacyMatching.length > 0 && legacyOn
      && canAccessWorkspace(roles, workspace, env);
    return {
      workspace,
      granted: canAccessWorkspace(roles, workspace, env),
      viaRoles: viaLegacy ? [] : viaRoles,
      viaLegacyBroadException: !!viaLegacy,
    };
  });

  const dashboards = dashboardsOf(roles).map((d) => ({ key: d.key, brand: d.brand, viaRole: d.role }));
  const stepUpRoles = internal.filter((r) => !!internalRole(r)?.stepUp);
  const whyWorkspaces = workspaces.filter((w) => w.granted).map((w) => {
    if (owner) return `${w.workspace}: platform owner / break-glass (${w.viaRoles.join(', ') || 'platform_owner'})`;
    if (w.viaLegacyBroadException) {
      return `${w.workspace}: temporary ${LEGACY_BROAD_WORKSPACE_EXCEPTION.id} via ${legacyMatching.join(', ')} (retire: ${LEGACY_BROAD_WORKSPACE_EXCEPTION.retireWhen})`;
    }
    return `${w.workspace}: productScope from ${w.viaRoles.join(', ') || '(none)'}`;
  });
  const whyStepUp = stepUpRoles.map((r) => `${r}: department requires fresh MFA step-up (KA-10)`);

  return {
    roles: internal,
    productScopes,
    workspaces,
    dashboards,
    flagConsole: flagConsoleOf(roles),
    stepUpRoles,
    legacyBroad: {
      exceptionId: LEGACY_BROAD_WORKSPACE_EXCEPTION.id,
      enabled: legacyOn,
      matchingRoles: legacyMatching,
      retireWhen: LEGACY_BROAD_WORKSPACE_EXCEPTION.retireWhen,
    },
    answers: { whyWorkspaces, whyStepUp },
  };
}
