/**
 * P12-02-6: HELD inbound relay feeder, release/cancel, duplicate reconcile, held sweep, encryption at rest and scrub.
 * In-memory fake Prisma only; synthetic phone/text. Red-first: `./inbound-relay` does not exist on the base.
 */
import { OutboxCancelledError } from '../outbox/outbox-retry-policy';
import { verifyWebhook } from '@kiorly/contracts';
import { addressHash } from '../common/privacy-hash';
import { CommsService } from './comms.service';
import {
  decodeInboundRelayPayload, encodeInboundRelayPayload, InboundRelayService, INBOUND_RELAY_DEAD_SCRUB_MS,
  INBOUND_RELAY_HOLD_MS, INBOUND_RELAY_TYPE, MESSAGING_INBOUND_RECEIVED, ROUTER_CLAIMED_REASON, scrubInboundRelayPayload,
  type InboundRelayPayload,
} from './inbound-relay';

const PHONE = '+201000000123';
const TEXT = 'synthetic secret body 4242';
const m = (over: Record<string, unknown> = {}) => ({ channel: 'WHATSAPP' as const, from: PHONE, text: TEXT, providerRef: 'wamid.RELAY.FIXTURE.1', ...over });

function mkStore(opts: { callbackUrl?: string | null } = {}) {
  let seq = 0;
  const rows: any[] = [];
  const nowDate = () => new Date(Date.now());
  const outboxEvent = {
    createMany: jest.fn(async ({ data, skipDuplicates }: any) => {
      let count = 0;
      for (const d of data) {
        if (skipDuplicates && d.dedupeKey && rows.some((r) => r.dedupeKey === d.dedupeKey)) continue;
        rows.push({ id: `ob_${++seq}`, aggregateType: 'MessageLog', aggregateId: 'ml_1', target: 'INTERNAL', status: 'PENDING', attempts: 0, lastError: null, createdAt: nowDate(), sentAt: null, ...d });
        count++;
      }
      return { count };
    }),
    findUnique: jest.fn(async ({ where }: any) => (where.dedupeKey !== undefined ? rows.find((r) => r.dedupeKey === where.dedupeKey) ?? null : rows.find((r) => r.id === where.id) ?? null)),
    findMany: jest.fn(async ({ where, orderBy, take, cursor, skip }: any) => {
      let out = rows.filter((r) => (!where.type || r.type === where.type) && (!where.status || r.status === where.status) && (!where.createdAt?.lt || r.createdAt < where.createdAt.lt));
      if (orderBy?.id === 'asc') out = [...out].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      if (cursor?.id) { const i = out.findIndex((r) => r.id === cursor.id); if (i >= 0) out = out.slice(i + (skip ?? 0)); }
      if (take !== undefined) out = out.slice(0, take);
      return out;
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      let count = 0;
      for (const r of rows) {
        if (where.id !== undefined && r.id !== where.id) continue;
        if (typeof where.status === 'string' && r.status !== where.status) continue;
        if (where.status?.in && !where.status.in.includes(r.status)) continue;
        Object.assign(r, data); count++;
      }
      return { count };
    }),
  };
  const prisma: any = { outboxEvent, commsProductConfig: { findUnique: jest.fn(async () => (opts.callbackUrl ? { callbackUrl: opts.callbackUrl } : null)) } };
  return { prisma, rows, outboxEvent };
}
function mkService(store: ReturnType<typeof mkStore>, over: Record<string, unknown> = {}) {
  const post = jest.fn(async (_m?: any, _meta?: any) => undefined);
  const decide = jest.fn(async () => ({ claim: false }));
  const svc = new InboundRelayService({ prisma: store.prisma, modeOf: () => 'real', post, decide, ...over });
  return { svc, post, decide };
}

describe('inbound relay payload: encrypted at rest in real mode, plaintext only in mock', () => {
  it('real mode: the row holds ciphertext only; decode at delivery gives the original; scrub leaves no phone, text or ciphertext', () => {
    const p = encodeInboundRelayPayload({ logId: 'ml_1', ...m() }, { held: true, mode: 'real' });
    expect(p.type).toBe(MESSAGING_INBOUND_RECEIVED);
    expect(p.eventId).toBe('inbound:wamid.RELAY.FIXTURE.1');
    expect(typeof p.dataEnc).toBe('string');
    expect(p.data).toBeUndefined();
    const asStored = JSON.stringify(p);
    expect(asStored).not.toContain(PHONE);
    expect(asStored).not.toContain(TEXT);
    expect(decodeInboundRelayPayload(p)).toMatchObject({ logId: 'ml_1', channel: 'WHATSAPP', from: PHONE, text: TEXT, providerRef: 'wamid.RELAY.FIXTURE.1' });
    const s = scrubInboundRelayPayload(p);
    const after = JSON.stringify(s);
    expect(s.scrubbed).toBe(true);
    expect(after).not.toContain(PHONE); expect(after).not.toContain(TEXT); expect(after).not.toContain(p.dataEnc!);
    expect(decodeInboundRelayPayload(s)).toBeNull();
  });
  it('mock mode may carry plaintext for TEST; decode is the same message; a scrubbed payload has nothing to decode', () => {
    const p = encodeInboundRelayPayload({ logId: 'ml_1', ...m() }, { held: false, mode: 'mock' });
    expect(p.data).toMatchObject({ from: PHONE, text: TEXT });
    expect(decodeInboundRelayPayload(p)).toMatchObject({ logId: 'ml_1', from: PHONE, text: TEXT });
    expect(decodeInboundRelayPayload(scrubInboundRelayPayload(p))).toBeNull();
  });
});

describe('HELD relay feeder lifecycle (fake store)', () => {
  it('hold: no row when the marketplace product has no callbackUrl (count-only warn, never recipient/text)', async () => {
    const store = mkStore({ callbackUrl: null });
    const warn = jest.fn();
    const { svc } = mkService(store, { logger: { warn } });
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    expect(store.rows).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).not.toContain(PHONE);
  });
  it('hold: one HELD row with dedupeKey = providerRef, a 120 s nextAttemptAt, target PRODUCT:marketplace; a second hold adds nothing', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/api/v1/comms/callback' });
    const { svc } = mkService(store);
    const before = Date.now();
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    expect(store.rows).toHaveLength(1);
    const r = store.rows[0];
    expect(r).toMatchObject({ type: INBOUND_RELAY_TYPE, aggregateType: 'MessageLog', aggregateId: 'ml_1', target: 'PRODUCT:marketplace', status: 'PENDING', dedupeKey: 'wamid.RELAY.FIXTURE.1', attempts: 0 });
    expect((r.payload as InboundRelayPayload).held).toBe(true);
    expect(r.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(INBOUND_RELAY_HOLD_MS - 50);
    expect(r.nextAttemptAt.getTime() - before).toBeLessThanOrEqual(INBOUND_RELAY_HOLD_MS + 1000);
    expect(JSON.stringify(r.payload)).not.toContain(PHONE);
    expect(JSON.stringify(r.payload)).not.toContain(TEXT);
  });
  it('afterRouters, no claim: releases the HELD row (held false, nextAttemptAt now, still one row, PENDING)', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc } = mkService(store);
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    await svc.afterRouters(m(), { id: 'ml_1' }, false);
    expect(store.rows).toHaveLength(1);
    expect((store.rows[0].payload as InboundRelayPayload).held).toBe(false);
    expect(store.rows[0].status).toBe('PENDING');
    expect(store.rows[0].nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + 50);
    expect(store.rows[0].attempts).toBe(0);
  });
  it('afterRouters, router claimed: cancels as DEAD ROUTER_CLAIMED, scrubbed, attempts untouched (completion, not a failed attempt)', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc } = mkService(store);
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    await svc.afterRouters(m(), { id: 'ml_1' }, true);
    const r = store.rows[0];
    expect(r.status).toBe('DEAD');
    expect(r.lastError).toBe(ROUTER_CLAIMED_REASON);
    expect(r.attempts).toBe(0);
    expect((r.payload as InboundRelayPayload).scrubbed).toBe(true);
    expect(JSON.stringify(r.payload)).not.toContain(PHONE);
    expect(JSON.stringify(r.payload)).not.toContain(TEXT);
  });
  it('afterRouters leaves a SENT/DEAD row alone; a router claim still cancels a row a concurrent duplicate released early', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc } = mkService(store);
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    await svc.afterRouters(m(), { id: 'ml_1' }, false);
    store.rows[0].status = 'SENT';
    const snapshot = JSON.stringify(store.rows[0]);
    await svc.afterRouters(m(), { id: 'ml_1' }, true);
    expect(JSON.stringify(store.rows[0])).toBe(snapshot);

    const s2 = mkStore({ callbackUrl: 'https://product.example/cb' });
    const p2 = mkService(s2);
    await p2.svc.hold(s2.prisma, m(), { id: 'ml_2' });
    await p2.svc.afterRouters(m(), { id: 'ml_2' }, false); // released early by a duplicate
    expect((s2.rows[0].payload as InboundRelayPayload).held).toBe(false);
    await p2.svc.afterRouters(m(), { id: 'ml_2' }, true); // the original routers claim it
    expect(s2.rows[0]).toMatchObject({ status: 'DEAD', lastError: ROUTER_CLAIMED_REASON });
    expect((s2.rows[0].payload as InboundRelayPayload).scrubbed).toBe(true);
  });
});

describe('onDuplicate: re-run the release step without running routers again', () => {
  it('a HELD row with no router claim is released (exactly one row)', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc, decide } = mkService(store);
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    await svc.onDuplicate(m(), { id: 'ml_1' });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(store.rows).toHaveLength(1);
    expect((store.rows[0].payload as InboundRelayPayload).held).toBe(false);
    expect(store.rows[0].status).toBe('PENDING');
  });
  it('a HELD row with a router claim is cancelled ROUTER_CLAIMED and scrubbed', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc, decide } = mkService(store);
    decide.mockResolvedValue({ claim: true });
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    await svc.onDuplicate(m(), { id: 'ml_1' });
    expect(store.rows[0]).toMatchObject({ status: 'DEAD', lastError: ROUTER_CLAIMED_REASON });
    expect((store.rows[0].payload as InboundRelayPayload).scrubbed).toBe(true);
  });
  it('a released row is left alone on duplicate (no second enqueue, no decision)', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc, decide } = mkService(store);
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    await svc.afterRouters(m(), { id: 'ml_1' }, false);
    const snap = JSON.stringify(store.rows[0]);
    await svc.onDuplicate(m(), { id: 'ml_1' });
    expect(JSON.stringify(store.rows[0])).toBe(snap);
    expect(decide).not.toHaveBeenCalled();
  });
  it('cut-over missing row: evaluated by wouldRoute and relayed once when no router would claim it (non-held, immediate); 0 duplicates on repeat', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc, decide } = mkService(store);
    await svc.onDuplicate(m(), { id: 'ml_old' });
    await svc.onDuplicate(m(), { id: 'ml_old' });
    expect(decide).toHaveBeenCalledTimes(1); // the second duplicate finds the released row and is left alone (routers not run again)
    expect(store.rows).toHaveLength(1);
    expect((store.rows[0].payload as InboundRelayPayload).held).toBe(false);
    expect(store.rows[0].nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + 50);
  });
  it('cut-over missing row with a router claim: no relay row', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc, decide } = mkService(store);
    decide.mockResolvedValue({ claim: true });
    await svc.onDuplicate(m(), { id: 'ml_old' });
    expect(store.rows).toHaveLength(0);
  });
});

describe('deliver: the relay handler is the sweeper and never posts a HELD row unchecked', () => {
  it('sweeping a crashed HELD row: wouldRoute says a router claims → cancel ROUTER_CLAIMED, scrubbed, no post, OutboxCancelledError', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc, post, decide } = mkService(store);
    decide.mockResolvedValue({ claim: true });
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    const row = store.rows[0];
    await expect(svc.deliver({ id: row.id, payload: row.payload })).rejects.toBeInstanceOf(OutboxCancelledError);
    expect(post).not.toHaveBeenCalled();
    expect(row.status).toBe('DEAD');
    expect(row.lastError).toBe(ROUTER_CLAIMED_REASON);
    expect(row.attempts).toBe(0);
    expect((row.payload as InboundRelayPayload).scrubbed).toBe(true);
  });
  it('sweeping a crashed HELD row with no router claim posts the decrypted plaintext at delivery, then scrubs the row', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc, post, decide } = mkService(store);
    decide.mockResolvedValue({ claim: false });
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    const row = store.rows[0];
    await svc.deliver({ id: row.id, payload: row.payload });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toMatchObject({ logId: 'ml_1', channel: 'WHATSAPP', from: PHONE, text: TEXT });
    expect((row.payload as InboundRelayPayload).scrubbed).toBe(true);
    expect(JSON.stringify(row.payload)).not.toContain(PHONE);
  });
  it('a released row posts without re-evaluating wouldRoute; a scrubbed redelivery is a no-op; a failed post leaves the payload intact', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc, post, decide } = mkService(store);
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    await svc.afterRouters(m(), { id: 'ml_1' }, false);
    const row = store.rows[0];
    await svc.deliver({ id: row.id, payload: row.payload });
    expect(decide).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
    const scrubbed = row.payload;
    await svc.deliver({ id: row.id, payload: scrubbed });
    expect(post).toHaveBeenCalledTimes(1);

    const s2 = mkStore({ callbackUrl: 'https://product.example/cb' });
    const p2 = mkService(s2);
    await p2.svc.hold(s2.prisma, m(), { id: 'ml_2' });
    await p2.svc.afterRouters(m(), { id: 'ml_2' }, false);
    p2.post.mockRejectedValueOnce(new Error('callback 500'));
    await expect(p2.svc.deliver({ id: s2.rows[0].id, payload: s2.rows[0].payload })).rejects.toThrow('callback 500');
    expect((s2.rows[0].payload as InboundRelayPayload).scrubbed).not.toBe(true);
    expect(decodeInboundRelayPayload(s2.rows[0].payload)).not.toBeNull();
  });
});

describe('scrubDead: DEAD relay rows are scrubbed after 7 days, never other types or younger rows', () => {
  it('scrubs only old DEAD inbound relay rows and is idempotent', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc } = mkService(store);
    const now = Date.now();
    await svc.hold(store.prisma, m({ providerRef: 'wamid.OLD' }), { id: 'ml_old' });
    await svc.hold(store.prisma, m({ providerRef: 'wamid.YOUNG' }), { id: 'ml_young' });
    await svc.hold(store.prisma, m({ providerRef: 'wamid.OTHER' }), { id: 'ml_other' });
    const [old, young, other] = store.rows;
    old.status = 'DEAD'; old.createdAt = new Date(now - INBOUND_RELAY_DEAD_SCRUB_MS - 60_000);
    young.status = 'DEAD'; young.createdAt = new Date(now - INBOUND_RELAY_DEAD_SCRUB_MS + 60_000);
    other.status = 'DEAD'; other.createdAt = new Date(now - INBOUND_RELAY_DEAD_SCRUB_MS - 60_000); other.type = 'comms.status_callback';
    await expect(svc.scrubDead(new Date(now))).resolves.toBe(1);
    expect((old.payload as InboundRelayPayload).scrubbed).toBe(true);
    expect((young.payload as InboundRelayPayload).scrubbed).not.toBe(true);
    expect((other.payload as InboundRelayPayload).scrubbed).not.toBe(true);
    await expect(svc.scrubDead(new Date(now))).resolves.toBe(0);
  });

  it('F1 (PII at rest): more than 200 already-scrubbed DEAD rows ahead never starve an unscubbed row behind them', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc } = mkService(store);
    const now = Date.now();
    const old = new Date(now - INBOUND_RELAY_DEAD_SCRUB_MS - 60_000);
    // 205 ROUTER_CLAIMED-style rows: already scrubbed, DEAD, old. Ids sort BEFORE the single unscrubbed row.
    for (let i = 0; i < 205; i++) {
      store.rows.push({ id: `dead_${String(i).padStart(3, '0')}`, type: INBOUND_RELAY_TYPE, aggregateType: 'MessageLog', aggregateId: `ml_${i}`, target: 'PRODUCT:marketplace', status: 'DEAD', attempts: 0, lastError: ROUTER_CLAIMED_REASON, createdAt: old, sentAt: null, dedupeKey: `wamid.DEAD.${i}`, nextAttemptAt: old, payload: { product: 'marketplace', eventId: `inbound:wamid.DEAD.${i}`, type: MESSAGING_INBOUND_RECEIVED, held: false, scrubbed: true } });
    }
    const raw = encodeInboundRelayPayload({ logId: 'ml_late', ...m({ providerRef: 'wamid.LATE.UNSCRUBBED' }) }, { held: false, mode: 'real' });
    expect(JSON.stringify(raw)).not.toContain(PHONE); // ciphertext still holds PII at rest until scrubbed
    store.rows.push({ id: 'zzz_unscrubbed', type: INBOUND_RELAY_TYPE, aggregateType: 'MessageLog', aggregateId: 'ml_late', target: 'PRODUCT:marketplace', status: 'DEAD', attempts: 8, lastError: 'callback 503', createdAt: old, sentAt: null, dedupeKey: 'wamid.LATE.UNSCRUBBED', nextAttemptAt: old, payload: raw });
    const updateCallsBefore = store.outboxEvent.updateMany.mock.calls.length;
    await expect(svc.scrubDead(new Date(now))).resolves.toBe(1);
    const late = store.rows.find((r) => r.id === 'zzz_unscrubbed');
    expect((late.payload as InboundRelayPayload).scrubbed).toBe(true);
    expect((late.payload as InboundRelayPayload).dataEnc).toBeUndefined();
    expect(JSON.stringify(late.payload)).not.toContain(PHONE);
    expect(store.outboxEvent.updateMany.mock.calls.length - updateCallsBefore).toBe(1); // only the unscubbed row was updated; the 205 scrubbed rows were paged past
    await expect(svc.scrubDead(new Date(now))).resolves.toBe(0);
  });
});

describe('F2 channel scope and default-OFF gate of the relay service', () => {
  it('handles only WHATSAPP: hold, afterRouters and onDuplicate create no relay row for EMAIL/SMS/PUSH even with a callbackUrl', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc, decide } = mkService(store);
    expect(svc.handles('WHATSAPP')).toBe(true);
    expect(svc.handles('EMAIL')).toBe(false);
    expect(svc.handles('SMS')).toBe(false);
    expect(svc.handles('PUSH')).toBe(false);
    for (const [channel, from] of [['EMAIL', 'synthetic@example.test'], ['SMS', '+201000000333'], ['PUSH', 'tok-synthetic']] as const) {
      const msg = m({ channel, from, providerRef: `inbound.${channel}.FIXTURE.1` });
      await svc.hold(store.prisma, msg, { id: `ml_${channel}` });
      await svc.onDuplicate(msg, { id: `ml_${channel}` });
    }
    expect(store.rows).toHaveLength(0);
    expect(decide).not.toHaveBeenCalled();
    expect(store.prisma.commsProductConfig.findUnique).not.toHaveBeenCalled();
  });
  it('an explicit enabled() gate returning false makes hold and onDuplicate no-ops (belt and braces with the CommsService boot gate)', async () => {
    const store = mkStore({ callbackUrl: 'https://product.example/cb' });
    const { svc, decide } = mkService(store, { enabled: () => false });
    await svc.hold(store.prisma, m(), { id: 'ml_1' });
    await svc.onDuplicate(m(), { id: 'ml_1' });
    expect(store.rows).toHaveLength(0);
    expect(decide).not.toHaveBeenCalled();
  });
});

describe('default wouldRoute decision inside the relay (no test seam)', () => {
  it('replyRouting false → the router would not claim → a crashed HELD row is swept and posted; replyRouting true → cancelled ROUTER_CLAIMED', async () => {
    const mkWithComm = (replyRouting: boolean) => {
      const store = mkStore({ callbackUrl: 'https://product.example/cb' });
      store.prisma.communication = { findFirst: jest.fn(async () => ({ id: 'kx_cm_1', product: 'marketplace', orgId: 'org_1', recipientRef: 'pat_1', contactHashes: [addressHash(PHONE)], dryRun: false, attempts: [{ channel: 'WHATSAPP', status: 'SENT', at: new Date(Date.now() - 60_000) }] })) };
      store.prisma.commsProductConfig.findUnique = jest.fn(async ({ where }: any) => (where.product === 'marketplace' ? { callbackUrl: 'https://product.example/cb', replyRouting } : null));
      return store;
    };
    const noClaim = mkWithComm(false);
    const p1 = mkService(noClaim, { decide: undefined });
    await p1.svc.hold(noClaim.prisma, m(), { id: 'ml_1' });
    const r1 = noClaim.rows[0];
    await p1.svc.deliver({ id: r1.id, payload: r1.payload });
    expect(p1.post).toHaveBeenCalledTimes(1);
    expect((r1.payload as InboundRelayPayload).scrubbed).toBe(true);

    const claimed = mkWithComm(true);
    const p2 = mkService(claimed, { decide: undefined });
    await p2.svc.hold(claimed.prisma, m(), { id: 'ml_2' });
    const r2 = claimed.rows[0];
    await expect(p2.svc.deliver({ id: r2.id, payload: r2.payload })).rejects.toBeInstanceOf(OutboxCancelledError);
    expect(p2.post).not.toHaveBeenCalled();
    expect(r2).toMatchObject({ status: 'DEAD', lastError: ROUTER_CLAIMED_REASON, attempts: 0 });
    expect((r2.payload as InboundRelayPayload).scrubbed).toBe(true);
  });
});

describe('CommsService.postInboundRelay: signed MessagingInboundReceived envelope on the product base callbackUrl', () => {
  const SECRET = 'synthetic-callback-secret-for-test';
  const ORIGINAL = process.env.TEST_INBOUND_RELAY_CALLBACK_SECRET;
  const fetchSpy = jest.fn();
  beforeAll(() => { process.env.TEST_INBOUND_RELAY_CALLBACK_SECRET = SECRET; (global as any).fetch = fetchSpy; });
  afterAll(() => { if (ORIGINAL === undefined) delete process.env.TEST_INBOUND_RELAY_CALLBACK_SECRET; else process.env.TEST_INBOUND_RELAY_CALLBACK_SECRET = ORIGINAL; });
  beforeEach(() => fetchSpy.mockReset());

  const svc = () => new CommsService({ commsProductConfig: { findUnique: async () => ({ callbackUrl: 'https://product.example/api/v1/comms/callback', callbackSecretRef: 'env:TEST_INBOUND_RELAY_CALLBACK_SECRET', callbackSecretEnc: null }) } } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  it('posts the decrypted message at delivery time, signed with the product secret; the envelope verifies and carries no ciphertext', async () => {
    fetchSpy.mockResolvedValue({ ok: true, status: 200 });
    const msg = { logId: 'ml_1', ...m() };
    await (svc() as any).postInboundRelay(msg, { eventId: 'inbound:wamid.RELAY.FIXTURE.1', product: 'marketplace' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://product.example/api/v1/comms/callback');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Kiorly-Event-Id']).toBe('inbound:wamid.RELAY.FIXTURE.1');
    expect(headers['X-Kiorly-Event']).toBe(MESSAGING_INBOUND_RECEIVED);
    const body = init.body as string;
    expect(verifyWebhook({ secret: SECRET, body, timestamp: headers['X-Kiorly-Timestamp'], signature: headers['X-Kiorly-Signature'] })).toEqual({ ok: true });
    const j = JSON.parse(body);
    expect(j).toMatchObject({ eventId: 'inbound:wamid.RELAY.FIXTURE.1', type: MESSAGING_INBOUND_RECEIVED, aggregateType: 'MessageLog', aggregateId: 'ml_1', data: { logId: 'ml_1', channel: 'WHATSAPP', from: PHONE, text: TEXT, providerRef: 'wamid.RELAY.FIXTURE.1' } });
    expect(body).not.toContain('dataEnc');
  });
  it('a non-2xx answer throws so the outbox retries; a missing callback secret throws instead of posting unsigned', async () => {
    fetchSpy.mockResolvedValue({ ok: false, status: 503 });
    await expect((svc() as any).postInboundRelay({ logId: 'ml_1', ...m() }, { eventId: 'e', product: 'marketplace' })).rejects.toThrow('inbound relay callback 503');
    const noSecret = new CommsService({ commsProductConfig: { findUnique: async () => ({ callbackUrl: 'https://product.example/cb' }) } } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    await expect((noSecret as any).postInboundRelay({ logId: 'ml_1', ...m() }, { eventId: 'e', product: 'marketplace' })).rejects.toThrow('inbound relay callback not configured');
  });
});
