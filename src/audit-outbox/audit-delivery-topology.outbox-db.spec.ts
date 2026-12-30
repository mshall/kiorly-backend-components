/**
 * P12-19 B4 gate 1 (docs/AUDIT_OUTBOX.md "Pre-activation gates"): delivery topology, end to end on a REAL PostgreSQL.
 *
 * Defect found by review: a producer-side `CrossDbEvents.processAll` (no subscription for `xdb.audit.recorded.v1`) claimed the audit row, found no subscriber and walked it
 * toward DEAD ("no subscriber for xdb.audit.recorded.v1"); the monolith `OutboxService` with the default `handled` scope leaves it PENDING. The fix under test:
 * `XDB_SUBSCRIPTION_ONLY_TYPES` + `CrossDbEvents.unsubscribedOnlyTypes()` make the xdb pass skip (claim, fail, expire) rows of a subscription-only type unless THIS process holds the subscription.
 *
 * Matrix: topology SINGLE (one shared database, two processes) and SPLIT (three databases) x profile tenant and actor x claim mode off and lease.
 * Producer: real `withAuditOutbox` on a real PrismaService, written inside a business transaction. Producer-side process: CrossDbEvents present, no subscription.
 * Owner-side process: `registerAuditOwner`. Not covered here (UNVERIFIED): physical multi-server transport, kill/restart/replay (P12-20 extends `audit-delivery.testutil.ts`).
 *
 * Private databases on a private container (AUDIT_TEST_ADMIN_URL, else OUTBOX_TEST_ADMIN_URL, else the local cluster on 5433); created and dropped here. Never TEST, never LIVE.
 * Run: npm run test:outbox-db -- audit-delivery-topology
 */
import { Logger } from '@nestjs/common';
import { AUDIT_RECORDED_EVENT, AuditProfileName } from './audit-event.contract';
import { AuditDeliveryRig, ClaimMode, RelayInstance, Topology } from './audit-delivery.testutil';

const ADMIN_URL = process.env.AUDIT_TEST_ADMIN_URL ?? process.env.OUTBOX_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';
const OTHER_XDB = 'xdb.other.recorded.v1';

beforeEach(() => { jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined); jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());

const MATRIX: Array<[Topology, AuditProfileName, ClaimMode]> = [];
for (const t of ['SINGLE', 'SPLIT'] as const) for (const p of ['tenant', 'actor'] as const) for (const m of ['off', 'lease'] as const) MATRIX.push([t, p, m]);

describe.each(MATRIX)('audit delivery topology %s, profile %s, claim mode %s', (topology, profile, claimMode) => {
  let rig: AuditDeliveryRig; let producerSide: RelayInstance; let ownerSide: RelayInstance;
  beforeAll(async () => {
    rig = await AuditDeliveryRig.create({ adminUrl: ADMIN_URL, topology, profile, claimMode, maxAttempts: 3 });
    producerSide = await rig.instance('producer-side', { subscribed: false });
    ownerSide = await rig.instance('owner-side', { subscribed: true });
  });
  afterAll(async () => { await rig?.close(); });
  beforeEach(async () => { await rig.reset(); });

  it('a process with no subscription never claims, attempts or fails an audit row: it stays PENDING, attempts 0, no error, however many passes (kills the DEAD walk)', async () => {
    const prod = rig.producer();
    await prod.write(1);
    const [before] = await rig.outboxRows(AUDIT_RECORDED_EVENT);
    expect(before).toMatchObject({ status: 'PENDING', attempts: 0, target: 'DB:PLATFORM' });
    expect(producerSide.crossDb.unsubscribedOnlyTypes()).toEqual([AUDIT_RECORDED_EVENT]);
    for (let i = 0; i < 6; i++) {
      await producerSide.processAll(); await producerSide.processBatch(); await rig.makeDue();
      const [r] = await rig.outboxRows(AUDIT_RECORDED_EVENT);
      expect({ status: r.status, attempts: r.attempts, lastError: r.lastError, claimedBy: r.claimedBy, leaseExpiresAt: r.leaseExpiresAt }).toEqual({ status: 'PENDING', attempts: 0, lastError: null, claimedBy: null, leaseExpiresAt: null });
    }
    expect(await rig.ownerAuditRows()).toHaveLength(0); expect(await rig.ownerInboxRows()).toHaveLength(0);
  });

  it('end to end: producer write, the unsubscribed process leaves it, the owner-side relay delivers it: SENT once, InboxEvent PROCESSED, owner AuditLog row equals the producer row, local AuditLog empty', async () => {
    const prod = rig.producer();
    const written = await prod.write(2);
    await producerSide.processAll(); await rig.makeDue();
    const out = await ownerSide.processAll();
    expect(Object.values(out).reduce((a, r) => a + r.sent, 0)).toBe(1);
    const [row] = await rig.outboxRows(AUDIT_RECORDED_EVENT);
    expect(row).toMatchObject({ status: 'SENT', attempts: 1, lastError: null });
    const inbox = await rig.ownerInboxRows();
    expect(inbox).toHaveLength(1); expect(inbox[0]).toMatchObject({ consumer: 'audit-owner', sourceDb: 'MARKETPLACE', type: AUDIT_RECORDED_EVENT, status: 'PROCESSED' });
    const owner = await rig.ownerAuditRows();
    expect(owner).toEqual([written]); // every column, id and createdAt unchanged
    if (topology === 'SPLIT') expect(await rig.localAuditCount()).toBe(0); // SINGLE: producer and owner share the table, so only SPLIT can show the producer database stayed empty
    // a later pass by either process is a no-op
    await producerSide.processAll(); await ownerSide.processAll();
    expect(await rig.ownerAuditRows()).toHaveLength(1); expect((await rig.outboxRows(AUDIT_RECORDED_EVENT))[0].attempts).toBe(1);
  });

  it('both processes relaying at the same time over 24 audit rows: every row is delivered exactly once by the owner side, none is ever attempted by the unsubscribed side', async () => {
    const prod = rig.producer();
    for (let i = 0; i < 24; i++) await prod.write(100 + i);
    for (let round = 0; round < 4; round++) { await Promise.all([producerSide.processAll(10), ownerSide.processAll(10), producerSide.processAll(10), ownerSide.processAll(10)]); await rig.makeDue(); }
    const rows = await rig.outboxRows(AUDIT_RECORDED_EVENT);
    expect(rows).toHaveLength(24);
    expect(rows.every((r) => r.status === 'SENT' && r.attempts === 1 && r.lastError === null)).toBe(true);
    expect(await rig.ownerAuditRows()).toHaveLength(24); expect(await rig.ownerInboxRows()).toHaveLength(24);
  });

  it('regression: another xdb type with no subscriber is still claimed and failed visibly by the same process (FAILED, then DEAD at the cap), never silently dropped', async () => {
    await rig.insertOutbox({ id: 'other-1', type: OTHER_XDB });
    const statuses: string[] = [];
    for (let i = 0; i < 4; i++) { await producerSide.processAll(); const [r] = await rig.outboxRows(OTHER_XDB); statuses.push(`${r.status}:${r.attempts}`); await rig.makeDue(); }
    expect(statuses).toEqual(['FAILED:1', 'FAILED:2', 'DEAD:3', 'DEAD:3']);
    expect((await rig.outboxRows(OTHER_XDB))[0].lastError).toMatch(/no subscriber for xdb\.other\.recorded\.v1 on PLATFORM/);
  });

  it('a poison audit event is retried and then QUARANTINED by the OWNER side only (visible, bounded; never DEAD), and the unsubscribed side never touches it', async () => {
    await rig.insertOutbox({ id: 'poison-1', type: AUDIT_RECORDED_EVENT, payload: { sourceDb: 'MARKETPLACE', targets: ['PLATFORM'], data: { v: 1, row: { id: 'p' } } } });
    await producerSide.processAll();
    expect((await rig.outboxRows(AUDIT_RECORDED_EVENT))[0]).toMatchObject({ status: 'PENDING', attempts: 0 });
    const statuses: string[] = [];
    for (let i = 0; i < 3; i++) { await ownerSide.processAll(); await producerSide.processAll(); const [r] = await rig.outboxRows(AUDIT_RECORDED_EVENT); statuses.push(`${r.status}:${r.attempts}`); await rig.makeDue(); }
    // Q-715 slice 2: an audit event is never DEAD; at the attempt cap it is QUARANTINED (outstanding, visible) and still not applied.
    expect(statuses).toEqual(['FAILED:1', 'FAILED:2', 'QUARANTINED:3']);
    expect(statuses.every((s) => !s.startsWith('DEAD:'))).toBe(true);
    expect(await rig.ownerAuditRows()).toHaveLength(0);
  });

  if (claimMode === 'lease') {
    it('lease sweep: an audit row at the attempt cap with an expired lease is NOT marked DEAD by the unsubscribed process (the same row of another xdb type is: regression)', async () => {
      await rig.insertOutbox({ id: 'aud-capped', type: AUDIT_RECORDED_EVENT, attempts: 3, leaseExpired: true });
      await rig.insertOutbox({ id: 'oth-capped', type: OTHER_XDB, attempts: 3, leaseExpired: true });
      await producerSide.processAll();
      const byId = Object.fromEntries((await rig.outboxRows()).map((r) => [r.id, r.status]));
      expect(byId).toEqual({ 'aud-capped': 'PENDING', 'oth-capped': 'DEAD' });
    });
    it('lease sweep on the SUBSCRIBED owner side: an audit row at the cap with an expired lease is QUARANTINED (never DEAD), while another xdb type at the cap is DEAD', async () => {
      await rig.insertOutbox({ id: 'aud-owner-capped', type: AUDIT_RECORDED_EVENT, attempts: 3, leaseExpired: true });
      await rig.insertOutbox({ id: 'oth-owner-capped', type: OTHER_XDB, attempts: 3, leaseExpired: true });
      await ownerSide.processAll();
      const byId = Object.fromEntries((await rig.outboxRows()).map((r) => [r.id, r.status]));
      expect(byId['aud-owner-capped']).toBe('QUARANTINED');
      expect(byId['aud-owner-capped']).not.toBe('DEAD');
      expect(byId['oth-owner-capped']).toBe('DEAD'); // unchanged generic rule
    });
  }

  if (topology === 'SINGLE') {
    it('one process that both produces and owns (subscription registered): the monolith relay path delivers the audit row', async () => {
      const prod = rig.producer();
      const written = await prod.write(7);
      await ownerSide.processBatch();
      expect((await rig.outboxRows(AUDIT_RECORDED_EVENT))[0]).toMatchObject({ status: 'SENT', attempts: 1 });
      expect(await rig.ownerAuditRows()).toEqual([written]);
    });
  }
});
