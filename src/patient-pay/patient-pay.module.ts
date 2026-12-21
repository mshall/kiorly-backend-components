import { Module } from '@nestjs/common';
import { PatientPayController } from './patient-pay.controller';
import { PatientPayService } from './patient-pay.service';

/** WS5: the patient side of Kiorly Pay. PayModule is global (orchestrator and control plane are injected from it). */
@Module({ controllers: [PatientPayController], providers: [PatientPayService], exports: [PatientPayService] })
export class PatientPayModule {}
