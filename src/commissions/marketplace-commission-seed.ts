/**
 * Seed Egypt marketplace commission rules as unpublished DRAFTs (8 Dec 2026).
 * Idempotent: never overwrites an operator row; never activates a draft.
 * Skip with MARKETPLACE_COMMISSION_SEED=false.
 */
import { newId } from '../common/ids';
import type { PrismaService } from '../prisma/prisma.service';
import { EG_MARKETPLACE_DRAFTS, mxRuleProblems } from './marketplace-commission';

export const SEEDED_DRAFT = 'SEEDED_DRAFT';
export const MX_SEED_VERSION = 1;
export const MX_SEED_ACTOR = 'system:marketplace-commission-seed';

export const marketplaceCommissionSeedEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  !['false', '0', 'off', 'no'].includes((env.MARKETPLACE_COMMISSION_SEED ?? '').trim().toLowerCase());

type Db = Pick<PrismaService, 'marketplaceCommissionRule' | 'auditLog'>;

export interface MxSeedReport { installed: string[]; kept: string[] }

export async function installMarketplaceCommissionDrafts(db: Db, now = new Date()): Promise<MxSeedReport> {
  for (const d of EG_MARKETPLACE_DRAFTS) {
    const bad = mxRuleProblems(d);
    if (bad.length) throw new Error(`invalid marketplace draft ${d.ruleKey}: ${bad.join('; ')}`);
  }
  const report: MxSeedReport = { installed: [], kept: [] };
  for (const d of EG_MARKETPLACE_DRAFTS) {
    const existing = await db.marketplaceCommissionRule.findFirst({
      where: { ruleKey: d.ruleKey },
      orderBy: { version: 'desc' },
      select: { version: true, status: true, provenance: true, seedVersion: true },
    });
    if (existing) {
      report.kept.push(d.ruleKey);
      continue;
    }
    const row = await db.marketplaceCommissionRule.create({
      data: {
        id: newId('mcr'),
        ruleKey: d.ruleKey,
        market: d.market,
        service: d.service,
        bookingSource: d.bookingSource,
        visitKind: d.visitKind,
        scope: 'MARKET',
        scopeRef: null,
        version: 1,
        status: 'DRAFT',
        percentBps: d.percentBps,
        capMinor: d.capMinor,
        requiresPackageCap: d.requiresPackageCap,
        eligibilityNote: d.eligibilityNote,
        effectiveFrom: now,
        provenance: SEEDED_DRAFT,
        seedVersion: MX_SEED_VERSION,
        proposedBy: MX_SEED_ACTOR,
        proposedAt: now,
      },
    });
    await db.auditLog.create({
      data: {
        actor: MX_SEED_ACTOR,
        action: 'marketplace_commission.draft_seeded',
        resource: 'MarketplaceCommissionRule',
        resourceId: row.id,
        metadata: { ruleKey: d.ruleKey, seedVersion: MX_SEED_VERSION, status: 'DRAFT', percentBps: d.percentBps, capMinor: d.capMinor } as object,
      },
    });
    report.installed.push(d.ruleKey);
  }
  return report;
}
