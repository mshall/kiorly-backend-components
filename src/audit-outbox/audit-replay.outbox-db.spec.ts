/**
 * P12-20 (AuditLog replay test, closure critical path CP-13): audit events written by the producer (Marketplace shape: real `withAuditOutbox` on its own database) reach the
 * OWNER audit store exactly once under duplicate delivery, retries, relay kill/restart and out-of-order replay, and the producer never inserts into another database.
 * Thin extension of the B4 gate 1 harness (`audit-delivery.testutil.ts`); real PostgreSQL, in-process relay, no network transport, no Nest bootstrap, mode of the shipped code unchanged.
 *
 * Invariant under every scenario: owner `AuditLog` rows equal the producer-written rows (every column, id and createdAt unchanged), one row per audit event id, and every
 * owner `InboxEvent` of the audit consumer has a matching owner row (apply and inbox commit in one owner transaction, so a failed apply leaves neither).
 *
 * Not covered here (UNVERIFIED): the Marketplace wiring (mode stays `off`, no consumer imports `withAuditOutbox` yet), physical multi-server transport, a real process kill (a kill is
 * modelled as a dropped relay instance, an owner-side apply failure, or a dead relay lease), the hash chain check of P12-30.
 *
 * Private databases on a private container (AUDIT_TEST_ADMIN_URL, else OUTBOX_TEST_ADMIN_URL, else the local cluster on 5433); created and dropped here. Never TEST, never LIVE.
 * Run: npm run test:outbox-db -- audit-replay
 */
import { Logger } from '@nestjs/common';
import { AUDIT_RECORDED_EVENT, AuditProfileName } from './audit-event.contract';
import { AuditDeliveryRig, ClaimMode, RelayInstance, Topology } from './audit-delivery.testutil';

const ADMIN_URL = process.env.AUDIT_TEST_ADMIN_URL ?? process.env.OUTBOX_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';

beforeEach(() => { jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined); jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());

const MATRIX: Array<[Topology, AuditProfileName, ClaimMode]> = [];
for (const p of ['tenant', 'actor'] as const) for (const m of ['off', 'lease'] as const) MATRIX.push(['SPLIT', p, m]);
MATRIX.push(['SINGLE', 'tenant', 'off'], ['SINGLE', 'actor', 'lease']);

const byId = (rows: any[]) => [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

describe.each(MATRIX)('audit replay %s, profile %s, claim mode %s', (topology, profile, claimMode) => {
  let rig: AuditDeliveryRig; let owner: RelayInstance; let ownerB: RelayInstance;

  beforeAll(async () => {
    rig = await AuditDeliveryRig.create({ adminUrl: ADMIN_URL, topology, profile, claimMode, maxAttempts: 5 });
    owner = await rig.instance('owner-a', { subscribed: true });
    ownerB = await rig.instance('owner-b', { subscribed: true });
  });
  afterAll(async () => { await rig?.close(); });
  beforeEach(async () => { await unblockOwner(); await rig.reset(); });
  afterEach(async () => { await unblockOwner(); });

  /** Every owner `AuditLog` insert raises (an owner store that is down or rejecting writes). Dropped in `unblockOwner`. */
  async function blockOwner(): Promise<void> {
    await rig.q('PLATFORM').query(`CREATE OR REPLACE FUNCTION w_block_owner() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'owner audit store unavailable'; END $$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS w_block_owner ON "AuditLog"; CREATE TRIGGER w_block_owner BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION w_block_owner();`);
  }
  async function unblockOwner(): Promise<void> { await rig.q('PLATFORM').query(`DROP TRIGGER IF EXISTS w_block_owner ON "AuditLog"`).catch(() => undefined); }

  /** Replay reset: what an ops replay or a lost ack looks like to the relay (status PENDING, attempts 0, due now, no lease). Touches only the outbox of the producer database. */
  async function resetOutbox(): Promise<void> {
    await rig.q('MARKETPLACE').query(`UPDATE "OutboxEvent" SET status='PENDING', attempts=0, "lastError"=NULL, "sentAt"=NULL, "claimedBy"=NULL, "claimToken"=NULL, "leaseExpiresAt"=NULL, "nextAttemptAt"=now() - interval '1 minute' WHERE type=$1`, [AUDIT_RECORDED_EVENT]);
  }
  /** Run owner passes until no audit outbox row is PENDING or FAILED (bounded). */
  async function drain(...relays: RelayInstance[]): Promise<void> {
    for (let i = 0; i < 12; i++) {
      for (const r of relays) await r.processAll(5);
      await rig.makeDue();
      if ((await rig.outboxRows(AUDIT_RECORDED_EVENT)).every((r) => r.status === 'SENT')) return;
    }
  }
  async function writeMany(n: number, from = 0): Promise<any[]> { const prod = rig.producer(); const out: any[] = []; for (let i = 0; i < n; i++) out.push(await prod.write(from + i)); return byId(out); }
  /** The invariant of every scenario. */
  async function expectOwnerEquals(written: any[]): Promise<void> {
    const rows = await rig.ownerAuditRows();
    expect(rows).toEqual(byId(written));
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    const inbox = await rig.ownerInboxRows();
    expect(inbox.every((i) => i.consumer === 'audit-owner' && i.type === AUDIT_RECORDED_EVENT && i.status === 'PROCESSED')).toBe(true);
    expect(inbox.length).toBeGreaterThanOrEqual(rows.length);
  }

  it('duplicate delivery 1: a SENT event replayed with the owner inbox intact is skipped by the inbox, the owner still has exactly one row per event', async () => {
    const written = await writeMany(6);
    await drain(owner);
    await expectOwnerEquals(written);
    for (let round = 0; round < 3; round++) { await resetOutbox(); await drain(owner, ownerB); }
    await expectOwnerEquals(written);
    expect(await rig.ownerInboxRows()).toHaveLength(6);
    expect((await rig.outboxRows(AUDIT_RECORDED_EVENT)).every((r) => r.status === 'SENT' && r.attempts === 1)).toBe(true);
  });

  it('duplicate delivery 2: a replay after the inbox rows were purged re-applies and the owner AuditLog still has one row per event (insert is ON CONFLICT (id) DO NOTHING)', async () => {
    const written = await writeMany(5);
    await drain(owner);
    await rig.q('PLATFORM').query(`DELETE FROM "InboxEvent"`);
    await resetOutbox(); await drain(owner);
    await expectOwnerEquals(written);
    expect(await rig.ownerInboxRows()).toHaveLength(5);
  });

  it('duplicate delivery 3: two outbox rows carrying the same audit event (a duplicate publisher) produce one owner row, and a replayed id with a different payload never overwrites the first write', async () => {
    const [written] = await writeMany(1);
    const [src] = (await rig.q('MARKETPLACE').query(`SELECT payload FROM "OutboxEvent" WHERE type=$1`, [AUDIT_RECORDED_EVENT])).rows;
    await rig.insertOutbox({ id: 'dup-same', type: AUDIT_RECORDED_EVENT, payload: src.payload });
    const tampered = JSON.parse(JSON.stringify(src.payload)); tampered.data.row.action = 'tampered.action'; tampered.data.row.resource = 'Tampered';
    await rig.insertOutbox({ id: 'dup-tampered', type: AUDIT_RECORDED_EVENT, payload: tampered });
    await drain(owner, ownerB);
    expect((await rig.outboxRows(AUDIT_RECORDED_EVENT)).every((r) => r.status === 'SENT')).toBe(true);
    await expectOwnerEquals([written]);
    expect((await rig.ownerAuditRows())[0].action).toBe(written.action);
  });

  it('duplicate delivery 4: two owner relays running concurrently, repeatedly, over 20 events deliver each exactly once', async () => {
    const written = await writeMany(20);
    for (let round = 0; round < 4; round++) { await Promise.all([owner.processAll(7), ownerB.processAll(7), owner.processAll(7), ownerB.processAll(7)]); await rig.makeDue(); }
    await drain(owner, ownerB);
    await expectOwnerEquals(written);
    expect(await rig.ownerInboxRows()).toHaveLength(20);
  });

  it('retries: an owner apply that fails (store rejecting writes) leaves no owner row and no inbox row, is retried with a visible FAILED state, and lands exactly once after recovery', async () => {
    const written = await writeMany(3);
    await blockOwner();
    const states: string[] = [];
    for (let i = 0; i < 2; i++) {
      await owner.processAll();
      const rows = await rig.outboxRows(AUDIT_RECORDED_EVENT);
      states.push(rows.map((r) => `${r.status}:${r.attempts}`).sort().join(','));
      expect(rows.every((r) => r.status === 'FAILED' && typeof r.lastError === 'string' && r.lastError.length > 0)).toBe(true);
      await rig.makeDue();
    }
    expect(states).toEqual(['FAILED:1,FAILED:1,FAILED:1', 'FAILED:2,FAILED:2,FAILED:2']);
    expect(await rig.ownerAuditRows()).toHaveLength(0); expect(await rig.ownerInboxRows()).toHaveLength(0);
    await unblockOwner();
    await drain(owner, ownerB);
    await expectOwnerEquals(written);
    const rows = await rig.outboxRows(AUDIT_RECORDED_EVENT);
    expect(rows.every((r) => r.status === 'SENT' && r.attempts === 3 && r.lastError === null)).toBe(true);
  });

  it('retries: past the attempt cap a never-recovering audit event is QUARANTINED visibly (never DEAD), the owner stays empty, and an ops replay reset after recovery delivers it once', async () => {
    const written = await writeMany(2);
    await blockOwner();
    for (let i = 0; i < 6; i++) { await owner.processAll(); await rig.makeDue(); }
    // Q-715 slice 2: the audit event is never DEAD; it stays outstanding as QUARANTINED until an operator replays it.
    expect((await rig.outboxRows(AUDIT_RECORDED_EVENT)).every((r) => r.status === 'QUARANTINED')).toBe(true);
    expect((await rig.outboxRows(AUDIT_RECORDED_EVENT)).some((r) => r.status === 'DEAD')).toBe(false);
    expect(await rig.ownerAuditRows()).toHaveLength(0);
    await unblockOwner(); await resetOutbox(); await drain(owner);
    await expectOwnerEquals(written);
  });

  it('kill and restart: a relay instance dropped after a partial run (modelled, not a real process kill) is replaced by a new instance; apply and inbox are atomic at every point and the final owner state is exactly the written rows', async () => {
    const written = await writeMany(12);
    await owner.processAll(4);
    const midAudit = await rig.ownerAuditRows(); const midInbox = await rig.ownerInboxRows();
    expect(midAudit.length).toBeLessThanOrEqual(12); expect(midInbox).toHaveLength(midAudit.length);
    await owner.close(); // the first relay is gone; nothing it held in memory survives
    const restarted = await rig.instance('owner-restarted', { subscribed: true });
    await drain(restarted);
    await expectOwnerEquals(written);
    expect(await rig.ownerInboxRows()).toHaveLength(12);
    await restarted.processAll(); await ownerB.processAll();
    await expectOwnerEquals(written);
  });

  if (claimMode === 'lease') {
    it('kill mid-claim (lease mode): a row held by a dead relay (modelled by a forged lease) under a live lease is invisible, then redelivered exactly once after the lease expires', async () => {
      const written = await writeMany(4);
      await rig.q('MARKETPLACE').query(`UPDATE "OutboxEvent" SET attempts=1, "claimedBy"='dead-relay', "claimToken"='dead-token', "leaseExpiresAt"=now() + interval '10 minute' WHERE type=$1`, [AUDIT_RECORDED_EVENT]);
      await owner.processAll(); await ownerB.processAll(); await rig.makeDue();
      await owner.processAll();
      expect(await rig.ownerAuditRows()).toHaveLength(0);
      expect((await rig.outboxRows(AUDIT_RECORDED_EVENT)).every((r) => r.status === 'PENDING' && r.claimedBy === 'dead-relay')).toBe(true);
      await rig.q('MARKETPLACE').query(`UPDATE "OutboxEvent" SET "leaseExpiresAt"=now() - interval '1 minute' WHERE type=$1`, [AUDIT_RECORDED_EVENT]);
      await drain(owner, ownerB);
      await expectOwnerEquals(written);
      expect((await rig.outboxRows(AUDIT_RECORDED_EVENT)).every((r) => r.status === 'SENT' && r.attempts === 2)).toBe(true);
    });
  }

  // The relay orders by aggregateId first in claim mode off (outbox.service.ts processBatchOff), so these two tests do NOT assert the arrival order: they perturb due times and
  // claim batch sizes and assert only that the END STATE does not depend on whichever order the relay used.
  it('out of order: delivery under perturbed due times and small batches, then a full replay with shuffled due times, both end with the owner rows equal to the written rows (end state independent of arrival order)', async () => {
    const written = await writeMany(10);
    // newest event due first, oldest last (arrival order is NOT asserted, see the note above)
    await rig.q('MARKETPLACE').query(`UPDATE "OutboxEvent" o SET "nextAttemptAt" = now() - interval '1 hour' + (r.n * interval '1 second'), "createdAt" = now() - interval '2 hour' + (r.n * interval '1 second')
      FROM (SELECT id, row_number() OVER (ORDER BY "createdAt" DESC, id DESC) n FROM "OutboxEvent") r WHERE o.id = r.id`);
    for (let i = 0; i < 6; i++) await owner.processAll(3); // no makeDue: keeps the perturbed due times
    await expectOwnerEquals(written);
    // replay everything again with due times in an arbitrary (id hash) order
    await resetOutbox();
    await rig.q('MARKETPLACE').query(`UPDATE "OutboxEvent" SET "nextAttemptAt" = now() - interval '1 hour' + (abs(hashtext(id)) % 1000) * interval '1 millisecond' WHERE type=$1`, [AUDIT_RECORDED_EVENT]);
    for (let i = 0; i < 6; i++) await Promise.all([owner.processAll(3), ownerB.processAll(3)]);
    await expectOwnerEquals(written);
    expect(await rig.ownerInboxRows()).toHaveLength(10);
  });

  it('out of order: an event whose delivery was held back behind newer events (stuck, then released) lands once with its original createdAt, not the arrival time', async () => {
    const first = (await writeMany(1, 0))[0];
    await rig.q('MARKETPLACE').query(`UPDATE "OutboxEvent" SET "nextAttemptAt" = now() + interval '1 hour'`);
    const later = await writeMany(3, 10);
    for (let i = 0; i < 3; i++) await owner.processAll(5); // no makeDue: the held-back row must stay held
    expect((await rig.ownerAuditRows()).map((r) => r.id)).not.toContain(first.id);
    expect(await rig.ownerAuditRows()).toHaveLength(3);
    await rig.q('MARKETPLACE').query(`UPDATE "OutboxEvent" SET "nextAttemptAt" = now() - interval '1 minute'`);
    await drain(owner);
    await expectOwnerEquals([first, ...later]);
    expect((await rig.ownerAuditRows()).find((r) => r.id === first.id).createdAt).toEqual(first.createdAt);
  });

  if (topology === 'SPLIT') {
    it('negative: no cross-database AuditLog insert. The producer and Provider databases have no AuditLog table, the owner store being down does not fail or block the business transaction, and the owner gets the row only through the outbox relay', async () => {
      for (const db of ['MARKETPLACE', 'PROVIDER'] as const) {
        const r = await rig.q(db).query(`SELECT to_regclass('"AuditLog"') AS t`);
        expect(r.rows[0].t).toBeNull();
      }
      await blockOwner(); // any direct write from the producer into the owner AuditLog would raise here
      const prod = rig.producer();
      const written = await prod.write(1);
      expect(await rig.localAuditCount()).toBe(0);
      expect(Number((await rig.q('MARKETPLACE').query(`SELECT count(*)::int n FROM w_biz`)).rows[0].n)).toBe(1); // the business transaction committed
      const [row] = await rig.outboxRows(AUDIT_RECORDED_EVENT);
      expect(row).toMatchObject({ status: 'PENDING', attempts: 0, target: 'DB:PLATFORM' });
      expect(await rig.ownerAuditRows()).toHaveLength(0); // nothing reached the owner without the relay
      await unblockOwner();
      expect(await rig.ownerAuditRows()).toHaveLength(0); // unblocking alone delivers nothing: only the relay does
      await drain(owner);
      await expectOwnerEquals([written]);
    });

    it('negative: a producer-side write whose business transaction rolls back leaves no outbox row and nothing at the owner (no orphan audit event)', async () => {
      const prod = rig.producer();
      await expect(prod.ext.$transaction(async (tx: any) => { await tx.$executeRawUnsafe(`INSERT INTO w_biz (id) VALUES ('rolled-back')`); await tx.auditLog.create({ data: profile === 'tenant' ? { tenantId: 't0', actorId: 'u0', action: 'x', resource: 'R', resourceId: 'r', patientId: null, metadata: null } : { actor: 'u0', action: 'x', resource: 'R', resourceId: 'r', metadata: null } }); throw new Error('business failure'); })).rejects.toThrow('business failure');
      expect(await rig.outboxRows(AUDIT_RECORDED_EVENT)).toHaveLength(0);
      await drain(owner);
      expect(await rig.ownerAuditRows()).toHaveLength(0); expect(await rig.ownerInboxRows()).toHaveLength(0);
    });
  }
});
