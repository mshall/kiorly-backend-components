import { OUTBOX_MAX_ATTEMPTS, backoffMs, backoffJitteredMs, outboxRelayConfig } from './outbox.service';
import { OUTBOX_LEASE_COLUMNS, newOutboxOwnerId, outboxLeaseSchemaError } from './outbox-claim';

describe('T9: backoff and relay configuration', () => {
  it('backoffMs values are unchanged (2,4,8,16,32,64,128,256 s then capped at 300 s)', () => {
    expect(OUTBOX_MAX_ATTEMPTS).toBe(8);
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000]);
  });

  it('backoffJitteredMs is equal jitter: within [base/2, base], capped at 300 s, deterministic with an injected rng', () => {
    const half = (rng: number) => {
      const fn = () => rng;
      return [
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 14].map((a) => backoffJitteredMs(a, fn)),
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 14].map((a) => backoffJitteredMs(a, fn)),
      ];
    };
    const [zeroA, zeroB] = half(0);
    expect(zeroA).toEqual(zeroB); // deterministic
    expect(zeroA).toEqual([500, 1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 150000, 150000]);
    const [one] = half(1);
    expect(one).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000]);
    const [mid] = half(0.5);
    expect(mid).toEqual([750, 1500, 3000, 6000, 12000, 24000, 48000, 96000, 192000, 225000, 225000]);
    for (let a = 0; a <= 12; a++) {
      for (const r of [0, 0.1, 0.37, 0.5, 0.99, 1]) {
        const base = backoffMs(a);
        const v = backoffJitteredMs(a, () => r);
        expect(v).toBeGreaterThanOrEqual(base / 2);
        expect(v).toBeLessThanOrEqual(base);
        expect(v).toBeLessThanOrEqual(300_000);
      }
    }
  });

  it('outboxRelayConfig defaults: mode off (today\'s path), 60 s lease, 45 s handler timeout, batch 10, concurrency 4, jitter on, max attempts 8', () => {
    expect(outboxRelayConfig({})).toEqual({ mode: 'off', leaseMs: 60_000, handlerTimeoutMs: 45_000, batchSize: 10, concurrency: 4, jitter: true, maxAttempts: 8, scope: 'handled', foreignCheckMs: 60_000 });
    expect(outboxRelayConfig({ OUTBOX_CLAIM_MODE: 'LEASE', OUTBOX_LEASE_MS: '90000', OUTBOX_HANDLER_TIMEOUT_MS: '30000', OUTBOX_BATCH_SIZE: '20', OUTBOX_CONCURRENCY: '2', OUTBOX_JITTER: 'off', OUTBOX_MAX_ATTEMPTS: '5' }))
      .toEqual({ mode: 'lease', leaseMs: 90_000, handlerTimeoutMs: 30_000, batchSize: 20, concurrency: 2, jitter: false, maxAttempts: 5, scope: 'handled', foreignCheckMs: 60_000 });
    expect(outboxRelayConfig({ OUTBOX_CLAIM_MODE: 'auto' }).mode).toBe('auto');
    // typo / bad values fail fast instead of silently enabling lease, and non-numeric sizes keep defaults
    expect(() => outboxRelayConfig({ OUTBOX_CLAIM_MODE: 'leese' })).toThrow(/OUTBOX_CLAIM_MODE must be one of off, lease, auto/);
    expect(outboxRelayConfig({ OUTBOX_LEASE_MS: 'soon', OUTBOX_CONCURRENCY: '0' })).toMatchObject({ leaseMs: 60_000, concurrency: 4 });
  });

  it('owner id is unique per relay instance; the schema error names the three columns and the migration action', () => {
    expect(newOutboxOwnerId()).not.toBe(newOutboxOwnerId());
    expect(OUTBOX_LEASE_COLUMNS).toEqual(['claimedBy', 'claimToken', 'leaseExpiresAt']);
    const msg = outboxLeaseSchemaError(['claimedBy', 'claimToken', 'leaseExpiresAt']);
    expect(msg).toContain('OUTBOX_CLAIM_MODE=lease');
    expect(msg).toContain('claimedBy, claimToken, leaseExpiresAt');
    expect(msg).toMatch(/migration/);
  });
});
