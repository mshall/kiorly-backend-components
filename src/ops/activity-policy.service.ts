/**
 * R10-19 — Versioned activity policies (authorized CC workflows).
 * R11-02 — assignment-preserving Business × market × vertical ABAC on list/write/classify.
 */
import { Injectable } from '@nestjs/common';
import { AuthUser } from '../common/auth';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { DEFAULT_MARKET } from '../market/market-core-public';
import { Prisma } from '@kiorly/prisma-client';
import { PrismaService } from '../prisma/prisma.service';
import {
  ACTIVITY_POLICY_READ_ROLES,
  ACTIVITY_POLICY_WRITE_ROLES,
  AUTHORIZED_MARKER,
  PROPOSED_DEFAULT_MARKER,
  activityPolicyDenial,
  classifyActivityBucket,
  proposedDefaultPolicyPayload,
  signalInputFromActivityPort,
  validateThresholds,
  type ActivityPolicyThresholds,
} from './activity-policy';
import {
  activityPolicyScopeFor,
  activityPolicyScopeWhere,
  assertActivityPolicyAccess,
  resolveActivityPolicyMarkets,
  type ActivityPolicyAction,
} from './control-center-activity-policy-scope';

@Injectable()
export class ActivityPolicyService {
  constructor(private readonly prisma: PrismaService) {}

  private assertEnabled() {
    const d = activityPolicyDenial();
    if (d) throw forbidden(d.code, d.message, { key: d.key, scope: d.scope });
  }

  private caps(u: AuthUser, roles: readonly string[], capability: string) {
    if (!u.roles.some((r) => roles.includes(r))) {
      throw forbidden('FORBIDDEN_ROLE', 'Insufficient role for activity policy', { capability });
    }
  }

  private assertScope(
    u: AuthUser,
    action: ActivityPolicyAction,
    opts: { market?: string | null; vertical?: string | null; resourceId?: string } = {},
  ) {
    const decision = assertActivityPolicyAccess({
      principal: u,
      action,
      market: opts.market,
      vertical: opts.vertical,
      resourceId: opts.resourceId,
    });
    if (!decision.ok) {
      throw forbidden(
        decision.reason === 'FORBIDDEN_ROLE' ? 'FORBIDDEN_ROLE' : 'FORBIDDEN_SCOPE',
        decision.detail,
        { reason: decision.reason, markets: decision.markets, capability: action },
      );
    }
    return decision;
  }

  private audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: {
        actor: u.sub,
        action,
        resource: 'activity-policy',
        resourceId: resourceId ?? undefined,
        metadata: metadata as object,
      },
    });
  }

  private view(row: {
    id: string;
    market: string;
    vertical: string;
    version: number;
    status: string;
    thresholds: unknown;
    meaningfulActivityKinds: unknown;
    productMilestones: unknown;
    marker: string;
    createdBy: string;
    approvedBy: string | null;
    activatedAt: Date | null;
    retiredAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: row.id,
      market: row.market,
      vertical: row.vertical,
      version: row.version,
      status: row.status,
      thresholds: row.thresholds,
      meaningfulActivityKinds: row.meaningfulActivityKinds,
      productMilestones: row.productMilestones,
      marker: row.marker,
      createdBy: row.createdBy,
      approvedBy: row.approvedBy,
      activatedAt: row.activatedAt?.toISOString() ?? null,
      retiredAt: row.retiredAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      defaultsAreProposedNotImmutable: true,
    };
  }

  async defaults(u: AuthUser, vertical = 'ALL') {
    this.assertEnabled();
    this.caps(u, ACTIVITY_POLICY_READ_ROLES, 'read');
    const scope = this.assertScope(u, 'read', { vertical });
    return {
      enabled: true,
      vertical: vertical.toUpperCase(),
      ...proposedDefaultPolicyPayload(vertical),
      allowedMarkets: scope.markets,
      activityUnknownWhenTelemetryUnavailable: true,
      coordinatesWith: 'R10-02 ActivitySignalPort (#281) — never invent timestamps',
    };
  }

  async list(u: AuthUser, q: Record<string, string> = {}) {
    this.assertEnabled();
    this.caps(u, ACTIVITY_POLICY_READ_ROLES, 'read');
    const scope = activityPolicyScopeFor(u, { action: 'read' });
    const markets = resolveActivityPolicyMarkets({
      principal: u,
      action: 'read',
      requestedMarket: q.market,
    });
    if (!markets.length || !scope.tuples.length) {
      await this.audit(u, 'activity_policy.list', null, { count: 0, emptyScope: true });
      return { enabled: true, items: [], markets: scope.markets };
    }
    const scopeWhere = activityPolicyScopeWhere(scope, {
      markets,
      vertical: q.vertical ? q.vertical.toUpperCase() : undefined,
    });
    const where: Record<string, unknown> = {
      AND: [
        scopeWhere,
        ...(q.status ? [{ status: q.status.toUpperCase() }] : []),
      ],
    };
    const rows = await this.prisma.growthActivityPolicyVersion.findMany({
      where,
      orderBy: [{ market: 'asc' }, { vertical: 'asc' }, { version: 'desc' }],
      take: 200,
    });
    await this.audit(u, 'activity_policy.list', null, { count: rows.length, markets });
    return { enabled: true, items: rows.map((r) => this.view(r)), markets };
  }

  async createDraft(u: AuthUser, body: Record<string, unknown>) {
    this.assertEnabled();
    this.caps(u, ACTIVITY_POLICY_WRITE_ROLES, 'write');
    const market = String(body.market ?? DEFAULT_MARKET).trim().toUpperCase() || DEFAULT_MARKET;
    const vertical = String(body.vertical ?? 'ALL').trim().toUpperCase() || 'ALL';
    this.assertScope(u, 'write', { market, vertical });
    const proposed = proposedDefaultPolicyPayload(vertical);
    const thr = validateThresholds((body.thresholds as Partial<ActivityPolicyThresholds>) ?? proposed.thresholds);
    if ('error' in thr) throw badRequest('THRESHOLDS_INVALID', thr.error);
    const kinds = Array.isArray(body.meaningfulActivityKinds)
      ? body.meaningfulActivityKinds.map((k) => String(k).toUpperCase()).slice(0, 40)
      : proposed.meaningfulActivityKinds;
    const milestones = Array.isArray(body.productMilestones)
      ? body.productMilestones.map((k) => String(k).toUpperCase()).slice(0, 40)
      : proposed.productMilestones;

    const latest = await this.prisma.growthActivityPolicyVersion.findFirst({
      where: { market, vertical },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const version = (latest?.version ?? 0) + 1;
    const id = newId('kx_gap');
    const row = await this.prisma.growthActivityPolicyVersion.create({
      data: {
        id,
        market,
        vertical,
        version,
        status: 'DRAFT',
        thresholds: thr as unknown as Prisma.InputJsonValue,
        meaningfulActivityKinds: kinds as unknown as Prisma.InputJsonValue,
        productMilestones: milestones as unknown as Prisma.InputJsonValue,
        marker: body.marker === AUTHORIZED_MARKER ? AUTHORIZED_MARKER : PROPOSED_DEFAULT_MARKER,
        createdBy: u.sub,
      },
    });
    await this.audit(u, 'activity_policy.draft_created', id, { market, vertical, version });
    return this.view(row);
  }

  /** Authorized activate: retires previous ACTIVE for same market+vertical. */
  async activate(u: AuthUser, id: string, now = new Date()) {
    this.assertEnabled();
    this.caps(u, ACTIVITY_POLICY_WRITE_ROLES, 'write');
    const row = await this.prisma.growthActivityPolicyVersion.findUnique({ where: { id } });
    if (!row) throw notFound('POLICY_NOT_FOUND', 'Activity policy version not found');
    this.assertScope(u, 'write', { market: row.market, vertical: row.vertical, resourceId: id });
    if (row.status === 'RETIRED') throw conflict('POLICY_RETIRED', 'Cannot activate a retired policy');
    await this.prisma.$transaction(async (tx) => {
      await tx.growthActivityPolicyVersion.updateMany({
        where: { market: row.market, vertical: row.vertical, status: 'ACTIVE', id: { not: id } },
        data: { status: 'RETIRED', retiredAt: now },
      });
      await tx.growthActivityPolicyVersion.update({
        where: { id },
        data: {
          status: 'ACTIVE',
          marker: AUTHORIZED_MARKER,
          approvedBy: u.sub,
          activatedAt: now,
          retiredAt: null,
        },
      });
    });
    const out = await this.prisma.growthActivityPolicyVersion.findUniqueOrThrow({ where: { id } });
    // R11-10: a policy change must reclassify Provider Registry activity before the next status filter.
    await this.prisma.controlCenterProviderRegistryIndexState.updateMany({
      where: { id: 'provider-registry' },
      data: { classificationFingerprint: '' },
    }).catch(() => undefined);
    await this.audit(u, 'activity_policy.activated', id, {
      market: out.market,
      vertical: out.vertical,
      version: out.version,
    });
    return this.view(out);
  }

  async activeFor(market: string, vertical: string) {
    const v = vertical.toUpperCase();
    const m = market.toUpperCase();
    const exact = await this.prisma.growthActivityPolicyVersion.findFirst({
      where: { market: m, vertical: v, status: 'ACTIVE' },
      orderBy: { version: 'desc' },
    });
    if (exact) return exact;
    return this.prisma.growthActivityPolicyVersion.findFirst({
      where: { market: m, vertical: 'ALL', status: 'ACTIVE' },
      orderBy: { version: 'desc' },
    });
  }

  /**
   * Effective policy for registry / 360 / follow-up consumers.
   * Does not require the activity-policy UI flag — consumers classify with the
   * authorized ACTIVE version, or the proposed default when none is active.
   */
  async effectivePolicy(market: string, vertical: string) {
    const v = (vertical || 'ALL').toUpperCase();
    const m = (market || 'EG').toUpperCase();
    const active = await this.activeFor(m, v);
    const defaults = proposedDefaultPolicyPayload(v);
    const thresholds = validateThresholds(
      (active?.thresholds as Partial<ActivityPolicyThresholds>) ?? defaults.thresholds,
    );
    const kinds = (active?.meaningfulActivityKinds as string[] | undefined) ?? defaults.meaningfulActivityKinds;
    return {
      market: m,
      vertical: v,
      thresholds: 'error' in thresholds ? { ...defaults.thresholds } : thresholds,
      meaningfulActivityKinds: kinds,
      version: active?.version ?? null,
      marker: active?.marker ?? PROPOSED_DEFAULT_MARKER,
      status: active?.status ?? 'FALLBACK_PROPOSED_DEFAULT',
      policyId: active?.id ?? null,
    };
  }

  /**
   * Classify an org using active policy + optional ActivitySignalPort-shaped availability.
   * Does not invent timestamps when the port is UNAVAILABLE.
   */
  async classify(
    u: AuthUser,
    body: {
      market?: string;
      vertical?: string;
      signal?: {
        status: 'AVAILABLE' | 'UNAVAILABLE';
        signal?: {
          lastMeaningfulUsageAt: string | null;
          lastSuccessfulAuthAt: string | null;
          eventKinds?: string[];
        };
        reason?: string;
      };
    },
    now = new Date(),
  ) {
    this.assertEnabled();
    this.caps(u, ACTIVITY_POLICY_READ_ROLES, 'read');
    const market = String(body.market ?? DEFAULT_MARKET).toUpperCase();
    const vertical = String(body.vertical ?? 'ALL').toUpperCase();
    this.assertScope(u, 'read', { market, vertical });
    const active = await this.activeFor(market, vertical);
    const defaults = proposedDefaultPolicyPayload(vertical);
    const thresholds = validateThresholds(
      (active?.thresholds as Partial<ActivityPolicyThresholds>) ?? defaults.thresholds,
    );
    if ('error' in thresholds) throw badRequest('THRESHOLDS_INVALID', thresholds.error);
    const kinds = (active?.meaningfulActivityKinds as string[] | undefined) ?? defaults.meaningfulActivityKinds;
    const signal = signalInputFromActivityPort(
      body.signal ?? { status: 'UNAVAILABLE', reason: 'NO_SIGNAL_SUPPLIED' },
    );
    const result = classifyActivityBucket(signal, thresholds, now, kinds);
    await this.audit(u, 'activity_policy.classified', active?.id ?? null, {
      bucket: result.bucket,
      source: result.source,
      policyVersion: active?.version ?? null,
    });
    return {
      ...result,
      thresholds,
      meaningfulActivityKinds: kinds,
      policy: active ? this.view(active) : { marker: PROPOSED_DEFAULT_MARKER, status: 'FALLBACK_PROPOSED_DEFAULT' },
      activityUnknownPreserved: result.bucket === 'ACTIVITY_UNKNOWN',
    };
  }
}
