/**
 * Control Center Unified Reporting Center (ENT-03 / Final Directive §38).
 *
 * Reusable administrative reporting over **existing** SoRs — no warehouse.
 * Domains catalogue the authorized aggregate / drill-down / export surfaces already
 * shipped (executive, CS, leads, audit, …). Filtering, grouping, saved views,
 * scheduled generation, sharing, and auth revalidation live here as pure rules.
 *
 * Auth is revalidated (1) when a report runs, (2) before scheduled delivery, and
 * (3) on download — via `revalidateReportAuth`. Assignment revoke / offboard stops
 * scheduled disclosure (`shouldDiscloseScheduled` / `revokeSchedulesForPrincipal` plan).
 */
import { assignmentCoversProduct, type RoleAssignment } from '../auth/assignments-public';
import { canAccessWorkspace, type ProductScope } from '../auth/auth-public';
import { isAssignmentEffective } from '../common/assignment-scoped-query';
import { resolveResourceMarkets } from './control-center-resource-scope';
import { deploymentSupportedMarkets } from './control-center-p12';

export const REPORTING_ENABLE_ENV = 'CONTROL_CENTER_REPORTING_ENABLED';

/** OFF by default: only explicit true / 1 / on enables the Reporting Center. */
export function reportingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[REPORTING_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function reportingDenial(
  env: NodeJS.ProcessEnv = process.env,
): { code: 'FEATURE_DISABLED'; key: string; scope: 'env'; message: string } | null {
  if (reportingEnabled(env)) return null;
  return {
    code: 'FEATURE_DISABLED',
    key: REPORTING_ENABLE_ENV,
    scope: 'env',
    message: `Unified Reporting Center is off (set ${REPORTING_ENABLE_ENV}=true to enable)`,
  };
}

/** Report domain catalogue (ENT-03). Each row points at an existing SoR / route — not a new warehouse. */
export const REPORT_DOMAINS = [
  'executive',
  'marketplace',
  'business',
  'finance',
  'subscription',
  'cs',
  'provider_registry',
  'adoption',
  'retention',
  'marketing',
  'support',
  'compliance',
  'ops',
  'identity_security',
  'audit',
  'country',
  'vertical',
] as const;
export type ReportDomain = (typeof REPORT_DOMAINS)[number];

export type ReportWorkspace = 'global' | 'marketplace' | 'business' | 'shared';
export type ReportSensitivity = 'AGGREGATE' | 'OPERATIONAL' | 'FINANCIAL' | 'SENSITIVE' | 'CLINICAL';
export type ReportGroupBy = 'none' | 'market' | 'product' | 'vertical' | 'day' | 'week' | 'month';

export interface ReportDomainDef {
  domain: ReportDomain;
  workspace: ReportWorkspace;
  /** Existing Control Center / ops path that owns the numbers (no second SoR). */
  sourcePath: string;
  sensitivity: ReportSensitivity;
  /** Columns allowed in aggregates / exports (never clinical free-text). */
  columns: readonly string[];
  /** Roles that may read the domain (break-glass always included at evaluation). */
  readRoles: readonly string[];
  /** Roles that may export / schedule (subset of read). */
  exportRoles: readonly string[];
  /** When true, exports need a second-person approval before async generation. */
  exportRequiresApproval: boolean;
  clinicalForbidden: true;
  descriptionEn: string;
  descriptionAr: string;
}

const BREAK_GLASS = ['platform_owner', 'super_admin'] as const;
const MX_SUPERS = [...BREAK_GLASS, 'marketplace_super_admin'] as const;
const BIZ_SUPERS = [...BREAK_GLASS, 'business_super_admin', 'kiorly_admin'] as const;
const FINANCE = [...BREAK_GLASS, 'finance', 'ops_admin', 'kiorly_finance'] as const;
const SUPPORT = [...BREAK_GLASS, 'support', 'ops_admin', 'kiorly_support', 'marketplace_super_admin', 'business_super_admin'] as const;
const OPS = [...BREAK_GLASS, 'ops_admin', 'marketplace_super_admin', 'business_super_admin', 'kiorly_ops'] as const;
const GROWTH = [...BREAK_GLASS, 'growth_admin', 'marketing', 'sales', 'marketplace_super_admin'] as const;
const LEGAL = [...BREAK_GLASS, 'legal', 'hr', 'kiorly_legal', 'kiorly_hr', 'ops_admin'] as const;
const EXEC = [
  ...BREAK_GLASS,
  'ops_admin',
  'finance',
  'support',
  'growth_admin',
  'marketing',
  'sales',
  'legal',
  'hr',
  'marketplace_super_admin',
  'business_super_admin',
  'kiorly_admin',
  'kiorly_ops',
  'kiorly_marketing',
  'kiorly_sales',
  'kiorly_finance',
  'kiorly_legal',
  'kiorly_hr',
  'kiorly_support',
  'pricing_publisher',
] as const;

/** Authoritative domain catalogue — keep Docs/CONTROL_CENTER.md in sync. */
export const REPORT_DOMAIN_CATALOGUE: readonly ReportDomainDef[] = [
  {
    domain: 'executive',
    workspace: 'global',
    sourcePath: 'admin/internal/control-center/executive',
    sensitivity: 'AGGREGATE',
    columns: ['key', 'product', 'state', 'value', 'unit', 'currency', 'period', 'market'],
    readRoles: EXEC,
    exportRoles: [...BREAK_GLASS, 'ops_admin', 'finance', 'marketplace_super_admin', 'business_super_admin', 'kiorly_admin', 'kiorly_finance'],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Privacy-preserving executive aggregates (existing executive dashboard).',
    descriptionAr: 'مجاميع تنفيذية تحافظ على الخصوصية (لوحة التنفيذ الحالية).',
  },
  {
    domain: 'marketplace',
    workspace: 'marketplace',
    sourcePath: 'admin/internal/control-center/executive?product=marketplace',
    sensitivity: 'AGGREGATE',
    columns: ['gmvMinor', 'commissionNetMinor', 'refundsSettledMinor', 'market', 'period'],
    readRoles: [...MX_SUPERS, 'ops_admin', 'finance', 'growth_admin'],
    exportRoles: [...MX_SUPERS, 'ops_admin', 'finance'],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Marketplace GBV / commission / refund aggregates (executive marketplace lane).',
    descriptionAr: 'مجاميع السوق (حجم الأعمال / العمولة / الاسترداد).',
  },
  {
    domain: 'business',
    workspace: 'business',
    sourcePath: 'admin/internal/control-center/executive?product=business',
    sensitivity: 'AGGREGATE',
    columns: ['partnerLive', 'commissionClaimsMinor', 'cashSaasMinor', 'market', 'period'],
    readRoles: [...BIZ_SUPERS, 'kiorly_ops', 'kiorly_finance', 'finance'],
    exportRoles: [...BIZ_SUPERS, 'kiorly_finance'],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Business org / SaaS cash / commission claim aggregates.',
    descriptionAr: 'مجاميع أعمال كيورلي (المنظمات / الاشتراك النقدي / مطالبات العمولة).',
  },
  {
    domain: 'finance',
    workspace: 'shared',
    sourcePath: 'admin/commissions',
    sensitivity: 'FINANCIAL',
    columns: ['scope', 'amountMinor', 'currency', 'market', 'product', 'status'],
    readRoles: FINANCE,
    exportRoles: FINANCE,
    exportRequiresApproval: true,
    clinicalForbidden: true,
    descriptionEn: 'Finance-scoped commission / fee read surfaces (FinanceScopeGuard remains authority).',
    descriptionAr: 'أسطح قراءة مالية للنطاق (حارس النطاق المالي يبقى المرجع).',
  },
  {
    domain: 'subscription',
    workspace: 'business',
    sourcePath: 'admin/internal/control-center/billing-subscriptions',
    sensitivity: 'FINANCIAL',
    columns: ['vertical', 'metricKind', 'value', 'currency', 'availability'],
    readRoles: [...BIZ_SUPERS, 'kiorly_finance', 'finance'],
    exportRoles: [...BIZ_SUPERS, 'kiorly_finance'],
    exportRequiresApproval: true,
    clinicalForbidden: true,
    descriptionEn: 'Subscription billing read contracts (estimated / recognized / unavailable / cash).',
    descriptionAr: 'عقود قراءة فوترة الاشتراك (مقدّر / معترف / غير متاح / نقدي).',
  },
  {
    domain: 'cs',
    workspace: 'business',
    sourcePath: 'admin/internal/control-center/customer-success/reports',
    sensitivity: 'OPERATIONAL',
    columns: ['orgRef', 'market', 'health', 'ownerSub', 'product'],
    readRoles: [...BIZ_SUPERS, 'kiorly_ops'],
    exportRoles: [...BIZ_SUPERS],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Customer Success portfolio / renewals / escalations / onboarding reports.',
    descriptionAr: 'تقارير نجاح العملاء (المحفظة / التجديد / التصعيد / التفعيل).',
  },
  {
    domain: 'provider_registry',
    workspace: 'business',
    sourcePath: 'admin/internal/control-center/providers',
    sensitivity: 'OPERATIONAL',
    columns: [
      'orgRef',
      'market',
      'product',
      'ownerSub',
      'health',
      'healthScore',
      'activityStatus',
      'acquisition',
      'onboarding',
      'commercial',
      'marketplace',
      'compliance',
      'openSignals',
      'openTasks',
      'openEscalations',
    ],
    readRoles: [...BIZ_SUPERS, 'kiorly_ops', 'kiorly_sales', 'kiorly_finance', 'kiorly_legal', 'kiorly_support'],
    exportRoles: [...BIZ_SUPERS],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Provider Registry operational export (assignment-preserving; no contact, financial, or clinical fields).',
    descriptionAr: 'تصدير تشغيلي لسجل مقدمي الخدمة (يحافظ على نطاق التكليف؛ بلا حقول اتصال أو مالية أو سريرية).',
  },
  {
    domain: 'adoption',
    workspace: 'business',
    sourcePath: 'admin/internal/control-center/customer-success/reports/onboarding',
    sensitivity: 'OPERATIONAL',
    columns: ['orgRef', 'market', 'bookingsInWindow', 'milestonesReached', 'health'],
    readRoles: [...BIZ_SUPERS, 'kiorly_ops'],
    exportRoles: [...BIZ_SUPERS],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Adoption / activation milestones from Customer Success indicators.',
    descriptionAr: 'مؤشرات التبنّي والتفعيل من مركز نجاح العملاء.',
  },
  {
    domain: 'retention',
    workspace: 'business',
    sourcePath: 'admin/internal/control-center/customer-success/reports/renewals',
    sensitivity: 'OPERATIONAL',
    columns: ['orgRef', 'market', 'renewalDueAt', 'trialEndsAt', 'health'],
    readRoles: [...BIZ_SUPERS, 'kiorly_ops'],
    exportRoles: [...BIZ_SUPERS],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Retention / renewal windows (CS-recorded dates; billing stays in product).',
    descriptionAr: 'نوافذ الاحتفاظ والتجديد (تواريخ مسجّلة لدى نجاح العملاء).',
  },
  {
    domain: 'marketing',
    workspace: 'marketplace',
    sourcePath: 'admin/leads',
    sensitivity: 'OPERATIONAL',
    columns: ['status', 'market', 'count', 'source'],
    readRoles: [...GROWTH, 'ops_admin'],
    exportRoles: [...MX_SUPERS, 'growth_admin', 'ops_admin'],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Marketing / join-request aggregates (leads summary; contact export stays on leads path).',
    descriptionAr: 'مجاميع التسويق وطلبات الانضمام (ملخص العملاء المحتملين).',
  },
  {
    domain: 'support',
    workspace: 'shared',
    sourcePath: 'admin/internal/control-center/support-tickets',
    sensitivity: 'OPERATIONAL',
    columns: ['status', 'priority', 'market', 'productScope', 'count'],
    readRoles: SUPPORT,
    exportRoles: [...BREAK_GLASS, 'ops_admin', 'marketplace_super_admin', 'business_super_admin'],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Support ticket counts by status/priority (masked; no clinical free text).',
    descriptionAr: 'عداد تذاكر الدعم حسب الحالة/الأولوية (بدون نص سريري).',
  },
  {
    domain: 'compliance',
    workspace: 'global',
    sourcePath: 'admin/internal/control-center/compliance',
    sensitivity: 'OPERATIONAL',
    columns: ['hub', 'link', 'owner'],
    readRoles: LEGAL,
    exportRoles: [...BREAK_GLASS, 'legal', 'ops_admin'],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Compliance hub links (comms seal, access-review, growth audit) — no second SoR.',
    descriptionAr: 'روابط مركز الامتثال (لا مخزن ثانٍ).',
  },
  {
    domain: 'ops',
    workspace: 'global',
    sourcePath: 'admin/internal/control-center/queue-board',
    sensitivity: 'OPERATIONAL',
    columns: ['queue', 'count', 'sla', 'workspace'],
    readRoles: OPS,
    exportRoles: [...BREAK_GLASS, 'ops_admin'],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Ops queue / platform health aggregates.',
    descriptionAr: 'مجاميع طوابير العمليات وصحة المنصة.',
  },
  {
    domain: 'identity_security',
    workspace: 'global',
    sourcePath: 'identity/governance',
    sensitivity: 'SENSITIVE',
    columns: ['queue', 'count', 'status'],
    readRoles: [...BREAK_GLASS, 'identity_provider_steward', 'identity_org_steward', 'identity_workforce_steward', 'hr', 'legal'],
    exportRoles: [...BREAK_GLASS, 'identity_provider_steward'],
    exportRequiresApproval: true,
    clinicalForbidden: true,
    descriptionEn: 'Identity / security governance queue counts (steward scoped).',
    descriptionAr: 'عداد طوابير حوكمة الهوية والأمن.',
  },
  {
    domain: 'audit',
    workspace: 'shared',
    sourcePath: 'admin/internal/control-center/audit-events',
    sensitivity: 'SENSITIVE',
    columns: ['action', 'actor', 'outcome', 'resource', 'workspace', 'market', 'createdAt'],
    readRoles: [...BREAK_GLASS, 'ops_admin', 'legal', 'finance', 'support', 'kiorly_legal', 'kiorly_support'],
    exportRoles: [...BREAK_GLASS, 'ops_admin', 'legal'],
    exportRequiresApproval: true,
    clinicalForbidden: true,
    descriptionEn: 'Unified Audit Center search (redacted metadata over existing AuditLog).',
    descriptionAr: 'بحث مركز التدقيق الموحّد (بيانات وصفية منقّحة).',
  },
  {
    domain: 'country',
    workspace: 'shared',
    sourcePath: 'admin/internal/control-center/executive',
    sensitivity: 'AGGREGATE',
    columns: ['market', 'metric', 'value', 'product'],
    readRoles: EXEC,
    exportRoles: [...BREAK_GLASS, 'ops_admin', 'finance', 'marketplace_super_admin', 'business_super_admin'],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Country-sliced aggregates (caller markets only; never expands scope).',
    descriptionAr: 'مجاميع حسب الدولة (أسواق المستدعي فقط).',
  },
  {
    domain: 'vertical',
    workspace: 'shared',
    sourcePath: 'admin/internal/control-center/executive',
    sensitivity: 'AGGREGATE',
    columns: ['vertical', 'metric', 'value', 'market'],
    readRoles: EXEC,
    exportRoles: [...BREAK_GLASS, 'ops_admin', 'finance', 'marketplace_super_admin', 'business_super_admin'],
    exportRequiresApproval: false,
    clinicalForbidden: true,
    descriptionEn: 'Vertical-sliced aggregates within authorized product seats.',
    descriptionAr: 'مجاميع حسب القطاع ضمن مقاعد المنتج المصرّح بها.',
  },
];

const DOMAIN_BY_ID = new Map(REPORT_DOMAIN_CATALOGUE.map((d) => [d.domain, d]));

export function reportDomainOf(domain: string): ReportDomainDef | null {
  return DOMAIN_BY_ID.get(domain as ReportDomain) ?? null;
}

/**
 * Provider Registry exports stay on the dedicated Provider 360 route.
 * The reporting download path does not re-check organisation scope or offboarding,
 * so it must not serve `provider_registry` artifacts.
 */
export function reportingOwnsExportDomain(domain: string): boolean {
  return domain !== 'provider_registry';
}

export const REPORT_GROUP_BY = ['none', 'market', 'product', 'vertical', 'day', 'week', 'month'] as const;
export const REPORT_SCHEDULE_CRONS = ['daily', 'weekly', 'monthly'] as const;
export type ReportScheduleCron = (typeof REPORT_SCHEDULE_CRONS)[number];

export type ReportAuthPrincipal = {
  sub: string;
  roles: readonly string[];
  assignments?: readonly RoleAssignment[] | null;
};

export type ReportAuthDenial =
  | { ok: false; code: 'FEATURE_DISABLED'; message: string; key?: string; scope?: string }
  | { ok: false; code: 'DOMAIN_UNKNOWN'; message: string }
  | { ok: false; code: 'FORBIDDEN_ROLE'; message: string }
  | { ok: false; code: 'FORBIDDEN_WORKSPACE'; message: string }
  | { ok: false; code: 'FORBIDDEN_COUNTRY'; message: string }
  | { ok: false; code: 'FORBIDDEN_CLINICAL_DATA'; message: string }
  | { ok: false; code: 'ASSIGNMENT_REVOKED'; message: string }
  | { ok: false; code: 'OFFBOARDED'; message: string };

export type ReportAuthOk = {
  ok: true;
  domain: ReportDomainDef;
  markets: string[];
  canExport: boolean;
  exportRequiresApproval: boolean;
};

/**
 * Revalidate auth for report run / scheduled delivery / download.
 * Fail-closed on revoked or ineffective assignments when a structured seat list is attached.
 */
export function revalidateReportAuth(
  principal: ReportAuthPrincipal,
  domainId: string,
  opts: {
    market?: string | null;
    needExport?: boolean;
    env?: NodeJS.ProcessEnv;
    now?: Date;
    /** When true, any structured assignment list that is empty / all-ineffective denies. */
    requireEffectiveAssignment?: boolean;
    offboarded?: boolean;
  } = {},
): ReportAuthOk | ReportAuthDenial {
  const denial = reportingDenial(opts.env);
  if (denial) return { ok: false, code: denial.code, message: denial.message, key: denial.key, scope: denial.scope };
  if (opts.offboarded) return { ok: false, code: 'OFFBOARDED', message: 'Principal is offboarded; reporting disclosure stopped' };

  const domain = reportDomainOf(domainId);
  if (!domain) return { ok: false, code: 'DOMAIN_UNKNOWN', message: `Unknown report domain: ${domainId}` };
  if (domain.clinicalForbidden === true && domain.sensitivity === 'CLINICAL') {
    return { ok: false, code: 'FORBIDDEN_CLINICAL_DATA', message: 'Clinical reporting is denied in Control Center' };
  }

  const roles = principal.roles ?? [];
  const assignments = principal.assignments ?? null;
  const now = opts.now ?? new Date();

  // Structured seats: one effective assignment must carry the domain role and workspace.
  // A role on one seat must not borrow countries from another seat.
  if (assignments) {
    const effective = assignments.filter((a) => isAssignmentEffective(a, now));
    if (opts.requireEffectiveAssignment !== false && assignments.length > 0 && effective.length === 0) {
      return { ok: false, code: 'ASSIGNMENT_REVOKED', message: 'No effective role assignment remains; disclosure stopped' };
    }
    const readers = effective.filter((a) => reportAssignmentAllows(a, domain, 'read'));
    if (!readers.length) {
      return { ok: false, code: 'FORBIDDEN_ROLE', message: 'No single assignment authorizes this report domain' };
    }
    const exporters = effective.filter((a) => reportAssignmentAllows(a, domain, 'export'));
    const env = opts.env ?? process.env;
    const readMarkets = marketsFromReportAssignments(readers, env);
    const exportMarkets = marketsFromReportAssignments(exporters, env);
    if (opts.needExport && !exporters.length) {
      return { ok: false, code: 'FORBIDDEN_ROLE', message: 'No single assignment authorizes export of this report domain' };
    }
    const markets = opts.needExport ? exportMarkets.filter((m) => readMarkets.includes(m)) : readMarkets;
    if (opts.market) {
      const m = opts.market.trim().toUpperCase();
      if (!markets.includes(m)) {
        return { ok: false, code: 'FORBIDDEN_COUNTRY', message: `Market ${m} is outside the caller's scope` };
      }
      return {
        ok: true,
        domain,
        markets: [m],
        canExport: exportMarkets.includes(m),
        exportRequiresApproval: domain.exportRequiresApproval,
      };
    }
    return {
      ok: true,
      domain,
      markets,
      canExport: exportMarkets.some((m) => readMarkets.includes(m)),
      exportRequiresApproval: domain.exportRequiresApproval,
    };
  }

  const hasRead = roles.some((r) => domain.readRoles.includes(r));
  if (!hasRead) return { ok: false, code: 'FORBIDDEN_ROLE', message: 'Insufficient role for this report domain' };
  if (opts.needExport && !roles.some((r) => domain.exportRoles.includes(r))) {
    return { ok: false, code: 'FORBIDDEN_ROLE', message: 'Insufficient role to export this report domain' };
  }

  if (domain.workspace !== 'shared') {
    if (!canAccessWorkspace(roles as string[], domain.workspace as ProductScope)) {
      return { ok: false, code: 'FORBIDDEN_WORKSPACE', message: `Workspace ${domain.workspace} denied for this token` };
    }
  }

  const markets = resolveResourceMarkets({
    roles,
    assignments,
    product: domain.workspace === 'shared' ? undefined : domain.workspace,
    requestedMarket: opts.market ?? undefined,
    env: opts.env ?? process.env,
  });
  if (opts.market) {
    const m = opts.market.trim().toUpperCase();
    if (!markets.includes(m)) {
      return { ok: false, code: 'FORBIDDEN_COUNTRY', message: `Market ${m} is outside the caller's scope` };
    }
  }

  return {
    ok: true,
    domain,
    markets: markets.filter((m) => m !== '*'),
    canExport: roles.some((r) => domain.exportRoles.includes(r)),
    exportRequiresApproval: domain.exportRequiresApproval,
  };
}

/** One assignment independently authorizes a report read or export. */
export function reportAssignmentAllows(
  assignment: RoleAssignment,
  domain: ReportDomainDef,
  need: 'read' | 'export',
): boolean {
  const roles = need === 'export' ? domain.exportRoles : domain.readRoles;
  if (!roles.includes(assignment.role)) return false;
  if (domain.workspace === 'shared') return true;
  return assignmentCoversProduct(assignment, domain.workspace);
}

function assignmentCoversMarket(assignment: RoleAssignment, market: string): boolean {
  const countries = assignment.countries ?? [];
  if (!countries.length) return false;
  if (countries.some((c) => c === '*')) return true;
  const want = market.trim().toUpperCase();
  return countries.some((c) => c.trim().toUpperCase() === want);
}

function marketsFromReportAssignments(assignments: readonly RoleAssignment[], env: NodeJS.ProcessEnv): string[] {
  const deployment = deploymentSupportedMarkets(env);
  const deploySet = new Set(deployment);
  const out = new Set<string>();
  for (const a of assignments) {
    const countries = a.countries ?? [];
    if (countries.some((c) => c === '*')) {
      for (const m of deployment) out.add(m);
      continue;
    }
    for (const c of countries) {
      const m = c.trim().toUpperCase();
      if (deploySet.has(m)) out.add(m);
    }
  }
  return [...out];
}

const REPORT_REVOKE_GOVERNORS = ['platform_owner', 'super_admin', 'ops_admin'] as const;

/** Requester may revoke their own export. A governor needs one covering assignment. */
export function reportGovernorMayRevoke(
  principal: ReportAuthPrincipal,
  domainId: string,
  market?: string | null,
  opts: { now?: Date } = {},
): boolean {
  const domain = reportDomainOf(domainId);
  if (!domain) return false;
  const assignments = principal.assignments ?? null;
  if (assignments) {
    const now = opts.now ?? new Date();
    return assignments.some((a) => {
      if (!isAssignmentEffective(a, now)) return false;
      if (!(REPORT_REVOKE_GOVERNORS as readonly string[]).includes(a.role)) return false;
      if (domain.workspace !== 'shared' && !assignmentCoversProduct(a, domain.workspace)) return false;
      if (market && !assignmentCoversMarket(a, market)) return false;
      return true;
    });
  }
  return (principal.roles ?? []).some((r) => (REPORT_REVOKE_GOVERNORS as readonly string[]).includes(r));
}

/** Domains the principal may see (catalogue filtered by auth). */
export function catalogueForPrincipal(principal: ReportAuthPrincipal, env?: NodeJS.ProcessEnv): ReportDomainDef[] {
  return REPORT_DOMAIN_CATALOGUE.filter((d) => revalidateReportAuth(principal, d.domain, { env }).ok);
}

/**
 * Markets a report may query. The authorized set comes from revalidateReportAuth.
 * An omitted filter returns every authorized market. It never defaults to EG,
 * and it never substitutes a market outside that set.
 */
export function reportMarketsToQuery(authorized: readonly string[], requested?: string | null): string[] {
  const allowed = [...new Set(authorized.map((m) => m.trim().toUpperCase()).filter((m) => m && m !== '*'))];
  if (!allowed.length) return [];
  const want = (requested ?? '').trim().toUpperCase();
  if (!want) return allowed;
  return allowed.includes(want) ? [want] : [];
}

/** Operational rows with a missing or out-of-scope market are dropped. */
export function filterReportRowsToMarkets(
  rows: readonly Record<string, unknown>[],
  authorized: readonly string[],
): Record<string, unknown>[] {
  const allowed = new Set(reportMarketsToQuery(authorized));
  if (!allowed.size) return [];
  return rows.filter((row) => {
    const market = typeof row.market === 'string' ? row.market.trim().toUpperCase() : '';
    return market.length > 0 && allowed.has(market);
  });
}

export type ReportFilters = {
  domain: ReportDomain;
  market?: string | null;
  product?: string | null;
  vertical?: string | null;
  groupBy?: ReportGroupBy;
  period?: string | null;
  q?: string | null;
};

export type ReportFiltersError = { code: string; message: string };

export function parseReportFilters(input: Record<string, unknown>): ReportFilters | ReportFiltersError {
  const domain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
  if (!(REPORT_DOMAINS as readonly string[]).includes(domain)) {
    return { code: 'DOMAIN_UNKNOWN', message: `domain must be one of ${REPORT_DOMAINS.join(', ')}` };
  }
  const groupByRaw = typeof input.groupBy === 'string' ? input.groupBy.trim().toLowerCase() : 'none';
  if (!(REPORT_GROUP_BY as readonly string[]).includes(groupByRaw)) {
    return { code: 'GROUP_BY_UNKNOWN', message: `groupBy must be one of ${REPORT_GROUP_BY.join(', ')}` };
  }
  const market = typeof input.market === 'string' && input.market.trim() ? input.market.trim().toUpperCase() : null;
  const product = typeof input.product === 'string' && input.product.trim() ? input.product.trim().toLowerCase() : null;
  const vertical = typeof input.vertical === 'string' && input.vertical.trim() ? input.vertical.trim().toLowerCase() : null;
  const period = typeof input.period === 'string' && input.period.trim() ? input.period.trim().toLowerCase() : null;
  const q = typeof input.q === 'string' && input.q.trim() ? input.q.trim().slice(0, 120) : null;
  return {
    domain: domain as ReportDomain,
    market,
    product,
    vertical,
    groupBy: groupByRaw as ReportGroupBy,
    period,
    q,
  };
}

/** Authorize columns against the domain allow-list (never expand). */
export function authorizeColumns(domain: ReportDomainDef, requested: readonly string[] | null | undefined): string[] {
  if (!requested?.length) return [...domain.columns];
  const allow = new Set(domain.columns);
  return requested.map((c) => c.trim()).filter((c) => c && allow.has(c));
}

export type SavedViewInput = {
  name: string;
  domain: ReportDomain;
  filters: ReportFilters;
  columns: string[];
  sharedWithSubs?: string[];
};

export function parseSavedView(
  body: Record<string, unknown>,
  domain: ReportDomainDef,
): SavedViewInput | ReportFiltersError {
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
  if (name.length < 2) return { code: 'NAME_REQUIRED', message: 'Saved view name must be 2–80 characters' };
  const filters = parseReportFilters({ ...((body.filters as object) ?? body), domain: domain.domain });
  if ('code' in filters) return filters;
  const columns = authorizeColumns(domain, Array.isArray(body.columns) ? (body.columns as string[]) : null);
  if (!columns.length) return { code: 'COLUMNS_EMPTY', message: 'At least one authorized column is required' };
  const sharedWithSubs = Array.isArray(body.sharedWithSubs)
    ? (body.sharedWithSubs as unknown[])
        .filter((s): s is string => typeof s === 'string' && /^[A-Za-z0-9_.:@|-]{1,128}$/.test(s))
        .slice(0, 20)
    : [];
  return { name, domain: domain.domain, filters, columns, sharedWithSubs };
}

export type ScheduleInput = {
  cron: ReportScheduleCron;
  domain: ReportDomain;
  filters: ReportFilters;
  columns: string[];
  shareWithSubs: string[];
};

export function parseSchedule(
  body: Record<string, unknown>,
  domain: ReportDomainDef,
): ScheduleInput | ReportFiltersError {
  const cron = typeof body.cron === 'string' ? body.cron.trim().toLowerCase() : '';
  if (!(REPORT_SCHEDULE_CRONS as readonly string[]).includes(cron)) {
    return { code: 'CRON_UNKNOWN', message: `cron must be one of ${REPORT_SCHEDULE_CRONS.join(', ')}` };
  }
  const filters = parseReportFilters({ ...((body.filters as object) ?? body), domain: domain.domain });
  if ('code' in filters) return filters;
  const columns = authorizeColumns(domain, Array.isArray(body.columns) ? (body.columns as string[]) : null);
  if (!columns.length) return { code: 'COLUMNS_EMPTY', message: 'At least one authorized column is required' };
  const shareWithSubs = Array.isArray(body.shareWithSubs)
    ? (body.shareWithSubs as unknown[])
        .filter((s): s is string => typeof s === 'string' && /^[A-Za-z0-9_.:@|-]{1,128}$/.test(s))
        .slice(0, 20)
    : [];
  return { cron: cron as ReportScheduleCron, domain: domain.domain, filters, columns, shareWithSubs };
}

export type GenerationStatus = 'IDLE' | 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'REVOKED' | 'EXPIRED';

export function nextRunAt(cron: ReportScheduleCron, from = new Date()): Date {
  const d = new Date(from.getTime());
  if (cron === 'daily') {
    d.setUTCDate(d.getUTCDate() + 1);
    d.setUTCHours(6, 0, 0, 0);
    return d;
  }
  if (cron === 'weekly') {
    d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7));
    d.setUTCHours(6, 0, 0, 0);
    return d;
  }
  // monthly — first of next month 06:00Z
  d.setUTCMonth(d.getUTCMonth() + 1, 1);
  d.setUTCHours(6, 0, 0, 0);
  return d;
}

/**
 * Scheduled disclosure gate: stop after assignment revoke / offboard / feature OFF.
 * Called before delivery (ENT-03).
 */
export function shouldDiscloseScheduled(
  principal: ReportAuthPrincipal,
  domainId: string,
  opts: { market?: string | null; env?: NodeJS.ProcessEnv; now?: Date; offboarded?: boolean } = {},
): { disclose: true; auth: ReportAuthOk } | { disclose: false; reason: ReportAuthDenial } {
  const auth = revalidateReportAuth(principal, domainId, {
    ...opts,
    needExport: true,
    requireEffectiveAssignment: true,
  });
  if (!auth.ok) return { disclose: false, reason: auth };
  return { disclose: true, auth };
}

/** Pure plan for offboard / seat revoke: which schedule ids to disable. */
export function scheduleIdsOwnedBy(sub: string, rows: ReadonlyArray<{ id: string; ownerSub: string; status: string }>): string[] {
  return rows.filter((r) => r.ownerSub === sub && r.status !== 'REVOKED').map((r) => r.id);
}

/** Drill-down stub: returns the existing source path with filters — never invents rows. */
export function drillDownHref(domain: ReportDomainDef, filters: ReportFilters): string {
  const q = new URLSearchParams();
  if (filters.market) q.set('market', filters.market);
  if (filters.product) q.set('product', filters.product);
  if (filters.vertical) q.set('vertical', filters.vertical);
  if (filters.period) q.set('period', filters.period);
  if (filters.groupBy && filters.groupBy !== 'none') q.set('groupBy', filters.groupBy);
  const qs = q.toString();
  const base = domain.sourcePath.includes('?') ? domain.sourcePath : domain.sourcePath;
  if (!qs) return `/${base}`;
  return domain.sourcePath.includes('?') ? `/${base}&${qs}` : `/${base}?${qs}`;
}

/** Aggregate placeholder rows (FIXTURE): status labels only — real numbers come from domain services. */
export function emptyAggregateFrame(domain: ReportDomainDef, filters: ReportFilters, markets: string[]) {
  return {
    domain: domain.domain,
    workspace: domain.workspace,
    sensitivity: domain.sensitivity,
    clinicalForbidden: true as const,
    sourcePath: domain.sourcePath,
    filters,
    markets,
    groupBy: filters.groupBy ?? 'none',
    columns: [...domain.columns],
    rows: [] as Record<string, unknown>[],
    provenance: 'existing_sor' as const,
    warehouse: false as const,
    drillDown: drillDownHref(domain, filters),
    notes: [
      'Aggregates and exports reuse existing Control Center / product SoRs — no warehouse.',
      'Missing sources stay empty; zeros are never invented for a missing SoR.',
    ],
  };
}
