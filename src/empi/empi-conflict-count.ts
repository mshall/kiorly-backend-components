import { Global, Injectable, Module } from '@nestjs/common';
import { PATIENT_CONFLICT_COUNT, type PatientConflictCountPort } from '../common/ports/patient-conflict-count.port';
import { PrismaService } from '../prisma/prisma.service';

/** Owner-side read of the open merge proposals (the only code outside `EmpiService` that counts them). */
@Injectable()
export class EmpiOpenProposalCount implements PatientConflictCountPort {
  constructor(private readonly db: PrismaService) {}

  async openProposalCount(): Promise<number> {
    const [r] = await this.db.$queryRaw<{ n: bigint | number }[]>`SELECT count(*) AS n FROM "EmpiMergeProposal" WHERE "status" = 'PROPOSED'`;
    return Number(r?.n ?? 0);
  }
}

/**
 * Global on purpose: the consumer (the organization registry) must not import EMPI. Importing `EmpiModule` anywhere binds the token for the whole
 * application; without `EmpiModule` the token stays unbound and the queues view reports `patientConflicts: null`.
 */
@Global()
@Module({
  providers: [EmpiOpenProposalCount, { provide: PATIENT_CONFLICT_COUNT, useExisting: EmpiOpenProposalCount }],
  exports: [PATIENT_CONFLICT_COUNT],
})
export class EmpiConflictCountModule {}
