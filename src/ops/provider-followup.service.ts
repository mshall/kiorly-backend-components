/**
 * R10-20 / R11-05 — Automated provider follow-ups (internal tasks + approved notifications only).
 * R11-02 — assignment-preserving Business × market ABAC on evaluate/approve/list/rule mutations.
 *
 * R11-05 trust boundary: execution loads authoritative SoR facts server-side and ignores
 * client `facts`. Simulation may accept synthetic facts and never creates durable runs/tasks.
 * R11-09: delayed/automatic fire reuses loadAuthoritativeFollowupFacts at execution time.
 */
import { Inject, Injectable } from '@nestjs/common';
import { AuthUser } from '../common/auth';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { DEFAULT_MARKET } from '../market/market-core-public';
import { Prisma } from '@kiorly/prisma-client';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { ACTIVITY_SIGNAL_PORT, type ActivitySignalPort } from './activity-signal.port';
import { ControlCenterCustomerSuccessService } from './control-center-customer-success.service';
import { csOrgRowInScope, csScopeFor } from './control-center-customer-success-scope';
import {
  assertFollowupAccess,
  followupRuleInScope,
  followupScopeFor,
  resolveFollowupMarkets,
  type FollowupAction,
} from './control-center-provider-followup-scope';
import {
  RESOURCE_PRODUCT,
  assertRowMarketInScope,
  resolveResourceMarkets,
} from './control-center-resource-scope';
import {
  buildSimulationProvenance,
  coerceClientFacts,
  parseFollowupEvalMode,
  revalidateTriggerAgainstFacts,
  stripClientFactsForExecution,
  type FollowupEvalMode,
  type FollowupFactsProvenance,
} from './provider-followup-facts';
import { loadAuthoritativeFollowupFacts } from './provider-followup-facts.loader';
import {
  DEFAULT_FOLLOWUP_RULE_SEEDS,
  FOLLOWUP_APPROVE_ROLES,
  FOLLOWUP_READ_ROLES,
  FOLLOWUP_WRITE_ROLES,
  buildIdempotencyKey,
  inCooldown,
  planFollowupRule,
  providerFollowupAutomationDenial,
  ruleAppliesToTargetMarket,
  triggerMatches,
  type FollowupEvalFacts,
  type FollowupTriggerKind,
} from './provider-followup';
import {
  FOLLOWUP_MAX_ATTEMPTS,
  FOLLOWUP_RUN_BATCH,
  FOLLOWUP_RUN_LEASE_MS,
  followupRetryDelayMs,
  followupRetryableFailure,
} from './provider-followup-scheduler';
import { ProductPartnerReadClient } from './product-billing-projection.client';
import { ActivityPolicyService } from './activity-policy.service';

type ResolvedTarget = {
  targetRef: string;
  targetKind: 'ORG' | 'PROSPECT';
  market: string;
};

@Injectable()
export class ProviderFollowupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cs: ControlCenterCustomerSuccessService,
    @Inject(ACTIVITY_SIGNAL_PORT) private readonly activitySignals: ActivitySignalPort,
    private readonly partners: ProductPartnerReadClient,
    private readonly activityPolicies: ActivityPolicyService,
    private readonly zoneReads: ZoneReads
  ) {}

  /**
   * Fill activity-policy defaults when a rule omits them. Explicit rule conditions win.
   * PAYING_INACTIVE uses policy.inactiveDays so a policy change stays consistent with 360.
   */
  private async followupConditions(
    target: ResolvedTarget,
    conditions: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const policy = await this.activityPolicies.effectivePolicy(target.market, 'ALL');
    return {
      ...conditions,
      inactiveDays: conditions.inactiveDays ?? policy.thresholds.inactiveDays,
    };
  }

  private assertEnabled() {
    const d = providerFollowupAutomationDenial();
    if (d) throw forbidden(d.code, d.message, { key: d.key, scope: d.scope });
  }

  private caps(u: AuthUser, roles: readonly string[], capability: string) {
    if (!u.roles.some((r) => roles.includes(r))) {
      throw forbidden('FORBIDDEN_ROLE', 'Insufficient role for provider follow-up automation', { capability });
    }
  }

  private assertScope(
    u: AuthUser,
    action: FollowupAction,
    opts: { market?: string | null; resourceId?: string } = {},
  ) {
    const decision = assertFollowupAccess({
      principal: u,
      action,
      market: opts.market,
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

  private audit(u: AuthUser | { sub: string }, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: {
        actor: u.sub,
        action,
        resource: 'provider-followup',
        resourceId: resourceId ?? undefined,
        metadata: metadata as object,
      },
    });
  }

  private ruleView(row: {
    id: string;
    key: string;
    triggerKind: string;
    title: string;
    enabled: boolean;
    paused: boolean;
    scope: unknown;
    conditions: unknown;
    cooldownHours: number;
    dedupeKeyTemplate: string;
    requiresApproval: boolean;
    actionKind: string;
    allowFinancialMutation: boolean;
    allowExternalMessaging: boolean;
    createdBy: string;
    updatedBy: string;
    revision: number;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: row.id,
      key: row.key,
      triggerKind: row.triggerKind,
      title: row.title,
      enabled: row.enabled,
      paused: row.paused,
      scope: row.scope,
      conditions: row.conditions,
      cooldownHours: row.cooldownHours,
      dedupeKeyTemplate: row.dedupeKeyTemplate,
      requiresApproval: row.requiresApproval,
      actionKind: row.actionKind,
      allowFinancialMutation: false,
      allowExternalMessaging: false,
      createdBy: row.createdBy,
      updatedBy: row.updatedBy,
      revision: row.revision,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      guards: {
        noLiveExternalMessaging: true,
        noAutoDiscountOrSuspend: true,
        noFinancialMutationWithoutAuthorization: true,
        authoritativeFactsRequiredForExecution: true,
      },
    };
  }

  private runView(row: {
    id: string;
    ruleId: string;
    triggerKind: string;
    targetRef: string;
    targetKind: string;
    idempotencyKey: string;
    status: string;
    skipReason: string | null;
    taskId: string | null;
    notificationDraftId: string | null;
    approvedBy: string | null;
    approvedAt: Date | null;
    executedAt: Date | null;
    metadata: unknown;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: row.id,
      ruleId: row.ruleId,
      triggerKind: row.triggerKind,
      targetRef: row.targetRef,
      targetKind: row.targetKind,
      idempotencyKey: row.idempotencyKey,
      status: row.status,
      skipReason: row.skipReason,
      taskId: row.taskId,
      notificationDraftId: row.notificationDraftId,
      approvedBy: row.approvedBy,
      approvedAt: row.approvedAt?.toISOString() ?? null,
      executedAt: row.executedAt?.toISOString() ?? null,
      metadata: row.metadata,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async listRules(u: AuthUser) {
    this.assertEnabled();
    this.caps(u, FOLLOWUP_READ_ROLES, 'read');
    const scope = followupScopeFor(u, { action: 'read' });
    if (!scope.tuples.length || !scope.markets.length) {
      return { enabled: true, items: [], markets: [] };
    }
    const rows = await this.prisma.growthProviderFollowUpRule.findMany({ orderBy: { key: 'asc' }, take: 200 });
    const items = rows
      .filter((r) => followupRuleInScope(scope, (r.scope ?? {}) as Record<string, unknown>))
      .map((r) => this.ruleView(r));
    return { enabled: true, items, markets: scope.markets };
  }

  async seedDefaults(u: AuthUser) {
    this.assertEnabled();
    this.caps(u, FOLLOWUP_WRITE_ROLES, 'write');
    this.assertScope(u, 'write');
    const created: string[] = [];
    for (const seed of DEFAULT_FOLLOWUP_RULE_SEEDS) {
      const planned = planFollowupRule(seed);
      if (!planned.ok) continue;
      const existing = await this.prisma.growthProviderFollowUpRule.findUnique({ where: { key: planned.rule.key } });
      if (existing) continue;
      const id = newId('kx_gpf');
      await this.prisma.growthProviderFollowUpRule.create({
        data: this.ruleCreateData(id, planned.rule, u.sub),
      });
      created.push(planned.rule.key);
    }
    await this.audit(u, 'provider_followup.rules_seeded', null, { created });
    return { created, note: 'Rules seeded disabled; enable individually after review' };
  }

  async upsertRule(u: AuthUser, body: Record<string, unknown>) {
    this.assertEnabled();
    this.caps(u, FOLLOWUP_WRITE_ROLES, 'write');
    const scopeObj = typeof body.scope === 'object' && body.scope ? (body.scope as Record<string, unknown>) : {};
    const scopeMarkets = scopeObj.markets ?? scopeObj.market ?? scopeObj.countries;
    const firstMarket = Array.isArray(scopeMarkets)
      ? String(scopeMarkets[0] ?? '').toUpperCase()
      : scopeMarkets != null
        ? String(scopeMarkets).toUpperCase()
        : undefined;
    this.assertScope(u, 'write', { market: firstMarket || undefined });
    const planned = planFollowupRule({
      key: String(body.key ?? ''),
      triggerKind: String(body.triggerKind ?? '') as FollowupTriggerKind,
      title: String(body.title ?? ''),
      enabled: body.enabled === true,
      paused: body.paused === true,
      scope: scopeObj,
      conditions: typeof body.conditions === 'object' && body.conditions ? (body.conditions as Record<string, unknown>) : {},
      cooldownHours: typeof body.cooldownHours === 'number' ? body.cooldownHours : undefined,
      dedupeKeyTemplate: typeof body.dedupeKeyTemplate === 'string' ? body.dedupeKeyTemplate : undefined,
      requiresApproval: body.requiresApproval !== false,
      actionKind: (typeof body.actionKind === 'string' ? body.actionKind : 'INTERNAL_TASK') as 'INTERNAL_TASK' | 'APPROVED_NOTIFICATION',
      allowFinancialMutation: body.allowFinancialMutation === true,
      allowExternalMessaging: body.allowExternalMessaging === true,
    });
    if (!planned.ok) throw badRequest(planned.code, planned.message);

    const existing = await this.prisma.growthProviderFollowUpRule.findUnique({ where: { key: planned.rule.key } });
    if (existing) {
      const row = await this.prisma.growthProviderFollowUpRule.update({
        where: { id: existing.id },
        data: {
          ...this.ruleWriteFields(planned.rule),
          updatedBy: u.sub,
          revision: { increment: 1 },
        },
      });
      await this.audit(u, 'provider_followup.rule_updated', row.id, { key: row.key, enabled: row.enabled });
      return this.ruleView(row);
    }
    const id = newId('kx_gpf');
    const row = await this.prisma.growthProviderFollowUpRule.create({
      data: this.ruleCreateData(id, planned.rule, u.sub),
    });
    await this.audit(u, 'provider_followup.rule_created', id, { key: row.key });
    return this.ruleView(row);
  }

  private ruleWriteFields(rule: {
    key: string;
    triggerKind: string;
    title: string;
    enabled: boolean;
    paused: boolean;
    scope: Record<string, unknown>;
    conditions: Record<string, unknown>;
    cooldownHours: number;
    dedupeKeyTemplate: string;
    requiresApproval: boolean;
    actionKind: string;
    allowFinancialMutation: boolean;
    allowExternalMessaging: boolean;
  }) {
    return {
      key: rule.key,
      triggerKind: rule.triggerKind,
      title: rule.title,
      enabled: rule.enabled,
      paused: rule.paused,
      scope: rule.scope as unknown as Prisma.InputJsonValue,
      conditions: rule.conditions as unknown as Prisma.InputJsonValue,
      cooldownHours: rule.cooldownHours,
      dedupeKeyTemplate: rule.dedupeKeyTemplate,
      requiresApproval: rule.requiresApproval,
      actionKind: rule.actionKind,
      allowFinancialMutation: false,
      allowExternalMessaging: false,
    };
  }

  private ruleCreateData(
    id: string,
    rule: Parameters<ProviderFollowupService['ruleWriteFields']>[0],
    actor: string,
  ) {
    return {
      id,
      ...this.ruleWriteFields(rule),
      createdBy: actor,
      updatedBy: actor,
    };
  }

  async setEnabled(u: AuthUser, id: string, enabled: boolean) {
    this.assertEnabled();
    this.caps(u, FOLLOWUP_WRITE_ROLES, 'write');
    const existing = await this.prisma.growthProviderFollowUpRule.findUnique({ where: { id } });
    if (!existing) throw notFound('RULE_NOT_FOUND', 'Follow-up rule not found');
    const scope = followupScopeFor(u, { action: 'write' });
    if (!followupRuleInScope(scope, (existing.scope ?? {}) as Record<string, unknown>)) {
      throw forbidden('FORBIDDEN_SCOPE', 'Follow-up rule is outside assignment scope', { id });
    }
    this.assertScope(u, 'write', { resourceId: id });
    const row = await this.prisma.growthProviderFollowUpRule.update({
      where: { id },
      data: { enabled, updatedBy: u.sub, revision: { increment: 1 } },
    });
    await this.audit(u, enabled ? 'provider_followup.rule_enabled' : 'provider_followup.rule_disabled', id, {
      key: row.key,
    });
    return this.ruleView(row);
  }

  async setPaused(u: AuthUser, id: string, paused: boolean) {
    this.assertEnabled();
    this.caps(u, FOLLOWUP_WRITE_ROLES, 'write');
    const existing = await this.prisma.growthProviderFollowUpRule.findUnique({ where: { id } });
    if (!existing) throw notFound('RULE_NOT_FOUND', 'Follow-up rule not found');
    const scope = followupScopeFor(u, { action: 'write' });
    if (!followupRuleInScope(scope, (existing.scope ?? {}) as Record<string, unknown>)) {
      throw forbidden('FORBIDDEN_SCOPE', 'Follow-up rule is outside assignment scope', { id });
    }
    this.assertScope(u, 'write', { resourceId: id });
    const row = await this.prisma.growthProviderFollowUpRule.update({
      where: { id },
      data: { paused, updatedBy: u.sub, revision: { increment: 1 } },
    });
    await this.audit(u, paused ? 'provider_followup.rule_paused' : 'provider_followup.rule_resumed', id, {
      key: row.key,
    });
    return this.ruleView(row);
  }

  async listRuns(u: AuthUser, q: Record<string, string> = {}) {
    this.assertEnabled();
    this.caps(u, FOLLOWUP_READ_ROLES, 'read');
    const scope = followupScopeFor(u, { action: 'read' });
    const markets = resolveFollowupMarkets({
      principal: u,
      action: 'read',
      requestedMarket: q.market,
    });
    if (!markets.length || !scope.tuples.length) {
      return { enabled: true, items: [], markets: scope.markets };
    }
    const where: Record<string, unknown> = {};
    if (q.status) where.status = q.status.toUpperCase();
    if (q.triggerKind) where.triggerKind = q.triggerKind.toUpperCase();
    if (q.targetRef) where.targetRef = q.targetRef;
    const rows = await this.prisma.growthProviderFollowUpRun.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(Number(q.take ?? 100) || 100, 1), 200),
    });
    const allow = new Set(markets);
    const items = rows
      .filter((r) => {
        const m = String((r.metadata as { market?: string } | null)?.market ?? '').toUpperCase();
        // Runs without market metadata stay visible only to seats that already passed the coarse gate
        // and have at least one market — never expand past the seat allow-list when market is present.
        if (!m) return true;
        return allow.has(m);
      })
      .map((r) => this.runView(r));
    return { enabled: true, items, markets };
  }

  /**
   * R11-05: authorize target without broadening via omitted filters.
   * ORG → CS packageScopedFacts (assignment-preserving).
   * PROSPECT → Growth CRM row + market allow-list (assignment-preserving).
   */
  private async authorizeTarget(
    u: AuthUser,
    input: { targetRef: string; targetKind: 'ORG' | 'PROSPECT'; requestedMarket?: string },
    now: Date,
  ): Promise<ResolvedTarget> {
    const targetRef = input.targetRef;
    if (input.targetKind === 'ORG') {
      const { facts: [f] } = await this.cs.packageScopedFacts(u, now, targetRef);
      if (!f) {
        await this.audit(u, 'provider_followup.access_denied', targetRef, { reason: 'ORG_NOT_IN_SCOPE', mode: 'authz' });
        throw notFound('TARGET_NOT_FOUND', 'No organisation with this reference in your scope');
      }
      const scope = csScopeFor(u);
      if (!csOrgRowInScope(scope, { orgRef: f.orgRef, market: f.market, canonicalOrgId: f.canonicalOrgId })) {
        await this.audit(u, 'provider_followup.access_denied', targetRef, { reason: 'ORG_NOT_IN_SCOPE', mode: 'authz' });
        throw notFound('TARGET_NOT_FOUND', 'No organisation with this reference in your scope');
      }
      if (input.requestedMarket) {
        const narrowed = resolveResourceMarkets({
          roles: u.roles,
          assignments: u.assignments,
          product: RESOURCE_PRODUCT.providers,
          requestedMarket: input.requestedMarket,
        });
        if (!narrowed.includes(f.market.toUpperCase())) {
          await this.audit(u, 'provider_followup.access_denied', targetRef, {
            reason: 'MARKET_FILTER_MISMATCH',
            requestedMarket: input.requestedMarket,
            targetMarket: f.market,
          });
          throw notFound('TARGET_NOT_FOUND', 'No organisation with this reference in your scope');
        }
      }
      return { targetRef: f.orgRef, targetKind: 'ORG', market: f.market.toUpperCase() };
    }

    const prospect = await this.zoneReads.of('GrowthProviderProspect').findUnique({ where: { id: targetRef } });
    if (!prospect) {
      await this.audit(u, 'provider_followup.access_denied', targetRef, { reason: 'PROSPECT_NOT_FOUND' });
      throw notFound('TARGET_NOT_FOUND', 'No prospect with this reference in your scope');
    }
    const markets = resolveResourceMarkets({
      roles: u.roles,
      assignments: u.assignments,
      product: RESOURCE_PRODUCT.providers,
      requestedMarket: input.requestedMarket,
    });
    if (!assertRowMarketInScope(markets, prospect.market)) {
      await this.audit(u, 'provider_followup.access_denied', targetRef, {
        reason: 'PROSPECT_NOT_IN_SCOPE',
        targetMarket: prospect.market,
      });
      throw notFound('TARGET_NOT_FOUND', 'No prospect with this reference in your scope');
    }
    return { targetRef: prospect.id, targetKind: 'PROSPECT', market: prospect.market.toUpperCase() };
  }

  /** R11-05 / R11-09: server-side SoR facts. Never accepts client facts. */
  async loadAuthoritativeFollowupFacts(
    u: AuthUser,
    target: ResolvedTarget,
    now: Date,
  ): Promise<{ facts: FollowupEvalFacts; provenance: FollowupFactsProvenance }> {
    try {
      return await loadAuthoritativeFollowupFacts(
        {
          zoneReads: this.zoneReads,
          cs: this.cs,
          activitySignals: this.activitySignals,
          partners: this.partners,
        },
        u,
        target,
        now,
      );
    } catch (e) {
      if ((e as { code?: string }).code === 'TARGET_NOT_FOUND') {
        throw notFound('TARGET_NOT_FOUND', 'No organisation with this reference in your scope');
      }
      throw e;
    }
  }

  /**
   * Evaluate one target against enabled rules.
   * - mode=simulation: may use client facts; NEVER creates runs/tasks.
   * - mode=execution (default): ignores client facts; loads authoritative SoR facts; may create runs/tasks.
   */
  async evaluateTarget(
    u: AuthUser,
    input: {
      targetRef: string;
      targetKind?: 'ORG' | 'PROSPECT';
      market?: string;
      mode?: FollowupEvalMode | string;
      /** Simulation only — stripped for execution. */
      facts?: FollowupEvalFacts | Record<string, unknown>;
    },
    now = new Date(),
  ) {
    this.assertEnabled();
    this.caps(u, FOLLOWUP_WRITE_ROLES, 'write');
    const targetRefRaw = input.targetRef?.trim();
    if (!targetRefRaw || targetRefRaw.length > 80) throw badRequest('TARGET_INVALID', 'targetRef is required');
    const targetKind = input.targetKind ?? 'ORG';
    const mode = parseFollowupEvalMode(input.mode);
    const requestedMarket =
      typeof input.market === 'string' && input.market.trim() ? input.market.trim().toUpperCase() : undefined;

    // R11-02: assignment scope first (a seat never learns whether an out-of-scope target exists).
    this.assertScope(u, 'write', { market: requestedMarket });
    const target = await this.authorizeTarget(
      u,
      { targetRef: targetRefRaw, targetKind, requestedMarket },
      now,
    );
    this.assertScope(u, 'write', { market: target.market });

    if (mode === 'simulation') {
      return this.simulateAgainstRules(u, target, coerceClientFacts(input.facts), now);
    }

    // Execution: strip any client facts (defence in depth).
    void stripClientFactsForExecution(input.facts);
    const { facts, provenance } = await this.loadAuthoritativeFollowupFacts(u, target, now);
    return this.executeAgainstRules(u, target, facts, provenance, now);
  }

  private async simulateAgainstRules(
    u: AuthUser,
    target: ResolvedTarget,
    facts: FollowupEvalFacts,
    now: Date,
  ) {
    const evalScope = followupScopeFor(u, { action: 'write' });
    const rules = (await this.prisma.growthProviderFollowUpRule.findMany({
      where: { enabled: true, paused: false },
    })).filter((r) => followupRuleInScope(evalScope, (r.scope ?? {}) as Record<string, unknown>));
    const provenance = buildSimulationProvenance({
      targetRef: target.targetRef,
      targetKind: target.targetKind,
      targetMarket: target.market,
      now,
    });
    const results: Array<Record<string, unknown>> = [];
    for (const rule of rules) {
      const match = triggerMatches(
        rule.triggerKind as FollowupTriggerKind,
        facts,
        now,
        await this.followupConditions(target, (rule.conditions ?? {}) as Record<string, unknown>),
      );
      results.push({
        ruleKey: rule.key,
        ruleRevision: rule.revision,
        requiresApproval: rule.requiresApproval,
        status: match.match ? 'WOULD_MATCH' : 'SKIPPED',
        skipReason: match.match ? null : match.reason,
        matchReason: match.match ? match.reason : null,
        wouldCreateTask: false,
      });
    }
    await this.audit(u, 'provider_followup.simulated', target.targetRef, {
      mode: 'simulation',
      targetKind: target.targetKind,
      market: target.market,
      provenance,
      resultCount: results.length,
      durableSideEffects: false,
    });
    return {
      mode: 'simulation' as const,
      targetRef: target.targetRef,
      targetKind: target.targetKind,
      market: target.market,
      facts,
      provenance,
      results,
      durableSideEffects: false,
      guards: {
        noLiveExternalMessaging: true,
        noAutoDiscountOrSuspend: true,
        noFinancialMutationWithoutAuthorization: true,
        simulationNeverCreatesTasks: true,
      },
    };
  }

  private async executeAgainstRules(
    u: AuthUser,
    target: ResolvedTarget,
    facts: FollowupEvalFacts,
    provenance: FollowupFactsProvenance,
    now: Date,
  ) {
    const evalScope = followupScopeFor(u, { action: 'write' });
    const rules = (await this.prisma.growthProviderFollowUpRule.findMany({
      where: { enabled: true, paused: false },
    })).filter((r) => followupRuleInScope(evalScope, (r.scope ?? {}) as Record<string, unknown>));
    const day = now.toISOString().slice(0, 10);
    const results: Array<Record<string, unknown>> = [];
    const market = target.market || DEFAULT_MARKET;

    for (const rule of rules) {
      // Policy eligibility before any durable write.
      if (!rule.enabled || rule.paused) {
        results.push({ ruleKey: rule.key, status: 'SKIPPED', skipReason: 'RULE_INACTIVE' });
        continue;
      }
      if (rule.allowFinancialMutation || rule.allowExternalMessaging) {
        results.push({ ruleKey: rule.key, status: 'SKIPPED', skipReason: 'FORBIDDEN_ACTION_GUARD' });
        continue;
      }
      if (!ruleAppliesToTargetMarket((rule.scope ?? {}) as Record<string, unknown>, target.market)) {
        results.push({ ruleKey: rule.key, status: 'SKIPPED', skipReason: 'RULE_MARKET_MISMATCH' });
        continue;
      }

      const match = triggerMatches(
        rule.triggerKind as FollowupTriggerKind,
        facts,
        now,
        await this.followupConditions(target, (rule.conditions ?? {}) as Record<string, unknown>),
      );
      if (!match.match) {
        results.push({ ruleKey: rule.key, status: 'SKIPPED', skipReason: match.reason });
        continue;
      }

      const idempotencyKey = buildIdempotencyKey(rule.dedupeKeyTemplate, rule.triggerKind, target.targetRef, day);
      const existing = await this.prisma.growthProviderFollowUpRun.findUnique({ where: { idempotencyKey } });
      if (existing) {
        results.push({ ruleKey: rule.key, status: 'DEDUPED', runId: existing.id, existingStatus: existing.status });
        continue;
      }
      const last = await this.prisma.growthProviderFollowUpRun.findFirst({
        where: {
          ruleId: rule.id,
          targetRef: target.targetRef,
          status: { in: ['EXECUTED', 'APPROVED', 'PENDING_APPROVAL'] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (inCooldown(last?.createdAt, rule.cooldownHours, now)) {
        results.push({ ruleKey: rule.key, status: 'SKIPPED', skipReason: 'COOLDOWN' });
        continue;
      }

      const runId = newId('kx_gfr');
      const status = rule.requiresApproval ? 'PENDING_APPROVAL' : 'APPROVED';
      let run;
      try {
        run = await this.prisma.growthProviderFollowUpRun.create({
          data: {
            id: runId,
            ruleId: rule.id,
            triggerKind: rule.triggerKind,
            targetRef: target.targetRef,
            targetKind: target.targetKind,
            idempotencyKey,
            status,
            scheduledFor: now,
            metadata: {
              market,
              matchReason: match.reason,
              actionKind: rule.actionKind,
              mode: 'execution',
              ruleRevision: rule.revision,
              requiresApproval: rule.requiresApproval,
              factsSnapshot: facts,
              provenance,
            } as unknown as Prisma.InputJsonValue,
            approvedBy: status === 'APPROVED' ? u.sub : null,
            approvedAt: status === 'APPROVED' ? now : null,
          },
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          const raced = await this.prisma.growthProviderFollowUpRun.findUnique({ where: { idempotencyKey } });
          results.push({
            ruleKey: rule.key,
            status: 'DEDUPED',
            runId: raced?.id ?? null,
            existingStatus: raced?.status ?? null,
          });
          continue;
        }
        throw e;
      }
      await this.audit(u, 'provider_followup.run_created', runId, {
        ruleKey: rule.key,
        triggerKind: rule.triggerKind,
        targetRef: target.targetRef,
        status,
        mode: 'execution',
        provenance,
        ruleRevision: rule.revision,
      });

      if (status === 'APPROVED') {
        const executed = await this.executeRunInternal(u, run.id, rule, market, now, { revalidate: true });
        results.push({
          ruleKey: rule.key,
          status: executed.status,
          runId: executed.id,
          taskId: executed.taskId,
          provenance,
        });
      } else {
        results.push({ ruleKey: rule.key, status: run.status, runId: run.id, provenance });
      }
    }

    await this.audit(u, 'provider_followup.evaluated', target.targetRef, {
      mode: 'execution',
      targetKind: target.targetKind,
      market,
      provenance,
      resultCount: results.length,
    });

    return {
      mode: 'execution' as const,
      targetRef: target.targetRef,
      targetKind: target.targetKind,
      market,
      facts,
      provenance,
      results,
      durableSideEffects: results.some((r) => typeof r.runId === 'string'),
      guards: {
        noLiveExternalMessaging: true,
        noAutoDiscountOrSuspend: true,
        noFinancialMutationWithoutAuthorization: true,
        clientFactsIgnored: true,
      },
    };
  }

  async approve(u: AuthUser, runId: string, now = new Date()) {
    this.assertEnabled();
    this.caps(u, FOLLOWUP_APPROVE_ROLES, 'approve');
    const run = await this.prisma.growthProviderFollowUpRun.findUnique({ where: { id: runId } });
    if (!run) throw notFound('RUN_NOT_FOUND', 'Follow-up run not found');
    if (run.status !== 'PENDING_APPROVAL') throw conflict('RUN_NOT_PENDING', `Run is ${run.status}`);
    const rule = await this.prisma.growthProviderFollowUpRule.findUnique({ where: { id: run.ruleId } });
    if (!rule) throw notFound('RULE_NOT_FOUND', 'Follow-up rule not found');
    if (rule.paused || !rule.enabled) throw conflict('RULE_INACTIVE', 'Rule is paused or disabled');

    const meta = (run.metadata ?? {}) as {
      market?: string;
      ruleRevision?: number;
      mode?: string;
    };
    if (typeof meta.ruleRevision === 'number' && meta.ruleRevision !== rule.revision) {
      throw conflict('POLICY_REVISION_CHANGED', 'Rule revision changed since evaluation; re-evaluate before approval');
    }

    const market = String(meta.market ?? DEFAULT_MARKET).toUpperCase();
    this.assertScope(u, 'approve', { market, resourceId: runId });
    // Re-authorize target + revalidate authoritative facts at approval/execution time (R11-05 / residual R11-09).
    const target = await this.authorizeTarget(
      u,
      {
        targetRef: run.targetRef,
        targetKind: run.targetKind === 'PROSPECT' ? 'PROSPECT' : 'ORG',
        requestedMarket: market,
      },
      now,
    );
    const { facts, provenance } = await this.loadAuthoritativeFollowupFacts(u, target, now);
    const reval = revalidateTriggerAgainstFacts(
      rule.triggerKind as FollowupTriggerKind,
      facts,
      await this.followupConditions(target, (rule.conditions ?? {}) as Record<string, unknown>),
      now,
    );
    if (!reval.ok) {
      const failed = await this.prisma.growthProviderFollowUpRun.update({
        where: { id: runId },
        data: {
          status: 'FAILED',
          skipReason: 'FACTS_STALE_ON_APPROVE',
          metadata: {
            ...meta,
            revalidation: { ok: false, reason: reval.reason, provenance, facts },
          } as unknown as Prisma.InputJsonValue,
        },
      });
      await this.audit(u, 'provider_followup.approve_facts_stale', runId, {
        reason: reval.reason,
        provenance,
      });
      return this.runView(failed);
    }

    await this.prisma.growthProviderFollowUpRun.update({
      where: { id: runId },
      data: {
        status: 'APPROVED',
        approvedBy: u.sub,
        approvedAt: now,
        metadata: {
          ...meta,
          revalidation: { ok: true, reason: reval.reason, provenance, facts },
        } as unknown as Prisma.InputJsonValue,
      },
    });
    await this.audit(u, 'provider_followup.run_approved', runId, {
      triggerKind: run.triggerKind,
      mode: 'execution',
      provenance,
      ruleRevision: rule.revision,
    });
    return this.executeRunInternal(u, runId, rule, market, now, { revalidate: false });
  }

  async cancel(u: AuthUser, runId: string) {
    this.assertEnabled();
    this.caps(u, FOLLOWUP_WRITE_ROLES, 'write');
    const run = await this.prisma.growthProviderFollowUpRun.findUnique({ where: { id: runId } });
    if (!run) throw notFound('RUN_NOT_FOUND', 'Follow-up run not found');
    if (!['PENDING_APPROVAL', 'APPROVED'].includes(run.status)) {
      throw conflict('RUN_NOT_CANCELLABLE', `Run is ${run.status}`);
    }
    const market = String((run.metadata as { market?: string } | null)?.market ?? DEFAULT_MARKET);
    this.assertScope(u, 'write', { market, resourceId: runId });
    const out = await this.prisma.growthProviderFollowUpRun.update({
      where: { id: runId },
      data: { status: 'CANCELLED' },
    });
    await this.audit(u, 'provider_followup.run_cancelled', runId, {});
    return this.runView(out);
  }

  private async executeRunInternal(
    u: AuthUser | { sub: string },
    runId: string,
    rule: {
      id: string;
      title: string;
      actionKind: string;
      triggerKind: string;
      allowExternalMessaging: boolean;
      allowFinancialMutation: boolean;
      revision?: number;
      enabled?: boolean;
      paused?: boolean;
      conditions?: unknown;
    },
    market: string,
    now: Date,
    opts: { revalidate: boolean } = { revalidate: false },
  ) {
    if (rule.allowFinancialMutation || rule.allowExternalMessaging) {
      const failed = await this.prisma.growthProviderFollowUpRun.update({
        where: { id: runId },
        data: {
          status: 'FAILED',
          skipReason: 'FORBIDDEN_ACTION_GUARD',
        },
      });
      return this.runView(failed);
    }

    const run = await this.prisma.growthProviderFollowUpRun.findUniqueOrThrow({ where: { id: runId } });
    if (run.status === 'EXECUTED' && (run.taskId || run.notificationDraftId)) {
      return this.runView(run);
    }

    if (opts.revalidate && 'roles' in u) {
      const target = await this.authorizeTarget(
        u as AuthUser,
        {
          targetRef: run.targetRef,
          targetKind: run.targetKind === 'PROSPECT' ? 'PROSPECT' : 'ORG',
          requestedMarket: market,
        },
        now,
      );
      const { facts, provenance } = await this.loadAuthoritativeFollowupFacts(u as AuthUser, target, now);
      const reval = revalidateTriggerAgainstFacts(
        rule.triggerKind as FollowupTriggerKind,
        facts,
        await this.followupConditions(target, (rule.conditions ?? {}) as Record<string, unknown>),
        now,
      );
      if (!reval.ok) {
        const failed = await this.prisma.growthProviderFollowUpRun.update({
          where: { id: runId },
          data: {
            status: 'FAILED',
            skipReason: 'FACTS_STALE_ON_EXECUTE',
            metadata: {
              ...((run.metadata as object) ?? {}),
              revalidation: { ok: false, reason: reval.reason, provenance, facts },
            } as unknown as Prisma.InputJsonValue,
          },
        });
        await this.audit(u, 'provider_followup.execute_facts_stale', runId, {
          reason: reval.reason,
          provenance,
        });
        return this.runView(failed);
      }
    }

    let taskId: string | null = run.taskId;
    let notificationDraftId: string | null = run.notificationDraftId;

    if (rule.actionKind === 'INTERNAL_TASK') {
      const task = await this.prisma.customerSuccessTask.create({
        data: {
          id: newId('kx_cst'),
          orgRef: run.targetKind === 'ORG' ? run.targetRef : `prospect:${run.targetRef}`,
          market,
          kind: 'TASK',
          category: 'ACTIVATION',
          title: rule.title.slice(0, 160),
          priority: 'NORMAL',
          escalationLevel: 0,
          createdBy: u.sub,
          updatedBy: u.sub,
          dueAt: new Date(now.getTime() + 72 * 3_600_000),
        },
      });
      taskId = task.id;
    } else if (rule.actionKind === 'APPROVED_NOTIFICATION') {
      // Draft only — no live messaging adapter call.
      notificationDraftId = newId('kx_nfd');
    }

    const out = await this.prisma.growthProviderFollowUpRun.update({
      where: { id: runId },
      data: {
        status: 'EXECUTED',
        taskId,
        notificationDraftId,
        executedAt: now,
        metadata: {
          ...((run.metadata as object) ?? {}),
          executedAction: rule.actionKind,
          liveExternalMessaging: false,
          financialMutation: false,
          mode: 'execution',
        } as unknown as Prisma.InputJsonValue,
      },
    });
    await this.audit(u, 'provider_followup.run_executed', runId, {
      actionKind: rule.actionKind,
      taskId,
      notificationDraftId,
      mode: 'execution',
    });
    return this.runView(out);
  }

  /**
   * R11-09: fire due APPROVED runs and retry eligible FAILED runs.
   * Revalidates authoritative facts at execution time. Lease is DB-backed.
   */
  async processDueFollowupRuns(
    actor: AuthUser,
    instanceId: string,
    now = new Date(),
  ): Promise<Array<{ runId: string; outcome: string }>> {
    this.assertEnabled();
    const due = await this.prisma.growthProviderFollowUpRun.findMany({
      where: {
        OR: [
          {
            status: 'APPROVED',
            OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }],
          },
          {
            status: 'FAILED',
            attemptCount: { lt: FOLLOWUP_MAX_ATTEMPTS },
            nextRetryAt: { lte: now },
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: FOLLOWUP_RUN_BATCH,
    });
    const results: Array<{ runId: string; outcome: string }> = [];
    for (const row of due) {
      if (row.status === 'FAILED' && !followupRetryableFailure(row.skipReason)) {
        results.push({ runId: row.id, outcome: 'SKIPPED_TERMINAL' });
        continue;
      }
      const market = String((row.metadata as { market?: string } | null)?.market ?? DEFAULT_MARKET).toUpperCase();
      try {
        await this.authorizeTarget(
          actor,
          {
            targetRef: row.targetRef,
            targetKind: row.targetKind === 'PROSPECT' ? 'PROSPECT' : 'ORG',
            requestedMarket: market,
          },
          now,
        );
      } catch {
        results.push({ runId: row.id, outcome: 'SKIPPED_OUT_OF_SCOPE' });
        continue;
      }
      const claimed = await this.prisma.growthProviderFollowUpRun.updateMany({
        where: {
          id: row.id,
          status: { in: ['APPROVED', 'FAILED'] },
          OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
        },
        data: {
          leaseHolder: instanceId,
          leaseUntil: new Date(now.getTime() + FOLLOWUP_RUN_LEASE_MS),
          updatedAt: now,
        },
      });
      if (claimed.count === 0) {
        results.push({ runId: row.id, outcome: 'LEASED' });
        continue;
      }
      const rule = await this.prisma.growthProviderFollowUpRule.findUnique({ where: { id: row.ruleId } });
      if (!rule || !rule.enabled || rule.paused) {
        await this.prisma.growthProviderFollowUpRun.update({
          where: { id: row.id },
          data: {
            status: 'SKIPPED',
            skipReason: 'RULE_INACTIVE',
            leaseHolder: null,
            leaseUntil: null,
            lastError: null,
          },
        });
        results.push({ runId: row.id, outcome: 'RULE_INACTIVE' });
        continue;
      }
      try {
        if (row.status === 'FAILED') {
          await this.prisma.growthProviderFollowUpRun.update({
            where: { id: row.id },
            data: { status: 'APPROVED', skipReason: null },
          });
        }
        const executed = await this.executeRunInternal(actor, row.id, rule, market, now, { revalidate: true });
        await this.prisma.growthProviderFollowUpRun.update({
          where: { id: row.id },
          data: {
            leaseHolder: null,
            leaseUntil: null,
            lastError: executed.status === 'FAILED' ? executed.skipReason : null,
            attemptCount: { increment: executed.status === 'FAILED' ? 1 : 0 },
            nextRetryAt:
              executed.status === 'FAILED' && followupRetryableFailure(executed.skipReason)
                ? new Date(now.getTime() + followupRetryDelayMs(row.attemptCount + 1))
                : null,
          },
        });
        results.push({ runId: row.id, outcome: executed.status });
      } catch (e) {
        const msg = ((e as Error).message ?? 'execute_failed').slice(0, 300);
        const attempts = row.attemptCount + 1;
        await this.prisma.growthProviderFollowUpRun.update({
          where: { id: row.id },
          data: {
            status: 'FAILED',
            lastError: msg,
            skipReason: 'EXECUTE_ERROR',
            attemptCount: attempts,
            nextRetryAt:
              attempts < FOLLOWUP_MAX_ATTEMPTS ? new Date(now.getTime() + followupRetryDelayMs(attempts)) : null,
            leaseHolder: null,
            leaseUntil: null,
          },
        });
        await this.audit(actor, 'provider_followup.run_retry_scheduled', row.id, {
          error: msg,
          attemptCount: attempts,
        });
        results.push({ runId: row.id, outcome: 'FAILED' });
      }
    }
    return results;
  }
}
