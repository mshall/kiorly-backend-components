/** eRx notice flags (30 Nov 2026), shared by the vault (lifecycle notices) and the relay (choice notices). Both are OFF unless set, so nothing new is sent while the capability is not live. */
const on = (v: string | undefined) => ['1', 'true', 'on'].includes((v ?? '').trim().toLowerCase());
export const patientNoticesEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => on(env.ERX_PATIENT_NOTICES);
export const clinicNoticesEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => on(env.ERX_CLINIC_NOTICES);
/** Depth Master 06.06: the pharmacy clarification round trip (Pharmacy to Clinic and back). OFF unless set; the Clinic and Pharmacy have their own flags (clinic.rx_clarification, pharmacy.rx_clarification). */
export const clarificationRelayEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => on(env.ERX_CLARIFICATION_RELAY);
