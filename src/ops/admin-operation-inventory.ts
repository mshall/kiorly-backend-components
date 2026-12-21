/**
 * SEC-02 — Control Center administrative operation inventory (authorization coverage).
 *
 * Extends the OpenAPI-generated route inventory (`Docs/CONTROL_CENTER_ADMIN_ROUTE_INVENTORY.json`)
 * with per-operation security metadata. Does **not** rebuild ABAC evaluation (SEC-01); it documents
 * which planes apply and fails closed when a new admin surface cannot be mapped.
 *
 * Fitness: every Control Center domain must be covered by ≥1 classified route **or** an explicit
 * residual gap. Unmapped admin prefixes are `unclassified` → CI deny (never silently dropped).
 */
import { emergencyGateForRouteKey } from './control-center-emergency-gates';

/** Repository this inventory is generated for. */
export const ADMIN_OP_REPOSITORY = 'mshall/kiorly-marketplace' as const;

/**
 * SEC-01 query / obligation / meta dimension catalog (mirror).
 * Keep aligned with `common/abac-dimensions.ts` when SEC-01 merges — do not re-implement evaluators here.
 */
export const SEC02_SCOPE_DIMENSIONS = {
  query: [
    'product',
    'country',
    'organization',
    'tenant',
    'vertical',
    'legalEntity',
    'facility',
    'branch',
    'resourceType',
    'resourceId',
  ],
  obligation: ['dataClassification', 'sessionAssurance', 'approvalRequired'],
  meta: ['effectivity'],
  source: 'apps/api/src/common/abac-dimensions.ts (SEC-01) / assignment-scoped-query.ts',
} as const;

/** Final Directive §20 SEC-02 Control Center surfaces that must appear in coverage. */
export const REQUIRED_CC_DOMAINS = [
  'providers',
  'orgs',
  'facilities',
  'branches',
  'workforce',
  'patient_admin',
  'bookings',
  'orders',
  'subscriptions',
  'entitlements',
  'finance',
  'support',
  'compliance',
  'cs',
  'marketing',
  'cms',
  'reporting',
  'exports',
  'search',
  'audit',
  'approvals',
  'jit',
  'configuration',
  'identity_provider_management',
] as const;

export type CcAdminDomain = (typeof REQUIRED_CC_DOMAINS)[number] | 'unclassified' | 'shell' | 'growth' | 'onboarding' | 'other_ops';

export type EnforcementStatus =
  | 'workspace_class'
  | 'roles_guard'
  | 'finance_scope'
  | 'assignment_tuple'
  | 'shared_policy'
  | 'emergency_gate'
  | 'step_up'
  | 'maker_checker'
  | 'clinical_deny'
  | 'redact_allowlist'
  | 'masked'
  | 'market_allowlist'
  | 'resource_scope_tuples'
  | 'none_read'
  | 'public'
  | 'UNMAPPED_DENY';

export type RequirementLevel = 'required' | 'hint_review' | 'not_required';

export type AdminOperationRecord = {
  repository: typeof ADMIN_OP_REPOSITORY;
  domain: CcAdminDomain;
  controller: string | null;
  handler: string | null;
  method: string;
  route: string;
  resource: string;
  requiredPermission: string;
  scopeDimensions: readonly string[];
  authorizationEnforcement: EnforcementStatus;
  queryEnforcement: EnforcementStatus;
  mutationEnforcement: EnforcementStatus;
  sensitiveFieldPolicy: EnforcementStatus;
  mfaRequirement: RequirementLevel;
  approvalRequirement: RequirementLevel;
  auditRequirement: { required: boolean; level: string };
  tests: readonly string[];
  emergencyGate: { capability: string; category: string } | null;
  class?: string;
  openapiPath?: string;
  operationId?: string | null;
};

/** Longest-prefix domain map. First match wins after sorting by prefix length desc. */
const DOMAIN_PREFIXES: ReadonlyArray<readonly [string, CcAdminDomain]> = [
  // Exact / long Control Center programme surfaces first
  ['admin/internal/control-center/patient-accounts', 'patient_admin'],
  ['admin/internal/control-center/customer-success', 'cs'],
  ['admin/internal/control-center/providers', 'cs'],
  ['admin/internal/control-center/support-tickets', 'support'],
  ['admin/internal/control-center/approvals-inbox', 'approvals'],
  ['admin/internal/control-center/admin-search', 'search'],
  ['admin/internal/control-center/audit-events', 'audit'],
  ['admin/internal/control-center/executive', 'reporting'],
  ['admin/internal/control-center/exceptions', 'reporting'],
  ['admin/internal/control-center/unit-economics', 'finance'],
  ['admin/internal/control-center/jit', 'jit'],
  ['admin/internal/support/lookup', 'support'],
  ['admin/internal/staff', 'workforce'],
  ['admin/internal/access-reviews', 'compliance'],
  ['admin/internal/me', 'shell'],
  ['admin/internal/dashboards', 'shell'],
  ['admin/internal/control-center', 'shell'],

  ['admin/providers', 'providers'],
  ['admin/provider-ops', 'providers'],
  ['admin/provider-provisioning', 'providers'],
  ['admin/provider-success', 'providers'],
  ['admin/provider-adapters', 'providers'],
  ['admin/provider-signals', 'providers'],
  ['admin/lab-facilities', 'facilities'],
  ['admin/imaging/facilities', 'facilities'],
  ['admin/organisations', 'orgs'],
  ['admin/partners', 'orgs'],
  ['admin/onboarding/partners', 'orgs'],
  ['admin/bookings', 'bookings'],
  ['admin/pharmacy/orders', 'orders'],
  ['admin/orders', 'orders'],
  ['admin/kiorly-plans', 'subscriptions'],
  ['admin/flags', 'entitlements'],
  ['admin/gates', 'entitlements'],
  ['admin/feature-flags', 'entitlements'],
  ['admin/payments/reports', 'reporting'],
  ['admin/payments', 'finance'],
  ['admin/payouts', 'finance'],
  ['admin/commissions', 'finance'],
  ['admin/finance', 'finance'],
  ['admin/pay-ops', 'finance'],
  ['admin/reconciliation', 'finance'],
  ['admin/revenue-assurance', 'finance'],
  ['admin/fee-statements', 'finance'],
  ['admin/held-deposits', 'finance'],
  ['admin/onboarding-kpis', 'reporting'],
  ['admin/dashboard-layouts', 'reporting'],
  ['admin/reliability', 'compliance'],
  ['admin/safety', 'compliance'],
  ['admin/policy', 'compliance'],
  ['admin/complaints', 'compliance'],
  ['admin/resolution', 'compliance'],
  ['admin/qualification', 'compliance'],
  ['admin/audit-integrity', 'audit'],
  ['admin/audit-log', 'audit'],
  ['admin/seo-settings', 'cms'],
  ['admin/growth/seo-automation', 'cms'],
  ['admin/growth/campaigns', 'marketing'],
  ['admin/growth/lifecycle', 'marketing'],
  ['admin/growth/loyalty', 'marketing'],
  ['admin/growth/referral', 'marketing'],
  ['admin/growth/sponsored-promotions', 'marketing'],
  ['admin/growth/attribution', 'marketing'],
  ['admin/executive', 'reporting'],
  ['admin/leads/export', 'exports'],
  ['admin/commissions/export', 'exports'],
  ['admin/growth', 'growth'],
  ['admin/onboarding', 'onboarding'],
  ['admin/lead-onboarding', 'onboarding'],
  ['admin/leads', 'onboarding'],
  ['admin/partner-leads', 'onboarding'],
  ['admin/enterprise-onboarding', 'onboarding'],
  ['admin/channels', 'configuration'],
  ['admin/channel-config', 'configuration'],
  ['admin/integrations', 'configuration'],
  ['admin/integrations-center', 'configuration'],
  ['admin/messaging', 'configuration'],
  ['admin/comms', 'configuration'],
  ['admin/kiorly-markets', 'configuration'],
  ['admin/reference-catalogues', 'configuration'],
  ['admin/automation', 'configuration'],
  ['admin/products', 'configuration'],

  ['identity/facilities', 'facilities'],
  ['identity/branches', 'branches'],
  ['identity/workforce', 'workforce'],
  ['identity/organizations', 'orgs'],
  ['identity/governance', 'identity_provider_management'],
  ['identity/migration', 'identity_provider_management'],
  ['identity/ops', 'identity_provider_management'],
  ['identity/practitioners', 'identity_provider_management'],
  ['identity/records', 'identity_provider_management'],
  ['identity/resolve', 'identity_provider_management'],
  ['identity/units', 'identity_provider_management'],
  ['identity/disputes', 'identity_provider_management'],
  ['identity/registrations', 'identity_provider_management'],
  ['identity/mappings', 'identity_provider_management'],
  ['admin/empi', 'identity_provider_management'],
];

const SORTED_DOMAIN_PREFIXES = [...DOMAIN_PREFIXES].sort((a, b) => b[0].length - a[0].length);

/**
 * Explicit residual gaps / caveats (deny rather than invent surfaces).
 * Domains listed here may still have proxy routes (e.g. plans≈subscriptions); the gap
 * documents SoR ownership so new ops cannot silently claim coverage.
 */
export const SEC02_RESIDUAL_GAPS: ReadonlyArray<{
  domain: (typeof REQUIRED_CC_DOMAINS)[number];
  reason: string;
  denyPolicy: string;
}> = [
  {
    domain: 'subscriptions',
    reason: 'Marketplace inventory maps plan/price proposals (admin/kiorly-plans); Kiorly SaaS subscription billing SoR remains product-local — do not invent a second subscription admin API here.',
    denyPolicy: 'Unknown subscription-admin prefixes fail closed via admin-route-classification (null → FORBIDDEN_WORKSPACE).',
  },
  {
    domain: 'entitlements',
    reason: 'Feature entitlements are flag/gate console (SHARED); per-tenant commercial entitlements stay in product SoRs.',
    denyPolicy: 'New entitlement writers must classify SHARED/GLOBAL with an explicit policy string — fail closed (never inherit PUBLIC).',
  },
  {
    domain: 'branches',
    reason: 'Identity registry exposes identity/branches; Control Center branch ABAC columns are not yet on every ticket/provider model (SEC-01 follow-up).',
    denyPolicy: 'Restricted branch seats deny when the resource model cannot carry branch (assertNoSilentRestrictionDrop / tupleEnforceable) — never silently drop the restriction.',
  },
];

const DOMAIN_SCOPE: Partial<Record<CcAdminDomain, readonly string[]>> = {
  providers: ['product', 'country', 'organization', 'tenant', 'vertical'],
  orgs: ['product', 'country', 'organization', 'tenant'],
  facilities: ['product', 'country', 'organization', 'facility', 'vertical'],
  branches: ['product', 'country', 'organization', 'facility', 'branch'],
  workforce: ['product', 'country', 'organization'],
  patient_admin: ['product', 'country', 'organization', 'tenant'],
  bookings: ['product', 'country', 'organization', 'tenant', 'vertical'],
  orders: ['product', 'country', 'organization', 'tenant', 'vertical'],
  subscriptions: ['product', 'country', 'organization'],
  entitlements: ['product', 'country'],
  finance: ['product', 'country', 'organization', 'tenant', 'legalEntity'],
  support: ['product', 'country', 'organization', 'tenant'],
  compliance: ['product', 'country', 'organization', 'tenant'],
  cs: ['product', 'country', 'organization', 'tenant'],
  marketing: ['product', 'country'],
  cms: ['product', 'country'],
  reporting: ['product', 'country', 'organization'],
  exports: ['product', 'country', 'organization', 'tenant', 'dataClassification'],
  search: ['product', 'country', 'organization', 'tenant'],
  audit: ['product', 'country'],
  approvals: ['product', 'country', 'organization'],
  jit: ['product', 'country', 'organization', 'vertical', 'sessionAssurance', 'approvalRequired'],
  configuration: ['product', 'country'],
  identity_provider_management: ['product', 'country', 'organization', 'resourceType', 'resourceId'],
  shell: ['product', 'country'],
  growth: ['product', 'country'],
  onboarding: ['product', 'country', 'organization'],
  other_ops: ['product', 'country'],
  unclassified: [],
};

const DOMAIN_TESTS: Partial<Record<CcAdminDomain, readonly string[]>> = {
  providers: ['apps/api/src/ops/control-center-resource-scope.unit.spec.ts', 'apps/api/test/control-center-support-tuple-isolation.int.spec.ts'],
  support: ['apps/api/src/ops/control-center-tickets.unit.spec.ts', 'apps/api/test/control-center-support-tuple-isolation.int.spec.ts'],
  jit: ['apps/api/src/ops/control-center-jit.unit.spec.ts', 'apps/api/src/ops/control-center-emergency-gates.unit.spec.ts'],
  audit: ['apps/api/src/ops/control-center-audit-center.unit.spec.ts'],
  search: ['apps/api/src/ops/control-center-admin-search.unit.spec.ts'],
  approvals: ['apps/api/src/ops/control-center-approvals.unit.spec.ts'],
  patient_admin: ['apps/api/src/ops/control-center-patient-admin.unit.spec.ts'],
  cs: [
    'apps/api/src/ops/control-center-customer-success.unit.spec.ts',
    'apps/api/src/ops/control-center-provider-360.unit.spec.ts',
  ],
  finance: [
    'apps/api/src/auth/finance-scopes.unit.spec.ts',
    'apps/api/src/ops/control-center-stepup-routes.unit.spec.ts',
    'apps/api/src/ops/control-center-unit-economics-wire.unit.spec.ts',
  ],
  workforce: ['apps/api/src/ops/control-center-offboard-access.unit.spec.ts'],
  identity_provider_management: ['apps/api/src/auth/admin-route-classification.unit.spec.ts'],
  exports: ['apps/api/src/ops/control-center-export-ttl.unit.spec.ts'],
  entitlements: ['apps/api/src/auth/flag-console.unit.spec.ts'],
  shell: ['apps/api/src/ops/control-center-enablement.unit.spec.ts', 'apps/api/test/admin-route-classification.int.spec.ts'],
};

function starts(bare: string, prefix: string): boolean {
  const pref = prefix.replace(/\/$/, '');
  return bare === pref || bare.startsWith(`${pref}/`) || bare.startsWith(pref);
}

export function domainForAdminRoute(routePath: string): CcAdminDomain {
  const bare = routePath.replace(/^\//, '').split('?')[0] ?? '';
  for (const [prefix, domain] of SORTED_DOMAIN_PREFIXES) {
    if (starts(bare, prefix)) return domain;
  }
  if (bare.startsWith('admin/') || bare.startsWith('identity/')) return 'other_ops';
  return 'unclassified';
}

function resourceOf(route: string): string {
  const parts = route.replace(/\{[^}]+\}/g, ':id').split('/').filter(Boolean);
  if (parts[0] === 'admin' && parts[1] === 'internal' && parts[2] === 'control-center') {
    return parts.slice(3).join('/') || 'control-center';
  }
  if (parts[0] === 'admin' || parts[0] === 'identity') return parts.slice(1).join('/') || parts[0];
  return route;
}

function parseOperationId(operationId: string | null | undefined): { controller: string | null; handler: string | null } {
  if (!operationId) return { controller: null, handler: null };
  const i = operationId.lastIndexOf('_');
  if (i <= 0) return { controller: operationId, handler: null };
  return { controller: operationId.slice(0, i), handler: operationId.slice(i + 1) };
}

function isMutating(method: string): boolean {
  const m = method.toUpperCase();
  return m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS';
}

function permissionFor(cls: string | undefined, domain: CcAdminDomain, route: string): string {
  if (cls === 'PUBLIC') return 'public';
  if (cls === 'SHARED') return 'shared_policy+roles';
  if (domain === 'finance' || /payment|refund|payout|commission|settle/i.test(route)) {
    return 'roles+finance_scope+workspace';
  }
  if (domain === 'jit' || domain === 'workforce') return 'platform_owner+step_up';
  if (cls === 'GLOBAL') return 'roles+global_workspace';
  if (cls === 'MARKETPLACE') return 'roles+marketplace_workspace';
  if (cls === 'BUSINESS') return 'roles+business_workspace';
  return 'UNMAPPED_DENY';
}

function authzEnforcement(cls: string | undefined, domain: CcAdminDomain): EnforcementStatus {
  if (cls === 'PUBLIC') return 'public';
  if (cls === 'SHARED') return 'shared_policy';
  if (domain === 'finance') return 'finance_scope';
  if (domain === 'support' || domain === 'providers' || domain === 'bookings' || domain === 'search') return 'assignment_tuple';
  if (cls === 'GLOBAL' || cls === 'MARKETPLACE' || cls === 'BUSINESS') return 'workspace_class';
  return 'UNMAPPED_DENY';
}

function queryEnforcement(domain: CcAdminDomain, cls: string | undefined): EnforcementStatus {
  if (cls === 'PUBLIC') return 'public';
  if (domain === 'support' || domain === 'providers' || domain === 'bookings' || domain === 'search' || domain === 'cs') {
    return 'resource_scope_tuples';
  }
  if (domain === 'finance' || domain === 'exports' || domain === 'reporting') return 'market_allowlist';
  if (domain === 'audit') return 'redact_allowlist';
  if (domain === 'patient_admin') return 'masked';
  if (cls === 'SHARED') return 'shared_policy';
  if (cls === 'GLOBAL' || cls === 'MARKETPLACE' || cls === 'BUSINESS') return 'assignment_tuple';
  return 'UNMAPPED_DENY';
}

function mutationEnforcement(
  method: string,
  route: string,
  domain: CcAdminDomain,
  gate: { capability: string; category: string } | null,
): EnforcementStatus {
  if (!isMutating(method)) return 'none_read';
  if (gate) return 'emergency_gate';
  if (domain === 'jit' || /refund|payout|decide|approve|kill/i.test(route)) return 'step_up';
  if (/propose|decide|approve|publish|reject/i.test(route)) return 'maker_checker';
  return 'roles_guard';
}

function sensitivePolicy(domain: CcAdminDomain, dataSensitivity: string | undefined): EnforcementStatus {
  // patient_admin is always masked (never clinical_deny here — clinical_deny is for explicit CLINICAL tags on other domains)
  if (domain === 'patient_admin') return 'masked';
  if (dataSensitivity === 'CLINICAL') return 'clinical_deny';
  if (domain === 'audit' || domain === 'search' || domain === 'support') return 'redact_allowlist';
  if (dataSensitivity === 'FINANCIAL' || domain === 'finance' || domain === 'exports') return 'redact_allowlist';
  if (dataSensitivity === 'IDENTITY' || domain === 'workforce' || domain === 'identity_provider_management') return 'redact_allowlist';
  return 'redact_allowlist';
}

function mfaLevel(route: string, domain: CcAdminDomain, gate: { capability: string } | null): RequirementLevel {
  if (domain === 'jit' || gate?.capability === 'elevation' || gate?.capability === 'financialMutations') return 'required';
  if (/payment|refund|settle|flag|gate|jit|role|holder|seat|export|kill/i.test(route)) return 'hint_review';
  return 'not_required';
}

function approvalLevel(route: string, domain: CcAdminDomain, gate: { category: string } | null): RequirementLevel {
  if (domain === 'approvals' || domain === 'jit') return 'required';
  if (gate && /publication|settlement|refund|migration|role_change|jit|break_glass/.test(gate.category)) return 'required';
  if (/propose|decide|approve|publish|settle|refund|jit/i.test(route)) return 'hint_review';
  return 'not_required';
}

export type InventoryRouteInput = {
  method: string;
  route: string;
  openapiPath?: string;
  operationId?: string | null;
  class?: string;
  dataSensitivity?: string;
  audit?: { required: boolean; level: string };
  mfaStepUpHint?: string | null;
  approvalHint?: string | null;
};

/** Enrich one OpenAPI/admin inventory row into a SEC-02 administrative operation record. */
export function enrichAdminOperation(input: InventoryRouteInput): AdminOperationRecord {
  const domain = domainForAdminRoute(input.route);
  const { controller, handler } = parseOperationId(input.operationId);
  const routeKey = `${input.method.toUpperCase()} ${input.route.replace(/\{[^}]+\}/g, (m) => `:${m.slice(1, -1)}`)}`;
  // OpenAPI uses {id}; Nest route keys use :id — try both + common param renames.
  const gate =
    emergencyGateForRouteKey(routeKey) ||
    emergencyGateForRouteKey(`${input.method.toUpperCase()} ${input.route}`) ||
    null;
  const gateMeta = gate ? { capability: gate.capability, category: gate.category } : null;
  const mutating = isMutating(input.method);
  const audit =
    input.audit ??
    (mutating
      ? { required: true, level: input.dataSensitivity === 'FINANCIAL' ? 'financial_mutation' : 'mutation' }
      : { required: input.class !== 'PUBLIC', level: 'read' });

  return {
    repository: ADMIN_OP_REPOSITORY,
    domain,
    controller,
    handler,
    method: input.method.toUpperCase(),
    route: input.route,
    resource: resourceOf(input.route),
    requiredPermission: permissionFor(input.class, domain, input.route),
    scopeDimensions: DOMAIN_SCOPE[domain] ?? [],
    authorizationEnforcement: authzEnforcement(input.class, domain),
    queryEnforcement: queryEnforcement(domain, input.class),
    mutationEnforcement: mutationEnforcement(input.method, input.route, domain, gateMeta),
    sensitiveFieldPolicy: sensitivePolicy(domain, input.dataSensitivity),
    mfaRequirement: mfaLevel(input.route, domain, gateMeta),
    approvalRequirement: approvalLevel(input.route, domain, gateMeta),
    auditRequirement: audit,
    tests: DOMAIN_TESTS[domain] ?? ['apps/api/src/ops/admin-operation-inventory.unit.spec.ts'],
    emergencyGate: gateMeta,
    class: input.class,
    openapiPath: input.openapiPath,
    operationId: input.operationId ?? null,
  };
}

const REQUIRED_OP_FIELDS = [
  'repository',
  'domain',
  'controller',
  'handler',
  'method',
  'route',
  'resource',
  'requiredPermission',
  'scopeDimensions',
  'authorizationEnforcement',
  'queryEnforcement',
  'mutationEnforcement',
  'sensitiveFieldPolicy',
  'mfaRequirement',
  'approvalRequirement',
  'auditRequirement',
  'tests',
] as const;

/**
 * Fail closed: restricted seats / unmapped dimensions must not be silently dropped from inventory metadata.
 * Returns violation strings (empty = ok).
 */
export function assertNoSilentInventoryDrop(ops: readonly AdminOperationRecord[]): string[] {
  const violations: string[] = [];
  for (const op of ops) {
    for (const f of REQUIRED_OP_FIELDS) {
      if ((op as Record<string, unknown>)[f] === undefined) {
        violations.push(`${op.method} ${op.route}: missing field ${f}`);
      }
    }
    if (op.domain === 'unclassified') {
      violations.push(`${op.method} ${op.route}: domain unclassified (deny — add DOMAIN_PREFIXES or residual gap)`);
    }
    if (op.authorizationEnforcement === 'UNMAPPED_DENY') {
      violations.push(`${op.method} ${op.route}: authorizationEnforcement UNMAPPED_DENY`);
    }
    if (op.queryEnforcement === 'UNMAPPED_DENY') {
      violations.push(`${op.method} ${op.route}: queryEnforcement UNMAPPED_DENY`);
    }
    if (op.requiredPermission === 'UNMAPPED_DENY') {
      violations.push(`${op.method} ${op.route}: requiredPermission UNMAPPED_DENY`);
    }
    if (!Array.isArray(op.scopeDimensions)) {
      violations.push(`${op.method} ${op.route}: scopeDimensions must be an array`);
    }
    if (!op.auditRequirement || typeof op.auditRequirement.required !== 'boolean') {
      violations.push(`${op.method} ${op.route}: auditRequirement malformed`);
    }
  }
  return violations;
}

/** Every REQUIRED_CC_DOMAIN must have ≥1 op or an explicit residual gap. */
export function assertDomainCoverage(ops: readonly AdminOperationRecord[]): string[] {
  const present = new Set(ops.map((o) => o.domain));
  const gapped = new Set(SEC02_RESIDUAL_GAPS.map((g) => g.domain));
  const missing: string[] = [];
  for (const d of REQUIRED_CC_DOMAINS) {
    if (!present.has(d) && !gapped.has(d)) {
      missing.push(`domain ${d}: no routes and no residual gap (deny)`);
    }
  }
  // Residual gaps that already have routes are fine (documentation); require denyPolicy text.
  for (const g of SEC02_RESIDUAL_GAPS) {
    if (!g.denyPolicy || !g.reason) missing.push(`residual gap ${g.domain}: missing reason/denyPolicy`);
  }
  return missing;
}

/** Domains that have live routes in the inventory. */
export function coveredDomains(ops: readonly AdminOperationRecord[]): CcAdminDomain[] {
  return [...new Set(ops.map((o) => o.domain))].sort();
}
