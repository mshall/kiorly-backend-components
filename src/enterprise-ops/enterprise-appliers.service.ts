import { SVC, type ServiceHandles } from '../common/ports/service-handles';
import { Injectable, Inject } from '@nestjs/common';
import { AuthSessionService } from '../auth/auth-public';
import type { AuthUser } from '../common/auth';
import { badRequest, conflict, notFound } from '../common/errors';
import { OrganizationRegistryService, type EntityType } from '../organization-registry/organization-registry-public';
import { PrismaService } from '../prisma/prisma.service';
import { ReliabilityService } from '../reliability/reliability-public';
import { configHandOff } from './config-governance';
import type { ActionRow } from './governed-action';

type Row = ActionRow & { market: string; reason: string };
export type ApplyOutcome = { status: 'APPLIED' | 'HANDED_OFF'; result: Record<string, unknown> };

const REGISTRY_STATUS: Record<string, 'VERIFIED' | 'SUSPENDED' | 'CLOSED'> = {
  'registry.verify': 'VERIFIED',
  'registry.suspend': 'SUSPENDED',
  'registry.reinstate': 'VERIFIED',
  'registry.close': 'CLOSED',
};

const str = (o: unknown, k: string): string | null => {
  const v = (o as Record<string, unknown> | null)?.[k];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};

/**
 * Applies an approved governed action through the owning domain API. No parallel write path: registry status goes through the
 * registry service, patient sanctions through the Reliability case API, sessions through AuthSessionService, partner pause
 * through partner onboarding. Configuration changes are handed off (recorded, never executed here).
 */
@Injectable()
export class EnterpriseAppliersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: OrganizationRegistryService,
    @Inject(SVC.partnerOnboarding) private readonly partners: ServiceHandles['partnerOnboarding'],
    private readonly reliability: ReliabilityService,
    private readonly sessions: AuthSessionService,
  ) {}

  /** Passport sub behind an opaque PatientProfile.id (resolved server-side only; never returned). */
  async subForAccount(accountId: string): Promise<string> {
    const p = await this.prisma.patientProfile.findUnique({ where: { id: accountId }, select: { sub: true, deletedAt: true } });
    if (!p) throw notFound('ACCOUNT_NOT_FOUND', 'No patient account with this id');
    return p.sub;
  }

  async apply(approver: AuthUser, row: Row): Promise<ApplyOutcome> {
    const t = row.actionType;
    if (t in REGISTRY_STATUS) {
      const out = await this.registry.setStatus(approver, row.targetType as EntityType, row.targetRef, REGISTRY_STATUS[t], row.reason);
      return { status: 'APPLIED', result: { recordId: row.targetRef, status: (out as { status?: string })?.status ?? REGISTRY_STATUS[t] } };
    }
    switch (t) {
      case 'patient.revoke_sessions': {
        const sub = await this.subForAccount(row.targetRef);
        await this.sessions.revokeAllForSub(sub);
        return { status: 'APPLIED', result: { accountId: row.targetRef, sessionsRevoked: true } };
      }
      case 'patient.warn':
      case 'patient.suspend': {
        const reportId = str(row.payload, 'reportId');
        if (!reportId) throw badRequest('REPORT_REQUIRED', 'A conduct report id is required');
        const sub = await this.subForAccount(row.targetRef);
        const rep = await this.prisma.conductReport.findUnique({ where: { id: reportId }, select: { sub: true } });
        if (!rep || rep.sub !== sub) throw conflict('TARGET_MISMATCH', 'The conduct report does not belong to this account');
        const days = (row.payload as { days?: unknown })?.days;
        const out = await this.reliability.actOnConduct(approver.sub, reportId, { action: t === 'patient.warn' ? 'WARN' : 'SUSPEND', reason: row.reason, days });
        return { status: 'APPLIED', result: { accountId: row.targetRef, outcome: out.outcome, sanctionId: out.sanctionId } };
      }
      case 'patient.lift_sanction': {
        const sanctionId = str(row.payload, 'sanctionId');
        if (!sanctionId) throw badRequest('SANCTION_REQUIRED', 'A sanction id is required');
        const sub = await this.subForAccount(row.targetRef);
        const s = await this.prisma.accountSanction.findUnique({ where: { id: sanctionId }, select: { sub: true } });
        if (!s || s.sub !== sub) throw conflict('TARGET_MISMATCH', 'The sanction does not belong to this account');
        const out = await this.reliability.liftSanction(approver.sub, sanctionId, row.reason);
        return { status: 'APPLIED', result: { accountId: row.targetRef, sanctionId, status: out.status } };
      }
      case 'trust_safety.pause_partner':
      case 'trust_safety.resume_partner': {
        const out = t === 'trust_safety.pause_partner'
          ? await this.partners.pause(approver.sub, row.targetRef, row.reason)
          : await this.partners.resume(approver.sub, row.targetRef);
        await this.closeCase(row, 'ACTIONED', t);
        return { status: 'APPLIED', result: { connectionId: row.targetRef, status: (out as { status?: string })?.status ?? null } };
      }
      case 'roles.custom_role_activate': {
        const r = await this.prisma.controlCenterCustomRole.updateMany({ where: { id: row.targetRef, status: 'PENDING_APPROVAL' }, data: { status: 'ACTIVE', approvedBy: approver.sub } });
        if (!r.count) throw conflict('ROLE_NOT_PENDING', 'The custom role is no longer pending approval');
        return { status: 'APPLIED', result: { customRoleId: row.targetRef, status: 'ACTIVE' } };
      }
      case 'roles.delegation_grant': {
        const r = await this.prisma.controlCenterRoleDelegation.updateMany({
          where: { id: row.targetRef, status: 'PENDING_APPROVAL', effectiveUntil: { gt: new Date() } },
          data: { status: 'ACTIVE', approvedBy: approver.sub },
        });
        if (!r.count) throw conflict('DELEGATION_NOT_PENDING', 'The delegation is no longer pending or its window has passed');
        return { status: 'APPLIED', result: { delegationId: row.targetRef, status: 'ACTIVE', passportApply: 'REQUIRED' } };
      }
      case 'config.change':
        return { status: 'HANDED_OFF', result: configHandOff(row.targetRef) };
      default:
        throw conflict('ACTION_UNKNOWN', `No applier for ${t}`);
    }
  }

  /** Undo the domain-side "pending" marker when an action ends without being applied. */
  async onClosedWithoutApply(row: Row, status: string): Promise<void> {
    switch (row.actionType) {
      case 'roles.custom_role_activate':
        await this.prisma.controlCenterCustomRole.updateMany({ where: { id: row.targetRef, status: 'PENDING_APPROVAL' }, data: { status: 'DRAFT', governedActionId: null } });
        return;
      case 'roles.delegation_grant':
        await this.prisma.controlCenterRoleDelegation.updateMany({ where: { id: row.targetRef, status: 'PENDING_APPROVAL' }, data: { status: 'REJECTED' } });
        return;
      case 'trust_safety.pause_partner':
      case 'trust_safety.resume_partner':
        await this.reopenCase(row, status);
        return;
      default:
        return;
    }
  }

  private async closeCase(row: Row, status: 'ACTIONED', actionType: string) {
    const caseId = str(row.payload, 'caseId');
    if (!caseId) return;
    await this.prisma.controlCenterTrustSafetyCase.updateMany({
      where: { id: caseId, status: 'ACTION_PROPOSED' },
      data: { status, resolution: `${actionType} applied via governed action ${row.id}`, revision: { increment: 1 } },
    });
  }

  private async reopenCase(row: Row, status: string) {
    const caseId = str(row.payload, 'caseId');
    if (!caseId) return;
    await this.prisma.controlCenterTrustSafetyCase.updateMany({
      where: { id: caseId, status: 'ACTION_PROPOSED', governedActionId: row.id },
      data: { status: 'INVESTIGATING', governedActionId: null, resolution: `proposed action ${status.toLowerCase()}`, revision: { increment: 1 } },
    });
  }
}
