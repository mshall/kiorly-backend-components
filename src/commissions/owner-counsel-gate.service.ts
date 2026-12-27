import { Inject, Injectable } from '@nestjs/common';
import { cfg } from '../common/config';
import { COUNSEL_RECORD_SOURCE } from '../common/counsel-source-binding';
import { PrismaService } from '../prisma/prisma.service';
import { COUNSEL_KIND, counselGateFromRead, type GateDecision } from './commission-policy';
import type { CounselRead, CounselRecordSource } from './counsel-record-source';
import type { CollectionGatePort } from './collection-gate-port';
import { commissionMarketCode, marketOfOrgWithPrisma, payoutRouteBlockVia } from './commission-policy.service';

/**
 * Owner-composition enforcement gate (Slice A, P12-16 PR-4 governance/enforcement split).
 * Injects `COUNSEL_RECORD_SOURCE` WITHOUT `@Optional()` so a missing source token fails Nest DI at compile/boot time (never fail-open).
 * Does NOT inject `VersionedConfigPort` and NEVER calls `activateDue` or reads `GrowthConfigVersion`: all counsel reads go through the source port.
 * Exposes only narrow enforcement methods (`modeDecision`, `payoutRouteBlock`) — no `propose`, `decide`, `state` or `markets`.
 */
@Injectable()
export class OwnerCounselGateService implements CollectionGatePort {
  constructor(@Inject(COUNSEL_RECORD_SOURCE) private readonly source: CounselRecordSource, private readonly prisma: PrismaService) {}

  isReal(): boolean { return cfg().pspMode === 'real'; }

  /** Defense-in-depth parity with legacy readInForce: even if a misbehaving source rejects (contract says never throws), fail closed to UNAVAILABLE. */
  private async readSource(market: string): Promise<CounselRead> {
    try { return await this.source.read(COUNSEL_KIND, market, new Date()); } catch { return { state: 'UNAVAILABLE', cause: 'SOURCE_ERROR' }; }
  }

  async modeDecision(market: string, mode: string): Promise<GateDecision> {
    const m = commissionMarketCode(market);
    return counselGateFromRead('COLLECTION_MODE', mode, m, this.isReal(), () => this.readSource(m));
  }

  async payoutRouteBlock(orgRef: string, psp: string): Promise<string | null> {
    if (!this.isReal()) return null;
    const m = commissionMarketCode(await marketOfOrgWithPrisma(this.prisma, orgRef));
    return payoutRouteBlockVia(m, psp, (mc) => this.readSource(mc));
  }
}
