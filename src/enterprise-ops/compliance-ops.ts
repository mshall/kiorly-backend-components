/**
 * CLOSE-033 ENT-05 compliance register helpers (pure).
 */
export const COMPLIANCE_FRAMEWORKS = ['PDPL_EG', 'DATA_RESIDENCY', 'LICENSING', 'ACCESS_CONTROL', 'AUDIT', 'INTERNAL'] as const;
export const COMPLIANCE_KINDS = ['OBLIGATION', 'EXCEPTION', 'CONTROL_TEST', 'ATTESTATION'] as const;

export function complianceSignalKey(source: string, ref: string): string {
  return `cc_comp:${source}:${ref}`;
}

/** Refuse timeline / notes that look like phone, email or national-id shaped tokens (ops notes only). */
export function refusePhiShapedNote(note: string): boolean {
  const n = note.trim();
  if (n.length < 4) return false;
  if (/@[\w.-]+\.\w{2,}/.test(n)) return true;
  if (/\b\d{10,14}\b/.test(n)) return true;
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(n)) return true;
  return false;
}