import { Module } from '@nestjs/common';
import { CommsModule } from '../../comms/comms.module';
import { AuditIntegrityController } from '../../ops/audit-integrity.controller';
import { OpsModule } from '../../ops/ops.module';
import { CommsAuditAdminController, LegalSealVerifyAdminController } from './audit-chain-admin.controller';

/**
 * P12-30-B: the OWNER-ONLY audit-chain admin slice. It carries the five chain routes and nothing else:
 *  - `AuditIntegrityController` (whole class): POST `admin/audit-integrity/seal`, GET `admin/audit-integrity/verify` (leaves OpsModule's controller list);
 *  - `CommsAuditAdminController`: GET `admin/comms/audit/verify`, POST `admin/comms/audit/seal` (lifted out of CommsAdminController);
 *  - `LegalSealVerifyAdminController`: POST `admin/internal/legal/seal-verify` (lifted out of InternalDashboardsController).
 *
 * It provides nothing of its own and writes nothing: the controllers delegate to the existing services exported by OpsModule (`AuditIntegrityService`,
 * `InternalDashboardsService`) and CommsModule (`CommsAdminService.auditChain`), which in the owner composition are bound to the ONE `AuditChainOwner`
 * over the plain owner PrismaService by `AuditChainOwnerModule.forRoot({ producers, commsTimer })` (P12-30-A). Paths, roles, step-up, operationIds and
 * response shapes are unchanged (see `audit-chain-admin.unit.spec.ts`).
 *
 * ONLY the owner composition imports this module. The Marketplace business role keeps OpsModule and CommsModule for their other routes and must NOT mount
 * this slice (P12-30-C excludes it); a producer root that mounted it would expose seal calls it cannot perform safely (unbound chain = DRAIN_UNAVAILABLE;
 * with a bound chain it would be the owner).
 */
@Module({
  imports: [OpsModule, CommsModule],
  controllers: [AuditIntegrityController, CommsAuditAdminController, LegalSealVerifyAdminController],
})
export class AuditChainAdminModule {}
