/** Port: the provider acquisition CRM read the ops Provider 360 shows (Growth owns the CRM; the adapter is ProviderAcquisitionService). */
export const PROVIDER_ACQUISITION_READ = Symbol('PROVIDER_ACQUISITION_READ');
export interface ProviderAcquisitionReadPort {
  readForProvider360(u: any, input: { orgRef: string; canonicalOrgId?: string | null; market: string; vertical?: string | null; applicationId?: string | null }): Promise<Record<string, any>>;
}
