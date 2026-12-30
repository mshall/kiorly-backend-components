import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import {
  RELATIONSHIP_AUDIT_ACTIONS, RELATIONSHIP_AUDIT_ACTOR_PREFIX, RELATIONSHIP_AUDIT_RESOURCE, delegationDecision, relationshipAuditDigest,
  relationshipReviewerProjection, type RelationshipAuditEvent,
} from './relationship-owner-decision-ops';
import { reconcileOffboardingAccess, revokeOffboardingAccess } from './offboarding-access-ops';
import { isPortServed } from './port-config';
import { PortRegistry } from './port-registry';
import type { PortCallContext } from './port-contract';

/**
 * Q-718 F2/F3/F4 owner-side relationship port registration on `patient-identity`: `delegationDecision`, `relationshipReviewerProjection`
 * (reads) and `offboardingRevokeAccess`, `offboardingReconciliation` (F3 command + read). Additive self-contained provider, like
 * `OwnerPrivacyPortWiring`, so no sibling handler or service file is edited.
 *
 * Owner-only, sibling pattern (`offboardingRevokeRelationships` in SharedPortHandlers): the four ops are registered ONLY when
 * `SEPARATION_PORT_PATIENT_IDENTITY_SERVE=true` (the serving owner) and each handler re-checks that flag, so a non-owner composition
 * never runs the relationship/offboarding operations in process against its local database. A missing optional Prisma binding fails
 * closed with 503 `RELATIONSHIP_OWNER_PORT_UNAVAILABLE`. The port server refuses the port over HTTP unless it is served.
 *
 * Q-811 (P3/S7/P6): every F2 decision and every F4 reviewer read writes ONE append-only `AuditLog` row at this port boundary: `actor` =
 * `svc:<verified caller>` (`svc:local` when absent), `action` = `identity.delegation_decision` / `identity.relationship_reviewer_read`,
 * `resource` = `IdentityRelationship`, metadata = `{ actor, op: 'F2'|'F4', outcome, reasonCode?, subjectDigest?, initiatorDigest?,
 * relationshipDigest? }` (sha256; no free text, raw id or row content). The calling service is the verified port caller; the human initiator is
 * the authenticated human identity carried by the closed input (`principalSub` for F2; reviewer `sub` for F4). An audit write failure fails
 * closed with 503 `RELATIONSHIP_OWNER_PORT_UNAVAILABLE` and no answer. Rows are never updated or deleted here (retention: docs/AUDIT_OUTBOX.md).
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

  /** Q-811: one append-only owner AuditLog row per F2 decision / F4 reviewer read; no free text or raw id; audit failure fails closed. */
  private auditFor(caller: string | undefined) {
    const callerName = String(caller ?? '').trim().slice(0, 64).replace(/[^A-Za-z0-9_.:-]/g, '_') || 'local';
    const actor = `${RELATIONSHIP_AUDIT_ACTOR_PREFIX}${callerName}`;
    return async (e: RelationshipAuditEvent): Promise<void> => {
      const p = this.prisma as unknown as { auditLog?: { create?: (args: { data: Record<string, unknown> }) => Promise<unknown> } } | undefined;
      const log = p?.auditLog;
      if (!log || typeof log.create !== 'function') this.unavailable();
      const metadata: Record<string, unknown> = { actor, op: e.op === 'delegationDecision' ? 'F2' : 'F4', outcome: e.outcome };
      if (e.reasonCode) metadata.reasonCode = e.reasonCode;
      if (e.subjectId) metadata.subjectDigest = relationshipAuditDigest('subject', e.subjectId);
      if (e.initiatorId) metadata.initiatorDigest = relationshipAuditDigest('initiator', e.initiatorId);
      if (e.relationshipId) metadata.relationshipDigest = relationshipAuditDigest('relationship', e.relationshipId);
      try {
        await log!.create({ data: { actor, action: RELATIONSHIP_AUDIT_ACTIONS[e.op], resource: RELATIONSHIP_AUDIT_RESOURCE, metadata } });
      } catch { this.unavailable(); }
    };
  }

  onModuleInit(): void {
    if (!isPortServed('patient-identity')) return; // write/owner ops exist only on the serving owner (no in-process shortcut elsewhere)
    this.registry.register('patient-identity', 'delegationDecision', async (input: unknown, ctx?: PortCallContext) => {
      if (!isPortServed('patient-identity')) this.notServed();
      if (!this.prisma) this.unavailable();
      return delegationDecision(this.prisma!.identityRelationship as never, input, new Date(), this.auditFor(ctx?.caller));
    });
    this.registry.register('patient-identity', 'relationshipReviewerProjection', async (input: unknown, ctx?: PortCallContext) => {
      if (!isPortServed('patient-identity')) this.notServed();
      if (!this.prisma) this.unavailable();
      const p = this.prisma!;
      return relationshipReviewerProjection({
        identityRelationship: p.identityRelationship as never,
        internalStaffMember: p.internalStaffMember as never,
        controlCenterRoleDelegation: p.controlCenterRoleDelegation as never,
      }, input, new Date(), this.auditFor(ctx?.caller));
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
