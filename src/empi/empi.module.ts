import { Module } from '@nestjs/common';
import { PatientModule } from '../patient/patient-public';
import { EmpiConflictCountModule } from './empi-conflict-count';
import { EmpiLinkService } from './empi-link.service';
import { EmpiMeController, EmpiPartnerController } from './empi-link.controller';
import { EmpiResolutionService } from './empi-resolution.service';
import { EmpiController } from './empi.controller';
import { EmpiService } from './empi.service';

@Module({ imports: [PatientModule, EmpiConflictCountModule], controllers: [EmpiController, EmpiPartnerController, EmpiMeController], providers: [EmpiService, EmpiLinkService, EmpiResolutionService], exports: [EmpiService] })
export class EmpiModule {}
