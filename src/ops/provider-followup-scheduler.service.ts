/**
 * R11-09 — Durable automatic follow-up scheduler.
 *
 * Periodic eligibility evaluation of enabled rules. Creates authorized INTERNAL
 * follow-up runs (approval still required by default). Reuses existing evaluate /
 * execute paths and loadAuthoritativeFollowupFacts. No live external messages and
 * no financial mutations. Multi-instance safety is the DB lease row + unique
 * idempotency keys — not a process-local lock.
 */
import { Injectable, Inject } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { newId } from '../common/ids';
import { Prisma } from '@kiorly/prisma-client';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { ControlCenterCustomerSuccessService } from './control-center-customer-success.service';
import { deploymentSupportedMarkets } from './control-center-p12';
import { RESOURCE_PRODUCT, resolveResourceMarkets } from './control-center-resource-scope';
import { providerFollowupAutomationDenial } from './provider-followup';
import {
  FOLLOWUP_SCHEDULER_ACTOR_SUB,
  FOLLOWUP_SCHEDULER_LEASE_ID,
  FOLLOWUP_TARGET_BATCH,
  FOLLOWUP_TICK_LEASE_MS,
  nextCursor,
} from './provider-followup-scheduler';
import { ProviderFollowupService } from './provider-followup.service';
import { MARKETPLACE_OWNED_ACCESS, type MarketplaceOwnedAccess } from '../common/ports/owner-reads.port';

const SCHEDULER_ACTOR: AuthUser = {
  sub: FOLLOWUP_SCHEDULER_ACTOR_SUB,
  roles: ['platform_owner'],
};

@Injectable()
export class ProviderFollowupSchedulerService {
  constructor(
    private readonly prisma: PrismaService, @Inject(MARKETPLACE_OWNED_ACCESS) private readonly marketplaceAccess: MarketplaceOwnedAccess,
    private readonly followups: ProviderFollowupService,
    private readonly cs: ControlCenterCustomerSuccessService,
    private readonly zoneReads: ZoneReads
  ) {}

  async runDue(instanceId: string, now = new Date(), operator?: AuthUser): Promise<{
    processed: number;
    evaluated: number;
    enabledRules?: number;
    evalOutcomes?: Array<{ targetRef: string; targetKind: string; outcome: string }>;
    runs: Array<{ runId: string; outcome: string }>;
    skipped?: string;
  }> {
    if (providerFollowupAutomationDenial()) {
      return {
        processed: 0,
        evaluated: 0,
        runs: [],
        skipped: 'FEATURE_DISABLED',
      };
    }

    // Manual ticks stay inside the caller's assignment. They do not take the
    // global lease or advance the system cursor, so a scoped operator cannot
    // evaluate or execute another market's follow-ups.
    if (operator) return this.runScopedTick(operator, instanceId, now);

    await this.prisma.growthProviderFollowUpSchedulerLease.upsert({
      where: { id: FOLLOWUP_SCHEDULER_LEASE_ID },
      create: {
        id: FOLLOWUP_SCHEDULER_LEASE_ID,
        lastResult: {},
      },
      update: {},
    });

    const claimed = await this.prisma.growthProviderFollowUpSchedulerLease.updateMany({
      where: {
        id: FOLLOWUP_SCHEDULER_LEASE_ID,
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }, { leaseHolder: instanceId }],
      },
      data: {
        leaseHolder: instanceId,
        leaseUntil: new Date(now.getTime() + FOLLOWUP_TICK_LEASE_MS),
        lastError: null,
      },
    });
    if (claimed.count === 0) {
      return { processed: 0, evaluated: 0, runs: [], skipped: 'LEASED' };
    }

    const jobId = newId('gjr');
    await this.marketplaceAccess.growthJobRun().create({
      data: { id: jobId, job: 'provider-followup-scheduler', instanceId, startedAt: now },
    }).catch(() => undefined);

    try {
      const lease = await this.prisma.growthProviderFollowUpSchedulerLease.findUniqueOrThrow({
        where: { id: FOLLOWUP_SCHEDULER_LEASE_ID },
      });
      const enabledRules = await this.prisma.growthProviderFollowUpRule.count({
        where: { enabled: true, paused: false },
      });

      let evaluated = 0;
      let cursorOrg = lease.cursorOrg;
      let cursorProspect = lease.cursorProspect;
      const evalOutcomes: Array<{ targetRef: string; targetKind: string; outcome: string }> = [];

      if (enabledRules > 0) {
        const orgs = await this.nextOrgBatch(cursorOrg);
        for (const org of orgs) {
          try {
            await this.followups.evaluateTarget(
              SCHEDULER_ACTOR,
              { targetRef: org.orgRef, targetKind: 'ORG', market: org.market, mode: 'execution' },
              now,
            );
            evaluated += 1;
            evalOutcomes.push({ targetRef: org.orgRef, targetKind: 'ORG', outcome: 'EVALUATED' });
          } catch (e) {
            evalOutcomes.push({
              targetRef: org.orgRef,
              targetKind: 'ORG',
              outcome: ((e as { code?: string }).code ?? (e as Error).message ?? 'EVAL_FAILED').slice(0, 80),
            });
          }
        }
        cursorOrg = nextCursor(orgs.map((o) => o.orgRef), cursorOrg);
        if (orgs.length < FOLLOWUP_TARGET_BATCH) cursorOrg = null;

        const prospects = await this.nextProspectBatch(cursorProspect);
        for (const p of prospects) {
          try {
            await this.followups.evaluateTarget(
              SCHEDULER_ACTOR,
              { targetRef: p.id, targetKind: 'PROSPECT', market: p.market, mode: 'execution' },
              now,
            );
            evaluated += 1;
            evalOutcomes.push({ targetRef: p.id, targetKind: 'PROSPECT', outcome: 'EVALUATED' });
          } catch (e) {
            evalOutcomes.push({
              targetRef: p.id,
              targetKind: 'PROSPECT',
              outcome: ((e as { code?: string }).code ?? (e as Error).message ?? 'EVAL_FAILED').slice(0, 80),
            });
          }
        }
        cursorProspect = nextCursor(prospects.map((p) => p.id), cursorProspect);
        if (prospects.length < FOLLOWUP_TARGET_BATCH) cursorProspect = null;
      }

      const runs = await this.followups.processDueFollowupRuns(SCHEDULER_ACTOR, instanceId, now);
      const result = {
        processed: runs.length,
        evaluated,
        enabledRules,
        evalOutcomes,
        runs,
      };

      await this.prisma.growthProviderFollowUpSchedulerLease.update({
        where: { id: FOLLOWUP_SCHEDULER_LEASE_ID },
        data: {
          leaseHolder: null,
          leaseUntil: null,
          lastTickAt: now,
          lastError: null,
          lastResult: result as unknown as Prisma.InputJsonValue,
          cursorOrg,
          cursorProspect,
        },
      });
      await this.prisma.auditLog.create({
        data: {
          actor: SCHEDULER_ACTOR.sub,
          action: 'provider_followup.scheduler_tick',
          resource: 'provider-followup',
          metadata: {
            instanceId,
            evaluated,
            enabledRules,
            processedRuns: runs.length,
            failedRuns: runs.filter((r) => r.outcome === 'FAILED').length,
          } as object,
        },
      });
      await this.marketplaceAccess.growthJobRun().update({
        where: { id: jobId },
        data: { finishedAt: new Date(), rows: evaluated + runs.length },
      }).catch(() => undefined);

      return result;
    } catch (e) {
      const msg = ((e as Error).message ?? 'tick_failed').slice(0, 300);
      await this.prisma.growthProviderFollowUpSchedulerLease.update({
        where: { id: FOLLOWUP_SCHEDULER_LEASE_ID },
        data: { leaseHolder: null, leaseUntil: null, lastTickAt: now, lastError: msg },
      }).catch(() => undefined);
      await this.marketplaceAccess.growthJobRun().update({
        where: { id: jobId },
        data: { finishedAt: new Date(), error: msg },
      }).catch(() => undefined);
      throw e;
    }
  }

  private async runScopedTick(operator: AuthUser, instanceId: string, now: Date) {
    const enabledRules = await this.prisma.growthProviderFollowUpRule.count({
      where: { enabled: true, paused: false },
    });
    const evalOutcomes: Array<{ targetRef: string; targetKind: string; outcome: string }> = [];
    let evaluated = 0;
    if (enabledRules > 0) {
      const orgs = await this.nextOrgBatch(null, operator);
      for (const org of orgs) {
        try {
          await this.followups.evaluateTarget(
            operator,
            { targetRef: org.orgRef, targetKind: 'ORG', market: org.market, mode: 'execution' },
            now,
          );
          evaluated += 1;
          evalOutcomes.push({ targetRef: org.orgRef, targetKind: 'ORG', outcome: 'EVALUATED' });
        } catch (e) {
          evalOutcomes.push({
            targetRef: org.orgRef,
            targetKind: 'ORG',
            outcome: ((e as { code?: string }).code ?? (e as Error).message ?? 'EVAL_FAILED').slice(0, 80),
          });
        }
      }
      const prospects = await this.nextProspectBatch(null, operator);
      for (const p of prospects) {
        try {
          await this.followups.evaluateTarget(
            operator,
            { targetRef: p.id, targetKind: 'PROSPECT', market: p.market, mode: 'execution' },
            now,
          );
          evaluated += 1;
          evalOutcomes.push({ targetRef: p.id, targetKind: 'PROSPECT', outcome: 'EVALUATED' });
        } catch (e) {
          evalOutcomes.push({
            targetRef: p.id,
            targetKind: 'PROSPECT',
            outcome: ((e as { code?: string }).code ?? (e as Error).message ?? 'EVAL_FAILED').slice(0, 80),
          });
        }
      }
    }
    const runs = await this.followups.processDueFollowupRuns(operator, instanceId, now);
    await this.prisma.auditLog.create({
      data: {
        actor: operator.sub,
        action: 'provider_followup.scheduler_tick',
        resource: 'provider-followup',
        metadata: {
          instanceId,
          scoped: true,
          evaluated,
          enabledRules,
          processedRuns: runs.length,
          failedRuns: runs.filter((r) => r.outcome === 'FAILED').length,
        } as object,
      },
    });
    return { processed: runs.length, evaluated, enabledRules, evalOutcomes, runs };
  }

  private async nextOrgBatch(cursor: string | null, actor: AuthUser = SCHEDULER_ACTOR) {
    const { organisations } = await this.cs.packageScopedOrgIndex(actor);
    const sorted = [...organisations].sort((a, b) => a.orgRef.localeCompare(b.orgRef));
    const start = cursor ? sorted.findIndex((o) => o.orgRef > cursor) : 0;
    const from = start < 0 ? 0 : start;
    return sorted.slice(from, from + FOLLOWUP_TARGET_BATCH);
  }

  private async nextProspectBatch(cursor: string | null, actor: AuthUser = SCHEDULER_ACTOR) {
    const markets = actor === SCHEDULER_ACTOR
      ? deploymentSupportedMarkets()
      : resolveResourceMarkets({
          roles: actor.roles,
          assignments: actor.assignments,
          product: RESOURCE_PRODUCT.providers,
        });
    if (!markets.length) return [];
    return this.zoneReads.of('GrowthProviderProspect').findMany({
      where: {
        market: { in: [...markets] },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: { id: true, market: true },
      orderBy: { id: 'asc' },
      take: FOLLOWUP_TARGET_BATCH,
    });
  }
}
