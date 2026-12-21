/** Port: the vault operations the lab and pharmacy relays need (the records zone provides the adapter, RecordsService). */
export const RECORDS_RELAY = Symbol('RECORDS_RELAY');
export interface RecordsRelayPort {
  prescriptionForOrder(sub: string, recordId: string, pharmacyId?: string): Promise<any>;
  storeLabResult(i: { patientRef: string; reportId: string; orderId: string; labId: string; reportVersion: number; signedAt: string; secureLink: string; channels?: string[] }): Promise<'APPLIED' | 'IGNORED' | 'UNMAPPED_PATIENT'>;
}
