import { Injectable } from '@nestjs/common';
import type { AuthRoleAssignment, AuthUser } from '../common/auth';
import { Prisma } from '@kiorly/prisma-client';
import { badRequest, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { canAccessWorkspace } from '../auth/auth-public';
import { allowedMarketsForPrincipal, resolveResourceMarkets } from './control-center-resource-scope';
import { assertControlCenterCapability } from './control-center-enablement-guard';
import { simulateCommercial, type CommercialSimInput } from './control-center-p12';
import {
  assertTicketInScope,
  decideTicketAssignee,
  decideTicketCreateScope,
  narrowTicketScope,
  parseTicketProductScope,
  supportTicketFreeTextBlocked,
  supportTicketFreeTextWarnings,
  ticketScopeFor,
  ticketScopeWhere,
  type TicketProductScope,
  type TicketScope,
} from './control-center-tickets';
import { describeScopeTuples } from '../common/assignment-scoped-query';
import { tenantBelongsToOrganization } from './control-center-ticket-ownership';
import {
  CC_AUDIT_RESOURCES,
  eventVisibleToCaller,
  normalizeAuditCenterFilters,
  projectAuditEvent,
  type AuditCenterFilters,
} from './control-center-audit-center';
import { supportAgeBucket, supportDueAt } from './control-center-support-sla';
import {
  SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION,
  assessSupportRecurrence,
  isDefectLinkableSupportRootCause,
  supportRecurrenceWindowStart,
  validateSupportRootCauseCode,
  type SupportRootCauseDefinition,
} from './support-root-cause';
import { isSupportTicketReopen } from './support-workload';

const TICKET_STATUSES = new Set(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']);
const TICKET_PRIORITIES = new Set(['LOW', 'NORMAL', 'HIGH']);

@Injectable()
export class ControlCenterP12Service {
  constructor(private readonly prisma: PrismaService, private readonly zoneReads: ZoneReads) {}

  private audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: { actor: u.sub, action, resource: 'control-center', resourceId: resourceId ?? undefined, metadata: metadata as object },
    });
  }

  marketsOf(u: AuthUser) {
    return { allowedMarkets: allowedMarketsForPrincipal(u), defaultMarket: 'EG', depth: 'P2-shell' as const };
  }

  /**
   * List support tickets inside the caller's scope tuples (CC-SUP-002: OR of complete tuples, never a
   * product × market × org × tenant cross-product). Status / productScope query params only narrow.
   */
  async listTickets(u: AuthUser, status?: string, productScopeQ?: string) {
    let scope = ticketScopeFor(u);
    if (productScopeQ) {
      const ps = parseTicketProductScope(productScopeQ, scope.productScopes);
      if (!ps) throw forbidden('FORBIDDEN_PRODUCT_SCOPE', 'Product scope not allowed for this principal', {
        productScope: productScopeQ,
        allowed: scope.productScopes,
      });
      scope = narrowTicketScope(scope, ps);
    }
    await this.recordAssignmentSnapshot(u);
    const rows = await this.prisma.controlCenterSupportTicket.findMany({
      where: {
        AND: [
          ticketScopeWhere(scope),
          ...(status && TICKET_STATUSES.has(status) ? [{ status }] : []),
        ],
      },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    });
    await this.audit(u, 'internal.support_tickets_listed', null, {
      count: rows.length,
      status: status ?? null,
      productScope: productScopeQ ?? null,
      productScopes: scope.productScopes,
      markets: scope.markets,
      scopeSource: scope.source,
      scopeTuples: describeScopeTuples(scope.tuples),
    });
    // WS5: age / dueAt derived from priority policy (no stored deadline column).
    const now = new Date();
    return rows.map((r) => ({
      ...r,
      dueAt: supportDueAt(r.createdAt, r.priority).toISOString(),
      ageBucket: supportAgeBucket(r.createdAt, r.priority, now),
    }));
  }

  /** One ticket inside the caller's scope tuples; out of scope ⇒ 404 (existence not leaked) and audited. */
  async getTicket(u: AuthUser, id: string) {
    const scope = ticketScopeFor(u);
    const row = await this.prisma.controlCenterSupportTicket.findUnique({ where: { id } });
    if (!row || !assertTicketInScope(scope, row)) {
      await this.auditTicketDenied(u, id, scope);
      throw notFound('TICKET_NOT_FOUND', 'Not found');
    }
    await this.recordAssignmentSnapshot(u);
    return row;
  }

  /** Open/in-progress count for approvals inbox — same tuples as listTickets. */
  async countOpenTickets(u: AuthUser): Promise<number> {
    const scope = ticketScopeFor(u);
    return this.prisma.controlCenterSupportTicket.count({
      where: { AND: [ticketScopeWhere(scope), { status: { in: ['OPEN', 'IN_PROGRESS'] } }] },
    });
  }

  private auditTicketDenied(u: AuthUser, id: string, scope: TicketScope) {
    return this.audit(u, 'internal.support_ticket_denied', id.slice(0, 64), {
      productScopes: scope.productScopes,
      markets: scope.markets,
      scopeSource: scope.source,
      scopeTuples: describeScopeTuples(scope.tuples),
    });
  }

  /**
   * Keep the signed-in seat's Passport-issued assignments next to their staff contact so an assignee can later be
   * checked against the exact ticket scope (CC-SUP-005). Updates existing contacts only — never creates a
   * routing contact — and clears the snapshot when the token carries no `kx_role_assignments` claim (seats the
   * guard synthesizes from flat roles are not assignment evidence).
   */
  private async recordAssignmentSnapshot(u: AuthUser): Promise<void> {
    const snapshot = u.assignmentsFromClaim && u.assignments?.length ? (u.assignments as unknown as object) : null;
    await this.prisma.opsStaffContact
      .updateMany({ where: { sub: u.sub }, data: { roleAssignments: snapshot ?? Prisma.DbNull } })
      .catch(() => undefined);
  }

  async createTicket(u: AuthUser, body: Record<string, unknown>) {
    assertControlCenterCapability('adminWrites');
    const scope = ticketScopeFor(u);
    if (!scope.productScopes.length) {
      throw forbidden('FORBIDDEN_PRODUCT_SCOPE', 'No support-ticket product scope for this principal', { allowed: [] });
    }
    const subject = String(body?.subject ?? '').trim().slice(0, 200);
    if (subject.length < 3) throw badRequest('SUBJECT_REQUIRED', 'subject of at least 3 characters is required');
    const priority = String(body?.priority ?? 'NORMAL').toUpperCase();
    if (!TICKET_PRIORITIES.has(priority)) throw badRequest('PRIORITY_INVALID', 'priority must be LOW, NORMAL or HIGH');
    const market = String(body?.market ?? 'EG').toUpperCase();
    if (!scope.markets.includes(market)) {
      throw forbidden('FORBIDDEN_COUNTRY', 'Market not allowed for this principal', { market, allowed: scope.markets });
    }
    let productScope: TicketProductScope;
    if (body?.productScope !== undefined && body?.productScope !== null && String(body.productScope).trim() !== '') {
      const parsed = parseTicketProductScope(body.productScope, scope.productScopes);
      if (!parsed) {
        throw forbidden('FORBIDDEN_PRODUCT_SCOPE', 'Product scope not allowed for this principal', {
          productScope: body.productScope,
          allowed: scope.productScopes,
        });
      }
      productScope = parsed;
    } else if (scope.productScopes.length === 1) {
      productScope = scope.productScopes[0]!;
    } else {
      throw badRequest('PRODUCT_SCOPE_REQUIRED', 'productScope is required when the principal holds more than one product scope', {
        allowed: scope.productScopes,
      });
    }
    const refRaw = typeof body?.ref === 'string' ? body.ref.trim() : '';
    const ref = refRaw || null;
    if (ref && !/^[A-Za-z0-9_-]{4,64}$/.test(ref)) throw badRequest('REF_INVALID', 'ref must be a masked lookup reference');
    const note = body?.note != null ? String(body.note).slice(0, 1000) : null;
    const organizationId =
      typeof body?.organizationId === 'string' && body.organizationId.trim()
        ? body.organizationId.trim().slice(0, 64)
        : null;
    const tenantId =
      typeof body?.tenantId === 'string' && body.tenantId.trim()
        ? body.tenantId.trim().slice(0, 64)
        : null;
    if (tenantId && productScope !== 'business') {
      throw badRequest('TENANT_SCOPE', 'tenantId is only valid for business productScope tickets');
    }
    // CC-SUP-002 / CC-SUP-005: ONE scope tuple must cover product × market × organization × tenant together.
    // Decided before registry lookups so an out-of-scope caller cannot probe which ids exist.
    const decision = decideTicketCreateScope(scope, { productScope, market, organizationId, tenantId });
    if (!decision.ok) {
      await this.audit(u, 'internal.support_ticket_create_denied', null, {
        code: decision.code,
        productScope,
        market,
        organizationId,
        tenantId,
        scopeSource: scope.source,
      });
      const required = decision.code === 'ORGANIZATION_REQUIRED' || decision.code === 'TENANT_REQUIRED';
      const details = { productScope, market, organizationId, tenantId };
      throw required
        ? badRequest(decision.code, decision.code === 'ORGANIZATION_REQUIRED'
          ? 'organizationId is required for an organization-restricted seat'
          : 'tenantId is required for a tenant-restricted seat', details)
        : forbidden(decision.code, 'No single assignment covers this ticket scope', details);
    }
    // R-10: refuse spoofed ownership strings — must exist in MasterOrganization / Provider.tenantId registry.
    if (organizationId) {
      const org = await this.zoneReads.of('MasterOrganization').findUnique({
        where: { id: organizationId },
        select: { id: true, market: true },
      });
      if (!org) {
        throw badRequest('ORG_UNKNOWN', 'organizationId is not a known MasterOrganization', { organizationId });
      }
      if (org.market.toUpperCase() !== market) {
        throw badRequest('ORG_MARKET_MISMATCH', 'organizationId belongs to another market', { organizationId, market });
      }
    }
    if (tenantId) {
      const listing = await this.zoneReads.of('Provider').findFirst({
        where: { tenantId },
        select: { id: true },
      });
      if (!listing) {
        throw badRequest('TENANT_UNKNOWN', 'tenantId is not a known Provider.tenantId', { tenantId });
      }
      const inMarket = await this.zoneReads.of('Provider').count({ where: { tenantId, market } });
      if (!inMarket) {
        throw badRequest('TENANT_MARKET_MISMATCH', 'tenantId has no listing in this market', { tenantId, market });
      }
    }
    // CC-SUP-005: both exist is not enough — the tenant must belong to the organization.
    if (organizationId && tenantId && !(await tenantBelongsToOrganization(this.prisma, this.zoneReads, organizationId, tenantId))) {
      throw badRequest('TENANT_ORG_MISMATCH', 'tenantId does not belong to organizationId', { organizationId, tenantId });
    }
    const freeTextWarnings = supportTicketFreeTextWarnings(subject, note);
    if (supportTicketFreeTextBlocked(subject, note)) {
      await this.audit(u, 'internal.support_ticket_free_text_blocked', null, {
        market,
        productScope,
        freeTextWarnings,
      });
      throw badRequest('FREE_TEXT_SENSITIVE', 'Free text looks sensitive — use masked refs; do not paste phones, emails or clinical content', {
        freeTextWarnings,
      });
    }
    const row = await this.prisma.controlCenterSupportTicket.create({
      data: {
        subject,
        ref,
        priority,
        market,
        productScope,
        organizationId,
        tenantId,
        createdBy: u.sub,
        note,
      },
    });
    await this.audit(u, 'internal.support_ticket_created', row.id, {
      market,
      productScope,
      priority,
      ref,
      organizationId,
      tenantId,
      freeTextWarnings,
    });
    return { ...row, freeTextWarnings };
  }

  async patchTicket(u: AuthUser, id: string, body: Record<string, unknown>) {
    assertControlCenterCapability('adminWrites');
    const scope = ticketScopeFor(u);
    const row = await this.prisma.controlCenterSupportTicket.findUnique({ where: { id } });
    // Out-of-scope → 404 (do not leak existence across product/country/org/tenant boundaries).
    if (!row || !assertTicketInScope(scope, row)) {
      await this.auditTicketDenied(u, id, scope);
      throw notFound('TICKET_NOT_FOUND', 'Not found');
    }
    await this.recordAssignmentSnapshot(u);
    // Ownership fields are immutable after create (prevents scope expansion via patch).
    if (body?.productScope !== undefined || body?.market !== undefined || body?.organizationId !== undefined || body?.tenantId !== undefined) {
      throw badRequest('SCOPE_IMMUTABLE', 'productScope, market, organizationId and tenantId cannot be changed after create');
    }
    const data: {
      status?: string;
      note?: string | null;
      assigneeSub?: string | null;
      resolvedAt?: Date | null;
      rootCauseCode?: string;
      rootCauseTaxonomyVersion?: string;
      reopenCount?: { increment: number };
    } = {};
    // D-73: a resolved/closed ticket moved back to an active status is a reopen; the counter is persisted
    // on the ticket (atomic increment) so reopen rate / resolution quality are measured, never guessed.
    let reopened = false;
    // D-72: root cause is classified only through the central versioned taxonomy; an unknown code is refused before any write.
    let classifiedRootCause: { code: string; taxonomyVersion: string; cause: SupportRootCauseDefinition } | null = null;
    if (body?.rootCauseCode !== undefined) {
      const parsed = validateSupportRootCauseCode(body.rootCauseCode);
      if (!parsed.ok) {
        if (parsed.reason === 'MISSING') throw badRequest('ROOT_CAUSE_REQUIRED', 'rootCauseCode is required when provided');
        throw badRequest('ROOT_CAUSE_UNKNOWN', 'rootCauseCode is not in the central support root-cause taxonomy', {
          taxonomyVersion: SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION,
        });
      }
      classifiedRootCause = { code: parsed.code, taxonomyVersion: parsed.taxonomyVersion, cause: parsed.cause };
      data.rootCauseCode = parsed.code;
      data.rootCauseTaxonomyVersion = parsed.taxonomyVersion;
    }
    if (body?.status !== undefined) {
      const status = String(body.status).toUpperCase();
      if (!TICKET_STATUSES.has(status)) throw badRequest('STATUS_INVALID', 'status must be OPEN, IN_PROGRESS, RESOLVED or CLOSED');
      data.status = status;
      data.resolvedAt = status === 'RESOLVED' || status === 'CLOSED' ? new Date() : null;
      reopened = isSupportTicketReopen(row.status, status);
      if (reopened) data.reopenCount = { increment: 1 };
    }
    let freeTextWarnings: string[] = [];
    if (body?.note !== undefined) {
      data.note = body.note == null ? null : String(body.note).slice(0, 1000);
      freeTextWarnings = supportTicketFreeTextWarnings(row.subject, data.note);
      if (supportTicketFreeTextBlocked(row.subject, data.note)) {
        await this.audit(u, 'internal.support_ticket_free_text_blocked', id, {
          productScope: row.productScope,
          market: row.market,
          freeTextWarnings,
        });
        throw badRequest('FREE_TEXT_SENSITIVE', 'Free text looks sensitive — use masked refs; do not paste phones, emails or clinical content', {
          freeTextWarnings,
        });
      }
    }
    if (body?.assigneeSub !== undefined) {
      data.assigneeSub = body.assigneeSub == null ? null : String(body.assigneeSub).trim().slice(0, 128) || null;
      if (data.assigneeSub) await this.assertAssigneeInScope(u, row, data.assigneeSub);
    }
    const out = await this.prisma.controlCenterSupportTicket.update({ where: { id }, data });
    await this.audit(u, 'internal.support_ticket_updated', id, {
      status: out.status,
      productScope: out.productScope,
      market: out.market,
      freeTextWarnings,
      ...(reopened ? { reopened: true, reopenCount: out.reopenCount } : {}),
      ...(classifiedRootCause
        ? {
            rootCauseCode: classifiedRootCause.code,
            rootCauseTaxonomyVersion: classifiedRootCause.taxonomyVersion,
            rootCauseCategory: classifiedRootCause.cause.category,
          }
        : {}),
    });
    const rootCause = classifiedRootCause ? await this.applySupportRootCause(u, out, classifiedRootCause) : undefined;
    return { ...out, freeTextWarnings, ...(rootCause ? { rootCause } : {}) };
  }

  /**
   * D-72: evaluate recurrence for the ticket's (root-cause code × taxonomy version × productScope × market) group over the
   * trailing taxonomy window. When the threshold is reached and the root cause is a PRODUCT_DEFECT, upsert the group's
   * product defect and link every qualifying ticket to it (idempotent; audited once per newly created link set).
   * Other root causes are recorded on the ticket but can never create or link a product defect.
   */
  private async applySupportRootCause(
    u: AuthUser,
    ticket: { id: string; productScope: string; market: string },
    classified: { code: string; taxonomyVersion: string; cause: SupportRootCauseDefinition },
  ) {
    const now = new Date();
    const windowStart = supportRecurrenceWindowStart(now);
    const groupWhere = {
      rootCauseCode: classified.code,
      rootCauseTaxonomyVersion: classified.taxonomyVersion,
      productScope: ticket.productScope,
      market: ticket.market,
      createdAt: { gte: windowStart },
    };
    const count = await this.prisma.controlCenterSupportTicket.count({ where: groupWhere });
    const recurrence = assessSupportRecurrence(count, now);
    const defectLinkable = isDefectLinkableSupportRootCause(classified.cause);
    let defectId: string | null = null;
    let linkedTicketCount = 0;
    if (recurrence.recurring && defectLinkable) {
      const type = classified.cause.category;
      const defect = await this.prisma.controlCenterProductDefect.upsert({
        where: {
          rootCauseCode_taxonomyVersion_productScope_market: {
            rootCauseCode: classified.code,
            taxonomyVersion: classified.taxonomyVersion,
            productScope: ticket.productScope,
            market: ticket.market,
          },
        },
        create: {
          rootCauseCode: classified.code,
          taxonomyVersion: classified.taxonomyVersion,
          productScope: ticket.productScope,
          market: ticket.market,
          title: classified.cause.label,
          status: 'OPEN',
          recurrenceCount: recurrence.count,
          windowStart,
          windowDays: recurrence.windowDays,
          createdBy: u.sub,
        },
        update: {
          recurrenceCount: recurrence.count,
          windowStart,
          windowDays: recurrence.windowDays,
        },
      });
      defectId = defect.id;
      const qualifying = await this.prisma.controlCenterSupportTicket.findMany({
        where: groupWhere,
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: 500,
      });
      if (qualifying.length) {
        const linked = await this.prisma.controlCenterSupportDefectLink.createMany({
          data: qualifying.map((q) => ({
            ticketId: q.id,
            defectId: defect.id,
            rootCauseCode: classified.code,
            taxonomyVersion: classified.taxonomyVersion,
            productScope: ticket.productScope,
            market: ticket.market,
            recurrenceCount: recurrence.count,
            windowStart,
            linkedBy: u.sub,
          })),
          skipDuplicates: true,
        });
        linkedTicketCount = linked.count;
        if (linked.count > 0) {
          await this.audit(u, 'internal.support_defect_linked', defect.id, {
            defectId: defect.id,
            rootCauseCode: classified.code,
            rootCauseCategory: type,
            taxonomyVersion: classified.taxonomyVersion,
            productScope: ticket.productScope,
            market: ticket.market,
            recurrenceCount: recurrence.count,
            recurrenceThreshold: recurrence.threshold,
            recurrenceWindowDays: recurrence.windowDays,
            windowStart: recurrence.windowStart,
            recurrenceTicketIds: qualifying.map((q) => q.id),
            linkedTicketCount: linked.count,
          });
        }
      }
    }
    return {
      taxonomyVersion: classified.taxonomyVersion,
      code: classified.code,
      category: classified.cause.category,
      label: classified.cause.label,
      defectLinkable,
      recurrence: { ...recurrence, defectId, linkedTicketCount },
    };
  }

  /**
   * CC-SUP-005: the assignee must be authorized for the exact ticket scope (product × market × org × tenant in
   * ONE tuple). Roles come from the staff directory / signed-in contacts (DB), structured seats from the
   * contact's last signed-in assignment snapshot — never from the request.
   */
  private async assertAssigneeInScope(
    u: AuthUser,
    row: { productScope: string; market: string; organizationId: string | null; tenantId: string | null },
    assigneeSub: string,
  ): Promise<void> {
    if (assigneeSub === u.sub) return;
    const staff = await this.prisma.internalStaffMember.findFirst({ where: { passportSub: assigneeSub, status: 'ACTIVE' }, select: { roles: true } });
    const contact = await this.zoneReads.of('OpsStaffContact').findUnique({ where: { sub: assigneeSub }, select: { roles: true, roleAssignments: true } });
    const roles = staff?.roles ?? contact?.roles ?? [];
    const snapshot = Array.isArray(contact?.roleAssignments) ? (contact!.roleAssignments as unknown as AuthRoleAssignment[]) : null;
    const decision = decideTicketAssignee({ roles, assignments: snapshot }, row);
    if (!decision.ok) {
      await this.audit(u, 'internal.support_ticket_assignee_denied', null, {
        reason: decision.reason,
        productScope: row.productScope,
        market: row.market,
        organizationId: row.organizationId,
        tenantId: row.tenantId,
      });
      throw badRequest('ASSIGNEE_OUT_OF_SCOPE', 'The assignee is not authorized for this ticket scope', {
        reason: decision.reason,
        productScope: row.productScope,
        market: row.market,
        organizationId: row.organizationId,
        tenantId: row.tenantId,
      });
    }
  }

  // Direct-grant JIT writers (activeJitRoles / listJit / grantJit / revokeJit) removed — PAM path is
  // ControlCenterJitService via internal-dashboards.controller (request → approve → activate → revoke).
  // R-09: those methods minted ACTIVE grants with a 24h TTL and bypassed maker-checker.

  commercialSimulate(u: AuthUser, body: Record<string, unknown>) {
    // SIMULATED-only: does not require financialMutations (that switch freezes live writers only).
    // Nested saas / marketplace blocks preferred; legacy flat fields for older clients.
    // Never writes prices, commissions, subscriptions, or ledgers.
    const input: CommercialSimInput = {
      currency: typeof body?.currency === 'string' ? body.currency : undefined,
      currentMrrMinor: body?.currentMrrMinor != null ? Number(body.currentMrrMinor) : undefined,
      proposedMrrMinor: body?.proposedMrrMinor != null ? Number(body.proposedMrrMinor) : undefined,
      commissionBps: body?.commissionBps != null ? Number(body.commissionBps) : undefined,
      bookingsPerMonth: body?.bookingsPerMonth != null ? Number(body.bookingsPerMonth) : undefined,
      saas: body?.saas && typeof body.saas === 'object' && !Array.isArray(body.saas)
        ? (body.saas as CommercialSimInput['saas'])
        : undefined,
      marketplace: body?.marketplace && typeof body.marketplace === 'object' && !Array.isArray(body.marketplace)
        ? (body.marketplace as CommercialSimInput['marketplace'])
        : undefined,
    };
    const out = simulateCommercial(input);
    void this.audit(u, 'internal.commercial_simulate', null, {
      mode: out.mode,
      currency: out.currency,
      deltaMrrMinor: out.deltaMrrMinor,
      estimatedCommissionMinor: out.estimatedCommissionMinor,
    });
    return out;
  }

  /**
   * Gate for live Control Center financial writers (plans/pricing/commission mutations under CC).
   * Call before any non-simulate commercial write; commercialSimulate must not use this.
   */
  assertFinancialMutationsAllowed(): void {
    assertControlCenterCapability('financialMutations');
  }

  /**
   * R-13: gated stub for a future live commercial writer under `/control-center/commercial/*`.
   * Proves FINANCIAL_MUTATIONS kill switch without inventing ledger writes or touching Gate D.
   */
  commercialApplyStub(u: AuthUser) {
    this.assertFinancialMutationsAllowed();
    void this.audit(u, 'internal.commercial_apply_stub', null, { applied: false, mode: 'gated-stub' });
    return {
      applied: false as const,
      mode: 'gated-stub' as const,
      reason: 'No live Control Center commercial writer yet — financialMutations gate exercised only',
    };
  }

  /**
   * Unified Audit Center: list/search existing AuditLog rows that are Control Center-relevant.
   * Scoped by caller workspace + market; payloads are allow-list redacted (no PHI / clinical free text).
   */
  async searchAuditEvents(u: AuthUser, filters: AuditCenterFilters) {
    const f = normalizeAuditCenterFilters(filters);
    const workspaces = (['global', 'marketplace', 'business'] as const).filter((w) => canAccessWorkspace(u.roles, w));
    const markets = resolveResourceMarkets({ roles: u.roles, assignments: u.assignments });

    const createdAt: { gte?: Date; lte?: Date } = {};
    if (f.from) createdAt.gte = f.from;
    if (f.to) createdAt.lte = f.to;

    const rows = await this.prisma.auditLog.findMany({
      where: {
        AND: [
          {
            OR: [
              { action: { startsWith: 'auth.denied.' } },
              { action: { startsWith: 'internal.' } },
              { action: { startsWith: 'audit.' } },
              { resource: { in: [...CC_AUDIT_RESOURCES] } },
            ],
          },
          ...(f.actionPrefix ? [{ action: { startsWith: f.actionPrefix } }] : []),
          ...(f.actor ? [{ actor: { contains: f.actor, mode: 'insensitive' as const } }] : []),
          ...(Object.keys(createdAt).length ? [{ createdAt }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
      // Over-fetch then filter by scope so cross-product rows never leak.
      take: Math.min(500, f.take * 4),
    });

    const events = rows
      .filter((r) => eventVisibleToCaller(r, workspaces, markets))
      .slice(0, f.take)
      .map(projectAuditEvent);

    await this.audit(u, 'internal.audit_center_searched', null, {
      count: events.length,
      action: f.actionPrefix ?? null,
      actor: f.actor ?? null,
      markets,
      workspaces,
    });

    return {
      generatedAt: new Date().toISOString(),
      markets,
      workspaces,
      take: f.take,
      count: events.length,
      events,
      redacted: true as const,
    };
  }
}
