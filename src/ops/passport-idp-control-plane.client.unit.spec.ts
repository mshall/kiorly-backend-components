import { describe, expect, it, jest } from '@jest/globals';
import { PassportIdpControlPlaneClient } from './passport-idp-control-plane.client';

describe('PassportIdpControlPlaneClient', () => {
  it('caches listConfigs within TTL', async () => {
    let calls = 0;
    const fetchImpl = jest.fn(async (url: string) => {
      calls++;
      expect(url).toContain('/api/v1/idp/configs');
      return new Response(JSON.stringify({ configs: [{ id: 'IDPCFG-1', provider: 'cognito', revision: 1, state: 'DRAFT', configDigest: 'd', makerSub: null, checkerSub: null, updatedAt: 't' }] }), { status: 200 });
    });
    const client = new PassportIdpControlPlaneClient().withFetch(fetchImpl as unknown as typeof fetch);
    const bearer = 'test-operator-token';
    const a = await client.listConfigs(bearer, 'cache-key');
    const b = await client.listConfigs(bearer, 'cache-key');
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(calls).toBe(1);
    client.invalidateLifecycleCache('cache-key');
    await client.listConfigs(bearer, 'cache-key');
    expect(calls).toBe(2);
  });

  it('FINAL-GAP-09: migration client methods hit Passport paths (no local Maps)', async () => {
    const seen: string[] = [];
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${url}`);
      return new Response(JSON.stringify({ ok: true, jobs: [], secretsIncluded: false }), { status: 200 });
    });
    const client = new PassportIdpControlPlaneClient().withFetch(fetchImpl as unknown as typeof fetch);
    const bearer = 'op-token';
    await client.providerManagement(bearer);
    await client.migrationReadiness(bearer);
    await client.listMigrationJobs(bearer);
    await client.getMigrationJob(bearer, 'MIGJ-1');
    await client.createSyntheticCohort(bearer, { count: 1 });
    await client.createMigrationJob(bearer, { cohortId: 'IDPCOH-1' });
    await client.migrationPreview(bearer, 'MIGJ-1');
    await client.migrationExecute(bearer, 'MIGJ-1', { approvalId: 'IDPAPR-1' });
    await client.migrationResume(bearer, 'MIGJ-1', { approvalId: 'IDPAPR-1' });
    await client.migrationRetry(bearer, 'MIGJ-1', { approvalId: 'IDPAPR-1' });
    await client.migrationReconcile(bearer, 'MIGJ-1', { canonicalSub: 's1' });
    await client.migrationRollback(bearer, 'MIGJ-1', { approvalId: 'IDPAPR-1' });
    await client.migrationHistory(bearer, 'MIGJ-1');
    await client.migrationEvidence(bearer, 'MIGJ-1');
    expect(seen.some((s) => s.includes('/provider-management'))).toBe(true);
    expect(seen.some((s) => s.includes('/migration/readiness'))).toBe(true);
    expect(seen.some((s) => s.includes('/migration/jobs'))).toBe(true);
    expect(seen.some((s) => s.includes('/preview'))).toBe(true);
    expect(seen.some((s) => s.includes('/evidence'))).toBe(true);
    expect(seen.join('\n')).not.toMatch(/password|otp|refresh_token|recovery/i);
  });
});