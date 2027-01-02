import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthModule } from '../auth/auth-public';
import { PrismaService } from '../prisma/prisma.service';
import { OwnerPortRemote } from '../service-ports/service-ports-public';
import { ControlCenterEmergencyGuard } from './control-center-emergency.guard';

import { OpsController } from './ops.controller';
import { AuditIntegrityService } from './audit-integrity.service';
import { AuditRecoveryController } from './audit-recovery.controller';
import { AuditRecoveryService } from './audit-recovery.service';
import { InternalDashboardsController } from './internal-dashboards.controller';
import { ControlCenterCustomerSuccessController } from './control-center-customer-success.controller';
import { ControlCenterCustomerSuccessService } from './control-center-customer-success.service';
import { ControlCenterProvider360Controller } from './control-center-provider-360.controller';
import { ControlCenterProvider360Service } from './control-center-provider-360.service';
import { MigrationHubClient } from './control-center-migration-hub.client';
import { ACTIVITY_SIGNAL_PORT } from './activity-signal.port';
import { UnavailableActivitySignalAdapter } from './unavailable-activity-signal.adapter';
import { PassportActivitySignalAdapter } from './passport-activity-signal.adapter';
import { PassportActivityClient } from './passport-activity.client';
import { IdpProviderOpsController } from './idp-provider-ops.controller';
import { IdpProviderOpsService } from './idp-provider-ops.service';
import { PassportIdpControlPlaneClient } from './passport-idp-control-plane.client';
import { passportActivitySignalEnabled } from './activity-signal-contract';
import { ControlCenterRenewalRetentionController } from './control-center-renewal-retention.controller';
import { ControlCenterRenewalRetentionService } from './control-center-renewal-retention.service';
import { ControlCenterCmsPublishController } from './control-center-cms-publish.controller';
import { ControlCenterCmsPublishService } from './control-center-cms-publish.service';
import { ControlCenterCmsDamController } from './control-center-cms-dam.controller';
import { ControlCenterCmsDamPublicController } from './control-center-cms-dam-public.controller';
import { ControlCenterCmsDamService } from './control-center-cms-dam.service';
import { InternalDashboardsService } from './internal-dashboards.service';
import { ControlCenterP12Service } from './control-center-p12.service';
import { ControlCenterJitService } from './control-center-jit.service';
import { ControlCenterClinicalDenyService } from './control-center-clinical-deny.service';
import { ControlCenterPatientAdminService } from './control-center-patient-admin.service';
import { ControlCenterSeatAssignmentApplyService } from './control-center-seat-assignment-apply.service';
import { PASSPORT_MAPR_READER, PassportMaprHttpReader } from './control-center-seat-assignment-passport';
import { PassportServiceTokens } from '../passport/passport-public';
import { DashboardLayoutController, PatientDashboardLayoutController } from './dashboard-layout.controller';
import { OpsQueueBoardController } from './ops-queue-board.controller';
import { OpsQueueBoardService } from './ops-queue-board.service';
import { ExecutiveDashboardController } from './executive-dashboard.controller';
import { ExecutiveDashboardService } from './executive-dashboard.service';
import { OwnerDashboardReads } from './owner-dashboard-reads';
import { OwnerQueueBoardReads } from './owner-queue-board-reads';
import { OpsQueueBoardPortWiring } from './ops-queue-board-port-wiring';
import { BillingReadController } from './billing-read.controller';
import { BillingReadService } from './billing-read.service';
import { ProductPartnerReadClient } from './product-billing-projection.client';
import { ControlCenterReportingController } from './control-center-reporting.controller';
import { ControlCenterReportingService } from './control-center-reporting.service';
import { ControlCenterBusinessCalendarController } from './control-center-business-calendar.controller';
import { ControlCenterBusinessCalendarService } from './control-center-business-calendar.service';
import { ControlCenterReportingJob } from './control-center-reporting.job';
import { ControlCenterCmsPublishJob } from './control-center-cms-publish.job';
import { ControlCenterCommercialManagementController } from './control-center-commercial-management.controller';
import { ControlCenterCommercialManagementService } from './control-center-commercial-management.service';
import { ControlCenterExceptionFeedController } from './control-center-exception-feed.controller';
import { ControlCenterExceptionFeedService } from './control-center-exception-feed.service';
import { ControlCenterExceptionLifecycleController } from './control-center-exception-lifecycle.controller';
import { ControlCenterExceptionLifecycleService } from './control-center-exception-lifecycle.service';
import { ControlCenterUnitEconomicsController } from './control-center-unit-economics.controller';
import { ControlCenterCostLinesService } from './control-center-cost-lines.service';
import { ControlCenterRevenueFeedService } from './control-center-revenue-feed.service';

@Module({
  imports: [AuthModule],
  controllers: [
    OpsController,
    AuditRecoveryController,
    InternalDashboardsController,
    ControlCenterCustomerSuccessController,
    ControlCenterProvider360Controller,
    IdpProviderOpsController,
    ControlCenterRenewalRetentionController,
    ControlCenterCmsPublishController,
    ControlCenterCmsDamController,
    ControlCenterCmsDamPublicController,
    DashboardLayoutController,
    PatientDashboardLayoutController,
    OpsQueueBoardController,
    ExecutiveDashboardController,
    BillingReadController,
    ControlCenterReportingController,
    ControlCenterBusinessCalendarController,
    ControlCenterCommercialManagementController,
    ControlCenterExceptionFeedController,
    ControlCenterExceptionLifecycleController,
    ControlCenterUnitEconomicsController,
  ],
  providers: [
    AuditIntegrityService,
    AuditRecoveryService,
    {
      provide: OwnerDashboardReads,
      useFactory: (prisma: PrismaService, remote?: OwnerPortRemote) => new OwnerDashboardReads({ prisma, remote }),
      inject: [PrismaService, { token: OwnerPortRemote, optional: true }],
    },
    {
      // Q-139 group 9: consumer wrapper for the dedicated owner-read-platform.opsQueueBoard op (default OFF -> local board; REMOTE -> fail-closed 503).
      provide: OwnerQueueBoardReads,
      useFactory: (board: OpsQueueBoardService, remote?: OwnerPortRemote) => new OwnerQueueBoardReads({ board, remote }),
      inject: [OpsQueueBoardService, { token: OwnerPortRemote, optional: true }],
    },
    InternalDashboardsService,
    ControlCenterCustomerSuccessService,
    ControlCenterProvider360Service,
    MigrationHubClient,
    UnavailableActivitySignalAdapter,
    PassportActivityClient,
    PassportActivitySignalAdapter,
    {
      // R11-04: Passport adapter selected when ENABLED (signed client; fail closed).
      // FA-18 live cutover still gates non-synthetic orgs inside the adapter.
      provide: ACTIVITY_SIGNAL_PORT,
      useFactory: (unavailable: UnavailableActivitySignalAdapter, passport: PassportActivitySignalAdapter) => {
        if (passportActivitySignalEnabled()) return passport;
        return unavailable;
      },
      inject: [UnavailableActivitySignalAdapter, PassportActivitySignalAdapter],
    },
    IdpProviderOpsService,
    PassportIdpControlPlaneClient,
    ControlCenterRenewalRetentionService,
    ControlCenterCmsPublishService,
    ControlCenterCmsDamService,
    ControlCenterP12Service,
    ControlCenterPatientAdminService,
    ControlCenterJitService,
    ControlCenterClinicalDenyService,
    ControlCenterSeatAssignmentApplyService,
    PassportServiceTokens,
    PassportMaprHttpReader,
    { provide: PASSPORT_MAPR_READER, useExisting: PassportMaprHttpReader },
    OpsQueueBoardService,
    OpsQueueBoardPortWiring,
    ControlCenterExceptionFeedService,
    ControlCenterExceptionLifecycleService,
    ControlCenterCostLinesService,
    ControlCenterRevenueFeedService,
    ExecutiveDashboardService,
    BillingReadService,
    ProductPartnerReadClient,
    ControlCenterReportingService,
    ControlCenterBusinessCalendarService,
    ControlCenterReportingJob,
    ControlCenterCmsPublishJob,
    ControlCenterCommercialManagementService,
    { provide: APP_GUARD, useClass: ControlCenterEmergencyGuard },
  ],
  exports: [
    // W433: the marketplace-owned growth module (provider follow-up, activity policy) builds on these two providers.
    ControlCenterCustomerSuccessService,
    ACTIVITY_SIGNAL_PORT,
    AuditIntegrityService,
    InternalDashboardsService,
    ControlCenterP12Service,
    ControlCenterPatientAdminService,
    ControlCenterJitService,
    ControlCenterClinicalDenyService,
    ControlCenterSeatAssignmentApplyService,
    BillingReadService,
    ProductPartnerReadClient,
    ControlCenterRenewalRetentionService,
    ControlCenterReportingService,
    ControlCenterBusinessCalendarService,
  ],
})
export class OpsModule {}
