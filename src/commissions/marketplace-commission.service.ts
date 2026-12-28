import { Inject, Injectable, Optional } from '@nestjs/common';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { PAY_ADMIN_OWNER_CLIENT, assertPayAdminOwnerInput, payAdminOwnerRemoteMode, type PayAdminOwnerClientLike } from '../common/ports/pay-admin-owner-port';
import { toPayAdminOwnerApiError, wrapPayAdminSeam } from '../common/ports/pay-admin-owner-http-error';
import { newId } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';
import {
  MX_BOOKING_SOURCES,
  MX_EVENTS,
  MX_SCOPES,
  MX_SERVICES,
  calculateMarketplaceCommission,
  mxRuleKey,
  mxRuleProblems,
  parseMxRule,
  type MxBookingSource,
  type MxEvent,
  type MxRuleRow,
  type MxScope,
  type MxService,
  type MxVisitKind,
} from './marketplace-commission';
import { effectiveFromAtApproval, effectiveFromProblem } from './commission-rate';

type Rule = Awaited<ReturnType<PrismaService['marketplaceCommissionRule']['findFirstOrThrow']>>;

const toRow = (r: Rule): MxRuleRow => ({
  id: r.id,
  version: r.version,
  status: r.status as MxRuleRow['status'],
  scope: r.scope as MxScope,
  scopeRef: r.scopeRef,
  ruleKey: r.ruleKey,
  market: r.market,
  service: r.service as MxService,
  bookingSource: r.bookingSource as MxBookingSource | 'ANY',
  visitKind: r.visitKind as MxVisitKind,
  percentBps: r.percentBps,
  capMinor: r.capMinor,
  requiresPackageCap: r.requiresPackageCap,
  eligibilityNote: r.eligibilityNote,
  effectiveFrom: r.effectiveFrom,
  effectiveTo: r.effectiveTo,
});

/**
 * Marketplace commission rules admin + accrual.
 * Draft edit: super_admin / ops_admin / marketing / growth_admin.
 * Publish (PENDING→ACTIVE): different super_admin only (same as subscription pricing).
 * Accrual uses ACTIVE rules only; publishing never flips Pay / collection gates.
 */
@Injectable()
export class MarketplaceCommissionService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(PAY_ADMIN_OWNER_CLIENT) private readonly payAdminClient?: PayAdminOwnerClientLike,
  ) {}

  private audit(actor: string, action: string, resourceId: string, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({ data: { actor, action, resource: 'MarketplaceCommissionRule', resourceId, metadata: metadata as object } });
  }

  async list(market = 'EG') {
    let remote = false;
    try { remote = payAdminOwnerRemoteMode(process.env); } catch { throw toPayAdminOwnerApiError({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' }); }
    if (remote !== true) {
      const rows = await this.prisma.marketplaceCommissionRule.findMany({
        where: { market },
        orderBy: [{ ruleKey: 'asc' }, { version: 'desc' }],
        take: 500,
      });
      const byKey = new Map<string, { current: Rule; history: Rule[] }>();
      for (const r of rows) {
        const g = byKey.get(r.ruleKey);
        if (!g) byKey.set(r.ruleKey, { current: r, history: [r] });
        else g.history.push(r);
      }
      return {
        market,
        editorPath: '/commissions?tab=marketplace',
        note: 'Draft rules do not accrue. Publishing does not enable online patient collection or change who collects money (Gate D / imaging sandbox unchanged). Independent of COM-2 rates and Kiorly subscription prices.',
        rules: [...byKey.values()].map(({ current, history }) => ({
          id: current.id,
          ruleKey: current.ruleKey,
          service: current.service,
          bookingSource: current.bookingSource,
          visitKind: current.visitKind,
          scope: current.scope,
          scopeRef: current.scopeRef,
          status: current.status,
          version: current.version,
          percentBps: current.percentBps,
          capMinor: current.capMinor,
          requiresPackageCap: current.requiresPackageCap,
          eligibilityNote: current.eligibilityNote,
          effectiveFrom: current.effectiveFrom,
          effectiveTo: current.effectiveTo,
          provenance: current.provenance,
          proposedBy: current.proposedBy,
          decidedBy: current.decidedBy,
          history,
          editHint: `Ops → Commissions → Marketplace → ${current.ruleKey}`,
        })),
      };
    }
    const client = this.payAdminClient;
    if (!client) throw toPayAdminOwnerApiError({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    return wrapPayAdminSeam(async () => {
      const v = assertPayAdminOwnerInput('marketplaceCommissionRules', { market });
      return client.marketplaceCommissionRules(typeof v.market === 'string' ? v.market : undefined);
    });
  }

  /** Create or update a draft (same ruleKey bumps version when previous is DRAFT edited in place only if DRAFT and same proposer path — we append versions for PENDING/ACTIVE lineage). */
  async upsertDraft(i: {
    actor: string;
    market?: string;
    service: string;
    bookingSource: string;
    visitKind: string;
    scope?: string;
    scopeRef?: string | null;
    percentBps: number;
    capMinor?: number | null;
    requiresPackageCap?: boolean;
    eligibilityNote: string;
    effectiveFrom?: string;
    effectiveTo?: string | null;
    ruleKey?: string;
  }, now = new Date()) {
    const spec = parseMxRule({
      market: i.market ?? 'EG',
      service: i.service,
      bookingSource: i.bookingSource,
      visitKind: i.visitKind,
      percentBps: i.percentBps,
      capMinor: i.capMinor ?? null,
      requiresPackageCap: i.requiresPackageCap ?? false,
      eligibilityNote: i.eligibilityNote,
    });
    const problems = mxRuleProblems(spec);
    if (problems.length) throw badRequest('INVALID_RULE', 'Marketplace rule is not valid', { problems });
    if (!(MX_SERVICES as readonly string[]).includes(i.service)) throw badRequest('INVALID_SERVICE', 'Unknown service');
    const scope = (i.scope ?? 'MARKET') as MxScope;
    if (!(MX_SCOPES as readonly string[]).includes(scope)) throw badRequest('INVALID_SCOPE', 'Unknown scope');
    if (scope !== 'MARKET' && !i.scopeRef) throw badRequest('SCOPE_REF_REQUIRED', 'scopeRef required for facility/package overrides');
    const from = i.effectiveFrom ? new Date(i.effectiveFrom) : now;
    const bad = effectiveFromProblem(from, now);
    if (bad) throw badRequest('INVALID_EFFECTIVE_FROM', bad);
    const to = i.effectiveTo ? new Date(i.effectiveTo) : null;
    const ruleKey = i.ruleKey
      ?? (scope === 'MARKET' ? mxRuleKey(spec) : `${spec.market}:${spec.service}:${scope}:${i.scopeRef}:${spec.bookingSource}:${spec.visitKind}`);

    const open = await this.prisma.marketplaceCommissionRule.findFirst({ where: { ruleKey, status: 'PENDING' } });
    if (open) throw conflict('PROPOSAL_ALREADY_OPEN', 'Decide or withdraw the pending proposal before editing again');

    const latest = await this.prisma.marketplaceCommissionRule.findFirst({ where: { ruleKey }, orderBy: { version: 'desc' } });
    // Edit in place when latest is DRAFT (seed or operator draft); otherwise append a new DRAFT version.
    if (latest && latest.status === 'DRAFT') {
      const row = await this.prisma.marketplaceCommissionRule.update({
        where: { id: latest.id },
        data: {
          market: spec.market,
          service: spec.service,
          bookingSource: spec.bookingSource,
          visitKind: spec.visitKind,
          scope,
          scopeRef: scope === 'MARKET' ? null : (i.scopeRef ?? null),
          percentBps: spec.percentBps,
          capMinor: spec.capMinor,
          requiresPackageCap: spec.requiresPackageCap,
          eligibilityNote: spec.eligibilityNote,
          effectiveFrom: from,
          effectiveTo: to,
          proposedBy: i.actor,
          proposedAt: now,
          provenance: latest.provenance === 'SEEDED_DRAFT' ? 'SEEDED_DRAFT' : null,
        },
      });
      await this.audit(i.actor, 'marketplace_commission.draft_updated', row.id, { ruleKey, version: row.version });
      return row;
    }
    const row = await this.prisma.marketplaceCommissionRule.create({
      data: {
        id: newId('mcr'),
        ruleKey,
        market: spec.market,
        service: spec.service,
        bookingSource: spec.bookingSource,
        visitKind: spec.visitKind,
        scope,
        scopeRef: scope === 'MARKET' ? null : (i.scopeRef ?? null),
        version: (latest?.version ?? 0) + 1,
        status: 'DRAFT',
        percentBps: spec.percentBps,
        capMinor: spec.capMinor,
        requiresPackageCap: spec.requiresPackageCap,
        eligibilityNote: spec.eligibilityNote,
        effectiveFrom: from,
        effectiveTo: to,
        proposedBy: i.actor,
      },
    });
    await this.audit(i.actor, 'marketplace_commission.draft_created', row.id, { ruleKey, version: row.version });
    return row;
  }

  /** Submit draft for publish (DRAFT → PENDING). */
  async submit(i: { id: string; actor: string }, now = new Date()) {
    const row = await this.prisma.marketplaceCommissionRule.findUnique({ where: { id: i.id } });
    if (!row) throw notFound('RULE_NOT_FOUND', 'No such marketplace commission rule');
    if (row.status !== 'DRAFT') throw conflict('NOT_DRAFT', 'Only a draft can be submitted for publish');
    if (row.service === 'LAB_RADIOLOGY' && row.requiresPackageCap && row.scope === 'MARKET' && row.capMinor == null) {
      // Market lab/rad draft may stay without a cap; activating it alone still accrues 0 until a package override exists.
    }
    const c = await this.prisma.marketplaceCommissionRule.updateMany({ where: { id: row.id, status: 'DRAFT' }, data: { status: 'PENDING', proposedBy: i.actor, proposedAt: now } });
    if (c.count !== 1) throw conflict('NOT_DRAFT', 'Only a draft can be submitted for publish');
    await this.audit(i.actor, 'marketplace_commission.submitted', row.id, { ruleKey: row.ruleKey, version: row.version });
    return this.prisma.marketplaceCommissionRule.findUniqueOrThrow({ where: { id: row.id } });
  }

  /** Approve (publish) or reject. Different super_admin from proposer. Publishing does not enable Pay. */
  async decide(i: { id: string; approve: boolean; actor: string; note?: string }, now = new Date()) {
    const row = await this.prisma.marketplaceCommissionRule.findUnique({ where: { id: i.id } });
    if (!row) throw notFound('RULE_NOT_FOUND', 'No such marketplace commission rule');
    if (row.status !== 'PENDING') throw conflict('ALREADY_DECIDED', 'This proposal was already decided');
    if (row.proposedBy === i.actor) throw forbidden('TWO_PERSON_RULE', 'A different super admin must decide this proposal (maker-checker)');
    const effectiveFrom = i.approve ? effectiveFromAtApproval(row.effectiveFrom, now) : row.effectiveFrom;
    const moved = effectiveFrom.getTime() !== row.effectiveFrom.getTime();
    const out = await this.prisma.$transaction(async (tx) => {
      if (i.approve) {
        await tx.marketplaceCommissionRule.updateMany({
          where: { ruleKey: row.ruleKey, status: 'ACTIVE' },
          data: { status: 'SUPERSEDED' },
        });
      }
      const claimed = await tx.marketplaceCommissionRule.updateMany({
        where: { id: row.id, status: 'PENDING' },
        data: {
          status: i.approve ? 'ACTIVE' : 'REJECTED',
          decidedBy: i.actor,
          decidedAt: now,
          decisionNote: i.note?.slice(0, 300),
          effectiveFrom,
          ...(moved ? { requestedFrom: row.effectiveFrom } : {}),
        },
      });
      if (claimed.count !== 1) throw conflict('ALREADY_DECIDED', 'This proposal was already decided');
      return tx.marketplaceCommissionRule.findUniqueOrThrow({ where: { id: row.id } });
    });
    await this.audit(i.actor, i.approve ? 'marketplace_commission.published' : 'marketplace_commission.rejected', row.id, {
      ruleKey: row.ruleKey,
      version: row.version,
      proposedBy: row.proposedBy,
      payGatesUnchanged: true,
      collectionUnchanged: true,
    });
    return out;
  }

  async withdraw(i: { id: string; actor: string }) {
    const row = await this.prisma.marketplaceCommissionRule.findUnique({ where: { id: i.id } });
    if (!row) throw notFound('RULE_NOT_FOUND', 'No such marketplace commission rule');
    if (row.status !== 'PENDING' && row.status !== 'DRAFT') throw conflict('NOT_WITHDRAWABLE', 'Only draft or pending can be withdrawn');
    if (row.status === 'PENDING' && row.proposedBy !== i.actor) throw forbidden('NOT_YOUR_PROPOSAL', 'Only the proposer may withdraw a pending proposal');
    const c = await this.prisma.marketplaceCommissionRule.updateMany({
      where: { id: row.id, status: { in: ['DRAFT', 'PENDING'] } },
      data: { status: 'WITHDRAWN', decidedBy: i.actor, decidedAt: new Date() },
    });
    if (c.count !== 1) throw conflict('NOT_WITHDRAWABLE', 'Could not withdraw');
    await this.audit(i.actor, 'marketplace_commission.withdrawn', row.id, { ruleKey: row.ruleKey, version: row.version });
    return this.prisma.marketplaceCommissionRule.findUniqueOrThrow({ where: { id: row.id } });
  }

  /** Preview calc (ACTIVE rules only). Used by admin and unit-facing harness. */
  async preview(body: {
    market?: string;
    service: string;
    bookingSource: string;
    patientKnownToFacility: boolean;
    collectedServiceMinor: number;
    event?: string;
    facilityRef?: string;
    packageRef?: string;
    refundServiceMinor?: number;
    priorAccruedMinor?: number;
    priorBasisMinor?: number;
  }) {
    if (!(MX_SERVICES as readonly string[]).includes(body.service)) throw badRequest('INVALID_SERVICE', 'Unknown service');
    if (!(MX_BOOKING_SOURCES as readonly string[]).includes(body.bookingSource)) throw badRequest('INVALID_SOURCE', 'Unknown booking source');
    const event = (body.event ?? 'COMPLETED_PAID') as MxEvent;
    if (!(MX_EVENTS as readonly string[]).includes(event)) throw badRequest('INVALID_EVENT', 'Unknown event');
    const active = await this.prisma.marketplaceCommissionRule.findMany({ where: { market: body.market ?? 'EG', status: 'ACTIVE' } });
    return calculateMarketplaceCommission(active.map(toRow), {
      market: body.market ?? 'EG',
      service: body.service as MxService,
      bookingSource: body.bookingSource as MxBookingSource,
      patientKnownToFacility: !!body.patientKnownToFacility,
      collectedServiceMinor: body.collectedServiceMinor,
      event,
      facilityRef: body.facilityRef,
      packageRef: body.packageRef,
      refundServiceMinor: body.refundServiceMinor,
      priorAccruedMinor: body.priorAccruedMinor,
      priorBasisMinor: body.priorBasisMinor,
    });
  }

  /**
   * Post an accrual / reversal. Idempotent on (eventKey, eventType).
   * Uses ACTIVE rules only. Cancel/no-show store 0. Duplicate completion cannot double-post.
   */
  async postEvent(i: {
    eventKey: string;
    eventType: string;
    market?: string;
    service: string;
    bookingSource: string;
    patientKnownToFacility: boolean;
    collectedServiceMinor: number;
    facilityRef?: string | null;
    packageRef?: string | null;
    bookingRef?: string | null;
    refundServiceMinor?: number;
    currency?: string;
  }) {
    if (!i.eventKey || i.eventKey.length < 3) throw badRequest('EVENT_KEY_REQUIRED', 'eventKey required');
    if (!(MX_EVENTS as readonly string[]).includes(i.eventType)) throw badRequest('INVALID_EVENT', 'Unknown event');
    const existing = await this.prisma.marketplaceCommissionAccrual.findUnique({
      where: { eventKey_eventType: { eventKey: i.eventKey, eventType: i.eventType } },
    });
    if (existing) return { ...existing, idempotent: true };

    let priorAccruedMinor = 0;
    let priorBasisMinor = 0;
    if (i.eventType === 'REFUND_PARTIAL' || i.eventType === 'REFUND_FULL') {
      const prior = await this.prisma.marketplaceCommissionAccrual.findMany({
        where: { bookingRef: i.bookingRef ?? undefined, eventKey: i.bookingRef ? undefined : i.eventKey.replace(/:refund.*$/, ':complete') },
        orderBy: { createdAt: 'asc' },
      });
      // Prefer bookingRef sum of COMPLETED_PAID minus prior refunds
      const related = i.bookingRef
        ? await this.prisma.marketplaceCommissionAccrual.findMany({ where: { bookingRef: i.bookingRef } })
        : prior;
      priorAccruedMinor = related.reduce((s, r) => s + r.commissionMinor, 0);
      // Net basis still standing: refund rows carry a NEGATIVE basis, so earlier refunds shrink what a later refund is measured against.
      // (Summing only the positive rows left the full basis in place, so two 50% refunds reversed 75% of the commission, not 100%: WS-C defect C-003.)
      priorBasisMinor = Math.max(0, related.reduce((s, r) => s + r.basisMinor, 0));
    }

    const calc = await this.preview({
      market: i.market,
      service: i.service,
      bookingSource: i.bookingSource,
      patientKnownToFacility: i.patientKnownToFacility,
      collectedServiceMinor: i.collectedServiceMinor,
      event: i.eventType,
      facilityRef: i.facilityRef ?? undefined,
      packageRef: i.packageRef ?? undefined,
      refundServiceMinor: i.refundServiceMinor,
      priorAccruedMinor,
      priorBasisMinor,
    });

    try {
      const row = await this.prisma.marketplaceCommissionAccrual.create({
        data: {
          id: newId('mca'),
          eventKey: i.eventKey,
          eventType: i.eventType,
          market: i.market ?? 'EG',
          service: i.service,
          bookingSource: i.bookingSource,
          facilityRef: i.facilityRef ?? null,
          packageRef: i.packageRef ?? null,
          bookingRef: i.bookingRef ?? null,
          patientFacilityKnown: i.patientKnownToFacility,
          basisMinor: calc.basisMinor,
          commissionMinor: calc.commissionMinor,
          currency: i.currency ?? 'EGP',
          ruleId: calc.ruleId,
          ruleVersion: calc.ruleVersion,
          ruleKey: calc.ruleKey,
          reason: calc.reason,
        },
      });
      return { ...row, idempotent: false };
    } catch (e) {
      if ((e as { code?: string })?.code === 'P2002') {
        const again = await this.prisma.marketplaceCommissionAccrual.findUniqueOrThrow({
          where: { eventKey_eventType: { eventKey: i.eventKey, eventType: i.eventType } },
        });
        return { ...again, idempotent: true };
      }
      throw e;
    }
  }
}
