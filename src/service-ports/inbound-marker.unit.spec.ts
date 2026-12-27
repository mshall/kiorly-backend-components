/**
 * P12-02-6: the inbound marker lease (design section 3.2, F15): CLAIMED(expiresAt) / DONE over the existing KvState store, keyed by providerRef,
 * 120 s claim TTL. Unit tests on an in-memory fake; synthetic provider refs.
 */
import { INBOUND_MARKER_CLAIM_TTL_MS, INBOUND_MARKER_DONE_TTL_MS, KvInboundMarkerStore } from './inbound-marker';

function mk(now0 = 1_000_000) {
  let clock = now0;
  const rows = new Map<string, { key: string; value: any; updatedAt: number }>();
  let tick = 0;
  const kvState = {
    create: jest.fn(async ({ data }: any) => { if (rows.has(data.key)) throw { code: 'P2002' }; rows.set(data.key, { ...data, updatedAt: ++tick }); return data; }),
    findUnique: jest.fn(async ({ where }: any) => { const r = rows.get(where.key); return r ? { ...r } : null; }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const r = rows.get(where.key);
      if (!r || (where.updatedAt !== undefined && r.updatedAt !== where.updatedAt)) return { count: 0 };
      if (where.value?.state && r.value?.state !== where.value.state) return { count: 0 };
      rows.set(where.key, { ...r, value: data.value ?? r.value, updatedAt: ++tick });
      return { count: 1 };
    }),
    deleteMany: jest.fn(async ({ where }: any) => { const had = rows.delete(where.key); return { count: had ? 1 : 0 }; }),
    upsert: jest.fn(async ({ where, create, update }: any) => { if (!rows.has(where.key)) rows.set(where.key, { ...create, updatedAt: ++tick }); else rows.set(where.key, { ...rows.get(where.key)!, value: update.value, updatedAt: ++tick }); return rows.get(where.key); }),
  };
  const store = new KvInboundMarkerStore({ kvState } as any, () => clock);
  return { store, kvState, rows, advance: (ms: number) => { clock += ms; }, now: () => clock };
}

describe('KvInboundMarkerStore: CLAIMED(expiresAt) / DONE, claim TTL 120 s', () => {
  it('uses a 120 s claim TTL and a 7-day DONE TTL', () => {
    expect(INBOUND_MARKER_CLAIM_TTL_MS).toBe(120_000);
    expect(INBOUND_MARKER_DONE_TTL_MS).toBe(7 * 24 * 3600_000);
  });
  it('first delivery claims; a duplicate while CLAIMED and live is IN_PROGRESS; never DONE; no second holder', async () => {
    const t = mk();
    await expect(t.store.claim('wamid.M1')).resolves.toEqual({ state: 'CLAIMED' });
    await expect(t.store.claim('wamid.M1')).resolves.toEqual({ state: 'IN_PROGRESS', expiresAt: t.now() + 120_000 });
    await expect(t.store.claim('wamid.M2')).resolves.toEqual({ state: 'CLAIMED' });
    expect(t.rows.size).toBe(2);
  });
  it('after DONE a duplicate gets DONE with the stored logId and the handler is not run (no new claim)', async () => {
    const t = mk();
    await t.store.claim('wamid.M1');
    await t.store.done('wamid.M1', 'ml_777');
    await expect(t.store.claim('wamid.M1')).resolves.toEqual({ state: 'DONE', logId: 'ml_777' });
    await expect(t.store.claim('wamid.M1')).resolves.toEqual({ state: 'DONE', logId: 'ml_777' });
  });
  it('CLAIMED and expired (crash): takeover succeeds once; the next caller is IN_PROGRESS', async () => {
    const t = mk();
    await t.store.claim('wamid.M1');
    t.advance(120_001);
    await expect(t.store.claim('wamid.M1')).resolves.toEqual({ state: 'CLAIMED' });
    await expect(t.store.claim('wamid.M1')).resolves.toEqual({ state: 'IN_PROGRESS', expiresAt: t.now() + 120_000 });
  });
  it('release after owner-down puts the key back to free: the retry is a first delivery', async () => {
    const t = mk();
    await t.store.claim('wamid.M1');
    await t.store.release('wamid.M1');
    await expect(t.store.claim('wamid.M1')).resolves.toEqual({ state: 'CLAIMED' });
  });
  it('DONE survives past the claim TTL (not re-claimable after 120 s), and frees after the DONE TTL', async () => {
    const t = mk();
    await t.store.claim('wamid.M1');
    await t.store.done('wamid.M1', 'ml_9');
    t.advance(121_000);
    await expect(t.store.claim('wamid.M1')).resolves.toEqual({ state: 'DONE', logId: 'ml_9' });
    t.advance(INBOUND_MARKER_DONE_TTL_MS + 1);
    await expect(t.store.claim('wamid.M1')).resolves.toEqual({ state: 'CLAIMED' });
  });
  it('read returns the live state or undefined when absent/expired', async () => {
    const t = mk();
    await expect(t.store.read('wamid.NONE')).resolves.toBeUndefined();
    await t.store.claim('wamid.M1');
    await expect(t.store.read('wamid.M1')).resolves.toEqual({ state: 'CLAIMED', expiresAt: t.now() + 120_000 });
    t.advance(120_001);
    await expect(t.store.read('wamid.M1')).resolves.toBeUndefined();
  });
});
