import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { MarketService, type MarketStateRead } from './market.service';

/** The marketplace's side of SVC.marketState: answers from the local flag tables (db-free for the caller). Lazy MarketService lookup, so MarketService can inject the token without a cycle. */
@Injectable()
export class MarketStateHandle implements MarketStateRead {
  constructor(private readonly moduleRef: ModuleRef) {}
  private svc() { return this.moduleRef.get(MarketService, { strict: false }); }
  known() { return this.svc().localKnown(); }
  isLive(cc: string) { return this.svc().localIsLive(cc); }
  liveMarkets() { return this.svc().localLiveMarkets(); }
  list() { return this.svc().localList(); }
  assertLive(cc: string) { return this.svc().localAssertLive(cc); }
}
