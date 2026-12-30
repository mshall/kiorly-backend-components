import { Injectable } from '@nestjs/common';
import { ENTITY_TYPES, TABLE, type EntityType } from '../organization-registry/organization-registry-public';
import { FlagsService } from '../control-plane/control-plane-public';
import { AuthUser } from '../common/auth';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';
import { OUTBOX_DEAD_STATUSES } from '../outbox/outbox-public';
import { ZoneReads } from '../prisma/zone-reads';
import { assertControlCenterCapability } from '../ops/ops-public';
import {
  SUPPORT_WORKLOAD_ROW_LIMIT,
  assertTicketInScope,
  canAccessPatientAccountAdmin,
  measureSupportWorkload,
  supportSlaSummary,
  ticketScopeFor,
  ticketScopeWhere,
} from '../ops/ops-public';
import { maskedPatientAccountLookup } from './patient-account-lookup';
import { assertEnterpriseDomain } from './enterprise-ops-flags';
import { configSnapshot } from './config-governance';
import { complianceSignalKey, refusePhiShapedNote } from './compliance-ops';
import { delegationWindow } from './access-governance-ops';
import { inferQueueFromReference, normalizeSupportQueue, escalationPatch, escalationTierOf, SUPPORT_QUEUES } from './support-ops';
import { marketingGuardSweep } from './marketing-ops';
import { platformHealthSummary } from './platform-health-ops';
import { trustSafetySlaDue } from './trust-safety-ops';
const REG_TABLES: Record<EntityType, keyof PrismaService> = {
  PRACTITIONER: 'registryPractitioner',
  ORGANIZATION: 'masterOrganization',
  FACILITY: 'registryFacility',
  BRANCH: 'registryBranch',
  WORKFORCE: 'workforceIdentity',
} as unknown as Record<EntityType, keyof PrismaService>;

@Injectable()
export class EnterpriseOpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly flags: FlagsService,
    private readonly zoneReads: ZoneReads
  ) {}

  private audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: { actor: u.sub, action, resource: 'enterprise-ops', resourceId: resourceId ?? undefined, metadata: metadata as object },
    });
  }

  // ── CLOSE-028 registry ──
  async registryOverview(u: AuthUser) {
    assertEnterpriseDomain('registry');
    const counts: Record<string, Record<string, number>> = {};
    for (const t of ENTITY_TYPES) {
      const key = TABLE[t];
      const rows = await (this.prisma as any)[REG_TABLES[t]].groupBy({
        by: ['status'],
        _count: { _all: true },
      });
      counts[key] = Object.fromEntries(rows.map((r: { status: string; _count: { _all: number } }) => [r.status, r._count._all]));
    }
    await this.audit(u, 'enterprise.registry_overview', null, { entities: ENTITY_TYPES.length });
    return { entities: ENTITY_TYPES, counts };
  }

  async registryRecords(u: AuthUser, type: string, status?: string, take = 50) {
    assertEnterpriseDomain('registry');
    const t = type.toUpperCase() as EntityType;
    if (!(ENTITY_TYPES as readonly string[]).includes(t)) throw badRequest('TYPE_INVALID', `Type must be one of ${ENTITY_TYPES.join(', ')}`);
    const model = (this.prisma as any)[REG_TABLES[t]];
    const rows = await model.findMany({
      where: status ? { status } : undefined,
      select: { id: true, status: true, market: true, createdAt: true, updatedAt: true },
      orderBy: { updatedAt: 'desc' },
      take: Math.min(100, take),
    });
    await this.audit(u, 'enterprise.registry_list', t, { status: status ?? null, count: rows.length });
    return { type: t, rows };
  }

  // ── CLOSE-029 patient admin (masked) ──
  async patientLookup(u: AuthUser, ref: string) {
    assertEnterpriseDomain('patientActions');
    assertControlCenterCapability('adminWrites');
    if (!canAccessPatientAccountAdmin(u.roles)) throw forbidden('FORBIDDEN', 'Patient account administration requires support or ops authorization');
    const card = await maskedPatientAccountLookup(this.prisma, this.zoneReads, ref);
    await this.audit(u, 'internal.patient_account_lookup', card.accountId, { found: true, masked: true, via: card.resolvedVia });
    return card;
  }

  // ── CLOSE-030 support ops ──
  private ticketScope(u: AuthUser) {
    return ticketScopeFor(u);
  }

  /**
   * OPS-06 support queue board: SLA summary per queue + D-73 measured workload / reopen / resolution
   * quality over the same scoped tickets. Staffing capacity, seasonality and deflection stay UNPROVEN
   * (no evidence source exists on tickets); customer satisfaction stays UNAVAILABLE until responses are
   * explicitly recorded — nothing here is forecast or inferred from ticket volume.
   */
  async supportQueues(u: AuthUser) {
    assertEnterpriseDomain('supportOps');
    const scope = this.ticketScope(u);
    const scopeWhere = ticketScopeWhere(scope);
    const now = new Date();
    const open = await this.prisma.controlCenterSupportTicket.findMany({
      where: { status: { in: ['OPEN', 'IN_PROGRESS'] }, ...scopeWhere },
      select: { queue: true, createdAt: true, priority: true, productScope: true, market: true },
      take: 500,
    });
    const workloadRows = await this.prisma.controlCenterSupportTicket.findMany({
      where: scopeWhere,
      orderBy: { updatedAt: 'desc' },
      take: SUPPORT_WORKLOAD_ROW_LIMIT,
      select: { id: true, status: true, priority: true, queue: true, assigneeSub: true, reopenCount: true },
    });
    const byQueue = Object.fromEntries(SUPPORT_QUEUES.map((q) => [q, { count: 0, sla: supportSlaSummary([]) }])) as Record<string, { count: number; sla: ReturnType<typeof supportSlaSummary> }>;
    for (const q of SUPPORT_QUEUES) {
      const rows = open.filter((r) => normalizeSupportQueue(r.queue) === q);
      byQueue[q] = { count: rows.length, sla: supportSlaSummary(rows, now) };
    }
    const workload = measureSupportWorkload(workloadRows, {
      now,
      truncated: workloadRows.length >= SUPPORT_WORKLOAD_ROW_LIMIT,
      // No customer-satisfaction response is linked to ControlCenterSupportTicket yet; never invent one.
      satisfactionResponses: [],
    });
    return { queues: SUPPORT_QUEUES, byQueue, scope: { products: scope.productScopes, markets: scope.markets }, workload };
  }

  async routeTicket(u: AuthUser, id: string, body: Record<string, unknown>) {
    assertEnterpriseDomain('supportOps');
    assertControlCenterCapability('adminWrites');
    const row = await this.prisma.controlCenterSupportTicket.findUnique({ where: { id } });
    if (!row) throw notFound('TICKET_NOT_FOUND', 'Ticket not found');
    const scope = this.ticketScope(u);
    if (!assertTicketInScope(scope, row)) throw forbidden('FORBIDDEN', 'Ticket outside your scope');
    const queue = body.queue ? normalizeSupportQueue(body.queue) : inferQueueFromReference(row.ref);
    const updated = await this.prisma.controlCenterSupportTicket.update({
      where: { id },
      data: { queue, updatedAt: new Date() },
    });
    await this.audit(u, 'enterprise.support_route', id, { queue });
    return updated;
  }

  async escalateTicket(u: AuthUser, id: string, body: Record<string, unknown>) {
    assertEnterpriseDomain('supportOps');
    assertControlCenterCapability('adminWrites');
    const row = await this.prisma.controlCenterSupportTicket.findUnique({ where: { id } });
    if (!row) throw notFound('TICKET_NOT_FOUND', 'Ticket not found');
    const scope = this.ticketScope(u);
    if (!assertTicketInScope(scope, row)) throw forbidden('FORBIDDEN', 'Ticket outside your scope');
    const patch = escalationPatch(body.tier !== undefined && body.tier !== null ? escalationTierOf(body.tier) : row.escalationTier + 1, row.priority);
    const updated = await this.prisma.controlCenterSupportTicket.update({
      where: { id },
      data: { escalationTier: patch.escalationTier, priority: patch.priority, escalatedAt: new Date() },
    });
    await this.audit(u, 'enterprise.support_escalate', id, { tier: patch.escalationTier });
    return updated;
  }

  async stampFirstResponse(u: AuthUser, id: string) {
    assertEnterpriseDomain('supportOps');
    assertControlCenterCapability('adminWrites');
    const row = await this.prisma.controlCenterSupportTicket.findUnique({ where: { id } });
    if (!row) throw notFound('TICKET_NOT_FOUND', 'Ticket not found');
    const scope = this.ticketScope(u);
    if (!assertTicketInScope(scope, row)) throw forbidden('FORBIDDEN', 'Ticket outside your scope');
    if (row.firstResponseAt) return row;
    return this.prisma.controlCenterSupportTicket.update({
      where: { id },
      data: { firstResponseAt: new Date() },
    });
  }

  async unifiedOps(u: AuthUser) {
    assertEnterpriseDomain('supportOps');
    const [supportOpen, tsOpen, gaPending, incidents, complianceOpen] = await Promise.all([
      this.prisma.controlCenterSupportTicket.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
      this.prisma.controlCenterTrustSafetyCase.count({ where: { status: { in: ['OPEN', 'INVESTIGATING', 'ACTION_PROPOSED'] } } }),
      this.prisma.controlCenterGovernedAction.count({ where: { status: 'PENDING_APPROVAL' } }),
      this.prisma.controlCenterIncident.count({ where: { status: { notIn: ['CLOSED', 'RESOLVED'] } } }),
      this.prisma.controlCenterComplianceItem.count({ where: { status: { in: ['OPEN', 'IN_REMEDIATION'] } } }),
    ]);
    return { at: new Date().toISOString(), supportOpen, trustSafetyOpen: tsOpen, governedActionsPending: gaPending, incidentsOpen: incidents, complianceOpen };
  }

  // ── CLOSE-031 trust & safety ──
  async trustSafetyList(u: AuthUser, status?: string) {
    assertEnterpriseDomain('trustSafety');
    const rows = await this.prisma.controlCenterTrustSafetyCase.findMany({
      where: status ? { status } : undefined,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return rows;
  }

  async trustSafetyCreate(u: AuthUser, body: Record<string, unknown>) {
    assertEnterpriseDomain('trustSafety');
    assertControlCenterCapability('adminWrites');
    const summary = String(body.summary ?? '').trim();
    if (summary.length < 10) throw badRequest('SUMMARY_REQUIRED', 'Summary must be at least 10 characters');
    const severity = String(body.severity ?? 'MEDIUM').toUpperCase();
    const id = newId('kx_ccts');
    const row = await this.prisma.controlCenterTrustSafetyCase.create({
      data: {
        id,
        productScope: String(body.productScope ?? 'marketplace'),
        market: String(body.market ?? 'EG'),
        organizationId: body.organizationId ? String(body.organizationId) : null,
        tenantId: body.tenantId ? String(body.tenantId) : null,
        vertical: body.vertical ? String(body.vertical) : null,
        subjectType: String(body.subjectType ?? 'PARTNER_ORG'),
        subjectRef: String(body.subjectRef ?? '').trim(),
        category: String(body.category ?? 'GENERAL'),
        severity,
        summary,
        slaDueAt: trustSafetySlaDue(severity),
        createdBy: u.sub,
      },
    });
    await this.audit(u, 'enterprise.trust_safety_case_created', id, { subjectType: row.subjectType });
    return row;
  }

  // ── CLOSE-032 marketing ──
  async marketingOverview(u: AuthUser) {
    assertEnterpriseDomain('marketing');
    const campaigns = await this.zoneReads.of('GrowthCampaign').findMany({
      select: { id: true, name: true, status: true, channels: true, market: true, startsAt: true, endsAt: true, approvedPayloadHash: true },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    const guard = marketingGuardSweep(campaigns);
    const pending = await this.zoneReads.of('GrowthCampaignApproval').count({ where: { decision: null } });
    await this.audit(u, 'enterprise.marketing_overview', null, { campaigns: campaigns.length, violations: guard.violationCount });
    return { campaignCount: campaigns.length, pendingApprovals: pending, guard, calendar: campaigns.slice(0, 50) };
  }

  // ── CLOSE-033 compliance ──
  async complianceOverview(u: AuthUser) {
    assertEnterpriseDomain('compliance');
    const rows = await this.prisma.controlCenterComplianceItem.findMany({
      where: { status: { in: ['OPEN', 'IN_REMEDIATION'] } },
      orderBy: { dueAt: 'asc' },
      take: 100,
    });
    return { open: rows.length, items: rows };
  }

  async complianceCreate(u: AuthUser, body: Record<string, unknown>) {
    assertEnterpriseDomain('compliance');
    assertControlCenterCapability('adminWrites');
    const title = String(body.title ?? '').trim();
    if (title.length < 5) throw badRequest('TITLE_REQUIRED', 'Title is required');
    const id = newId('kx_ccci');
    const row = await this.prisma.controlCenterComplianceItem.create({
      data: {
        id,
        kind: String(body.kind ?? 'OBLIGATION'),
        framework: String(body.framework ?? 'INTERNAL'),
        controlKey: String(body.controlKey ?? 'manual'),
        title,
        productScope: String(body.productScope ?? 'global'),
        market: String(body.market ?? 'EG'),
        ownerSub: body.ownerSub ? String(body.ownerSub) : null,
        dueAt: body.dueAt ? new Date(String(body.dueAt)) : null,
        createdBy: u.sub,
      },
    });
    await this.audit(u, 'enterprise.compliance_item_created', id, { kind: row.kind });
    return row;
  }

  async complianceSyncSignals(u: AuthUser) {
    assertEnterpriseDomain('compliance');
    assertControlCenterCapability('adminWrites');
    const expiredLicences = await this.zoneReads.of('RegistryFacility').findMany({
      where: { status: 'VERIFIED', licenceValidTo: { lt: new Date() } },
      select: { id: true, nameEn: true, licenceValidTo: true },
      take: 50,
    });
    let created = 0;
    for (const f of expiredLicences) {
      const signalKey = complianceSignalKey('facility_licence', f.id);
      try {
        await this.prisma.controlCenterComplianceItem.create({
          data: {
            id: newId('kx_ccci'),
            kind: 'EXCEPTION',
            framework: 'LICENSING',
            controlKey: 'facility_licence_expired',
            title: `Facility licence expired: ${f.nameEn}`,
            signalKey,
            sourceRef: f.id,
            severity: 'HIGH',
            createdBy: u.sub,
          },
        });
        created += 1;
      } catch {
        // duplicate signalKey — already recorded
      }
    }
    return { scanned: expiredLicences.length, created };
  }

  // ── CLOSE-034 platform health ──
  async platformHealth(u: AuthUser) {
    assertEnterpriseDomain('platformHealth');
    const [pending, failed, dead, openIncidents, openCompliance, supportRows] = await Promise.all([
      this.prisma.outboxEvent.count({ where: { status: 'PENDING' } }),
      this.prisma.outboxEvent.count({ where: { status: 'FAILED' } }),
      this.prisma.outboxEvent.count({ where: { status: { in: [...OUTBOX_DEAD_STATUSES] } } }), // Q-715 slice 2: dead includes QUARANTINED audit rows
      this.prisma.controlCenterIncident.count({ where: { status: { notIn: ['CLOSED', 'RESOLVED'] } } }),
      this.prisma.controlCenterComplianceItem.count({ where: { status: { in: ['OPEN', 'IN_REMEDIATION'] } } }),
      this.prisma.controlCenterSupportTicket.findMany({
        where: { status: { in: ['OPEN', 'IN_PROGRESS'] } },
        select: { createdAt: true, priority: true },
        take: 300,
      }),
    ]);
    const breached = supportSlaSummary(supportRows).breached;
    return platformHealthSummary({
      outbox: { pending, failed, dead },
      openIncidents,
      breachedSupport: breached,
      openCompliance,
    });
  }

  async listIncidents(u: AuthUser) {
    assertEnterpriseDomain('platformHealth');
    return this.prisma.controlCenterIncident.findMany({ orderBy: { declaredAt: 'desc' }, take: 50 });
  }

  async createIncident(u: AuthUser, body: Record<string, unknown>) {
    assertEnterpriseDomain('platformHealth');
    assertControlCenterCapability('adminWrites');
    const title = String(body.title ?? '').trim();
    if (title.length < 5) throw badRequest('TITLE_REQUIRED', 'Title is required');
    const id = newId('kx_ccin');
    const row = await this.prisma.controlCenterIncident.create({
      data: {
        id,
        title,
        severity: String(body.severity ?? 'SEV3'),
        productScope: String(body.productScope ?? 'global'),
        customerImpact: body.customerImpact ? String(body.customerImpact) : null,
        declaredBy: u.sub,
      },
    });
    await this.audit(u, 'enterprise.incident_declared', id, { severity: row.severity });
    return row;
  }

  async incidentNote(u: AuthUser, id: string, body: Record<string, unknown>) {
    assertEnterpriseDomain('platformHealth');
    assertControlCenterCapability('adminWrites');
    const note = String(body.note ?? '').trim();
    if (!note) throw badRequest('NOTE_REQUIRED', 'Note is required');
    if (refusePhiShapedNote(note)) throw badRequest('NOTE_PHI_SHAPED', 'Incident notes must not contain contact or identifier-shaped data');
    const row = await this.prisma.controlCenterIncident.findUnique({ where: { id } });
    if (!row) throw notFound('INCIDENT_NOT_FOUND', 'Incident not found');
    const timeline = Array.isArray(row.timeline) ? [...(row.timeline as object[])] : [];
    timeline.push({ at: new Date().toISOString(), actor: u.sub, kind: 'NOTE', note });
    return this.prisma.controlCenterIncident.update({
      where: { id },
      data: { timeline: timeline as object, revision: { increment: 1 } },
    });
  }

  // ── CLOSE-035 access governance ──
  async listCustomRoles(u: AuthUser) {
    assertEnterpriseDomain('accessGovernance');
    return this.prisma.controlCenterCustomRole.findMany({ orderBy: { updatedAt: 'desc' }, take: 100 });
  }

  async createCustomRole(u: AuthUser, body: Record<string, unknown>) {
    assertEnterpriseDomain('accessGovernance');
    assertControlCenterCapability('elevation');
    const key = String(body.key ?? '').trim();
    const nameEn = String(body.nameEn ?? '').trim();
    const nameAr = String(body.nameAr ?? '').trim();
    const baseRole = String(body.baseRole ?? '').trim();
    if (!key || !nameEn || !nameAr || !baseRole) throw badRequest('FIELDS_REQUIRED', 'key, nameEn, nameAr and baseRole are required');
    const id = newId('kx_cccr');
    try {
      return await this.prisma.controlCenterCustomRole.create({
        data: {
          id,
          key,
          nameEn,
          nameAr,
          baseRole,
          productScope: String(body.productScope ?? 'global'),
          permissions: Array.isArray(body.permissions) ? body.permissions.map(String) : [],
          createdBy: u.sub,
        },
      });
    } catch {
      throw conflict('KEY_EXISTS', 'Custom role key already exists');
    }
  }

  async submitCustomRole(u: AuthUser, id: string) {
    assertEnterpriseDomain('accessGovernance');
    assertControlCenterCapability('elevation');
    const r = await this.prisma.controlCenterCustomRole.updateMany({ where: { id, status: 'DRAFT' }, data: { status: 'PENDING_APPROVAL' } });
    if (!r.count) throw conflict('ROLE_NOT_DRAFT', 'Role is not in DRAFT');
    return this.prisma.controlCenterCustomRole.findUnique({ where: { id } });
  }

  async createDelegation(u: AuthUser, body: Record<string, unknown>) {
    assertEnterpriseDomain('accessGovernance');
    assertControlCenterCapability('elevation');
    const until = new Date(String(body.effectiveUntil ?? ''));
    const window = delegationWindow(until);
    if (!window.ok) throw badRequest(window.code, window.message);
    const role = String(body.role ?? '').trim();
    if (!role) throw badRequest('ROLE_REQUIRED', 'role is required');
  if (role === 'platform_owner' || role === 'super_admin') throw forbidden('ROLE_NOT_DELEGATABLE', 'Cannot delegate break-glass roles');
    const id = newId('kx_ccrd');
    return this.prisma.controlCenterRoleDelegation.create({
      data: {
        id,
        delegatorSub: u.sub,
        delegateSub: String(body.delegateSub ?? '').trim(),
        role,
        customRoleKey: body.customRoleKey ? String(body.customRoleKey) : null,
        productScope: String(body.productScope ?? 'global'),
        reason: String(body.reason ?? '').trim() || 'delegation',
        effectiveUntil: until,
        status: 'PENDING_APPROVAL',
      },
    });
  }

  // ── CLOSE-036 config ──
  async configGovernance(u: AuthUser) {
    assertEnterpriseDomain('configGovernance');
    const pendingFlags = await this.flags.listRequests('PENDING');
    return { snapshot: configSnapshot(), pendingFlagRequests: pendingFlags.length, flagRequests: pendingFlags.slice(0, 25) };
  }

  marketplaceAdminOverview(u: AuthUser) {
    assertEnterpriseDomain('trustSafety');
    return this.unifiedOps(u);
  }

  async businessAdminOverview(u: AuthUser) {
    assertEnterpriseDomain('trustSafety');
    await this.audit(u, 'enterprise.business_admin_overview', null, {});
    return this.zoneReads.of('PartnerConnection').groupBy({
      by: ['status'],
      _count: { _all: true },
    });
  }
}
