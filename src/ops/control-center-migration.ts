/**
 * Control Center account migration helpers (dry-run + apply preflight). Pure functions — no Nest/Prisma.
 * Passport role grants remain the system of record; this only proposes mappings for founder review.
 *
 * SEC-04: generalized persistent role migration beyond blind `super_admin` → `platform_owner`.
 * Legacy broad families (`ops_admin` / `finance` / `support` / `growth_admin`) get exact structured
 * assignment bindings (product / country / vertical / org / tenant / resource / permissions /
 * effectivity / env / version). Historical Super Admins are NOT auto-converted into unrestricted
 * Platform Owner — only founder-named holders. Last Platform Owner is protected.
 *
 * Apply payload validation (R-17, CC-SUP-001 / Account #59) stays in parity with Passport
 * `planMigrationApply`: a Passport-issued MigrationApproval id + full mappings digest + mappings,
 * MAPPINGS_TOO_LARGE cap. Authorisation itself is the server-side approval record in Passport;
 * a digest alone (the old FOUNDER-<digest> ref) is refused. Do not rebuild that path — call it.
 *
 * CONTROL_CENTER_LEGACY_BROAD_WORKSPACE is founder activation — this module never flips it.
 */

import { createHash } from 'node:crypto';
import {
  canAccessWorkspace,
  dashboardsOf,
  financeScopesOf,
  internalRole,
  LEGACY_BROAD_WORKSPACE_EXCEPTION,
  legacyBroadWorkspaceEnabled,
  productScopeOf,
  type ProductScope,
} from '../auth/auth-public';
import { endMarketplaceAccess, type AccessEndResult } from './control-center-offboard-access';
import { controlCenterCapabilityDenial } from './control-center-enablement';

type ControlWorkspace = ProductScope;

const CONTROL_SUPERS = new Set(['super_admin', 'platform_owner', 'marketplace_super_admin', 'business_super_admin']);
const PRODUCT_SUPERS = new Set(['marketplace_super_admin', 'business_super_admin']);
const BREAK_GLASS = new Set(['platform_owner', 'super_admin']);

/** Roles that currently receive NX-CC-LEGACY-BROAD-WORKSPACE cross-workspace access. */
export const LEGACY_BROAD_ROLES = ['ops_admin', 'finance', 'support', 'growth_admin'] as const;

/** SEC-04 policy version stamped onto proposed structured bindings (marketplace preview / verify). */
export const SEC04_MIGRATION_POLICY_VERSION = 'cc-mig-sec04-v1';

/** Default pilot country for department seats (never invent SA/AE without founder approval). */
export const DEFAULT_MIGRATION_COUNTRY = 'EG';

/** Founder-named Platform Owner seat e-mails (Docs/CONTROL_CENTER_HOLDERS.md). */
export const FOUNDER_PLATFORM_OWNER_EMAILS = ['shall@kiorly.com'] as const;

export type RoleFamily =
  | 'break_glass'
  | 'legacy_broad'
  | 'product_super'
  | 'marketplace_department'
  | 'business_department'
  | 'other';

export type RoleMigrationDiff = {
  current: string[];
  proposed: string[];
  added: string[];
  removed: string[];
  notes: string[];
  /** True when proposed set would grant privileges current did not hold (product super, unnamed PO, …). */
  privilegeExpansion: boolean;
  /** True when a legacy super_admin was left unchanged pending founder naming. */
  requiresFounderDecision?: boolean;
};

export type ProposeMigrationOptions = {
  /**
   * Legacy Phase-6 behaviour: map every `super_admin` → `platform_owner`.
   * SEC-04 default is **false** — only founder-named holders convert.
   */
  autoConvertAllSuperAdmins?: boolean;
  /** This account is a founder-named Platform Owner (HOLDERS.md / allow-list). */
  founderNamedPlatformOwner?: boolean;
  passportSub?: string;
  workEmail?: string;
  /** Explicit passportSubs / work emails allowed to receive `platform_owner`. */
  platformOwnerAllowlist?: readonly string[];
};

function isFounderNamedPlatformOwner(opts: ProposeMigrationOptions = {}): boolean {
  if (opts.founderNamedPlatformOwner === true) return true;
  if (opts.autoConvertAllSuperAdmins === true) return true;
  const allow = new Set((opts.platformOwnerAllowlist ?? []).map((x) => String(x).trim().toLowerCase()).filter(Boolean));
  for (const e of FOUNDER_PLATFORM_OWNER_EMAILS) allow.add(e.toLowerCase());
  const email = (opts.workEmail ?? '').trim().toLowerCase();
  const sub = (opts.passportSub ?? '').trim().toLowerCase();
  if (email && allow.has(email)) return true;
  if (sub && allow.has(sub)) return true;
  return false;
}

/** Classify a flat role into a SEC-04 migration family. */
export function roleFamilyOf(role: string): RoleFamily {
  if (BREAK_GLASS.has(role)) return 'break_glass';
  if ((LEGACY_BROAD_ROLES as readonly string[]).includes(role)) return 'legacy_broad';
  if (PRODUCT_SUPERS.has(role)) return 'product_super';
  if (role.startsWith('kiorly_') || role === 'business_super_admin') return 'business_department';
  const ir = internalRole(role);
  if (ir?.productScope === 'marketplace' || ir?.productScope === 'global') return 'marketplace_department';
  return 'other';
}

/** Dry-run only: propose Control Center role mapping without mutating Passport or staff rows. */
export function proposeControlCenterRoles(
  roles: readonly string[],
  opts: ProposeMigrationOptions = {},
): RoleMigrationDiff {
  const current = [...roles];
  const notes: string[] = [];
  const proposed = new Set<string>();
  let requiresFounderDecision = false;
  const named = isFounderNamedPlatformOwner(opts);

  for (const r of current) {
    if (r === 'super_admin') {
      if (named) {
        proposed.add('platform_owner');
        notes.push('SEC-04: founder-named legacy super_admin → platform_owner (break-glass; not day-to-day)');
      } else {
        // Do NOT auto-convert every historical Super Admin into unrestricted Platform Owner.
        proposed.add('super_admin');
        requiresFounderDecision = true;
        notes.push(
          'SEC-04: BLOCKED_FOUNDER — historical super_admin is not auto-converted to unrestricted platform_owner; name the holder in HOLDERS / namedPlatformOwnerSubs or demote to a product seat',
        );
      }
      continue;
    }
    proposed.add(r);
  }

  if (current.includes('ops_admin') && !current.some((r) => CONTROL_SUPERS.has(r))) {
    notes.push('ops_admin stays marketplace operations; do not auto-promote to marketplace_super_admin');
  }
  if (current.some((r) => r.startsWith('kiorly_')) && !current.includes('business_super_admin')) {
    notes.push('Business department roles stay; business_super_admin is founder-granted only');
  }
  for (const r of LEGACY_BROAD_ROLES) {
    if (current.includes(r)) {
      notes.push(
        `${r}: under ${LEGACY_BROAD_WORKSPACE_EXCEPTION.id} may enter every workspace until CONTROL_CENTER_LEGACY_BROAD_WORKSPACE=false; bind to product-scoped structured seat before retirement (founder activation — do not flip here)`,
      );
    }
  }

  const proposedList = [...proposed];
  const added = proposedList.filter((r) => !current.includes(r));
  const removed = current.filter((r) => !proposed.has(r));

  let privilegeExpansion = added.some((r) => PRODUCT_SUPERS.has(r));
  // Gaining unrestricted platform_owner when not founder-named is expansion (and blocked above).
  if (added.includes('platform_owner') && !current.includes('platform_owner') && !named) {
    privilegeExpansion = true;
    notes.push('BLOCKED: proposed mapping mints platform_owner without founder naming — refuse apply');
  }
  if (privilegeExpansion) {
    notes.push('BLOCKED: proposed mapping expands product-super / unnamed break-glass privileges — refuse apply');
  }

  return {
    current,
    proposed: proposedList,
    added,
    removed,
    notes,
    privilegeExpansion,
    ...(requiresFounderDecision ? { requiresFounderDecision: true } : {}),
  };
}

export const isControlCenterBreakGlass = (roles: readonly string[]): boolean =>
  roles.some((r) => r === 'super_admin' || r === 'platform_owner');

export type WorkspaceAccessPreview = {
  withLegacyBroad: ControlWorkspace[];
  withoutLegacyBroad: ControlWorkspace[];
  workspacesLostOnRetirement: ControlWorkspace[];
};

/** Preview which workspaces a role set can open before/after retiring NX-CC-LEGACY-BROAD-WORKSPACE. */
export function previewWorkspaceAccess(roles: readonly string[]): WorkspaceAccessPreview {
  const workspaces: ControlWorkspace[] = ['global', 'marketplace', 'business'];
  const envOn = { CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'true' };
  const envOff = { CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'false' };
  const withLegacyBroad = workspaces.filter((ws) => canAccessWorkspace(roles, ws, envOn));
  const withoutLegacyBroad = workspaces.filter((ws) => canAccessWorkspace(roles, ws, envOff));
  const workspacesLostOnRetirement = withLegacyBroad.filter((ws) => !withoutLegacyBroad.includes(ws));
  return { withLegacyBroad, withoutLegacyBroad, workspacesLostOnRetirement };
}

export type BreakGlassConstraints = {
  role: 'platform_owner';
  requiresStepUp: true;
  dailyOpsShortcut: false;
  /** Emergency elevation must stay time-bound and audited; permanent owner ≠ unrestricted every request. */
  exceptionalAccess: {
    justificationRequired: true;
    maxDurationHours: number;
    cannotBypass: readonly string[];
  };
  retirementOfLegacySuperAdmin: string;
};

/** Documented break-glass constraints (engineering policy; Passport MFA still authoritative). */
export function breakGlassConstraints(): BreakGlassConstraints {
  return {
    role: 'platform_owner',
    requiresStepUp: true,
    dailyOpsShortcut: false,
    exceptionalAccess: {
      justificationRequired: true,
      maxDurationHours: 8,
      cannotBypass: ['data_residency', 'tenant_isolation', 'clinical_purpose', 'contractual_boundaries'],
    },
    retirementOfLegacySuperAdmin:
      'After Passport seat migration, stop granting super_admin; only founder-named holders become platform_owner; treat remaining aliases as break-glass only',
  };
}

export type LegacyBroadRetirementPlan = {
  exceptionId: string;
  owner: string;
  killEnv: string;
  currentlyEnabled: boolean;
  affectedRoles: readonly string[];
  removalCondition: string;
  rollback: string;
};

/** CLOSE-005: refuse flipping LEGACY_BROAD off until rehearsal + structured coverage + founder evidence. Does not mutate env. */
export type LegacyBroadSafeDisableReadiness = {
  ok: boolean;
  currentlyEnabled: boolean;
  blockers: string[];
  rehearsalEvidenceRequired: boolean;
};

export function legacyBroadSafeDisableReadiness(input: {
  env?: NodeJS.ProcessEnv;
  rehearsalScenarioDGreen?: boolean;
  structuredSeatCoverageComplete?: boolean;
  founderApprovalRecorded?: boolean;
  syntheticMigrationVerified?: boolean;
} = {}): LegacyBroadSafeDisableReadiness {
  const env = input.env ?? process.env;
  const currentlyEnabled = legacyBroadWorkspaceEnabled(env);
  const blockers: string[] = [];
  if (!currentlyEnabled) {
    return { ok: true, currentlyEnabled, blockers: [], rehearsalEvidenceRequired: true };
  }
  if (input.structuredSeatCoverageComplete !== true) blockers.push('STRUCTURED_SEAT_COVERAGE_INCOMPLETE');
  if (input.rehearsalScenarioDGreen !== true) blockers.push('SCENARIO_D_REHEARSAL_REQUIRED');
  if (input.founderApprovalRecorded !== true) blockers.push('FOUNDER_APPROVAL_REQUIRED');
  if (input.syntheticMigrationVerified !== true) blockers.push('SYNTHETIC_MIGRATION_VERIFY_REQUIRED');
  return { ok: blockers.length === 0, currentlyEnabled, blockers, rehearsalEvidenceRequired: true };
}

export function legacyBroadRetirementPlan(env: NodeJS.ProcessEnv = process.env): LegacyBroadRetirementPlan {
  return {
    exceptionId: LEGACY_BROAD_WORKSPACE_EXCEPTION.id,
    owner: LEGACY_BROAD_WORKSPACE_EXCEPTION.owner,
    killEnv: 'CONTROL_CENTER_LEGACY_BROAD_WORKSPACE=false',
    currentlyEnabled: legacyBroadWorkspaceEnabled(env),
    affectedRoles: LEGACY_BROAD_ROLES,
    removalCondition:
      'All production ops_admin/finance/support/growth_admin seats remapped to product-scoped structured assignments; A–O scenario D green with exception OFF; founder approval recorded',
    rollback: 'Set CONTROL_CENTER_LEGACY_BROAD_WORKSPACE=true (or unset) to restore temporary multi-workspace access',
  };
}

/** Exact structured assignment binding proposed for one flat role (SEC-04). */
export type StructuredAssignmentBinding = {
  role: string;
  family: RoleFamily;
  productScope: ProductScope | '*';
  countries: readonly string[];
  verticals: readonly string[];
  organizations: readonly string[];
  tenants: readonly string[];
  resources: readonly string[];
  permissions: readonly string[];
  effectivity: {
    status: 'ACTIVE';
    effectiveFrom: null;
    effectiveUntil: null;
  };
  env: string;
  version: string;
};

export type ProposeBindingOptions = {
  defaultCountry?: string;
  env?: string;
  /** Governance seats may use country `*`; department seats stay EG-default. */
  founderNamedPlatformOwner?: boolean;
};

/**
 * Propose the exact structured seat for a flat role after persistent migration.
 * Never invents SA/AE; never mints product supers; org/tenant/resource stay unrestricted (`*`)
 * until founder supplies narrower seats.
 */
export function proposeStructuredAssignmentBinding(
  role: string,
  opts: ProposeBindingOptions = {},
): StructuredAssignmentBinding {
  const country = (opts.defaultCountry ?? DEFAULT_MIGRATION_COUNTRY).trim().toUpperCase() || DEFAULT_MIGRATION_COUNTRY;
  const env = opts.env ?? 'test';
  const family = roleFamilyOf(role);
  const ir = internalRole(role);
  const isGovernance = BREAK_GLASS.has(role) && (opts.founderNamedPlatformOwner === true || role === 'platform_owner');
  const productScope: ProductScope | '*' = ir?.productScope ?? (isGovernance ? 'global' : '*');
  const countries = isGovernance ? (['*'] as const) : ([country] as const);
  const permissions = [
    ...financeScopesOf([role]),
    ...dashboardsOf([role]).map((d) => `dashboard:${d.brand}:${d.key}`),
  ];
  return {
    role,
    family,
    productScope,
    countries,
    verticals: ['*'],
    organizations: ['*'],
    tenants: ['*'],
    resources: ['*'],
    permissions,
    effectivity: { status: 'ACTIVE', effectiveFrom: null, effectiveUntil: null },
    env,
    version: SEC04_MIGRATION_POLICY_VERSION,
  };
}

export function proposeStructuredBindingsForRoles(
  roles: readonly string[],
  opts: ProposeBindingOptions = {},
): StructuredAssignmentBinding[] {
  const out: StructuredAssignmentBinding[] = [];
  const seen = new Set<string>();
  for (const role of roles) {
    if (!role || seen.has(role)) continue;
    seen.add(role);
    out.push(proposeStructuredAssignmentBinding(role, opts));
  }
  return out;
}

export type PermissionImpactPreview = {
  financeScopesBefore: string[];
  financeScopesAfter: string[];
  financeScopesGained: string[];
  financeScopesLost: string[];
  dashboardsBefore: string[];
  dashboardsAfter: string[];
  workspaces: WorkspaceAccessPreview;
  workspacesAfterProposed: WorkspaceAccessPreview;
  privilegeExpansion: boolean;
};

/** Permission impact of a proposed flat-role mapping (finance scopes, dashboards, workspaces). */
export function previewPermissionImpact(current: readonly string[], proposed: readonly string[]): PermissionImpactPreview {
  const financeScopesBefore = financeScopesOf(current);
  const financeScopesAfter = financeScopesOf(proposed);
  const financeScopesGained = financeScopesAfter.filter((s) => !financeScopesBefore.includes(s));
  const financeScopesLost = financeScopesBefore.filter((s) => !financeScopesAfter.includes(s));
  const dashboardsBefore = dashboardsOf(current).map((d) => `${d.brand}/${d.key}`);
  const dashboardsAfter = dashboardsOf(proposed).map((d) => `${d.brand}/${d.key}`);
  const privilegeExpansion =
    financeScopesGained.length > 0 ||
    proposed.some((r) => PRODUCT_SUPERS.has(r) && !current.includes(r)) ||
    (proposed.includes('platform_owner') && !current.includes('platform_owner') && !current.includes('super_admin'));
  return {
    financeScopesBefore,
    financeScopesAfter,
    financeScopesGained,
    financeScopesLost,
    dashboardsBefore,
    dashboardsAfter,
    workspaces: previewWorkspaceAccess(current),
    workspacesAfterProposed: previewWorkspaceAccess(proposed),
    privilegeExpansion,
  };
}

/**
 * Detect privilege expansion between current and proposed roles / bindings.
 * Broader than product-super minting: unnamed platform_owner, country `*` on department seats,
 * productScope widening, new finance write scopes.
 */
export function detectPrivilegeExpansion(input: {
  currentRoles: readonly string[];
  proposedRoles: readonly string[];
  currentBindings?: readonly StructuredAssignmentBinding[];
  proposedBindings?: readonly StructuredAssignmentBinding[];
  founderNamedPlatformOwner?: boolean;
}): { expansion: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const cur = new Set(input.currentRoles);
  for (const r of input.proposedRoles) {
    if (PRODUCT_SUPERS.has(r) && !cur.has(r)) reasons.push(`mints product super ${r}`);
    if (r === 'platform_owner' && !cur.has('platform_owner') && !cur.has('super_admin') && !input.founderNamedPlatformOwner) {
      reasons.push('mints platform_owner without founder naming');
    }
    if (r === 'platform_owner' && cur.has('super_admin') && !input.founderNamedPlatformOwner) {
      reasons.push('converts historical super_admin to unrestricted platform_owner without founder naming');
    }
  }
  const impact = previewPermissionImpact(input.currentRoles, input.proposedRoles);
  for (const s of impact.financeScopesGained) {
    if (s.endsWith(':write')) reasons.push(`gains finance write ${s}`);
  }
  if (input.proposedBindings?.length) {
    for (const b of input.proposedBindings) {
      const before = input.currentBindings?.find((c) => c.role === b.role);
      if (b.countries.includes('*') && roleFamilyOf(b.role) !== 'break_glass') {
        reasons.push(`department role ${b.role} proposed with country wildcard`);
      }
      if (before && before.productScope !== '*' && b.productScope === 'global' && before.productScope !== 'global') {
        reasons.push(`widens productScope of ${b.role} to global`);
      }
    }
  }
  return { expansion: reasons.length > 0, reasons };
}

export type MigrationInventoryAccount = {
  passportSub?: string | null;
  workEmail?: string | null;
  displayName?: string | null;
  roles: string[];
  families: RoleFamily[];
  migratable: boolean;
  reason: string;
};

export type MigrationInventory = {
  policyVersion: string;
  generatedAt: string;
  byFamily: Record<RoleFamily, number>;
  accounts: MigrationInventoryAccount[];
  legacyBroadCount: number;
  historicalSuperAdminCount: number;
  founderNamedPlatformOwnerCount: number;
  needsFounderDecisionCount: number;
};

/** Inventory holders by role family for dry-run / founder review (synthetic-friendly). */
export function inventoryMigratableAccounts(
  rows: ReadonlyArray<{
    passportSub?: string | null;
    workEmail?: string | null;
    displayName?: string | null;
    roles: readonly string[];
  }>,
  opts: { platformOwnerAllowlist?: readonly string[]; now?: Date } = {},
): MigrationInventory {
  const byFamily: Record<RoleFamily, number> = {
    break_glass: 0,
    legacy_broad: 0,
    product_super: 0,
    marketplace_department: 0,
    business_department: 0,
    other: 0,
  };
  const accounts: MigrationInventoryAccount[] = [];
  let legacyBroadCount = 0;
  let historicalSuperAdminCount = 0;
  let founderNamedPlatformOwnerCount = 0;
  let needsFounderDecisionCount = 0;

  for (const row of rows) {
    const roles = [...row.roles];
    const families = [...new Set(roles.map(roleFamilyOf))];
    for (const f of families) byFamily[f] += 1;
    const named = isFounderNamedPlatformOwner({
      workEmail: row.workEmail ?? undefined,
      passportSub: row.passportSub ?? undefined,
      platformOwnerAllowlist: opts.platformOwnerAllowlist,
    });
    if (roles.includes('super_admin')) historicalSuperAdminCount += 1;
    if (roles.some((r) => (LEGACY_BROAD_ROLES as readonly string[]).includes(r))) legacyBroadCount += 1;
    if (named && roles.some((r) => BREAK_GLASS.has(r))) founderNamedPlatformOwnerCount += 1;

    const mapping = proposeControlCenterRoles(roles, {
      workEmail: row.workEmail ?? undefined,
      passportSub: row.passportSub ?? undefined,
      platformOwnerAllowlist: opts.platformOwnerAllowlist,
    });
    if (mapping.requiresFounderDecision) needsFounderDecisionCount += 1;

    const hasLegacy = families.includes('legacy_broad') || families.includes('break_glass');
    accounts.push({
      passportSub: row.passportSub ?? null,
      workEmail: row.workEmail ?? null,
      displayName: row.displayName ?? null,
      roles,
      families,
      migratable: hasLegacy && !mapping.privilegeExpansion,
      reason: mapping.requiresFounderDecision
        ? 'needs_founder_decision'
        : mapping.privilegeExpansion
          ? 'privilege_expansion'
          : hasLegacy
            ? 'ready_for_dry_run'
            : 'no_legacy_roles',
    });
  }

  return {
    policyVersion: SEC04_MIGRATION_POLICY_VERSION,
    generatedAt: (opts.now ?? new Date()).toISOString(),
    byFamily,
    accounts,
    legacyBroadCount,
    historicalSuperAdminCount,
    founderNamedPlatformOwnerCount,
    needsFounderDecisionCount,
  };
}

/** Enrich a dry-run account row with diffs + workspace impact + structured bindings (no Passport writes). */
export function enrichMigrationAccount(
  roles: readonly string[],
  opts: ProposeMigrationOptions & ProposeBindingOptions = {},
) {
  const mapping = proposeControlCenterRoles(roles, opts);
  const named = isFounderNamedPlatformOwner(opts);
  const proposedBindings = proposeStructuredBindingsForRoles(mapping.proposed, {
    defaultCountry: opts.defaultCountry,
    env: opts.env,
    founderNamedPlatformOwner: named,
  });
  const currentBindings = proposeStructuredBindingsForRoles(roles, {
    defaultCountry: opts.defaultCountry,
    env: opts.env,
    founderNamedPlatformOwner: named && roles.some((r) => BREAK_GLASS.has(r)),
  });
  const permissionImpact = previewPermissionImpact(roles, mapping.proposed);
  const expansion = detectPrivilegeExpansion({
    currentRoles: roles,
    proposedRoles: mapping.proposed,
    currentBindings,
    proposedBindings,
    founderNamedPlatformOwner: named,
  });
  return {
    mapping: {
      ...mapping,
      privilegeExpansion: mapping.privilegeExpansion || expansion.expansion,
      notes: expansion.expansion
        ? [...mapping.notes, ...expansion.reasons.map((r) => `privilegeExpansion: ${r}`)]
        : mapping.notes,
    },
    workspaceAccess: previewWorkspaceAccess(roles),
    workspaceAccessAfterProposed: previewWorkspaceAccess(mapping.proposed),
    structuredAssignments: proposedBindings,
    permissionImpact,
    privilegeExpansionDetail: expansion,
  };
}

export type MigrationApplyMapping = { passportSub: string; fromRoles: string[]; toRoles: string[] };

/** Aligned with Passport `planMigrationApply` / `MAX_MIGRATION_APPLY_MAPPINGS`. */
export const MAX_MIGRATION_APPLY_MAPPINGS = 200;

/** Stable canonical rows for digest: sorted by passportSub; roles sorted within each row. */
export function canonicalizeMigrationMappings(mappings: readonly MigrationApplyMapping[]): MigrationApplyMapping[] {
  return [...mappings]
    .map((m) => ({
      passportSub: m.passportSub,
      fromRoles: [...m.fromRoles].map(String).sort(),
      toRoles: [...m.toRoles].map(String).sort(),
    }))
    .sort((a, b) => (a.passportSub < b.passportSub ? -1 : a.passportSub > b.passportSub ? 1 : 0));
}

/** SHA-256 hex of canonical JSON for the mappings body (parity with Passport apply). */
export function computeMigrationMappingsDigest(mappings: readonly MigrationApplyMapping[]): string {
  const canonical = canonicalizeMigrationMappings(mappings);
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

/** Passport MigrationApproval ids (`MAPR-<ulid>`); parity with Passport `MIGRATION_APPROVAL_ID_PATTERN`. */
export const MIGRATION_APPROVAL_ID_PATTERN = /^MAPR-[0-9A-HJKMNP-TV-Z]{26}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;

function sameRoleSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sb].every((x) => sa.has(x));
}

/**
 * Refuse a batch that would leave zero Platform Owners (including legacy super_admin alias).
 * Protects the last Platform Owner — same spirit as Passport `last_platform_owner` on offboard.
 */
export function protectLastPlatformOwner(input: {
  /** Current holders that already have break-glass (before this batch). */
  currentOwners: ReadonlyArray<{ passportSub: string; roles: readonly string[] }>;
  /** Mappings about to apply (toRoles replace fromRoles for those subs). */
  mappings: readonly MigrationApplyMapping[];
}): { ok: true; remainingOwnerSubs: string[] } | { ok: false; code: 'LAST_PLATFORM_OWNER'; message: string } {
  const next = new Map<string, string[]>();
  for (const o of input.currentOwners) {
    next.set(o.passportSub, [...o.roles]);
  }
  for (const m of input.mappings) {
    next.set(m.passportSub, [...m.toRoles]);
  }
  const remaining = [...next.entries()]
    .filter(([, roles]) => roles.some((r) => BREAK_GLASS.has(r)))
    .map(([sub]) => sub);
  if (remaining.length === 0) {
    return {
      ok: false,
      code: 'LAST_PLATFORM_OWNER',
      message: 'migration batch would remove the last platform_owner / super_admin; refuse apply',
    };
  }
  return { ok: true, remainingOwnerSubs: remaining };
}

/**
 * Pre-flight shape check for a Passport apply payload, so Ops UI / a future coordinator can refuse before calling Passport.
 * Requires `approvalId` (Passport-issued), the full 64-hex `mappingsDigest` and the `mappings` it covers. This is NOT authorisation:
 * Passport loads its trusted MigrationApproval record and refuses anything that does not match it (CC-SUP-001 / Account #59).
 * Role migration is a privilege change: refused with FEATURE_DISABLED while CONTROL_CENTER_ELEVATION_ENABLED=false (CC-SUP-007).
 *
 * SEC-04: `namedPlatformOwnerSubs` (optional string[]) must list every passportSub that receives `platform_owner`
 * from a historical `super_admin`. Unnamed conversions are refused as PRIVILEGE_EXPANSION.
 */
export function validateMigrationApplyRequest(body: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env):
  | { ok: true; approvalId: string; mappingsDigest: string; mappings: MigrationApplyMapping[]; namedPlatformOwnerSubs: string[] }
  | { ok: false; code: string; message: string; details?: Record<string, unknown> } {
  const frozen = controlCenterCapabilityDenial('elevation', env);
  if (frozen) {
    return { ok: false, code: frozen.code, message: frozen.message, details: { key: frozen.key, capability: frozen.capability, category: 'migration_apply' } };
  }
  const approvalId = typeof body?.approvalId === 'string' ? body.approvalId.trim() : '';
  if (!approvalId) {
    return {
      ok: false,
      code: 'TRUSTED_APPROVAL_REQUIRED',
      message: 'approvalId of a Passport MigrationApproval is required; a mappings digest or founderApprovalRef alone does not authorise execution',
    };
  }
  if (!MIGRATION_APPROVAL_ID_PATTERN.test(approvalId)) {
    return { ok: false, code: 'APPROVAL_UNKNOWN', message: 'approvalId is not a Passport-issued MigrationApproval id' };
  }
  const digestField = typeof body?.mappingsDigest === 'string' ? body.mappingsDigest.trim() : '';
  if (!DIGEST_PATTERN.test(digestField)) {
    return { ok: false, code: 'MAPPINGS_DIGEST_REQUIRED', message: 'mappingsDigest must be the full 64-hex SHA-256 of the canonical mappings' };
  }
  if (!Array.isArray(body?.mappings) || body.mappings.length === 0) {
    return { ok: false, code: 'MAPPINGS_REQUIRED', message: 'mappings[] of explicit passportSub/fromRoles/toRoles is required' };
  }
  if (body.mappings.length > MAX_MIGRATION_APPLY_MAPPINGS) {
    return { ok: false, code: 'MAPPINGS_TOO_LARGE', message: `at most ${MAX_MIGRATION_APPLY_MAPPINGS} mappings per apply` };
  }

  const namedPlatformOwnerSubs = Array.isArray(body?.namedPlatformOwnerSubs)
    ? [...new Set(body.namedPlatformOwnerSubs.map(String).map((s) => s.trim()).filter(Boolean))]
    : [];
  const namedSet = new Set(namedPlatformOwnerSubs);

  const mappings: MigrationApplyMapping[] = [];
  const seen = new Set<string>();
  for (const raw of body.mappings) {
    if (!raw || typeof raw !== 'object') return { ok: false, code: 'MAPPING_INVALID', message: 'each mapping must be an object' };
    const row = raw as Record<string, unknown>;
    const passportSub = typeof row.passportSub === 'string' ? row.passportSub.trim() : '';
    const fromRoles = Array.isArray(row.fromRoles) ? [...new Set(row.fromRoles.map(String))] : null;
    const toRoles = Array.isArray(row.toRoles) ? [...new Set(row.toRoles.map(String))] : null;
    if (!passportSub || passportSub.length > 128 || !fromRoles || !toRoles) {
      return { ok: false, code: 'MAPPING_INVALID', message: 'passportSub, fromRoles and toRoles are required' };
    }
    if (seen.has(passportSub)) return { ok: false, code: 'MAPPING_DUPLICATE', message: 'each passportSub may appear once', details: { passportSub } };
    seen.add(passportSub);
    if (toRoles.some((r) => PRODUCT_SUPERS.has(r) && !fromRoles.includes(r))) {
      return { ok: false, code: 'PRIVILEGE_EXPANSION', message: 'migration apply must not mint product supers', details: { passportSub, toRoles } };
    }

    const founderNamed = namedSet.has(passportSub);
    const proposed = proposeControlCenterRoles(fromRoles, {
      passportSub,
      founderNamedPlatformOwner: founderNamed,
      platformOwnerAllowlist: namedPlatformOwnerSubs,
    });
    if (proposed.privilegeExpansion) {
      return { ok: false, code: 'PRIVILEGE_EXPANSION', message: 'proposed mapping expands product-super privileges', details: { passportSub } };
    }
    if (fromRoles.includes('super_admin') && toRoles.includes('platform_owner') && !fromRoles.includes('platform_owner') && !founderNamed) {
      return {
        ok: false,
        code: 'PRIVILEGE_EXPANSION',
        message: 'SEC-04: converting super_admin → platform_owner requires namedPlatformOwnerSubs entry for this passportSub',
        details: { passportSub },
      };
    }
    if (!sameRoleSet(toRoles, proposed.proposed)) {
      return { ok: false, code: 'MAPPING_MISMATCH', message: 'toRoles must match dry-run proposal', details: { passportSub, expected: proposed.proposed, toRoles } };
    }
    if (sameRoleSet(fromRoles, toRoles)) {
      return { ok: false, code: 'MAPPING_NO_CHANGE', message: 'a mapping must change roles; leave unchanged accounts out', details: { passportSub } };
    }
    mappings.push({ passportSub, fromRoles, toRoles });
  }

  const mappingsDigest = computeMigrationMappingsDigest(mappings);
  if (mappingsDigest !== digestField) {
    return { ok: false, code: 'APPROVAL_DIGEST_MISMATCH', message: 'mappingsDigest does not match the canonical SHA-256 of the submitted mappings' };
  }

  // Optional current-owners snapshot for last-PO protection (when caller supplies it).
  if (Array.isArray(body?.currentPlatformOwners)) {
    const currentOwners = body.currentPlatformOwners
      .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      .map((x) => ({
        passportSub: String(x.passportSub ?? ''),
        roles: Array.isArray(x.roles) ? x.roles.map(String) : [],
      }))
      .filter((x) => x.passportSub);
    if (currentOwners.length) {
      const gate = protectLastPlatformOwner({ currentOwners, mappings });
      if (!gate.ok) return { ok: false, code: gate.code, message: gate.message };
    }
  }

  return {
    ok: true,
    approvalId,
    mappingsDigest,
    mappings: canonicalizeMigrationMappings(mappings),
    namedPlatformOwnerSubs,
  };
}

/** After Passport apply returns role-change results, revoke Marketplace sessions / JIT for changed subs. */
export function planPostMigrationSessionRevocation(
  results: ReadonlyArray<{ passportSub: string; status: 'applied' | 'skipped' }>,
): { passportSubs: string[] } {
  return {
    passportSubs: results.filter((r) => r.status === 'applied').map((r) => r.passportSub),
  };
}

/** Hook: call existing offboard session+JIT revoke path for each migrated sub (reuse, do not rebuild). */
export async function invokeMigrationSessionRevocation(
  passportSubs: readonly string[],
  deps: {
    revokeSessions: (sub: string) => Promise<{ count: number }>;
    revokeJit: (sub: string) => Promise<{ revoked: number; grantIds?: string[] }>;
  },
): Promise<Array<{ passportSub: string } & AccessEndResult>> {
  const out: Array<{ passportSub: string } & AccessEndResult> = [];
  for (const sub of passportSubs) {
    const ended = await endMarketplaceAccess(sub, deps);
    out.push({ passportSub: sub, ...ended });
  }
  return out;
}

export type PostMigrationVerification = {
  ok: boolean;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
};

/** Post-migration verification helpers (synthetic / rehearsal; no Passport writes). */
export function verifyMigratedAccount(input: {
  fromRoles: readonly string[];
  toRoles: readonly string[];
  bindings?: readonly StructuredAssignmentBinding[];
  founderNamedPlatformOwner?: boolean;
}): PostMigrationVerification {
  const checks: PostMigrationVerification['checks'] = [];
  const mapping = proposeControlCenterRoles(input.fromRoles, {
    founderNamedPlatformOwner: input.founderNamedPlatformOwner,
  });
  checks.push({
    name: 'toRoles_match_proposal',
    ok: sameRoleSet(input.toRoles, mapping.proposed),
    detail: `expected=${mapping.proposed.join(',')}`,
  });
  checks.push({
    name: 'no_privilege_expansion',
    ok: !mapping.privilegeExpansion,
  });
  checks.push({
    name: 'no_product_super_mint',
    ok: !input.toRoles.some((r) => PRODUCT_SUPERS.has(r) && !input.fromRoles.includes(r)),
  });
  if (input.bindings?.length) {
    for (const b of input.bindings) {
      const expectedScope = productScopeOf(b.role) ?? b.productScope;
      checks.push({
        name: `binding_productScope_${b.role}`,
        ok: b.productScope === expectedScope || b.productScope === '*',
        detail: `have=${b.productScope} expected=${expectedScope}`,
      });
      checks.push({
        name: `binding_version_${b.role}`,
        ok: b.version === SEC04_MIGRATION_POLICY_VERSION,
      });
      if (roleFamilyOf(b.role) === 'legacy_broad') {
        checks.push({
          name: `legacy_broad_not_country_star_${b.role}`,
          ok: !b.countries.includes('*'),
          detail: 'department seats stay EG-default until founder approves second markets',
        });
      }
    }
  }
  if (input.fromRoles.includes('super_admin') && input.toRoles.includes('platform_owner')) {
    checks.push({
      name: 'founder_named_platform_owner',
      ok: input.founderNamedPlatformOwner === true,
      detail: 'SEC-04 refuses unnamed historical Super Admin → Platform Owner',
    });
  }
  return { ok: checks.every((c) => c.ok), checks };
}

/** Compensating / rollback notes for operators (never auto-flips LEGACY_BROAD). */
export function migrationRollbackNotes(): {
  flatRoles: string;
  structuredBindings: string;
  legacyBroadException: string;
  sessions: string;
  lastPlatformOwner: string;
} {
  return {
    flatRoles: 'Re-grant prior fromRoles in Passport via a new trusted MigrationApproval (MAPR) request → approve → apply; do not hand-edit production roles',
    structuredBindings: 'Passport re-mints kx_role_assignments from flat roles on next token; after rollback, force session refresh so claims match restored roles',
    legacyBroadException:
      'CONTROL_CENTER_LEGACY_BROAD_WORKSPACE remains founder activation — set true (or unset) only as temporary rollback; never flip false from this helper',
    sessions: 'Re-invoke session revocation after compensating apply so stale elevated tokens die',
    lastPlatformOwner: 'Never apply a batch that leaves zero platform_owner/super_admin; Passport offboard already refuses last_platform_owner',
  };
}
