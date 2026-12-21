import { Module } from '@nestjs/common';
import { FamilyHubController, FamilyHubOpsController } from './family-hub.controller';
import { FamilyHubService } from './family-hub.service';

/** V7-D section 06: Family Health Hub (flag kiorly.family_hub, launch-locked). Reads Dependant, CareFamilyGrant and the patient's own records; owns FamilyAuthority only. */
@Module({ controllers: [FamilyHubController, FamilyHubOpsController], providers: [FamilyHubService], exports: [FamilyHubService] })
export class FamilyHubModule {}
