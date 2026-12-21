// Env switch of the provider acquisition CRM (ADR-023). Shared kernel: growth owns the CRM, the ops calendar only asks whether it is on.
export const PAC_ENABLE_ENV = 'GROWTH_PROVIDER_ACQUISITION_CRM_ENABLED';

/** OFF by default (ADR-023). */
export function providerAcquisitionCrmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[PAC_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}
