import { Injectable } from '@nestjs/common';
import { AuthUser } from '../common/auth';
import { ApiError, badRequest, forbidden, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { supportTicketFreeTextBlocked, supportTicketFreeTextWarnings } from './control-center-tickets';
import { csOrgRowInScope, csScopeFor, type CsScope } from './control-center-customer-success-scope';
import { assertControlCenterCapability } from './control-center-enablement-guard';
import {
  CS_ACCOUNT_WRITE_ROLES,
  CS_EXPORT_ROLES,
  CS_READ_ROLES,
  CS_REPORT_ROLES,
  CS_TASK_WRITE_ROLES,
  CS_THRESHOLDS,
  CUSTOMER_HEALTH_DEFINITION_VERSION,
  ORG_REF_RE,
  csCapabilities,
  toCsv,
  type CsCapabilities,
  type CsOrgRow,
} from './control-center-customer-success';
import {
  RR_REPORT_KINDS,
  assembleOrgLifecycleSnapshot,
  assembleRenewalRetentionOverview,
  buildRrReport,
  followUpCategoryFor,
  parseLifecycleNote,
  planLifecycleNotePatch,
  renewalRetentionDenial,
  type LifecycleNoteRow,
  type RrReportKind,
} from './renewal-retention-contracts';
import { pickOrgSubscriptionProjection, ProductPartnerReadClient, partnerKindForVertical } from './product-billing-projection.client';
import type { BillingVertical } from './billing-read-contracts';

const EXCLUDED_APP = ['REJECTED', 'WITHDRAWN', 'EXPIRED'];
const CONNECTION_RANK: Record<string, number> = { LIVE: 0, APPROVED: 1, AWAITING_APPROVAL: 2, IN_REVIEW: 3, CHANGES_REQUESTED: 4, SUBMITTED: 5, PAUSED: 6 };
const MAX_ORGS = 2000;
const OPEN_NOTE = ['OPEN', 'APPROVED'];

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/**
 * OPS-03 Renewal & Retention — Business Control Center.
 * Assignment-preserving markets (SEC-03). Flag CONTROL_CENTER_RENEWAL_RETENTION_ENABLED default OFF.
 * Distinguishes CS_RECORDED notes/dates from FIN-01 billing UNAVAILABLE slots; never invents renewal dates.
 */
@Injectable()
export class ControlCenterRenewalRetentionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly partners: ProductPartnerReadClient,
    private readonly zoneReads: ZoneReads
  ) {}

  private assertEnabled() {
    const d = renewalRetentionDenial();
    if (d) throw forbidden(d.code, d.message, { key: d.key, scope: d.scope });
  }

  private caps(u: AuthUser, need: keyof CsCapabilities): CsCapabilities {
    const c = csCapabilities(u.roles);
    if (!c[need]) throw forbidden('FORBIDDEN_ROLE', 'Insufficient role for Renewal & Retention', { capability: need });
    return c;
  }

  /** CLOSE-003 / CLOSE-004: complete assignment tuples only (same kernel as Customer Success). */
  private scopeOf(u: AuthUser): CsScope {
    return csScopeFor(u);
  }

  /** CLOSE-022 — authoritative renewal dates from signed product billing read when configured. */
  private async billingProjectionForOrg(orgRef: string, market: string, _now: Date) {
    const conn = await this.zoneReads.of('PartnerConnection').findFirst({
      where: { orgRef },
      select: { kind: true },
    });
    const kind = partnerKindForVertical(conn?.kind);
    if (!kind) return null;
    const read = await this.partners.billing(kind, market);
    if (!read.ok) return null;
    const verticalHint =
      conn?.kind?.toUpperCase() === 'NURSE' || conn?.kind?.toUpperCase() === 'NURSING'
        ? ('NURSING' as BillingVertical)
        : (conn?.kind?.toUpperCase() as BillingVertical | undefined);
    return pickOrgSubscriptionProjection({ subscriptions: read.data.rows }, orgRef, verticalHint);
  }

  private audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: { actor: u.sub, action, resource: 'renewal-retention', resourceId: resourceId ?? undefined, metadata: metadata as object },
    });
  }

  private async scopedOrgRefs(scope: CsScope, only?: string): Promise<Array<{
    orgRef: string;
    market: string;
    name: string | null;
    nameAr: string | null;
    renewalDueAt: string | null;
    trialEndsAt: string | null;
    ownerSub: string | null;
  }>> {
    if (!scope.tuples.length) return [];
    const byOrg = only ? { orgRef: only } : {};
    const [apps, conns, accounts] = await Promise.all([
      this.zoneReads.of('ProviderApplication').findMany({
        where: byOrg,
        select: { orgRef: true, countryCode: true, status: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: only ? 1 : MAX_ORGS * 4,
      }),
      this.zoneReads.of('PartnerConnection').findMany({
        where: byOrg,
        select: { orgRef: true, name: true, nameAr: true, market: true, status: true },
      }),
      this.zoneReads.of('CustomerSuccessAccount').findMany({ where: byOrg }),
    ]);
    const appOf = new Map<string, (typeof apps)[number]>();
    for (const a of apps) if (!appOf.has(a.orgRef)) appOf.set(a.orgRef, a);
    const connOf = new Map<string, (typeof conns)[number]>();
    for (const c of conns) {
      if (c.status === 'REJECTED') continue;
      const cur = connOf.get(c.orgRef);
      if (!cur || (CONNECTION_RANK[c.status] ?? 9) < (CONNECTION_RANK[cur.status] ?? 9)) connOf.set(c.orgRef, c);
    }
    const accountOf = new Map(accounts.map((a) => [a.orgRef, a]));
    const universe = new Set<string>([
      ...[...appOf.values()].filter((a) => !EXCLUDED_APP.includes(a.status)).map((a) => a.orgRef),
      ...connOf.keys(),
      ...accountOf.keys(),
    ]);
    const marketOf = (o: string) => (connOf.get(o)?.market ?? appOf.get(o)?.countryCode ?? accountOf.get(o)?.market ?? 'EG').toUpperCase();
    const candidates = [...universe].filter((o) => scope.markets.includes(marketOf(o)));
    const mappings = candidates.length
      ? await this.prisma.identityMapping.findMany({
          where: { entityType: 'ORGANIZATION', status: 'ACTIVE', localId: { in: candidates } },
          select: { localId: true, canonicalId: true },
        })
      : [];
    const canonicalOf = new Map<string, string>();
    for (const m of mappings) if (!canonicalOf.has(m.localId)) canonicalOf.set(m.localId, m.canonicalId);
    let orgRefs = candidates
      .filter((o) => csOrgRowInScope(scope, { orgRef: o, market: marketOf(o), canonicalOrgId: canonicalOf.get(o) ?? null }))
      .sort()
      .slice(0, MAX_ORGS);
    const canonicalIds = [...new Set(orgRefs.map((o) => canonicalOf.get(o)).filter((x): x is string => !!x))];
    const orgs = canonicalIds.length
      ? await this.zoneReads.of('MasterOrganization').findMany({ where: { id: { in: canonicalIds } }, select: { id: true, legalName: true, legalNameAr: true } })
      : [];
    const orgName = new Map(orgs.map((o) => [o.id, o]));
    return orgRefs.map((orgRef) => {
      const acc = accountOf.get(orgRef);
      const c = connOf.get(orgRef);
      const canonical = canonicalOf.get(orgRef);
      const master = canonical ? orgName.get(canonical) : null;
      return {
        orgRef,
        market: marketOf(orgRef),
        name: master?.legalName ?? c?.name ?? null,
        nameAr: master?.legalNameAr ?? c?.nameAr ?? null,
        renewalDueAt: iso(acc?.renewalDueAt),
        trialEndsAt: iso(acc?.trialEndsAt),
        ownerSub: acc?.ownerSub ?? null,
      };
    });
  }

  private toRows(orgs: Awaited<ReturnType<ControlCenterRenewalRetentionService['scopedOrgRefs']>>): Array<CsOrgRow & { market: string }> {
    return orgs.map((o) => ({
      orgRef: o.orgRef,
      name: o.name,
      nameAr: o.nameAr,
      product: null,
      market: o.market,
      ownerSub: o.ownerSub,
      health: 'UNKNOWN',
      healthScore: null,
      healthAggregateStatus: 'UNKNOWN',
      healthOverridden: false,
      healthOverride: null,
      healthDefinitionVersion: CUSTOMER_HEALTH_DEFINITION_VERSION,
      healthDimensions: [],
      indicators: {} as CsOrgRow['indicators'],
      onboardingPct: null,
      milestonesReached: 0,
      milestonesTotal: 0,
      bookingsInWindow: 0,
      renewalDueAt: o.renewalDueAt,
      daysToRenewal: null,
      trialEndsAt: o.trialEndsAt,
      daysToTrialEnd: null,
      openTasks: 0,
      openEscalations: 0,
      overdue: 0,
    }));
  }

  private noteRow(n: {
    id: string;
    orgRef: string;
    kind: string;
    status: string;
    reasonCode: string | null;
    title: string;
    detail: string | null;
    offerExpiresAt: Date | null;
    followUpTaskId: string | null;
    createdAt: Date;
    updatedAt: Date;
    revision: number;
  }): LifecycleNoteRow {
    return {
      id: n.id,
      orgRef: n.orgRef,
      kind: n.kind as LifecycleNoteRow['kind'],
      status: n.status as LifecycleNoteRow['status'],
      reasonCode: n.reasonCode,
      title: n.title,
      detail: n.detail,
      offerExpiresAt: iso(n.offerExpiresAt),
      followUpTaskId: n.followUpTaskId,
      createdAt: n.createdAt.toISOString(),
      updatedAt: n.updatedAt.toISOString(),
      revision: n.revision,
    };
  }

  async overview(u: AuthUser, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'read');
    const scope = this.scopeOf(u);
    const orgs = await this.scopedOrgRefs(scope);
    const orgRefs = orgs.map((o) => o.orgRef);
    const notes = orgRefs.length
      ? await this.prisma.customerSuccessLifecycleNote.findMany({
          where: { orgRef: { in: orgRefs }, status: { in: OPEN_NOTE } },
          select: { kind: true, status: true },
        })
      : [];
    const retentionOffersOpen = notes.filter((n) => n.kind === 'RETENTION_OFFER').length;
    const churnReasonsOpen = notes.filter((n) => n.kind === 'CHURN_REASON' || n.kind === 'CANCEL_REASON').length;
    const body = assembleRenewalRetentionOverview({
      rows: this.toRows(orgs),
      noteCounts: { retentionOffersOpen, churnReasonsOpen },
      asOf: now,
      horizonDays: CS_THRESHOLDS.reportHorizonDays,
    });
    await this.audit(u, 'renewal_retention.overview', null, {
      markets: scope.markets,
      organisations: orgs.length,
      calendar: body.calendar.length,
    });
    return {
      ...body,
      capabilities: csCapabilities(u.roles),
      roles: {
        read: CS_READ_ROLES,
        writeNotes: CS_ACCOUNT_WRITE_ROLES,
        followUps: CS_TASK_WRITE_ROLES,
        reports: CS_REPORT_ROLES,
        exportCsv: CS_EXPORT_ROLES,
      },
    };
  }

  async org(u: AuthUser, orgRefRaw: string, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'read');
    const orgRef = orgRefRaw.trim();
    if (!ORG_REF_RE.test(orgRef)) throw badRequest('ORG_REF_INVALID', 'orgRef is invalid');
    const scope = this.scopeOf(u);
    const orgs = await this.scopedOrgRefs(scope, orgRef);
    if (!orgs.length) {
      await this.audit(u, 'renewal_retention.access_denied', orgRef, { reason: 'ORG_NOT_IN_SCOPE' });
      throw notFound('ORG_NOT_FOUND', 'No organisation with this reference in your scope');
    }
    const o = orgs[0]!;
    const notes = await this.prisma.customerSuccessLifecycleNote.findMany({
      where: { orgRef },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    const billingProjection = await this.billingProjectionForOrg(o.orgRef, o.market, now);
    const snap = assembleOrgLifecycleSnapshot({
      orgRef: o.orgRef,
      market: o.market,
      name: o.name,
      nameAr: o.nameAr,
      ownerSub: o.ownerSub,
      health: null,
      csDates: { renewalDueAt: o.renewalDueAt, trialEndsAt: o.trialEndsAt },
      notes: notes.map((n) => this.noteRow(n)),
      billingProjection,
      asOf: now,
    });
    await this.audit(u, 'renewal_retention.org_viewed', orgRef, { market: o.market, notes: notes.length });
    return { ...snap, capabilities: csCapabilities(u.roles) };
  }

  async listNotes(u: AuthUser, orgRefRaw: string) {
    this.assertEnabled();
    this.caps(u, 'read');
    const orgRef = orgRefRaw.trim();
    if (!ORG_REF_RE.test(orgRef)) throw badRequest('ORG_REF_INVALID', 'orgRef is invalid');
    const scope = this.scopeOf(u);
    const orgs = await this.scopedOrgRefs(scope, orgRef);
    if (!orgs.length) throw notFound('ORG_NOT_FOUND', 'No organisation with this reference in your scope');
    const notes = await this.prisma.customerSuccessLifecycleNote.findMany({
      where: { orgRef },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    return notes.map((n) => ({ ...this.noteRow(n), authority: 'CS_RECORDED' as const }));
  }

  async createNote(u: AuthUser, orgRefRaw: string, body: Record<string, unknown>, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'manageAccounts');
    assertControlCenterCapability('adminWrites');
    const orgRef = orgRefRaw.trim();
    if (!ORG_REF_RE.test(orgRef)) throw badRequest('ORG_REF_INVALID', 'orgRef is invalid');
    const parsed = parseLifecycleNote(body ?? {});
    if ('code' in parsed) throw badRequest(parsed.code, parsed.message);
    if (supportTicketFreeTextBlocked(parsed.title, parsed.detail)) {
      const freeTextWarnings = supportTicketFreeTextWarnings(parsed.title, parsed.detail);
      await this.audit(u, 'renewal_retention.free_text_blocked', orgRef, { freeTextWarnings });
      throw badRequest('FREE_TEXT_SENSITIVE', 'The note looks sensitive — do not paste phones, emails or clinical content', {
        freeTextWarnings,
      });
    }
    const scope = this.scopeOf(u);
    const orgs = await this.scopedOrgRefs(scope, orgRef);
    if (!orgs.length) throw notFound('ORG_NOT_FOUND', 'No organisation with this reference in your scope');
    const market = orgs[0]!.market;
    const row = await this.prisma.customerSuccessLifecycleNote.create({
      data: {
        id: newId('kx_csln'),
        orgRef,
        market,
        kind: parsed.kind,
        status: parsed.status,
        reasonCode: parsed.reasonCode,
        title: parsed.title,
        detail: parsed.detail,
        offerExpiresAt: parsed.offerExpiresAt,
        createdBy: u.sub,
        updatedBy: u.sub,
      },
    });
    await this.audit(u, 'renewal_retention.note_created', row.id, {
      orgRef,
      market,
      kind: row.kind,
      status: row.status,
      reasonCode: row.reasonCode,
      authority: 'CS_RECORDED',
    });
    return { ...this.noteRow(row), authority: 'CS_RECORDED' as const };
  }

  async patchNote(u: AuthUser, id: string, body: Record<string, unknown>, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'manageAccounts');
    assertControlCenterCapability('adminWrites');
    const row = await this.prisma.customerSuccessLifecycleNote.findUnique({ where: { id } });
    const scope = this.scopeOf(u);
    if (!row) {
      await this.audit(u, 'renewal_retention.access_denied', id, { reason: 'NOTE_NOT_IN_SCOPE' });
      throw notFound('NOTE_NOT_FOUND', 'No lifecycle note with this id in your scope');
    }
    const orgs = await this.scopedOrgRefs(scope, row.orgRef);
    if (!orgs.length) throw notFound('NOTE_NOT_FOUND', 'No lifecycle note with this id in your scope');
    const plan = planLifecycleNotePatch(row, body ?? {});
    if ('code' in plan) throw new ApiError(plan.status ?? 400, plan.code, plan.message, { revision: row.revision });
    if (plan.patch.title || plan.patch.detail !== undefined) {
      const title = plan.patch.title ?? row.title;
      const detail = plan.patch.detail !== undefined ? plan.patch.detail : row.detail;
      if (supportTicketFreeTextBlocked(title, detail)) {
        throw badRequest('FREE_TEXT_SENSITIVE', 'The note looks sensitive — do not paste phones, emails or clinical content');
      }
    }
    const closedAt =
      plan.patch.status && ['DONE', 'CANCELLED', 'DECLINED', 'EXPIRED'].includes(plan.patch.status) ? now : plan.patch.status === 'OPEN' ? null : undefined;
    const res = await this.prisma.customerSuccessLifecycleNote.updateMany({
      where: { id, revision: row.revision },
      data: { ...plan.patch, ...(closedAt !== undefined ? { closedAt } : {}), updatedBy: u.sub, revision: { increment: 1 } },
    });
    if (res.count !== 1) throw new ApiError(409, 'REVISION_CONFLICT', 'The note changed since you loaded it; reload and retry');
    const out = await this.prisma.customerSuccessLifecycleNote.findUniqueOrThrow({ where: { id } });
    await this.audit(u, 'renewal_retention.note_updated', id, { orgRef: out.orgRef, status: out.status, authority: 'CS_RECORDED' });
    return { ...this.noteRow(out), authority: 'CS_RECORDED' as const };
  }

  /**
   * Authorized follow-up workflow: creates a Customer Success task linked to the note.
   * Does not invent billing state — task is CS workflow only.
   */
  async createFollowUp(u: AuthUser, orgRefRaw: string, body: Record<string, unknown>, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'writeTasks');
    assertControlCenterCapability('adminWrites');
    const orgRef = orgRefRaw.trim();
    if (!ORG_REF_RE.test(orgRef)) throw badRequest('ORG_REF_INVALID', 'orgRef is invalid');
    const noteId = typeof body.noteId === 'string' ? body.noteId.trim() : '';
    if (!noteId) throw badRequest('NOTE_ID_REQUIRED', 'noteId is required');
    const scope = this.scopeOf(u);
    const orgs = await this.scopedOrgRefs(scope, orgRef);
    if (!orgs.length) throw notFound('ORG_NOT_FOUND', 'No organisation with this reference in your scope');
    const note = await this.prisma.customerSuccessLifecycleNote.findUnique({ where: { id: noteId } });
    if (!note || note.orgRef !== orgRef) {
      throw notFound('NOTE_NOT_FOUND', 'No lifecycle note with this id in your scope');
    }
    const title =
      typeof body.title === 'string' && body.title.trim().length >= 3
        ? body.title.trim().slice(0, 160)
        : `Follow-up: ${note.title}`.slice(0, 160);
    if (supportTicketFreeTextBlocked(title, null)) {
      throw badRequest('FREE_TEXT_SENSITIVE', 'The title looks sensitive — do not paste phones, emails or clinical content');
    }
    const category = followUpCategoryFor(note.kind as Parameters<typeof followUpCategoryFor>[0]);
    const task = await this.prisma.customerSuccessTask.create({
      data: {
        id: newId('kx_cst'),
        orgRef,
        market: note.market,
        kind: 'TASK',
        category,
        title,
        priority: 'NORMAL',
        escalationLevel: 0,
        createdBy: u.sub,
        updatedBy: u.sub,
        dueAt: body.dueAt ? new Date(String(body.dueAt)) : new Date(now.getTime() + 72 * 3_600_000),
      },
    });
    await this.prisma.customerSuccessLifecycleNote.update({
      where: { id: note.id },
      data: { followUpTaskId: task.id, updatedBy: u.sub, revision: { increment: 1 } },
    });
    await this.audit(u, 'renewal_retention.follow_up_created', task.id, {
      orgRef,
      noteId: note.id,
      category,
      authority: 'CS_RECORDED',
    });
    return { task, noteId: note.id, authority: 'CS_RECORDED' as const };
  }

  private async reportData(u: AuthUser, kind: string, now: Date) {
    if (!(RR_REPORT_KINDS as readonly string[]).includes(kind)) {
      throw badRequest('REPORT_UNKNOWN', `report must be one of ${RR_REPORT_KINDS.join(', ')}`);
    }
    const scope = this.scopeOf(u);
    const orgs = await this.scopedOrgRefs(scope);
    const overview = assembleRenewalRetentionOverview({ rows: this.toRows(orgs), asOf: now });
    const notes =
      kind === 'retention' || kind === 'churn'
        ? await this.prisma.customerSuccessLifecycleNote.findMany({
            where: { orgRef: { in: orgs.map((o) => o.orgRef) } },
            orderBy: { updatedAt: 'desc' },
            take: 2000,
          })
        : [];
    const nameOf = new Map(orgs.map((o) => [o.orgRef, o]));
    return buildRrReport(kind as RrReportKind, {
      overview,
      notes: notes.map((n) => ({
        ...this.noteRow(n),
        market: n.market,
        name: nameOf.get(n.orgRef)?.name ?? null,
      })),
    });
  }

  async report(u: AuthUser, kind: string, now = new Date()) {
    this.assertEnabled();
    this.caps(u, 'reports');
    const r = await this.reportData(u, kind, now);
    await this.audit(u, 'renewal_retention.report_generated', kind, { kind, format: 'json', rows: r.rows.length });
    return { generatedAt: now.toISOString(), ...r };
  }

  async reportCsv(u: AuthUser, kind: string, now = new Date()): Promise<string> {
    this.assertEnabled();
    this.caps(u, 'exportCsv');
    const r = await this.reportData(u, kind, now);
    await this.audit(u, 'renewal_retention.report_generated', kind, { kind, format: 'csv', rows: r.rows.length });
    return toCsv(r.columns, r.rows as Array<Record<string, unknown>>);
  }
}
