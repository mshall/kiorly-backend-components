/**
 * Help Center capabilities (Workstream F).
 *
 * Articles never name a role. They name CAPABILITIES ("may open the Provider Registry"); this registry is the one place that says which seats hold a
 * capability. It mirrors what each console page and its API already require (apps/ops/src/lib/roleAccess.ts is the page gate; the API @Roles / allow lists are
 * the authority). `help-capabilities.drift.unit.spec.ts` fails when a capability that names an `opsRoute` stops agreeing with the console page gate, so the
 * Help Center cannot quietly show more or less than the console lets a person open.
 *
 * Documentation access NEVER grants operational authority: a capability here only decides what the Help Center may show. No operational guard reads this file.
 */
import { INTERNAL_ROLE_NAMES } from '../auth/auth-public';

const BG = ['platform_owner', 'super_admin'] as const;
const ALL: readonly string[] = INTERNAL_ROLE_NAMES;

export interface HelpCapability {
  key: string;
  description: string;
  /** Console page whose gate this capability mirrors (checked by the drift test). null = Help Center specific. */
  opsRoute: string | null;
  /** Seats (built-in roles) that hold it. A custom role holds the intersection of its base role's capabilities and its own permission list. */
  roles: readonly string[];
}

const cap = (key: string, description: string, opsRoute: string | null, roles: readonly string[]): HelpCapability => ({ key, description, opsRoute, roles });

export const HELP_CAPABILITIES: readonly HelpCapability[] = [
  cap('help.read', 'Open the Help Center and read general material (glossary, FAQ, release notes, troubleshooting)', null, ALL),
  cap('help.govern', 'Archive or restore a help article and review its translations (never publishes anything to the public CMS)', null, [...BG, 'marketplace_super_admin', 'business_super_admin', 'legal', 'kiorly_legal']),
  // Role-family Getting Started guides: a guide is shown to the seats of that family only.
  cap('help.guide.platform_owner', 'Getting Started: Platform Owner', null, BG),
  cap('help.guide.marketplace_super_admin', 'Getting Started: Marketplace Super Admin', null, ['marketplace_super_admin', ...BG]),
  cap('help.guide.business_super_admin', 'Getting Started: Business Super Admin', null, ['business_super_admin', ...BG]),
  cap('help.guide.finance', 'Getting Started: Finance', null, ['finance', 'kiorly_finance']),
  cap('help.guide.marketing', 'Getting Started: Marketing', null, ['marketing', 'growth_admin', 'kiorly_marketing', 'pricing_publisher']),
  cap('help.guide.sales', 'Getting Started: Sales', null, ['sales', 'kiorly_sales']),
  cap('help.guide.customer_success', 'Getting Started: Customer Success', null, ['support', 'kiorly_support', 'kiorly_ops', 'kiorly_admin']),
  cap('help.guide.operations', 'Getting Started: Operations', null, ['ops_admin', 'kiorly_ops', 'kiorly_admin']),
  cap('help.guide.security_compliance', 'Getting Started: Security and Compliance', null, ['legal', 'kiorly_legal', 'hr', 'kiorly_hr', 'identity_provider_steward', 'identity_org_steward', 'identity_workforce_steward']),
  cap('help.guide.custom_role', 'Getting Started: custom roles (generated index of what a seat can open)', null, ALL),
  // Feature capabilities, one per console page family. `roles` is what the page gate lets open (drift-tested).
  cap('cc.home.open', 'Open the workspace home and executive view', '/home', ALL),
  cap('cc.permissions.read', 'Open Effective permissions', '/control-center/permissions', ALL),
  cap('cc.reporting.read', 'Open Unified reporting (domains are re-checked per request)', '/control-center/reporting', ALL),
  cap('cc.calendar.read', 'Open the Unified Business Calendar (events re-checked per assignment)', '/control-center/calendar', INTERNAL_ROLE_NAMES.filter((r) => !r.startsWith('passport_ops_'))),
  cap('cc.approvals.read', 'Open the Approvals inbox', '/control-center/approvals', [...BG, 'marketplace_super_admin', 'business_super_admin', 'ops_admin']),
  cap('cc.provider_registry.read', 'Open the Provider Registry and Provider 360', '/control-center/providers', [...BG, 'business_super_admin', 'kiorly_admin', 'kiorly_ops', 'kiorly_sales', 'kiorly_finance', 'kiorly_legal', 'kiorly_support']),
  cap('cc.commercial_management.read', 'Open Commercial management', '/control-center/commercial-management', [...BG, 'business_super_admin', 'ops_admin', 'finance', 'marketing', 'pricing_publisher', 'kiorly_admin', 'kiorly_ops', 'kiorly_finance', 'kiorly_marketing']),
  cap('cc.content.read', 'Open the Content hub (CMS)', '/control-center/content', [...BG, 'marketplace_super_admin', 'business_super_admin', 'ops_admin', 'growth_admin', 'marketing', 'legal', 'kiorly_marketing', 'kiorly_legal']),
  cap('cc.payments_connection.read', 'Open Payments connection', '/payments-connection', [...BG, 'ops_admin']),
  cap('cc.pay_control.read', 'Open the Payment Control Center', '/pay-control', [...BG, 'ops_admin', 'finance']),
  cap('cc.identity_providers.read', 'Open Identity providers', '/control-center/identity-providers', [...BG, 'identity_provider_steward']),
  cap('cc.flags.read', 'Open Feature flags', '/flags', [...BG, 'marketplace_super_admin', 'business_super_admin', 'ops_admin']),
  cap('cc.audit.read', 'Open the Audit center', '/control-center/audit', [...BG, 'marketplace_super_admin', 'business_super_admin', 'ops_admin', 'finance', 'support', 'legal', 'kiorly_legal', 'kiorly_support']),
  cap('cc.workforce.read', 'Open the staff directory and access review', '/staff', [...BG, 'marketplace_super_admin', 'business_super_admin', 'hr', 'kiorly_hr']),
];

export const CAPABILITY_BY_KEY: ReadonlyMap<string, HelpCapability> = new Map(HELP_CAPABILITIES.map((c) => [c.key, c]));
export const CAPABILITY_KEYS: readonly string[] = HELP_CAPABILITIES.map((c) => c.key);
