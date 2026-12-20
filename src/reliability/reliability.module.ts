import { Global, Module } from '@nestjs/common';
import { ReliabilityOpsController, ReliabilityPatientController, ReliabilityVerticalController } from './reliability.controller';
import { ReliabilityService } from './reliability.service';

/** Patient reliability record (KXM-RV-REL): private, fact-based, never public. */
@Global()
@Module({ controllers: [ReliabilityPatientController, ReliabilityVerticalController, ReliabilityOpsController], providers: [ReliabilityService], exports: [ReliabilityService] })
export class ReliabilityModule {}
