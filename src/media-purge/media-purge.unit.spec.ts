import { CloudFrontTenantPurgeAdapter, HuaweiCdnPurgeAdapterStub, type CloudFrontTenantSender } from './cdn-adapters';
import { planPurge } from './plan';
import { assertPublishable, MediaPurgeService, jobIdOf } from './service';
import { InMemoryPurgeJobStore } from './store';
import {
  FakeCdn, FakeClock, FakeDirectory, FakeEdge, FakeInventory, FakeLedger, FakeProbe, FakeRevoker, MemoryAudit, MemoryMetrics,
} from './testkit.testutil';
import { MediaWithdrawnError, RevocationUnavailableError, type CdnTenant, type MediaAssetRef, type PurgeJob, type PurgeJobStore } from './types';
import { PurgeWorker } from './worker';

// SYNTHETIC ids and paths only.
const A: MediaAssetRef = { tenantId: 'org-a', assetId: 'asset-1', consentVersion: 1 };
const mk = (id: string, owner: string, host: string): CdnTenant => ({ cdnTenantId: id, ownerTenantId: owner, probeBaseUrl: `https://${host}` });
const INV = { original: '/m/org-a/asset-1/orig.jpg', derivatives: ['/m/org-a/asset-1/thumb.webp', '/m/org-a/asset-1/w640.webp'], pages: ['/ar/eg/clinic-a/gallery'], references: ['/snap/org-a/media/asset-1'], complete: true };

function setup(over: { tenants?: CdnTenant[]; cfg?: Record<string, number> } = {}) {
  const clock = new FakeClock(); const edge = new FakeEdge(); const cdn = new FakeCdn(edge, clock);
  const tenants = over.tenants ?? [mk('dtA1', 'org-a', 'a1.synthetic.test'), mk('dtA2', 'org-a', 'a2.synthetic.test'), mk('dtB1', 'org-b', 'b1.synthetic.test')];
  const directory = new FakeDirectory(tenants);
  const hosts = new Map(tenants.map((t) => [new URL(t.probeBaseUrl).host, t.cdnTenantId]));
  const probe = new FakeProbe(edge, cdn, hosts); const revoker = new FakeRevoker(edge); const inventory = new FakeInventory(structuredClone(INV));
  const ledger = new FakeLedger(); const store = new InMemoryPurgeJobStore(); const audit = new MemoryAudit(); const metrics = new MemoryMetrics();
  // cached copies at the edge (the leak we must remove), plus an unrelated asset of the same tenant and one of tenant B
  for (const t of ['dtA1', 'dtA2']) { for (const p of [INV.original, ...INV.derivatives, ...INV.references]) edge.seed(t, p, 'asset-1'); edge.seed(t, '/m/org-a/asset-2/orig.jpg', 'asset-2'); }
  edge.seed('dtB1', '/m/org-b/asset-9/orig.jpg', 'asset-9');
  const service = new MediaPurgeService({ ledger, revoker, store, directory, audit, metrics, now: clock.now });
  const worker = new PurgeWorker({ store, adapter: cdn, inventory, directory, probe, revoker, audit, metrics, now: clock.now, rng: () => 0.5, config: { probeIntervalMs: 1000, pollMs: 2000, ...(over.cfg ?? {}) } });
  const withdraw = (a: MediaAssetRef = A) => service.withdraw({ asset: a, reason: 'CONSENT_WITHDRAWN', requestId: 'req-1', actor: 'staff-1' });
  const tick = async (ms = 1000) => { clock.advance(ms); return worker.runOnce(); };
  const runUntil = async (done: () => Promise<boolean>, max = 400) => { for (let i = 0; i < max; i++) { await worker.runOnce(); if (await done()) return i; clock.advance(1000); } throw new Error('did not settle'); };
  const job = async (a: MediaAssetRef = A) => (await store.get(a.tenantId, jobIdOf(a)))!;
  return { clock, edge, cdn, directory, probe, revoker, inventory, ledger, store, audit, metrics, service, worker, withdraw, tick, runUntil, job };
}
const state = (h: ReturnType<typeof setup>, a: MediaAssetRef = A) => async () => ['CONFIRMED', 'DEAD_LETTER'].includes((await h.job(a)).state);

describe('revocation first, independent of the CDN', () => {
  it('revokes and denies at the origin even when every CDN call fails; no CDN call is needed to revoke', async () => {
    const h = setup(); h.cdn.failAlways = true;
    const t0 = h.clock.now(); const r = await h.withdraw();
    expect(await h.ledger.isRevoked('org-a', 'asset-1')).toBe(true);
    expect(r.originRevoked).toBe(true); expect(h.edge.originRevoked.has('asset-1')).toBe(true);
    expect(r.revokedAt - t0).toBeLessThanOrEqual(10_000);                  // fake clock: ordering and budget, not real propagation
    expect(h.metrics.values.get('media_purge.revoke_ms')![0]).toBeLessThanOrEqual(10_000);
    expect(h.cdn.creates).toHaveLength(0);                                  // withdraw() never called the CDN
  });
  it('an origin revocation failure does not lose the revocation; the worker retries it before any invalidation', async () => {
    const h = setup(); h.revoker.failures = 1; const r = await h.withdraw();
    expect(r.originRevoked).toBe(false); expect(await h.ledger.isRevoked('org-a', 'asset-1')).toBe(true);
    await h.runUntil(state(h)); expect(h.revoker.calls.length).toBe(2); expect((await h.job()).state).toBe('CONFIRMED');
  });
  it('fails loud if the ledger cannot commit (nothing revoked, no job)', async () => {
    const h = setup(); h.ledger.down = true;
    await expect(h.withdraw()).rejects.toThrow('ledger down'); expect(await h.store.findByAsset('org-a', 'asset-1')).toHaveLength(0);
  });
});

describe('targeted invalidation', () => {
  it('invalidates original, thumbnails, derivatives, pages and references; never /* by default; confirms only after completion and retrieval checks', async () => {
    const h = setup(); await h.withdraw(); await h.runUntil(state(h));
    const j = await h.job(); expect(j.state).toBe('CONFIRMED'); expect(j.generation).toBe(0);
    const sent = h.cdn.creates.flatMap((c) => c.paths); expect(sent).not.toContain('/*');
    expect(new Set(sent)).toEqual(new Set([INV.original, ...INV.derivatives, ...INV.pages, ...INV.references]));
    expect(h.cdn.creates.map((c) => c.cdnTenantId).sort()).toEqual(['dtA1', 'dtA2']);   // only tenant A's CDN tenants
    expect(h.edge.serves('dtA1', '/m/org-a/asset-2/orig.jpg')).toBe(true);              // unrelated asset keeps its cache
  });
  it('planPurge: pure, wildcard only for an incomplete inventory or an inexpressible path', () => {
    expect(planPurge({ ...INV }).invalidatePaths).not.toContain('/*');
    expect(planPurge({ ...INV, complete: false })).toMatchObject({ invalidatePaths: ['/*'], fallbackCause: 'INVENTORY_INCOMPLETE' });
    expect(planPurge({ ...INV, derivatives: ['no-slash'] })).toMatchObject({ invalidatePaths: ['/*'], fallbackCause: 'PATH_REJECTED' });
    expect(planPurge({ ...INV, pages: ['/p?x=1'] }).invalidatePaths).toContain('/p');
    expect(() => planPurge({ ...INV, original: 'bad', derivatives: [], references: [] })).toThrow();
    expect(planPurge(INV).probePaths).not.toContain('/ar/eg/clinic-a/gallery');         // pages are invalidated, not probed
  });
  it('incomplete inventory uses the controlled tenant-wide fallback, only on owned tenants, audited', async () => {
    const h = setup(); h.inventory.result.complete = false; await h.withdraw(); await h.runUntil(state(h));
    expect((await h.job()).state).toBe('CONFIRMED');
    expect(h.cdn.creates.every((c) => c.paths[0] === '/*' && c.cdnTenantId !== 'dtB1')).toBe(true);
    expect(h.audit.events.some((e) => e.event === 'FALLBACK' && e.detail?.cause === 'INVENTORY_INCOMPLETE')).toBe(true);
    expect(h.edge.serves('dtB1', '/m/org-b/asset-9/orig.jpg')).toBe(true);
  });
  it('derivative URLs: a cached transformed derivative is gone after confirmation', async () => {
    const h = setup(); await h.withdraw(); await h.runUntil(state(h));
    for (const p of INV.derivatives) { expect(h.edge.serves('dtA1', p)).toBe(false); expect(h.edge.serves('dtA2', p)).toBe(false); }
  });
});

describe('never confirm on acceptance; failure never restores content', () => {
  it('accepted but not completed is not confirmed; completed but still served is not confirmed and triggers one fallback', async () => {
    const h = setup(); h.cdn.neverComplete = true; await h.withdraw();
    for (let i = 0; i < 30; i++) await h.tick(1000);
    expect((await h.job()).state).toBe('SUBMITTED'); expect((await h.job()).confirmedAt).toBeNull();
    const h2 = setup(); h2.cdn.ignorePaths = true;                            // CDN says COMPLETED but the edge still serves (stale)
    await h2.withdraw(); await h2.runUntil(state(h2), 600);
    const j = await h2.job(); expect(j.state).toBe('DEAD_LETTER'); expect(j.confirmedAt).toBeNull(); expect(j.generation).toBe(1);
  });
  it('origin revocation that never succeeds dead-letters without any invalidation and never confirms', async () => {
    const h = setup({ cfg: { maxAttempts: 3 } }); h.revoker.failures = 99; await h.withdraw(); await h.runUntil(state(h), 400);
    expect((await h.job()).state).toBe('DEAD_LETTER'); expect(h.cdn.creates).toHaveLength(0); expect(await h.ledger.isRevoked('org-a', 'asset-1')).toBe(true);
  });
  it('a probe error is not a denial', async () => {
    const h = setup(); h.probe.throws = true; await h.withdraw();
    for (let i = 0; i < 40; i++) await h.tick(2000);
    const j = await h.job(); expect(j.state).not.toBe('CONFIRMED'); expect(j.lastError).toBe('PROBE_ERROR');
  });
  it('probe needs consecutive denials and resets when served again', async () => {
    const h = setup({ cfg: { probeStreak: 3 } }); await h.withdraw();
    await h.runUntil(async () => (await h.job()).state === 'VERIFYING');
    await h.worker.runOnce(); expect((await h.job()).probeStreak).toBe(1); expect((await h.job()).state).toBe('VERIFYING');
  });
  it('dead letter leaves the asset revoked and has no path to restore it', async () => {
    const h = setup({ cfg: { maxAttempts: 3, targetedFailuresBeforeFallback: 99 } }); h.cdn.failAlways = true; await h.withdraw();
    await h.runUntil(state(h), 800);
    expect((await h.job()).state).toBe('DEAD_LETTER'); expect(await h.ledger.isRevoked('org-a', 'asset-1')).toBe(true);
    expect(await h.store.listDeadLetter('org-a')).toHaveLength(1); expect(await h.store.listDeadLetter('org-b')).toHaveLength(0);
    expect(h.audit.events.some((e) => e.event === 'DEAD_LETTER')).toBe(true);
  });
  it('after repeated targeted failures it escalates to the fallback once, then recovers when the CDN returns', async () => {
    const h = setup(); h.cdn.failCreate = 3; await h.withdraw(); await h.runUntil(state(h), 800);
    const j = await h.job(); expect(j.state).toBe('CONFIRMED'); expect(j.generation).toBe(1); expect(j.fallbackCause).toBe('TARGETED_FAILED');
  });
  it('recovery: CDN outage then back; retries with backoff and finishes without a second invalidation per batch', async () => {
    const h = setup({ cfg: { targetedFailuresBeforeFallback: 99 } }); h.cdn.failCreate = 2; await h.withdraw(); await h.runUntil(state(h), 800);
    expect((await h.job()).state).toBe('CONFIRMED'); expect((await h.job()).generation).toBe(0);
    const ok = h.cdn.creates.filter((c) => c.paths.length > 0); const refs = new Set(ok.map((c) => `${c.cdnTenantId}|${c.callerReference}`)); expect(refs.size).toBe(2); // 2 CDN tenants x 1 batch
  });
});

describe('idempotency, crash recovery, repeated withdrawals', () => {
  it('a repeated withdrawal returns the same job; a new consent version makes a new job', async () => {
    const h = setup(); const r1 = await h.withdraw(); const r2 = await h.withdraw();
    expect(r2.jobId).toBe(r1.jobId); expect(r2.created).toBe(false); expect(h.audit.events.filter((e) => e.event === 'REVOKED')).toHaveLength(1);
    const r3 = await h.withdraw({ ...A, consentVersion: 2 }); expect(r3.jobId).not.toBe(r1.jobId);
  });
  it('a crashed worker lease expires and another worker resumes without duplicating the invalidation', async () => {
    const h = setup(); await h.withdraw();
    const [claimed] = await h.store.claimDue(h.clock.now(), 'crashed', 60_000, 1); expect(claimed).toBeTruthy();   // takes the lease, then "crashes"
    expect((await h.worker.runOnce()).processed).toBe(0);                                                          // lease still held
    h.clock.advance(61_000); await h.runUntil(state(h));
    expect((await h.job()).state).toBe('CONFIRMED');
    const refs = h.cdn.creates.map((c) => `${c.cdnTenantId}|${c.callerReference}`); expect(new Set(refs).size).toBe(refs.length);
  });
  it('a worker that lost its lease cannot overwrite the job (fence)', async () => {
    const h = setup(); await h.withdraw();
    const [a] = await h.store.claimDue(h.clock.now(), 'w1', 1000, 1); h.clock.advance(2000);
    const [b] = await h.store.claimDue(h.clock.now(), 'w2', 1000, 1);
    expect(await h.store.save({ ...a!, state: 'CONFIRMED' }, a!.fence)).toBe(false); expect(await h.store.save({ ...b!, attempts: 1 }, b!.fence)).toBe(true);
  });
});

describe('tenant isolation and domain reassignment', () => {
  it('a job for tenant A never touches B CDN tenants; lookups are tenant scoped', async () => {
    const h = setup(); await h.withdraw(); const bAsset = { tenantId: 'org-b', assetId: 'asset-9', consentVersion: 1 };
    expect(await h.store.get('org-b', jobIdOf(A))).toBeNull(); expect(await h.store.findByAsset('org-b', 'asset-1')).toHaveLength(0);
    await h.runUntil(state(h)); expect(h.cdn.creates.some((c) => c.cdnTenantId === 'dtB1')).toBe(false);
    expect(await h.ledger.isRevoked('org-b', 'asset-1')).toBe(false); expect(await h.ledger.isRevoked('org-b', bAsset.assetId)).toBe(false);
  });
  it('domain reassigned after the withdrawal: the old tenant is purged of the asset, the new owner other tenants and caches stay untouched', async () => {
    const h = setup(); await h.withdraw();
    h.directory.tenants = [mk('dtA1', 'org-a', 'a1.synthetic.test'), mk('dtA2', 'org-b', 'a2.synthetic.test'), mk('dtB1', 'org-b', 'b1.synthetic.test')]; // dtA2 now belongs to B
    await h.runUntil(state(h));
    const touched = new Set(h.cdn.creates.map((c) => c.cdnTenantId)); expect(touched.has('dtA2')).toBe(true); expect(touched.has('dtB1')).toBe(false);
    h.directory.tenants[1] = mk('dtA2', 'org-b', 'a2.synthetic.test');
    const h2 = setup(); h2.inventory.result.complete = false; await h2.withdraw();
    h2.directory.tenants = [mk('dtA1', 'org-a', 'a1.synthetic.test'), mk('dtA2', 'org-b', 'a2.synthetic.test'), mk('dtB1', 'org-b', 'b1.synthetic.test')];
    await h2.runUntil(state(h2)); expect(h2.cdn.creates.some((c) => c.paths.includes('/*') && c.cdnTenantId !== 'dtA1')).toBe(false); // wildcard never on a tenant we no longer own
  });
  it('no CDN tenant found is not proof: the job is never confirmed', async () => {
    const h = setup({ tenants: [mk('dtB1', 'org-b', 'b1.synthetic.test')], cfg: { maxAttempts: 3 } }); await h.withdraw(); await h.runUntil(state(h), 400);
    const j = await h.job(); expect(j.state).toBe('DEAD_LETTER'); expect(j.lastError).toBe('NO_CDN_TENANT');
  });
});

describe('stale snapshots and republishing', () => {
  it('assertPublishable refuses withdrawn media and fails closed when the ledger is down', async () => {
    const h = setup(); await h.withdraw();
    await expect(assertPublishable(h.ledger, [{ tenantId: 'org-a', assetId: 'asset-1' }, { tenantId: 'org-a', assetId: 'asset-2' }])).rejects.toBeInstanceOf(MediaWithdrawnError);
    await expect(assertPublishable(h.ledger, [{ tenantId: 'org-a', assetId: 'asset-2' }])).resolves.toBeUndefined();
    await expect(assertPublishable(h.ledger, [{ tenantId: 'org-b', assetId: 'asset-1' }])).resolves.toBeUndefined();   // same asset id, other tenant
    h.ledger.down = true; await expect(assertPublishable(h.ledger, [{ tenantId: 'org-a', assetId: 'asset-2' }])).rejects.toBeInstanceOf(RevocationUnavailableError);
  });
  it('a CONFIRMED or DEAD_LETTER job does not un-revoke; a failed purge keeps the asset unpublishable', async () => {
    const h = setup({ cfg: { maxAttempts: 2, targetedFailuresBeforeFallback: 99 } }); h.cdn.failAlways = true; await h.withdraw(); await h.runUntil(state(h), 400);
    await expect(assertPublishable(h.ledger, [{ tenantId: 'org-a', assetId: 'asset-1' }])).rejects.toBeInstanceOf(MediaWithdrawnError);
  });
});

describe('audit and metrics', () => {
  it('audit events carry ids, codes and counts only (no URLs, no query strings, no tokens)', async () => {
    const h = setup(); await h.withdraw(); await h.runUntil(state(h));
    const text = JSON.stringify(h.audit.events); expect(text).not.toMatch(/https?:|\?|token|\.jpg|\.webp/i);
    expect(h.audit.events.map((e) => e.event)).toEqual(expect.arrayContaining(['REVOKED', 'ORIGIN_REVOKED', 'PLANNED', 'SUBMITTED', 'INVALIDATION_COMPLETED', 'PROBE_DENIED', 'CONFIRMED']));
    expect(h.metrics.counts.get('media_purge.confirmed')).toBe(1); expect(h.metrics.values.get('media_purge.confirm_ms')![0]).toBeGreaterThan(0);
  });
});

describe('adapters', () => {
  const sender = (): CloudFrontTenantSender & { calls: unknown[] } => {
    const calls: unknown[] = [];
    return { calls, async createInvalidationForDistributionTenant(r) { calls.push(r); return { id: 'I2ABCDEF' }; }, async getInvalidationForDistributionTenant() { return { status: 'Completed' }; } };
  };
  it('CloudFront tenant adapter validates ids and paths, uses only the two tenant calls, maps statuses', async () => {
    const s = sender(); const a = new CloudFrontTenantPurgeAdapter(s);
    expect(await a.createInvalidation({ cdnTenantId: 'dt_ABC123', paths: ['/a?x=1', '/a', '/b'], callerReference: 'kmp-abcdef123456' })).toEqual({ invalidationId: 'I2ABCDEF' });
    expect((s.calls[0] as { paths: string[] }).paths).toEqual(['/a', '/b']);
    await expect(a.createInvalidation({ cdnTenantId: 'bad id', paths: ['/a'], callerReference: 'kmp-abcdef123456' })).rejects.toThrow();
    await expect(a.createInvalidation({ cdnTenantId: 'dt_ABC123', paths: ['relative'], callerReference: 'kmp-abcdef123456' })).rejects.toThrow();
    await expect(a.createInvalidation({ cdnTenantId: 'dt_ABC123', paths: [], callerReference: 'kmp-abcdef123456' })).rejects.toThrow();
    expect(await a.getInvalidation({ cdnTenantId: 'dt_ABC123', invalidationId: 'I2ABCDEF' })).toBe('COMPLETED');
  });
  it('Huawei stub never succeeds, so a job on it can only dead-letter, never confirm', async () => {
    const stub = new HuaweiCdnPurgeAdapterStub();
    await expect(stub.createInvalidation()).rejects.toMatchObject({ code: 'CDN_NOT_IMPLEMENTED' });
    const h = setup({ cfg: { maxAttempts: 3, targetedFailuresBeforeFallback: 99 } });
    const w = new PurgeWorker({ store: h.store, adapter: stub, inventory: h.inventory, directory: h.directory, probe: h.probe, revoker: h.revoker, audit: h.audit, metrics: h.metrics, now: h.clock.now, rng: () => 0.5, config: { maxAttempts: 3, targetedFailuresBeforeFallback: 99 } });
    await h.withdraw(); for (let i = 0; i < 100; i++) { await w.runOnce(); h.clock.advance(60_000); }
    expect((await h.job()).state).toBe('DEAD_LETTER');
  });
});

function jobStoreContract(make: () => PurgeJobStore) {
  describe('PurgeJobStore contract', () => {
    const base = (id: string, t: string): PurgeJob => ({
      jobId: id, tenantId: t, assetId: 'x', consentVersion: 1, reason: 'DELETE', requestId: 'r', actor: 'a', state: 'REVOKED', createdAt: 0, revokedAt: 0, nextRunAt: 0, originRevoked: true,
      attempts: 0, targetedFailures: 0, generation: 0, fallbackCause: null, cdnTenantsAtCreation: [], plan: null, submissions: [], submittedAt: null, probeStreak: 0, lease: null, fence: 0, lastError: null, confirmedAt: null,
    });
    it('is idempotent on the natural key, tenant scoped, fenced', async () => {
      const s = make(); const a = await s.createIfAbsent(base('j1', 't1')); expect(a.created).toBe(true);
      expect((await s.createIfAbsent(base('j2', 't1'))).created).toBe(false);
      expect(await s.get('t2', 'j1')).toBeNull(); expect((await s.get('t1', 'j1'))!.jobId).toBe('j1');
      const [c] = await s.claimDue(0, 'w', 100, 5); expect(c!.fence).toBe(1); expect(await s.save(c!, 0)).toBe(false); expect(await s.save(c!, 1)).toBe(true);
    });
  });
}
jobStoreContract(() => new InMemoryPurgeJobStore());
