import { Injectable } from '@nestjs/common';
import { ApiError, badRequest, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import {
  canCorrect, canEdit, costLineAccess, costLineHash, decide, validateCostLine,
  type CostLineInput, type CountableLine, type CostCategory,
} from './control-center-cost-lines';
import { COST_CATEGORIES } from './control-center-cost-lines';
import { buildContributionView, serializeContributionView, type RevenueLine } from './control-center-contribution';
import { unitEconomicsEnabled } from './control-center-unit-economics';

type Actor = { sub: string; roles: readonly string[] };

/**
 * Manual cost lines (strategic slice 2), wired by M-9 through ControlCenterUnitEconomicsController under the finance route prefix
 * admin/internal/control-center/unit-economics (GLOBAL_FINANCIAL_GOVERNANCE). Every method answers 404 while CONTROL_CENTER_UNIT_ECONOMICS_ENABLED is off.
 */
@Injectable()
export class ControlCenterCostLinesService {
  constructor(private readonly prisma: PrismaService) {}

  private gate(actor: Actor, action: 'read' | 'submit' | 'approve' | 'correct'): void {
    if (!unitEconomicsEnabled()) throw new ApiError(404, 'NOT_FOUND', 'Not found');
    if (!costLineAccess(actor.roles, action)) throw forbidden('FORBIDDEN_FINANCE_SCOPE', 'Insufficient financial permission scope', { financeScope: 'GLOBAL_FINANCIAL_GOVERNANCE', access: action === 'read' ? 'read' : 'write' });
  }
  /** Same gate as every read (flag OFF is 404, then the finance read role) so the controller can refuse before it calls a revenue source. */
  assertReadable(actor: Actor): void { this.gate(actor, 'read'); }
  private async audit(subjectId: string, action: string, actorSub: string, detail: Record<string, unknown> = {}): Promise<void> {
    await this.prisma.controlCenterCostEvent.create({ data: { subjectKind: 'COST_LINE', subjectId, action, actorSub, detail: detail as never } });
  }

  async submit(actor: Actor, input: CostLineInput) {
    this.gate(actor, 'submit');
    const v = validateCostLine(input);
    if (!v.ok) throw badRequest('COST_LINE_INVALID', 'Cost line rejected', { errors: v.errors });
    const x = v.value;
    if (x.supersedesId) {
      const target = await this.prisma.controlCenterCostLine.findUnique({ where: { id: x.supersedesId } });
      if (!target) throw notFound('COST_LINE_NOT_FOUND', 'Cost line not found');
      const ok = canCorrect(target as { status: 'APPROVED' }, actor);
      if (!ok.ok) throw badRequest(ok.code, 'Only an approved line can be corrected');
    }
    const { section: _section, ...columns } = x; // section is derived from category and is not a column
    const row = await this.prisma.controlCenterCostLine.create({
      data: { ...columns, status: 'PENDING_CHECK', makerSub: actor.sub },
    });
    await this.audit(row.id, x.supersedesId ? 'CORRECTION_SUBMITTED' : 'SUBMITTED', actor.sub, { category: x.category, period: x.period, currency: x.currency, sourceClass: x.sourceClass, supersedesId: x.supersedesId });
    return row;
  }

  /** Pending lines only; an approved line is never edited (corrections are new lines). */
  async amendPending(actor: Actor, id: string, input: CostLineInput) {
    this.gate(actor, 'submit');
    const cur = await this.prisma.controlCenterCostLine.findUnique({ where: { id } });
    if (!cur) throw notFound('COST_LINE_NOT_FOUND', 'Cost line not found');
    const e = canEdit(cur as { status: 'PENDING_CHECK' });
    if (!e.ok) throw badRequest(e.code, 'Approved cost lines are immutable; submit a dated correction');
    if (cur.makerSub !== actor.sub) throw forbidden('NOT_MAKER', 'Only the maker may amend a pending line');
    const v = validateCostLine(input);
    if (!v.ok) throw badRequest('COST_LINE_INVALID', 'Cost line rejected', { errors: v.errors });
    const { section: _section, ...columns } = v.value;
    const row = await this.prisma.controlCenterCostLine.update({ where: { id }, data: columns });
    await this.audit(id, 'AMENDED_PENDING', actor.sub);
    return row;
  }

  async decide(actor: Actor, id: string, decision: 'APPROVE' | 'REJECT', reason?: string) {
    this.gate(actor, 'approve');
    const cur = await this.prisma.controlCenterCostLine.findUnique({ where: { id } });
    if (!cur) throw notFound('COST_LINE_NOT_FOUND', 'Cost line not found');
    const d = decide({ id, status: cur.status as 'PENDING_CHECK', makerSub: cur.makerSub }, actor, decision, reason);
    if (!d.ok) throw forbidden(d.code, 'Decision refused');
    const hash = costLineHash({
      category: cur.category as CostCategory, section: COST_CATEGORIES[cur.category as CostCategory], amountMinor: cur.amountMinor, currency: cur.currency, period: cur.period,
      sourceClass: cur.sourceClass as never, owner: cur.owner, market: cur.market, product: cur.product, environment: cur.environment, vendor: cur.vendor, sourceRef: cur.sourceRef, note: cur.note, supersedesId: cur.supersedesId,
    });
    const row = await this.prisma.controlCenterCostLine.update({
      where: { id },
      data: { status: d.status, checkerSub: actor.sub, decisionNote: reason ?? null, contentHash: hash, approvedAt: d.status === 'APPROVED' ? new Date() : null },
    });
    await this.audit(id, d.status, actor.sub, { reason: reason ?? null, contentHash: hash });
    return row;
  }

  /** Cost lines of one period (any status), newest first, at most 500. Read needs GLOBAL_FINANCIAL_GOVERNANCE read. */
  async list(actor: Actor, period: string) {
    this.gate(actor, 'read');
    return this.prisma.controlCenterCostLine.findMany({ where: { period }, orderBy: { createdAt: 'desc' }, take: 500 });
  }

  async contribution(actor: Actor, period: string, revenue: readonly RevenueLine[]) {
    this.gate(actor, 'read');
    const rows = await this.prisma.controlCenterCostLine.findMany({ where: { period, status: 'APPROVED' } });
    const lines: CountableLine[] = rows.map((r) => ({
      id: r.id, status: 'APPROVED', approvedAt: (r.approvedAt ?? r.createdAt).toISOString(), category: r.category as CostCategory, section: COST_CATEGORIES[r.category as CostCategory],
      amountMinor: r.amountMinor, currency: r.currency, period: r.period, sourceClass: r.sourceClass as never, owner: r.owner, market: r.market, product: r.product, environment: r.environment,
      vendor: r.vendor, sourceRef: r.sourceRef, note: r.note, supersedesId: r.supersedesId,
    }));
    return serializeContributionView(buildContributionView({ period, revenue, costLines: lines }));
  }
}
