import { Module } from '@nestjs/common';
import { SVC } from '../common/ports/service-handles';
import { PatientDsarHandle } from './patient-dsar.handle';

/**
 * Imported by the service that OWNS provider data (the provider service): binds SVC.patientData to the local handle the marketplace calls over the signed port.
 * Not imported by the marketplace, where the same token is bound to the remote client by OwnerClientsModule (a local binding there would shadow it).
 */
@Module({ providers: [PatientDsarHandle, { provide: SVC.patientData, useExisting: PatientDsarHandle }], exports: [PatientDsarHandle, SVC.patientData] })
export class PatientDsarModule {}
