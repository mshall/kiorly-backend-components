/** Pure rules of the registry: what a piece of hardware or an integration may be called, given what has been proven and how it is configured. */
export const DEVICE_CATEGORIES = ['BARCODE_SCANNER', 'POS_PRINTER', 'CLINICAL_PRINTER', 'DENTAL_CAMERA', 'DENTAL_IMAGING', 'LAB_ANALYZER', 'RADIOLOGY_MODALITY', 'STAFF_MOBILE', 'OTHER'] as const;
/** Weakest first. A protocol that works against a fixture is not a certification of any real device. */
export const DEVICE_LEVELS = ['FIXTURE', 'REAL_DEVICE', 'CERTIFIED'] as const;
export const INTEGRATION_PROOF_LEVELS = ['SANDBOX_VERIFIED', 'UAT', 'PRODUCTION_APPROVED', 'LIVE_VERIFIED'] as const;
export type IntegrationStatus = 'NOT_CONFIGURED' | 'FIXTURE' | 'SANDBOX' | (typeof INTEGRATION_PROOF_LEVELS)[number];

export interface Proof { level: string; approvedAt: Date | null; revokedAt: Date | null }
const counted = (proofs: Proof[]) => proofs.filter((p) => p.approvedAt && !p.revokedAt);
const highest = <T extends string>(ladder: readonly T[], proofs: Proof[]): T | undefined => [...ladder].reverse().find((l) => counted(proofs).some((p) => p.level === l));

export const deviceLevel = (proofs: Proof[]): 'UNVERIFIED' | (typeof DEVICE_LEVELS)[number] => highest(DEVICE_LEVELS, proofs) ?? 'UNVERIFIED';

/** The configuration decides first: nothing proven earlier makes a mocked or half-configured deployment look live. */
export function integrationStatus(mode: 'mock' | 'real' | null, problems: number, proofs: Proof[]): IntegrationStatus {
  if (mode === 'mock') return 'FIXTURE';
  if (mode !== 'real' || problems > 0) return 'NOT_CONFIGURED';
  return highest(INTEGRATION_PROOF_LEVELS, proofs) ?? 'SANDBOX';
}
