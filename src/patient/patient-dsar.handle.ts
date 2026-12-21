import { Injectable } from '@nestjs/common';
import type { PatientDataHandle } from '../common/ports/service-handles';
import { PatientService } from './patient.service';

/** The owner side of SVC.patientData: what the provider service answers when the marketplace's PatientService asks for its part of an export or a deletion. */
@Injectable()
export class PatientDsarHandle implements PatientDataHandle {
  constructor(private readonly patients: PatientService) {}
  exportFor(sub: string): Promise<Record<string, unknown>> { return this.patients.exportContributions(sub); }
  async anonymizeFor(sub: string, _requestId: string): Promise<void> { await this.patients.anonymizeContributions(sub); }
}
