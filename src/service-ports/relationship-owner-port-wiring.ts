import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { delegationDecision, relationshipReviewerProjection } from './relationship-owner-decision-ops';
import { reconcileOffboardingAccess, revokeOffboardingAccess } from './offboarding-access-ops';
import { isPortServed } from './port-config';
import { PortRegistry } from './port-registry';

/**
 * Q-718 F2/F3/F4 owner-side relationship port registration on `patient-identity`: `delegationDecision`, `relationshipReviewerProjection`
 * (reads) and `offboardingRevokeAccess`, `offboardingReconciliation` (F3 command + read). Additive self-contained provider, like
 * `OwnerPrivacyPortWiring`, so no sibling handler or service file is edited.
 *
 * Owner-only, sibling pattern (`offboardingRevokeRelationships` in SharedPortHandlers): the four ops are registered ONLY when
 * `SEPARATION_PORT_PATIENT_IDENTITY_SERVE=true` (the serving owner) and each handler re-checks that flag, so a non-owner composition
 * never runs the relationship/offboarding operations in process against its local database. A missing optional Prisma binding fails
 * closed with 503 `RELATIONSHIP_OWNER_PORT_UNAVAILABLE`. The port server refuses the port over HTTP unless it is served.
 */
@Injectable()
export class RelationshipOwnerPortWiring implements OnModuleInit {
  constructor(private readonly registry: PortRegistry, @Optional() private readonly prisma?: PrismaService) {}

  private unavailable(): never {
    throw new ApiError(503, 'RELATIONSHIP_OWNER_PORT_UNAVAILABLE', 'Relationship owner port dependency is unavailable');
  }

  private notServed(): never {
    throw new ApiError(404, 'PORT_NOT_SERVED', 'patient-identity is not served by this service');
  }

  onModuleInit(): void {
    if (!isPortServed('patient-identity')) return; // write/owner ops exist only on the serving owner (no in-process shortcut elsewhere)
    this.registry.register('patient-identity', 'delegationDecision', async (input: unknown) => {
      if (!isPortServed('patient-identity')) this.notServed();
      if (!this.prisma) this.unavailable();
      return delegationDecision(this.prisma!.identityRelationship as never, input, new Date());
    });
    this.registry.register('patient-identity', 'relationshipReviewerProjection', async (input: unknown) => {
      if (!isPortServed('patient-identity')) this.notServed();
      if (!this.prisma) this.unavailable();
      const p = this.prisma!;
      return relationshipReviewerProjection({
        identityRelationship: p.identityRelationship as never,
        internalStaffMember: p.internalStaffMember as never,
        controlCenterRoleDelegation: p.controlCenterRoleDelegation as never,
      }, input, new Date());
    });
    this.registry.register('patient-identity', 'offboardingRevokeAccess', async (input: unknown) => {
      if (!isPortServed('patient-identity')) this.notServed();
      if (!this.prisma) this.unavailable();
      return revokeOffboardingAccess(this.prisma as never, input);
    });
    this.registry.register('patient-identity', 'offboardingReconciliation', async (input: unknown) => {
      if (!isPortServed('patient-identity')) this.notServed();
      if (!this.prisma) this.unavailable();
      return reconcileOffboardingAccess(this.prisma as never, input);
    });
  }
}
