import type {
  AuditSink, CdnPurgeAdapter, CdnTenant, InvalidationStatus, InventoryResult, MediaAssetRef, MediaInventory, OriginAccessRevoker, PurgeAuditEvent, PurgeMetrics, RetrievalProbe,
  RevocationLedger, TenantDirectory, WithdrawReason,
} from './types';

/** Offline fakes: a fake clock and a simulated edge cache. SYNTHETIC data only. */
export class FakeClock { constructor(public t = 1_000_000) {} now = () => this.t; advance(ms: number) { this.t += ms; } }

export class FakeLedger implements RevocationLedger {
  readonly rec = new Map<string, number>(); down = false;
  async revoke(a: MediaAssetRef, _r: WithdrawReason, now: number) {
    if (this.down) throw new Error('ledger down');
    const k = `${a.tenantId}|${a.assetId}`; const had = this.rec.has(k); if (!had) this.rec.set(k, now);
    return { at: this.rec.get(k)!, alreadyRevoked: had };
  }
  async isRevoked(t: string, id: string) { if (this.down) throw new Error('ledger down'); return this.rec.has(`${t}|${id}`); }
}

/** Edge + origin simulation. A cached path is served until an invalidation that matches it completes; after that the origin decides (revoked origin = 403). */
export class FakeEdge {
  readonly cache = new Map<string, Set<string>>();           // cdnTenantId -> cached paths
  readonly originRevoked = new Set<string>();                 // assetId
  readonly pathAsset = new Map<string, string>();             // path -> assetId
  seed(cdnTenantId: string, path: string, assetId: string) { (this.cache.get(cdnTenantId) ?? this.cache.set(cdnTenantId, new Set()).get(cdnTenantId)!).add(path); this.pathAsset.set(path, assetId); }
  invalidate(cdnTenantId: string, paths: string[]) {
    const c = this.cache.get(cdnTenantId); if (!c) return;
    for (const p of paths) { if (p === '/*') c.clear(); else c.delete(p); }
  }
  serves(cdnTenantId: string, path: string): boolean {
    if (this.cache.get(cdnTenantId)?.has(path)) return true;
    const asset = this.pathAsset.get(path);
    return asset ? !this.originRevoked.has(asset) : false;
  }
}

export class FakeCdn implements CdnPurgeAdapter {
  readonly name = 'fake' as const;
  readonly creates: { cdnTenantId: string; paths: string[]; callerReference: string }[] = [];
  private readonly inv = new Map<string, { cdnTenantId: string; paths: string[]; doneAt: number; applied: boolean }>();
  failCreate = 0; failAlways = false; completeAfterMs = 20_000; neverComplete = false; statusUnknown = false; getThrows = false; ignorePaths = false;
  private n = 0;
  constructor(private readonly edge: FakeEdge, private readonly clock: FakeClock) {}
  settle() { for (const i of this.inv.values()) if (!i.applied && !this.neverComplete && this.clock.now() >= i.doneAt) { i.applied = true; if (!this.ignorePaths) this.edge.invalidate(i.cdnTenantId, i.paths); } }
  async createInvalidation(r: { cdnTenantId: string; paths: string[]; callerReference: string }) {
    this.creates.push(r);
    if (this.failAlways) throw new Error('cdn down');
    if (this.failCreate > 0) { this.failCreate--; throw new Error('cdn throttled'); }
    const dup = [...this.inv.entries()].find(([, v]) => v.cdnTenantId === r.cdnTenantId && (v as { ref?: string }).ref === r.callerReference);
    if (dup) return { invalidationId: dup[0] };
    const id = `I${++this.n}TEST`; this.inv.set(id, { cdnTenantId: r.cdnTenantId, paths: r.paths, doneAt: this.clock.now() + this.completeAfterMs, applied: false });
    (this.inv.get(id) as { ref?: string }).ref = r.callerReference;
    return { invalidationId: id };
  }
  async getInvalidation(r: { cdnTenantId: string; invalidationId: string }): Promise<InvalidationStatus> {
    if (this.getThrows) throw new Error('cdn get failed');
    this.settle(); if (this.statusUnknown) return 'UNKNOWN';
    const i = this.inv.get(r.invalidationId); if (!i || i.cdnTenantId !== r.cdnTenantId) return 'UNKNOWN';
    return i.applied ? 'COMPLETED' : 'IN_PROGRESS';
  }
}

export class FakeProbe implements RetrievalProbe {
  throws = false; readonly checked: string[] = [];
  constructor(private readonly edge: FakeEdge, private readonly cdn: FakeCdn, private readonly hosts: Map<string, string>) {}
  async check(url: string) {
    this.cdn.settle(); this.checked.push(url);
    if (this.throws) throw new Error('probe network error');
    const u = new URL(url); const tenant = this.hosts.get(u.host)!;
    const served = this.edge.serves(tenant, u.pathname);
    return { denied: !served, status: served ? 200 : 403 };
  }
}

export class FakeRevoker implements OriginAccessRevoker {
  failures = 0; readonly calls: string[] = [];
  constructor(private readonly edge: FakeEdge) {}
  async revokeOrigin(a: MediaAssetRef) { this.calls.push(a.assetId); if (this.failures > 0) { this.failures--; throw new Error('origin revoke failed'); } this.edge.originRevoked.add(a.assetId); }
}

export class FakeInventory implements MediaInventory {
  throws = false; calls = 0;
  constructor(public result: InventoryResult) {}
  async list() { this.calls++; if (this.throws) throw new Error('inventory down'); return structuredClone(this.result); }
}

export class FakeDirectory implements TenantDirectory {
  constructor(public tenants: CdnTenant[]) {}
  async cdnTenantsOf(tenantId: string) { return this.tenants.filter((t) => t.ownerTenantId === tenantId).map((t) => ({ ...t })); }
  async describe(id: string) { const t = this.tenants.find((x) => x.cdnTenantId === id); return t ? { ...t } : null; }
}

export class MemoryAudit implements AuditSink { readonly events: PurgeAuditEvent[] = []; async append(e: PurgeAuditEvent) { this.events.push(structuredClone(e)); } }
export class MemoryMetrics implements PurgeMetrics {
  readonly values = new Map<string, number[]>(); readonly counts = new Map<string, number>();
  observe(n: string, v: number) { (this.values.get(n) ?? this.values.set(n, []).get(n)!).push(v); }
  inc(n: string) { this.counts.set(n, (this.counts.get(n) ?? 0) + 1); }
}
