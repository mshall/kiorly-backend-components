/**
 * Control Center enterprise operations (WS4, CLOSE-028..036): one env switch per domain.
 * Every switch defaults OFF — only `true` / `1` / `on` enables — until the domain passes security qualification.
 * The Control Center shell kill switch and the finer emergency switches still apply on top (adminWrites / elevation).
 */
import { forbidden } from '../common/errors';

export const ENTERPRISE_DOMAINS = [
  'registry',
  'patientActions',
  'supportOps',
  'trustSafety',
  'marketing',
  'compliance',
  'platformHealth',
  'accessGovernance',
  'configGovernance',
] as const;
export type EnterpriseDomain = (typeof ENTERPRISE_DOMAINS)[number];

export const ENTERPRISE_FLAG_ENV: Readonly<Record<EnterpriseDomain, string>> = {
  registry: 'CONTROL_CENTER_REGISTRY_LIFECYCLE_ENABLED',
  patientActions: 'CONTROL_CENTER_PATIENT_ACCOUNT_ACTIONS_ENABLED',
  supportOps: 'CONTROL_CENTER_SUPPORT_OPS_ENABLED',
  trustSafety: 'CONTROL_CENTER_TRUST_SAFETY_ENABLED',
  marketing: 'CONTROL_CENTER_MARKETING_CENTER_ENABLED',
  compliance: 'CONTROL_CENTER_COMPLIANCE_CENTER_ENABLED',
  platformHealth: 'CONTROL_CENTER_PLATFORM_HEALTH_ENABLED',
  accessGovernance: 'CONTROL_CENTER_ACCESS_GOVERNANCE_ENABLED',
  configGovernance: 'CONTROL_CENTER_CONFIG_GOVERNANCE_ENABLED',
};

export function enterpriseDomainEnabled(domain: EnterpriseDomain, env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[ENTERPRISE_FLAG_ENV[domain]] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function enterpriseDomainDenial(domain: EnterpriseDomain, env: NodeJS.ProcessEnv = process.env) {
  if (enterpriseDomainEnabled(domain, env)) return null;
  const key = ENTERPRISE_FLAG_ENV[domain];
  return { code: 'FEATURE_DISABLED' as const, key, scope: 'env' as const, message: `${key} is off (default) — enable after security qualification` };
}

export function assertEnterpriseDomain(domain: EnterpriseDomain, env: NodeJS.ProcessEnv = process.env): void {
  const d = enterpriseDomainDenial(domain, env);
  if (d) throw forbidden(d.code, d.message, { key: d.key, scope: d.scope });
}

/** Switch states for the config governance snapshot (booleans only, never other env values). */
export function enterpriseFlagStates(env: NodeJS.ProcessEnv = process.env): Array<{ domain: EnterpriseDomain; key: string; enabled: boolean }> {
  return ENTERPRISE_DOMAINS.map((domain) => ({ domain, key: ENTERPRISE_FLAG_ENV[domain], enabled: enterpriseDomainEnabled(domain, env) }));
}
