/**
 * The one answer to "may this practitioner perform this procedure at this site". Pure: facts in, reason codes out.
 * Licence, affiliation, privilege and facility capability are separate facts; none implies another. It says nothing about whether the patient is medically suitable.
 */
export type Dated = { status: string; validFrom?: Date; validTo?: Date | null };
export interface EligibilityFacts {
  market: string;
  procedureId: string | null;
  practitioner: { status: string; market: string; licenceValidTo: Date | null } | null;
  facility: { status: string; market: string; licenceValidTo: Date | null; procedureCapabilities: string[] } | null;
  affiliation: Dated | null;
  privilege: Dated | null;
}

const live = (d: Dated | null, at: Date) => !!d && d.status === 'ACTIVE' && (!d.validFrom || d.validFrom <= at) && (!d.validTo || d.validTo > at);

/** `at` is the moment the work happens (a held slot may be after a licence or privilege ends). */
export function evaluateEligibility(f: EligibilityFacts, at: Date): { eligible: boolean; reasons: string[] } {
  const r: string[] = [];
  if (!f.procedureId) r.push('PROCEDURE_REQUIRED');
  const p = f.practitioner;
  if (!p) r.push('PRACTITIONER_NOT_REGISTERED');
  else {
    if (p.status !== 'VERIFIED') r.push('PRACTITIONER_NOT_VERIFIED');
    if (p.licenceValidTo && p.licenceValidTo <= at) r.push('PRACTITIONER_LICENCE_EXPIRED');
    if (p.market !== f.market) r.push('PRACTITIONER_MARKET_MISMATCH');
  }
  const s = f.facility;
  if (!s) r.push('FACILITY_NOT_REGISTERED');
  else {
    if (s.status !== 'VERIFIED') r.push('FACILITY_NOT_VERIFIED');
    if (s.licenceValidTo && s.licenceValidTo <= at) r.push('FACILITY_LICENCE_EXPIRED');
    if (s.market !== f.market) r.push('FACILITY_MARKET_MISMATCH');
    if (f.procedureId && !s.procedureCapabilities.includes(f.procedureId)) r.push('FACILITY_PROCEDURE_NOT_SUPPORTED');
  }
  if (!live(f.affiliation, at)) r.push('AFFILIATION_NOT_ACTIVE');
  if (!live(f.privilege, at)) r.push('PRIVILEGE_NOT_ACTIVE');
  return { eligible: r.length === 0, reasons: r };
}
