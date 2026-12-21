/**
 * ENT-08 / CLOSE-036 configuration governance (pure). Runtime env switches and flag workflows stay with their owners;
 * approved `config.change` governed actions are HANDED_OFF with owner instructions — never applied here.
 */
import { enterpriseFlagStates } from './enterprise-ops-flags';

export const CONFIG_OWNERS: Readonly<Record<string, { owner: string; handoffEn: string; handoffAr: string }>> = {
  'env:CONTROL_CENTER_REGISTRY_LIFECYCLE_ENABLED': { owner: 'platform_ops', handoffEn: 'Set env on API task definition after qualification sign-off', handoffAr: 'اضبط المتغير على مهمة API بعد اعتماد التأهيل' },
  'env:CONTROL_CENTER_PATIENT_ACCOUNT_ACTIONS_ENABLED': { owner: 'platform_ops', handoffEn: 'Set env on API task definition after qualification sign-off', handoffAr: 'اضبط المتغير على مهمة API بعد اعتماد التأهيل' },
  'env:CONTROL_CENTER_SUPPORT_OPS_ENABLED': { owner: 'platform_ops', handoffEn: 'Set env on API task definition after qualification sign-off', handoffAr: 'اضبط المتغير على مهمة API بعد اعتماد التأهيل' },
  'env:CONTROL_CENTER_TRUST_SAFETY_ENABLED': { owner: 'platform_ops', handoffEn: 'Set env on API task definition after qualification sign-off', handoffAr: 'اضبط المتغير على مهمة API بعد اعتماد التأهيل' },
  'env:CONTROL_CENTER_MARKETING_CENTER_ENABLED': { owner: 'growth_ops', handoffEn: 'Set env on API task definition after qualification sign-off', handoffAr: 'اضبط المتغير على مهمة API بعد اعتماد التأهيل' },
  'env:CONTROL_CENTER_COMPLIANCE_CENTER_ENABLED': { owner: 'legal_ops', handoffEn: 'Set env on API task definition after qualification sign-off', handoffAr: 'اضبط المتغير على مهمة API بعد اعتماد التأهيل' },
  'env:CONTROL_CENTER_PLATFORM_HEALTH_ENABLED': { owner: 'platform_ops', handoffEn: 'Set env on API task definition after qualification sign-off', handoffAr: 'اضبط المتغير على مهمة API بعد اعتماد التأهيل' },
  'env:CONTROL_CENTER_ACCESS_GOVERNANCE_ENABLED': { owner: 'hr_ops', handoffEn: 'Set env on API task definition after qualification sign-off', handoffAr: 'اضبط المتغير على مهمة API بعد اعتماد التأهيل' },
  'env:CONTROL_CENTER_CONFIG_GOVERNANCE_ENABLED': { owner: 'platform_ops', handoffEn: 'Set env on API task definition after qualification sign-off', handoffAr: 'اضبط المتغير على مهمة API بعد اعتماد التأهيل' },
  'idp:lifecycle': { owner: 'identity_provider_steward', handoffEn: 'Use Identity Provider Management Center lifecycle transition (IDP-05)', handoffAr: 'استخدم انتقال دورة حياة مزود الهوية (IDP-05)' },
  'flag:catalogue': { owner: 'flag_owner', handoffEn: 'Use admin/flags request → approve workflow (existing maker-checker)', handoffAr: 'استخدم طلب الأعلام ثم الاعتماد (صانع-مدقق موجود)' },
};

export function configHandOff(targetRef: string): Record<string, unknown> {
  const meta = CONFIG_OWNERS[targetRef] ?? {
    owner: 'platform_ops',
    handoffEn: 'Apply through the owning workflow documented in CONTROL_CENTER.md',
    handoffAr: 'طبّق عبر سير العمل المالك الموثّق في CONTROL_CENTER.md',
  };
  return { targetRef, ...meta, appliedHere: false };
}

export function configSnapshot(env: NodeJS.ProcessEnv = process.env) {
  return { enterpriseDomains: enterpriseFlagStates(env), note: 'Boolean env switches only; catalogue flags use admin/flags' };
}