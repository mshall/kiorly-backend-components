import { Injectable } from '@nestjs/common';
import type { ProductScope } from '../auth/auth-public';
import { mayManage, type EntityType } from '../organization-registry/organization-registry-public';
import { AuthUser, isFreshStepUp } from '../common/auth';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';
import { assertControlCenterCapability } from '../ops/ops-public';
import { EnterpriseAppliersService } from './enterprise-appliers.service';
import { assertEnterpriseDomain, enterpriseDomainDenial } from './enterprise-ops-flags';
import {
  OPEN_ACTION_STATUSES,
  actionContentHash,
  approvalsOf,
  contentIntact,
  decideApprove,
  decideReject,
  decideRequest,
  decideRetry,
  decideWithdraw,
  expiresAtFor,
  governedActionDef,
  GOVERNED_ACTIONS,
  mayViewAction,
  type ActionRow,
} from './governed-action';

type DbRow = ActionRow & { id: string; domain: string; market: string; reason: string; status: string; revision: number };

@Injectable()
export class GovernedActionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly appliers: EnterpriseAppliersService,
  ) {}

  private audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: { actor: u.sub, action, resource: 'enterprise-governed-action', resourceId: resourceId ?? undefined, metadata: metadata as object },
    });
  }

  catalogue() {
    return GOVERNED_ACTIONS.map((a) => ({
      type: a.type,
      domain: a.domain,
      risk: a.risk,
      requiredApprovals: a.requiredApprovals,
      targetTypes: a.targetTypes,
      labelEn: a.labelEn,
      labelAr: a.labelAr,
      handOff: !!a.handOff,
    }));
  }

  private assertStepUp(u: AuthUser, stepUp: boolean) {
    if (stepUp && !isFreshStepUp(u)) throw forbidden('STEP_UP_REQUIRED', 'This action needs a fresh MFA step-up');
  }

  private rowOf(r: DbRow) {
    return {
      ...r,
      approvals: approvalsOf(r),
    };
  }

  private async load(id: string): Promise<DbRow> {
    const r = await this.prisma.controlCenterGovernedAction.findUnique({ where: { id } });
    if (!r) throw notFound('ACTION_NOT_FOUND', 'Governed action not found');
    return r as DbRow;
  }

  private async conflictedSubs(row: DbRow, payload: unknown): Promise<string[]> {
    if (row.actionType === 'roles.delegation_grant') {
      const p = payload as { delegatorSub?: string; delegateSub?: string };
      const out = [p.delegatorSub, p.delegateSub].filter((x): x is string => typeof x === 'string' && !!x.trim());
      if (out.length) return out;
      const d = await this.prisma.controlCenterRoleDelegation.findUnique({
        where: { id: row.targetRef },
        select: { delegatorSub: true, delegateSub: true },
      });
      return d ? [d.delegatorSub, d.delegateSub] : [];
    }
    return [];
  }

  async list(u: AuthUser, status?: string) {
    const rows = await this.prisma.controlCenterGovernedAction.findMany({
      where: status ? { status } : undefined,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return rows.filter((r) => mayViewAction(u, r)).map((r) => this.rowOf(r as DbRow));
  }

  async get(u: AuthUser, id: string) {
    const row = await this.load(id);
    if (!mayViewAction(u, row)) throw forbidden('FORBIDDEN', 'You cannot view this governed action');
    return this.rowOf(row);
  }

  async request(u: AuthUser, body: Record<string, unknown>) {
    const actionType = String(body.actionType ?? '').trim();
    const targetType = String(body.targetType ?? '').trim();
    const targetRef = String(body.targetRef ?? '').trim();
    const productScope = (String(body.productScope ?? 'global').trim() || 'global') as ProductScope;
    const market = String(body.market ?? 'EG').trim() || 'EG';
    const reason = String(body.reason ?? '').trim();
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};

    const verdict = decideRequest(u.roles, { actionType, targetType, targetRef, productScope, reason });
    if (!verdict.ok) throw badRequest(verdict.code, verdict.message);
    const def = verdict.value;
    assertEnterpriseDomain(def.domain);
    this.assertStepUp(u, def.stepUp);
    assertControlCenterCapability(def.capability);

    const hash = actionContentHash({ actionType, targetType, targetRef, payload, productScope, market });
    const now = new Date();
    const id = newId('kx_ccga');

    if (def.type === 'roles.custom_role_activate') {
      await this.prisma.controlCenterCustomRole.updateMany({
        where: { id: targetRef, status: 'DRAFT' },
        data: { status: 'PENDING_APPROVAL', governedActionId: id },
      });
    }
    if (def.type === 'roles.delegation_grant') {
      await this.prisma.controlCenterRoleDelegation.updateMany({
        where: { id: targetRef, status: 'PENDING_APPROVAL' },
        data: { governedActionId: id },
      });
    }
    if (def.type.startsWith('trust_safety.') && typeof (payload as { caseId?: string }).caseId === 'string') {
      await this.prisma.controlCenterTrustSafetyCase.updateMany({
        where: { id: (payload as { caseId: string }).caseId, status: { in: ['INVESTIGATING', 'OPEN'] } },
        data: { status: 'ACTION_PROPOSED', governedActionId: id, revision: { increment: 1 } },
      });
    }

    const row = await this.prisma.controlCenterGovernedAction.create({
      data: {
        id,
        domain: def.domain,
        actionType: def.type,
        riskLevel: def.risk,
        productScope,
        market,
        targetType,
        targetRef,
        payload: payload as object,
        reason,
        requiredApprovals: def.requiredApprovals,
        requestedBy: u.sub,
        contentHash: hash,
        expiresAt: expiresAtFor(def, now),
      },
    });

    await this.audit(u, 'enterprise.governed_action_requested', id, { actionType, targetType, targetRef, domain: def.domain });
    return this.rowOf(row as DbRow);
  }

  async approve(u: AuthUser, id: string, note?: string) {
    const row = await this.load(id);
    const def = governedActionDef(row.actionType);
    if (!def) throw conflict('ACTION_UNKNOWN', 'Unknown action type');
    assertEnterpriseDomain(def.domain);
    this.assertStepUp(u, def.stepUp);
    assertControlCenterCapability(def.capability);

    if (row.actionType.startsWith('registry.')) {
      if (!mayManage(u, row.targetType as EntityType)) throw forbidden('IDENTITY_DOMAIN_DENIED', 'Approver cannot manage this registry domain');
    }

    const conflicted = await this.conflictedSubs(row, row.payload);
    const verdict = decideApprove(u, row, { now: new Date(), conflictedSubs: conflicted });
    if (!verdict.ok) {
      if (verdict.status === 403) throw forbidden(verdict.code, verdict.message);
      if (verdict.status === 409) throw conflict(verdict.code, verdict.message);
      throw badRequest(verdict.code, verdict.message);
    }

    const updated = await this.prisma.controlCenterGovernedAction.updateMany({
      where: { id, revision: row.revision, status: 'PENDING_APPROVAL' },
      data: { approvals: verdict.value.approvals as object, revision: { increment: 1 } },
    });
    if (!updated.count) throw conflict('ACTION_STALE', 'The action changed underneath you; refresh and retry');

    const fresh = await this.load(id);

    if (!verdict.value.complete) {
      await this.audit(u, 'enterprise.governed_action_approved', id, { partial: true, note: note ?? null });
      return this.rowOf(fresh);
    }

    if (!contentIntact(fresh)) throw conflict('CONTENT_CHANGED', 'Payload changed since request; file a new action');

    try {
      const outcome = await this.appliers.apply(u, fresh);
      const status = outcome.status === 'HANDED_OFF' ? 'HANDED_OFF' : 'APPLIED';
      const done = await this.prisma.controlCenterGovernedAction.update({
        where: { id },
        data: {
          status,
          appliedBy: u.sub,
          appliedAt: new Date(),
          result: outcome.result as object,
          decidedBy: u.sub,
          decisionNote: note ?? null,
        },
      });
      await this.audit(u, 'enterprise.governed_action_applied', id, { status, result: outcome.result });
      return this.rowOf(done as DbRow);
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'APPLY_FAILED';
      await this.prisma.controlCenterGovernedAction.update({
        where: { id },
        data: { status: 'FAILED', failureCode: code },
      });
      throw e;
    }
  }

  async reject(u: AuthUser, id: string, note?: string) {
    const row = await this.load(id);
    const def = governedActionDef(row.actionType);
    if (def) assertEnterpriseDomain(def.domain);
    const verdict = decideReject(u, row);
    if (!verdict.ok) {
      if (verdict.status === 403) throw forbidden(verdict.code, verdict.message);
      throw conflict(verdict.code, verdict.message);
    }
    const r = await this.prisma.controlCenterGovernedAction.updateMany({
      where: { id, status: { in: [...OPEN_ACTION_STATUSES, 'PENDING_APPROVAL', 'FAILED'] } },
      data: { status: 'REJECTED', decidedBy: u.sub, decisionNote: note ?? null, revision: { increment: 1 } },
    });
    if (!r.count) throw conflict('ACTION_NOT_OPEN', 'Action is not open for rejection');
    await this.appliers.onClosedWithoutApply(row, 'REJECTED');
    await this.audit(u, 'enterprise.governed_action_rejected', id, { note: note ?? null });
    return this.get(u, id);
  }

  async withdraw(u: AuthUser, id: string) {
    const row = await this.load(id);
    const verdict = decideWithdraw(u, row);
    if (!verdict.ok) {
      if (verdict.status === 403) throw forbidden(verdict.code, verdict.message);
      throw conflict(verdict.code, verdict.message);
    }
    const r = await this.prisma.controlCenterGovernedAction.updateMany({
      where: { id, status: { in: [...OPEN_ACTION_STATUSES, 'PENDING_APPROVAL', 'FAILED'] } },
      data: { status: 'WITHDRAWN', revision: { increment: 1 } },
    });
    if (!r.count) throw conflict('ACTION_NOT_OPEN', 'Action is not open for withdrawal');
    await this.appliers.onClosedWithoutApply(row, 'WITHDRAWN');
    await this.audit(u, 'enterprise.governed_action_withdrawn', id, {});
    return this.get(u, id);
  }

  async retry(u: AuthUser, id: string) {
    const row = await this.load(id);
    const def = governedActionDef(row.actionType);
    if (!def) throw conflict('ACTION_UNKNOWN', 'Unknown action type');
    assertEnterpriseDomain(def.domain);
    this.assertStepUp(u, def.stepUp);
    assertControlCenterCapability(def.capability);
    const verdict = decideRetry(u, row);
    if (!verdict.ok) {
      if (verdict.status === 403) throw forbidden(verdict.code, verdict.message);
      throw conflict(verdict.code, verdict.message);
    }
    if (!contentIntact(row)) throw conflict('CONTENT_CHANGED', 'Payload changed; file a new action');
    try {
      const outcome = await this.appliers.apply(u, row);
      const status = outcome.status === 'HANDED_OFF' ? 'HANDED_OFF' : 'APPLIED';
      const done = await this.prisma.controlCenterGovernedAction.update({
        where: { id },
        data: { status, appliedBy: u.sub, appliedAt: new Date(), result: outcome.result as object, failureCode: null },
      });
      await this.audit(u, 'enterprise.governed_action_retried', id, { status });
      return this.rowOf(done as DbRow);
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'APPLY_FAILED';
      await this.prisma.controlCenterGovernedAction.update({ where: { id }, data: { failureCode: code } });
      throw e;
    }
  }

  domainDenial(domain: Parameters<typeof enterpriseDomainDenial>[0]) {
    return enterpriseDomainDenial(domain);
  }
}