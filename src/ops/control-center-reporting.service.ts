/**
 * Unified Reporting Center + Secure Export service (ENT-03 / ENT-04).
 * Flag OFF by default. Reuses executive / CS / audit / leads SoRs — no warehouse.
 */
import { Injectable, Optional } from '@nestjs/common';
import { AuthUser } from '../common/auth';
import { ApiError, badRequest, forbidden, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { assertControlCenterCapability } from './control-center-enablement-guard';
import {
  catalogueForPrincipal,
  emptyAggregateFrame,
  filterReportRowsToMarkets,
  nextRunAt,
  parseReportFilters,
  parseSavedView,
  parseSchedule,
  reportMarketsToQuery,
  reportingDenial,
  reportingOwnsExportDomain,
  reportGovernorMayRevoke,
  revalidateReportAuth,
  scheduleIdsOwnedBy,
  shouldDiscloseScheduled,
  type ReportAuthPrincipal,
  type ReportDomain,
  type ReportFilters,
} from './control-center-reporting';
import {
  assertNoClinicalColumns,
  authorizeExportDownload,
  buildSecureExportRow,
  planApproveExport,
  planExportRequest,
  planRevokeExport,
  renderAggregateCsv,
  sealGeneratedExport,
  type ExportSensitivity,
  type ExportStatus,
  type SecureExportRequest,
} from './control-center-secure-export';
import {
  revokeExportArtifact,
  revokeExportArtifactsForActor,
  verifyExportDownloadToken,
} from './control-center-export-ttl';
import { ExecutiveDashboardService } from './executive-dashboard.service';
import { parseExecutiveQuery } from './executive-dashboard';
import { ControlCenterCustomerSuccessService } from './control-center-customer-success.service';
import {
  classifyReportLoad,
  reportDomainAdapterKind,
  type ReportDomainLoadResult,
} from './control-center-reporting-adapters';

const MAX_SAVED = 50;
const MAX_SCHEDULES = 20;
const MAX_EXPORTS_LIST = 50;

@Injectable()
export class ControlCenterReportingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly zoneReads: ZoneReads,
    @Optional() private readonly executive?: ExecutiveDashboardService,
    @Optional() private readonly customerSuccess?: ControlCenterCustomerSuccessService
  ) {}

  private assertEnabled() {
    const d = reportingDenial();
    if (d) throw forbidden(d.code, d.message, { key: d.key, scope: d.scope });
  }

  private principal(u: AuthUser): ReportAuthPrincipal {
    return { sub: u.sub, roles: u.roles, assignments: u.assignments ?? null };
  }

  private audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: {
        actor: u.sub,
        action,
        resource: 'control-center-reporting',
        resourceId: resourceId ?? undefined,
        metadata: metadata as object,
      },
    });
  }

  private throwAuth(auth: ReturnType<typeof revalidateReportAuth>): never {
    if (auth.ok) throw new Error('unreachable');
    const status =
      auth.code === 'DOMAIN_UNKNOWN' ? 400 : auth.code === 'FEATURE_DISABLED' ? 403 : 403;
    throw new ApiError(status, auth.code, auth.message, {
      ...(auth.code === 'FEATURE_DISABLED' ? { key: auth.key, scope: auth.scope } : {}),
    });
  }

  /** Catalogue of report domains the caller may see. */
  async catalogue(u: AuthUser) {
    this.assertEnabled();
    const principal = this.principal(u);
    const domains = catalogueForPrincipal(principal);
    await this.audit(u, 'internal.reporting_catalogue', null, { count: domains.length });
    return {
      enabled: true,
      warehouse: false,
      domains: domains.map((d) => {
        const exportAuth = revalidateReportAuth(principal, d.domain, {
          needExport: false,
          requireEffectiveAssignment: true,
        });
        return {
          domain: d.domain,
          workspace: d.workspace,
          sourcePath: d.sourcePath,
          sensitivity: d.sensitivity,
          columns: d.columns,
          exportRequiresApproval: d.exportRequiresApproval,
          clinicalForbidden: true,
          descriptionEn: d.descriptionEn,
          descriptionAr: d.descriptionAr,
          canExport: exportAuth.ok && exportAuth.canExport,
        };
      }),
    };
  }

  /** Run an authorized aggregate / drill-down frame (revalidates auth). */
  async run(u: AuthUser, query: Record<string, unknown>) {
    this.assertEnabled();
    const filters = parseReportFilters(query);
    if ('code' in filters) throw badRequest(filters.code, filters.message);

    const auth = revalidateReportAuth(this.principal(u), filters.domain, {
      market: filters.market,
      requireEffectiveAssignment: true,
    });
    if (!auth.ok) this.throwAuth(auth);

    const frame = emptyAggregateFrame(auth.domain, filters, auth.markets);
    const loaded = await this.loadDomainRows(u, filters.domain, filters, auth.markets);
    const rows = loaded.rows;
    const clinical = assertNoClinicalColumns(auth.domain.columns);
    if (clinical) throw forbidden(clinical.code, clinical.message);

    await this.audit(u, 'internal.reporting_run', filters.domain, {
      domain: filters.domain,
      markets: auth.markets,
      groupBy: filters.groupBy,
      rowCount: rows.length,
      sourcePath: auth.domain.sourcePath,
      sourceOutcome: loaded.outcome,
    });

    return {
      ...frame,
      rows,
      sourceOutcome: loaded.outcome,
      sourceDetail: loaded.detail ?? null,
      generatedAt: new Date().toISOString(),
      authRevalidated: true,
    };
  }

  private async loadDomainRows(
    u: AuthUser,
    domain: ReportDomain,
    filters: { market?: string | null; period?: string | null; product?: string | null },
    markets: string[],
  ): Promise<ReportDomainLoadResult> {
    const kind = reportDomainAdapterKind(domain);
    const adapterPresent = kind === 'executive' ? !!this.executive : kind === 'customer_success' ? !!this.customerSuccess : false;
  // Reuse existing SoRs — never invent zeros for missing sources.
    const queryMarkets = reportMarketsToQuery(markets, filters.market);
    if (!queryMarkets.length) {
      return classifyReportLoad({ domain, rows: [], adapterPresent, authDenied: true });
    }
    if (kind === 'executive' && this.executive) {
      try {
        const product =
          domain === 'marketplace' ? 'marketplace' : domain === 'business' ? 'business' : filters.product ?? 'all';
        const rows: Record<string, unknown>[] = [];
        for (const market of queryMarkets) {
          const parsed = parseExecutiveQuery(
            { period: filters.period ?? '30d', product, market },
            u.roles,
            process.env,
            u.assignments,
          );
          if (!parsed.ok) {
            return classifyReportLoad({ domain, rows: [], adapterPresent, error: new Error(parsed.code) });
          }
          const overview = await this.executive.overview(u, parsed.value);
          const metrics = ((overview as unknown as { metrics?: Array<Record<string, unknown>> }).metrics) ?? [];
          for (const m of metrics.slice(0, 200)) {
            rows.push({
              key: m.key,
              product: m.product,
              state: m.state,
              value: m.value,
              unit: m.unit ?? null,
              currency: m.currency ?? null,
              period: filters.period ?? '30d',
              market,
            });
          }
        }
        return classifyReportLoad({ domain, rows: filterReportRowsToMarkets(rows, queryMarkets), adapterPresent });
      } catch (e) {
        return classifyReportLoad({ domain, rows: [], adapterPresent, error: e });
      }
    }
    if (kind === 'customer_success' && this.customerSuccess) {
      try {
        const kindReport = domain === 'retention' ? 'renewals' : domain === 'adoption' ? 'onboarding' : 'portfolio';
        const report = await this.customerSuccess.report(u, kindReport);
        const list = (report as { rows?: Array<Record<string, unknown>>; orgs?: Array<Record<string, unknown>> })?.rows
          ?? (report as { orgs?: Array<Record<string, unknown>> })?.orgs
          ?? [];
        const rows = list.slice(0, 500).map((r) => ({
          orgRef: r.orgRef ?? r.id ?? null,
          market: r.market ?? null,
          health: r.health ?? r.overallHealth ?? null,
          ownerSub: r.ownerSub ?? null,
          product: r.product ?? null,
        }));
        return classifyReportLoad({ domain, rows: filterReportRowsToMarkets(rows, queryMarkets), adapterPresent });
      } catch (e) {
        return classifyReportLoad({ domain, rows: [], adapterPresent, error: e });
      }
    }
    return classifyReportLoad({ domain, rows: [], adapterPresent });
  }

  // ── saved views ──────────────────────────────────────────────────────────

  async listSaved(u: AuthUser) {
    this.assertEnabled();
    const rows = await this.prisma.controlCenterSavedReport.findMany({
      where: { ownerSub: u.sub },
      orderBy: { updatedAt: 'desc' },
      take: MAX_SAVED,
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      domain: r.domain,
      filters: r.filters,
      columns: r.columns,
      revision: r.revision,
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  async saveView(u: AuthUser, body: Record<string, unknown>) {
    this.assertEnabled();
    assertControlCenterCapability('adminWrites');
    const domainId = typeof body.domain === 'string' ? body.domain : '';
    const auth = revalidateReportAuth(this.principal(u), domainId, { needExport: false, requireEffectiveAssignment: true });
    if (!auth.ok) this.throwAuth(auth);
    const parsed = parseSavedView(body, auth.domain);
    if ('code' in parsed) throw badRequest(parsed.code, parsed.message);
    const clinical = assertNoClinicalColumns(parsed.columns);
    if (clinical) throw forbidden(clinical.code, clinical.message);

    const count = await this.prisma.controlCenterSavedReport.count({ where: { ownerSub: u.sub } });
    if (count >= MAX_SAVED) throw badRequest('SAVED_LIMIT', `At most ${MAX_SAVED} saved views per operator`);

    const id = newId('kx_srv');
    const row = await this.prisma.controlCenterSavedReport.create({
      data: {
        id,
        ownerSub: u.sub,
        name: parsed.name,
        domain: parsed.domain,
        filters: parsed.filters as object,
        columns: [...parsed.columns],
      },
    });
    if (parsed.sharedWithSubs?.length) {
      await this.prisma.controlCenterReportShare.createMany({
        data: parsed.sharedWithSubs.map((sub) => ({
          id: newId('kx_rsh'),
          savedReportId: id,
          sharedWithSub: sub,
          sharedBySub: u.sub,
        })),
      });
    }
    await this.audit(u, 'internal.reporting_saved', id, { domain: parsed.domain, shared: parsed.sharedWithSubs?.length ?? 0 });
    return { id: row.id, name: row.name, domain: row.domain, revision: row.revision };
  }

  // ── schedules ────────────────────────────────────────────────────────────

  async listSchedules(u: AuthUser) {
    this.assertEnabled();
    const rows = await this.prisma.controlCenterScheduledReport.findMany({
      where: { ownerSub: u.sub },
      orderBy: { nextRunAt: 'asc' },
      take: MAX_SCHEDULES,
    });
    return rows.map((r) => ({
      id: r.id,
      domain: r.domain,
      cron: r.cron,
      status: r.status,
      generationStatus: r.generationStatus,
      nextRunAt: r.nextRunAt.toISOString(),
      lastRunAt: r.lastRunAt?.toISOString() ?? null,
      lastExportId: r.lastExportId,
      lastFailureCode: r.lastFailureCode,
      filters: r.filters,
      columns: r.columns,
    }));
  }

  async createSchedule(u: AuthUser, body: Record<string, unknown>) {
    this.assertEnabled();
    assertControlCenterCapability('adminWrites');
    const domainId = typeof body.domain === 'string' ? body.domain : '';
    const auth = revalidateReportAuth(this.principal(u), domainId, {
      needExport: true,
      requireEffectiveAssignment: true,
    });
    if (!auth.ok) this.throwAuth(auth);
    const parsed = parseSchedule(body, auth.domain);
    if ('code' in parsed) throw badRequest(parsed.code, parsed.message);
    const clinical = assertNoClinicalColumns(parsed.columns);
    if (clinical) throw forbidden(clinical.code, clinical.message);

    const count = await this.prisma.controlCenterScheduledReport.count({
      where: { ownerSub: u.sub, status: { not: 'REVOKED' } },
    });
    if (count >= MAX_SCHEDULES) throw badRequest('SCHEDULE_LIMIT', `At most ${MAX_SCHEDULES} active schedules`);

    const id = newId('kx_sch');
    const now = new Date();
    const row = await this.prisma.controlCenterScheduledReport.create({
      data: {
        id,
        ownerSub: u.sub,
        domain: parsed.domain,
        cron: parsed.cron,
        filters: parsed.filters as object,
        columns: [...parsed.columns],
        status: 'ACTIVE',
        generationStatus: 'IDLE',
        nextRunAt: nextRunAt(parsed.cron, now),
      },
    });
    if (parsed.shareWithSubs.length) {
      await this.prisma.controlCenterReportShare.createMany({
        data: parsed.shareWithSubs.map((sub) => ({
          id: newId('kx_rsh'),
          scheduleId: id,
          sharedWithSub: sub,
          sharedBySub: u.sub,
        })),
      });
    }
    await this.audit(u, 'internal.reporting_scheduled', id, {
      domain: parsed.domain,
      cron: parsed.cron,
      nextRunAt: row.nextRunAt.toISOString(),
    });
    return {
      id: row.id,
      domain: row.domain,
      cron: row.cron,
      nextRunAt: row.nextRunAt.toISOString(),
      generationStatus: row.generationStatus,
    };
  }

  /**
   * Async schedule tick: revalidate auth before run and before delivery.
   * Stops disclosure after assignment revoke / offboard.
   */
  async runDueSchedules(now = new Date()) {
    const due = await this.prisma.controlCenterScheduledReport.findMany({
      where: { status: 'ACTIVE', nextRunAt: { lte: now } },
      take: 20,
      orderBy: { nextRunAt: 'asc' },
    });
    const results: Array<{ id: string; outcome: string; exportId?: string; code?: string }> = [];
    for (const sch of due) {
      const claimed = await this.prisma.controlCenterScheduledReport.updateMany({
        where: {
          id: sch.id,
          status: 'ACTIVE',
          generationStatus: { in: ['IDLE', 'READY', 'FAILED', 'QUEUED'] },
          nextRunAt: { lte: now },
        },
        data: { generationStatus: 'RUNNING', updatedAt: now },
      });
      if (claimed.count === 0) continue;
      // Reconstruct a minimal principal from owner — without live seats we cannot disclose.
      const directory = await this.prisma.internalStaffMember.findFirst({
        where: { passportSub: sch.ownerSub },
        select: { passportSub: true, roles: true, status: true },
      }).catch(() => null);
      const contact = await this.zoneReads.of('OpsStaffContact').findUnique({
        where: { sub: sch.ownerSub },
        select: { roles: true, roleAssignments: true },
      }).catch(() => null);
      const offboarded = !directory || directory.status === 'OFFBOARDED';
      const roles = (directory?.roles as string[] | undefined) ?? (contact?.roles as string[] | undefined) ?? [];
      const assignments = (contact?.roleAssignments as ReportAuthPrincipal['assignments']) ?? null;
      const gate = shouldDiscloseScheduled(
        { sub: sch.ownerSub, roles, assignments },
        sch.domain,
        { market: (sch.filters as { market?: string })?.market ?? null, now, offboarded },
      );
      if (!gate.disclose) {
        await this.prisma.controlCenterScheduledReport.update({
          where: { id: sch.id },
          data: {
            status: gate.reason.code === 'ASSIGNMENT_REVOKED' || gate.reason.code === 'OFFBOARDED' ? 'REVOKED' : 'ACTIVE',
            generationStatus: 'REVOKED',
            lastFailureCode: gate.reason.code,
            lastRunAt: now,
            nextRunAt: nextRunAt(sch.cron as 'daily' | 'weekly' | 'monthly', now),
            revokedAt: gate.reason.code === 'ASSIGNMENT_REVOKED' || gate.reason.code === 'OFFBOARDED' ? now : undefined,
            revokeReason: gate.reason.message.slice(0, 300),
            updatedAt: now,
          },
        });
        results.push({ id: sch.id, outcome: 'STOPPED', code: gate.reason.code });
        continue;
      }

      try {
        const fakeUser = { sub: sch.ownerSub, roles, assignments } as AuthUser;
        const exportOut = await this.generateExportFor(
          fakeUser,
          {
            domain: sch.domain,
            ...(sch.filters as object),
            columns: sch.columns,
          },
          { scheduleId: sch.id, skipApproval: true },
        );
        await this.prisma.controlCenterScheduledReport.update({
          where: { id: sch.id },
          data: {
            generationStatus: 'READY',
            lastRunAt: now,
            lastExportId: exportOut.id,
            lastFailureCode: null,
            nextRunAt: nextRunAt(sch.cron as 'daily' | 'weekly' | 'monthly', now),
            updatedAt: now,
          },
        });
        results.push({ id: sch.id, outcome: 'READY', exportId: exportOut.id });
      } catch (e) {
        const code = e instanceof ApiError ? e.code : 'GENERATION_FAILED';
        await this.prisma.controlCenterScheduledReport.update({
          where: { id: sch.id },
          data: {
            generationStatus: 'FAILED',
            lastFailureCode: code,
            lastRunAt: now,
            nextRunAt: nextRunAt(sch.cron as 'daily' | 'weekly' | 'monthly', now),
            updatedAt: now,
          },
        });
        results.push({ id: sch.id, outcome: 'FAILED', code });
      }
    }
    return { processed: results.length, results };
  }

  /** Revoke all schedules + artifacts for a principal (offboard / seat revoke). */
  async revokeDisclosureForPrincipal(actorSub: string, targetSub: string, reason: string) {
    const schedules = await this.prisma.controlCenterScheduledReport.findMany({
      where: { ownerSub: targetSub, status: { not: 'REVOKED' } },
      select: { id: true, ownerSub: true, status: true },
    });
    const ids = scheduleIdsOwnedBy(targetSub, schedules);
    const now = new Date();
    if (ids.length) {
      await this.prisma.controlCenterScheduledReport.updateMany({
        where: { id: { in: ids } },
        data: {
          status: 'REVOKED',
          generationStatus: 'REVOKED',
          revokedAt: now,
          revokedBy: actorSub,
          revokeReason: reason.slice(0, 300),
          updatedAt: now,
        },
      });
    }
    await this.prisma.controlCenterReportShare.updateMany({
      where: {
        OR: [{ sharedWithSub: targetSub }, { sharedBySub: targetSub }],
        revokedAt: null,
      },
      data: { revokedAt: now },
    });
    const ready = await this.prisma.controlCenterExportRequest.findMany({
      where: { actorSub: targetSub, status: { in: ['READY', 'QUEUED', 'GENERATING', 'PENDING_APPROVAL'] } },
      select: { id: true, artifactId: true },
    });
    for (const ex of ready) {
      if (ex.artifactId) await revokeExportArtifact(ex.artifactId);
    }
    if (ready.length) {
      await this.prisma.controlCenterExportRequest.updateMany({
        where: { id: { in: ready.map((r) => r.id) } },
        data: {
          status: 'REVOKED',
          revokedAt: now,
          revokedBy: actorSub,
          revokeReason: reason.slice(0, 300),
          updatedAt: now,
        },
      });
    }
    const artifactsDropped = await revokeExportArtifactsForActor(targetSub);
    await this.prisma.auditLog.create({
      data: {
        actor: actorSub,
        action: 'internal.reporting_disclosure_revoked',
        resource: 'control-center-reporting',
        resourceId: targetSub,
        metadata: {
          schedules: ids.length,
          exports: ready.length,
          artifactsDropped,
          reason: reason.slice(0, 300),
        },
      },
    });
    return { schedules: ids.length, exports: ready.length, artifactsDropped };
  }

  // ── secure exports ───────────────────────────────────────────────────────

  async listExports(u: AuthUser) {
    this.assertEnabled();
    const rows = await this.prisma.controlCenterExportRequest.findMany({
      where: { actorSub: u.sub },
      orderBy: { createdAt: 'desc' },
      take: MAX_EXPORTS_LIST,
    });
    return rows.map((r) => this.exportPublic(r));
  }

  async requestExport(u: AuthUser, body: Record<string, unknown>) {
    this.assertEnabled();
    assertControlCenterCapability('adminWrites');
    this.assertReportingExportDomain(typeof body.domain === 'string' ? body.domain : '');
    return this.generateExportFor(u, body, {});
  }

  /** Provider Registry artifacts are downloaded only through the Provider 360 export route. */
  private assertReportingExportDomain(domain: string) {
    if (!reportingOwnsExportDomain(domain)) {
      throw forbidden(
        'PROVIDER_EXPORT_ROUTE_REQUIRED',
        'Provider Registry exports are requested and downloaded through the Provider Registry export route',
      );
    }
  }

  private async generateExportFor(
    u: AuthUser,
    body: Record<string, unknown>,
    opts: { scheduleId?: string; skipApproval?: boolean },
  ) {
    this.assertReportingExportDomain(typeof body.domain === 'string' ? body.domain : '');
    const planned = planExportRequest(this.principal(u), body, {});
    if (!('ok' in planned)) {
      throw new ApiError(planned.status ?? 400, planned.code, planned.message);
    }
    const clinical = assertNoClinicalColumns(planned.input.columns);
    if (clinical) throw forbidden(clinical.code, clinical.message);

    let row = buildSecureExportRow(planned, u.sub);
    if (opts.skipApproval && row.status === 'PENDING_APPROVAL') {
      row = { ...row, status: 'QUEUED', approvedAt: new Date(), approverSub: 'system:schedule' };
    }

    await this.prisma.controlCenterExportRequest.create({
      data: {
        id: row.id,
        domain: row.domain,
        status: row.status,
        sensitivity: row.sensitivity,
        actorSub: row.actorSub,
        filters: row.filters as object,
        columns: [...row.columns],
        markets: [...row.markets],
        resourceScope: row.resourceScope as object,
        scheduleId: opts.scheduleId,
      },
    });
    await this.audit(u, 'internal.export_requested', row.id, {
      domain: row.domain,
      status: row.status,
      sensitivity: row.sensitivity,
      markets: row.markets,
      columns: row.columns.length,
    });

    if (row.status === 'PENDING_APPROVAL') {
      return this.exportPublic(await this.prisma.controlCenterExportRequest.findUniqueOrThrow({ where: { id: row.id } }));
    }

    return this.finishGeneration(u, row.id);
  }

  async approveExport(u: AuthUser, id: string) {
    this.assertEnabled();
    assertControlCenterCapability('adminWrites');
    const existing = await this.prisma.controlCenterExportRequest.findUnique({ where: { id } });
    if (!existing) throw notFound('EXPORT_NOT_FOUND', 'Export request not found');
    this.assertReportingExportDomain(existing.domain);
    const auth = revalidateReportAuth(this.principal(u), existing.domain, {
      needExport: true,
      requireEffectiveAssignment: true,
    });
    if (!auth.ok) this.throwAuth(auth);
    const planned = planApproveExport(this.asSecureExport(existing), u.sub);
    if ('code' in planned) throw new ApiError(planned.status ?? 400, planned.code, planned.message);
    await this.prisma.controlCenterExportRequest.update({
      where: { id },
      data: {
        status: 'QUEUED',
        approverSub: u.sub,
        approvedAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await this.audit(u, 'internal.export_approved', id, { domain: existing.domain });
    // Generate as the requester (revalidate their seats), not the approver.
    const directory = await this.prisma.internalStaffMember.findFirst({
      where: { passportSub: existing.actorSub },
      select: { roles: true },
    }).catch(() => null);
    const contact = await this.zoneReads.of('OpsStaffContact').findUnique({
      where: { sub: existing.actorSub },
      select: { roles: true, roleAssignments: true },
    }).catch(() => null);
    const requesterRoles = (directory?.roles as string[] | undefined) ?? (contact?.roles as string[] | undefined) ?? [];
    return this.finishGeneration(
      {
        sub: existing.actorSub,
        roles: requesterRoles.length ? requesterRoles : u.roles,
        assignments: (contact?.roleAssignments as AuthUser['assignments']) ?? null,
      } as AuthUser,
      id,
    );
  }

  private async finishGeneration(u: AuthUser, id: string) {
    const existing = await this.prisma.controlCenterExportRequest.findUnique({ where: { id } });
    if (!existing) throw notFound('EXPORT_NOT_FOUND', 'Export request not found');
    this.assertReportingExportDomain(existing.domain);

    // Revalidate auth at generation time (ENT-03/04).
    const auth = revalidateReportAuth(
      { sub: existing.actorSub, roles: u.roles, assignments: u.assignments },
      existing.domain,
      { market: (existing.filters as { market?: string })?.market, needExport: true, requireEffectiveAssignment: true },
    );
    if (!auth.ok) {
      await this.prisma.controlCenterExportRequest.update({
        where: { id },
        data: { status: 'FAILED', failureCode: auth.code, updatedAt: new Date() },
      });
      throw new ApiError(403, auth.code, auth.message);
    }

    await this.prisma.controlCenterExportRequest.update({
      where: { id },
      data: { status: 'GENERATING', updatedAt: new Date() },
    });

    const filters = existing.filters as {
      market?: string | null;
      period?: string | null;
      product?: string | null;
      domain: ReportDomain;
    };
    const loaded = await this.loadDomainRows(
      { sub: existing.actorSub, roles: u.roles, assignments: u.assignments } as AuthUser,
      existing.domain as ReportDomain,
      filters,
      existing.markets,
    );
    if (loaded.outcome === 'UNAVAILABLE' || loaded.outcome === 'FAILED' || loaded.outcome === 'UNAUTHORIZED') {
      await this.prisma.controlCenterExportRequest.update({
        where: { id },
        data: { status: 'FAILED', failureCode: loaded.outcome, updatedAt: new Date() },
      });
      throw new ApiError(503, loaded.outcome, 'Report source is not available for export generation', {
        detail: loaded.detail,
      });
    }
    const dataRows = loaded.rows;
    const columns = existing.columns.length ? [...existing.columns] : [...auth.domain.columns];
    const { csv, rows } = renderAggregateCsv(columns, dataRows);
    const sealed = await sealGeneratedExport(
      {
        ...this.asSecureExport(existing),
        status: 'GENERATING',
        filters,
        columns,
        artifactId: null,
        downloadToken: null,
        byteLength: 0,
        rows: 0,
        truncated: false,
        expiresAt: null,
        revokedAt: null,
        revokedBy: null,
        revokeReason: null,
        failureCode: null,
        retentionUntil: null,
      },
      csv,
      { rows, truncated: false },
    );

    const updated = await this.prisma.controlCenterExportRequest.update({
      where: { id },
      data: {
        status: 'READY',
        artifactId: sealed.artifact.id,
        byteLength: sealed.artifact.byteLength,
        rows: sealed.artifact.rows,
        truncated: sealed.artifact.truncated,
        expiresAt: sealed.artifact.expiresAt,
        retentionUntil: sealed.patch.retentionUntil ?? undefined,
        failureCode: null,
        updatedAt: new Date(),
      },
    });

    await this.audit(u, 'internal.export_generated', id, {
      ...sealed.auditGenerated,
      domain: existing.domain,
      // never include CSV / PHI
    });

    return {
      ...this.exportPublic(updated),
      downloadToken: sealed.token,
      headers: {
        'X-Export-Expires-At': sealed.artifact.expiresAt.toISOString(),
        'X-Export-Ttl-Hours': String(4),
        'X-Export-Id': sealed.artifact.id,
        'X-Export-Size-Class': sealed.artifact.sizeClass,
        'X-Export-Download-Token': sealed.token,
      },
    };
  }

  async revokeExport(u: AuthUser, id: string, body: { reason?: string }) {
    this.assertEnabled();
    assertControlCenterCapability('adminWrites');
    const existing = await this.prisma.controlCenterExportRequest.findUnique({ where: { id } });
    if (!existing) throw notFound('EXPORT_NOT_FOUND', 'Export request not found');
    this.assertReportingExportDomain(existing.domain);
    const exportMarket = typeof (existing.filters as { market?: unknown } | null)?.market === 'string'
      ? String((existing.filters as { market?: string }).market)
      : null;
    if (existing.actorSub !== u.sub && !reportGovernorMayRevoke(this.principal(u), existing.domain, exportMarket)) {
      throw forbidden('FORBIDDEN_ROLE', 'Only the requester or an ops governor may revoke this export');
    }
    const planned = planRevokeExport(
      this.asSecureExport(existing),
      u.sub,
      String(body?.reason ?? ''),
    );
    if ('code' in planned) throw new ApiError(planned.status ?? 400, planned.code, planned.message);
    if (planned.artifactId) await revokeExportArtifact(planned.artifactId);
    const updated = await this.prisma.controlCenterExportRequest.update({
      where: { id },
      data: {
        status: 'REVOKED',
        revokedAt: new Date(),
        revokedBy: u.sub,
        revokeReason: planned.patch.revokeReason,
        retentionUntil: planned.patch.retentionUntil ?? undefined,
        updatedAt: new Date(),
      },
    });
    await this.audit(u, 'internal.export_revoked', id, {
      domain: existing.domain,
      artifactId: existing.artifactId,
      reason: planned.patch.revokeReason,
    });
    return this.exportPublic(updated);
  }

  async downloadExport(u: AuthUser, id: string, token: unknown) {
    this.assertEnabled();
    const existing = await this.prisma.controlCenterExportRequest.findUnique({ where: { id } });
    if (!existing) throw notFound('EXPORT_NOT_FOUND', 'Export request not found');
    this.assertReportingExportDomain(existing.domain);

    const result = await authorizeExportDownload(
      this.principal(u),
      this.asSecureExport(existing),
      token,
      { verifyToken: verifyExportDownloadToken },
    );

    await this.audit(u, 'internal.export_download', id, {
      ...(result.audit ?? { exportId: existing.artifactId, outcome: result.ok ? 'DOWNLOADED' : result.outcome }),
      domain: existing.domain,
    });

    if (!result.ok) throw new ApiError(result.status, result.code, result.message);
    return {
      csv: result.artifact.body,
      filename: result.artifact.filename,
      exportId: result.artifact.id,
      expiresAt: result.artifact.expiresAt.toISOString(),
      sizeClass: result.artifact.sizeClass,
      rows: result.artifact.rows,
    };
  }

  private asSecureExport(existing: {
    id: string;
    domain: string;
    status: string;
    sensitivity: string;
    actorSub: string;
    approverSub: string | null;
    approvedAt: Date | null;
    filters: unknown;
    columns: string[];
    markets: string[];
    resourceScope: unknown;
    artifactId: string | null;
    byteLength: number;
    rows: number;
    truncated: boolean;
    createdAt: Date;
    updatedAt: Date;
    expiresAt: Date | null;
    revokedAt: Date | null;
    revokedBy: string | null;
    revokeReason: string | null;
    failureCode: string | null;
    retentionUntil: Date | null;
  }): SecureExportRequest {
    const filtersRaw = (existing.filters ?? {}) as Partial<ReportFilters>;
    const scopeRaw = (existing.resourceScope ?? {}) as {
      product?: string | null;
      organizations?: string[];
      tenants?: string[];
    };
    return {
      id: existing.id,
      domain: existing.domain as ReportDomain,
      status: existing.status as ExportStatus,
      sensitivity: existing.sensitivity as ExportSensitivity,
      actorSub: existing.actorSub,
      approverSub: existing.approverSub,
      approvedAt: existing.approvedAt,
      filters: {
        domain: (filtersRaw.domain ?? existing.domain) as ReportDomain,
        market: filtersRaw.market ?? null,
        product: filtersRaw.product ?? null,
        vertical: filtersRaw.vertical ?? null,
        groupBy: filtersRaw.groupBy,
        period: filtersRaw.period ?? null,
        q: filtersRaw.q ?? null,
      },
      columns: [...existing.columns],
      markets: [...existing.markets],
      resourceScope: {
        product: scopeRaw.product ?? null,
        organizations: [...(scopeRaw.organizations ?? [])],
        tenants: [...(scopeRaw.tenants ?? [])],
      },
      artifactId: existing.artifactId,
      downloadToken: null,
      byteLength: existing.byteLength,
      rows: existing.rows,
      truncated: existing.truncated,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
      expiresAt: existing.expiresAt,
      revokedAt: existing.revokedAt,
      revokedBy: existing.revokedBy,
      revokeReason: existing.revokeReason,
      failureCode: existing.failureCode,
      retentionUntil: existing.retentionUntil,
    };
  }

  private exportPublic(r: {
    id: string;
    domain: string;
    status: string;
    sensitivity: string;
    actorSub: string;
    approverSub: string | null;
    markets: string[];
    columns: string[];
    artifactId: string | null;
    byteLength: number;
    rows: number;
    truncated: boolean;
    expiresAt: Date | null;
    revokedAt: Date | null;
    failureCode: string | null;
    createdAt: Date;
    updatedAt: Date;
    retentionUntil: Date | null;
  }) {
    return {
      id: r.id,
      domain: r.domain,
      status: r.status,
      sensitivity: r.sensitivity,
      actorSub: r.actorSub,
      approverSub: r.approverSub,
      markets: r.markets,
      columns: r.columns,
      artifactId: r.artifactId,
      byteLength: r.byteLength,
      rows: r.rows,
      truncated: r.truncated,
      expiresAt: r.expiresAt?.toISOString() ?? null,
      revokedAt: r.revokedAt?.toISOString() ?? null,
      failureCode: r.failureCode,
      retentionUntil: r.retentionUntil?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      warehouse: false,
    };
  }
}
