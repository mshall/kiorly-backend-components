/**
 * Port for the count of open patient identity merge proposals (Q-031, Clinic PR 850 finding B1).
 *
 * The identity queues view (`organization-registry/identity-queues.service.ts`) used to count `EmpiMergeProposal` rows with raw SQL, so a service
 * that mounts the organization registry but not EMPI still reached an EMPI table. The count now belongs to the EMPI owner; the queues view asks this
 * port and shows `null` ("not available here") when nothing binds it. Pure leaf: no Nest, no Prisma, no imports.
 */
export const PATIENT_CONFLICT_COUNT = Symbol('PATIENT_CONFLICT_COUNT');

export interface PatientConflictCountPort {
  /** Number of merge proposals waiting for a checker. A count only: no ids, no names. */
  openProposalCount(): Promise<number>;
}
