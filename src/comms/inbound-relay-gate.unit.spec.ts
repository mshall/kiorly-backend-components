/**
 * P12-02-6 F2 (review of bc PR 219): explicit bc-side switch `COMMS_INBOUND_RELAY` default OFF, and channel scope (WHATSAPP only).
 * Off + callbackUrl configured = no participant registered, no transaction, no relay row: the receive path is the old one byte for byte.
 * Synthetic data only; in-memory fakes.
 */
import { MessagingHub } from '../messaging/messaging.hub';
import { CommsService } from './comms.service';
import { INBOUND_RELAY_ENABLED_FLAG, INBOUND_RELAY_TYPE, isInboundRelayEnabled } from './inbound-relay';

const savedFlag = process.env[INBOUND_RELAY_ENABLED_FLAG];
const setGate = (value: string | undefined) => { if (value === undefined) delete process.env[INBOUND_RELAY_ENABLED_FLAG]; else process.env[INBOUND_RELAY_ENABLED_FLAG] = value; };
afterEach(() => setGate(savedFlag));

function mkPrisma() {
  const logRows: any[] = [];
  const outboxRows: any[] = [];
  const prisma: any = {
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
    messageLog: {
      create: jest.fn(async ({ data }: any) => { const r = { id: `ml_${logRows.length + 1}`, ...data }; logRows.push(r); return r; }),
      findFirst: jest.fn(async () => null),
      update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
    },
    communication: { findFirst: jest.fn(async () => null) },
    commsProductConfig: { findUnique: jest.fn(async ({ where }: any) => (where.product === 'marketplace' ? { callbackUrl: 'https://product.example/cb', replyRouting: false } : null)) },
    outboxEvent: {
      createMany: jest.fn(async ({ data, skipDuplicates }: any) => {
        let count = 0;
        for (const d of data) {
          if (skipDuplicates && d.dedupeKey && outboxRows.some((r) => r.dedupeKey === d.dedupeKey)) continue;
          outboxRows.push({ id: `ob_${outboxRows.length + 1}`, aggregateType: 'MessageLog', aggregateId: 'ml_1', target: 'INTERNAL', status: 'PENDING', attempts: 0, lastError: null, createdAt: new Date(), sentAt: null, ...d });
          count++;
        }
        return { count };
      }),
      findUnique: jest.fn(async ({ where }: any) => (where.dedupeKey !== undefined ? outboxRows.find((r) => r.dedupeKey === where.dedupeKey) ?? null : outboxRows.find((r) => r.id === where.id) ?? null)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const r of outboxRows) {
          if (where.id !== undefined && r.id !== where.id) continue;
          if (typeof where.status === 'string' && r.status !== where.status) continue;
          if (where.status?.in && !where.status.in.includes(r.status)) continue;
          Object.assign(r, data); count++;
        }
        return { count };
      }),
    },
    auditLog: { create: jest.fn() },
    whatsappContactWindow: { upsert: jest.fn(async () => undefined), updateMany: jest.fn(async () => ({ count: 0 })) },
    communicationSuppression: { count: jest.fn(async () => 0) },
  };
  return { prisma, logRows, outboxRows };
}

function mkWired() {
  const t = mkPrisma();
  const hub = new MessagingHub(t.prisma);
  jest.spyOn(hub as any, 'channelMode').mockReturnValue('mock');
  const outbox = { register: jest.fn(), enqueue: jest.fn() };
  const svc = new CommsService(t.prisma, hub, {} as any, outbox as any, { auditChain: { seal: jest.fn() } } as any, {} as any);
  return { ...t, hub, outbox, svc };
}

describe('F2: COMMS_INBOUND_RELAY is an explicit bc-side switch, default OFF', () => {
  it('unset/blank/false = OFF; true = ON; any other value is a start-up error naming the variable only', () => {
    expect(isInboundRelayEnabled({})).toBe(false);
    expect(isInboundRelayEnabled({ [INBOUND_RELAY_ENABLED_FLAG]: '  ' })).toBe(false);
    expect(isInboundRelayEnabled({ [INBOUND_RELAY_ENABLED_FLAG]: 'false' })).toBe(false);
    expect(isInboundRelayEnabled({ [INBOUND_RELAY_ENABLED_FLAG]: 'true' })).toBe(true);
    expect(isInboundRelayEnabled({ [INBOUND_RELAY_ENABLED_FLAG]: 'TRUE' })).toBe(true);
    expect(() => isInboundRelayEnabled({ [INBOUND_RELAY_ENABLED_FLAG]: 'yes-secret-ish' })).toThrow(new RegExp(INBOUND_RELAY_ENABLED_FLAG));
    let m = ''; try { isInboundRelayEnabled({ [INBOUND_RELAY_ENABLED_FLAG]: 'yes-secret-ish' }); } catch (e) { m = (e as Error).message; }
    expect(m).not.toContain('yes-secret-ish');
  });

  it('CommsService.onModuleInit registers the hub participant only when the switch is ON; a bad value fails the start', () => {
    const hub = { setInboundRelay: jest.fn(), channelMode: jest.fn(() => 'mock'), onSuppressed: jest.fn(), onReply: jest.fn(), onStatusChanged: jest.fn() };
    const outbox = { register: jest.fn(), enqueue: jest.fn() };
    const mk = () => new CommsService({ commsProductConfig: { findUnique: jest.fn(async () => ({ callbackUrl: 'https://product.example/cb' })) } } as any, hub as any, {} as any, outbox as any, { auditChain: { seal: jest.fn() } } as any, {} as any);
    setGate(undefined);
    const off = mk(); off.onModuleInit();
    expect(hub.setInboundRelay).not.toHaveBeenCalled();
    off.onModuleDestroy();
    setGate('true');
    const on = mk(); on.onModuleInit();
    expect(hub.setInboundRelay).toHaveBeenCalledTimes(1);
    on.onModuleDestroy();
    setGate('not-a-boolean');
    const bad = mk();
    expect(() => bad.onModuleInit()).toThrow(new RegExp(INBOUND_RELAY_ENABLED_FLAG));
  });

  it('switch OFF + callbackUrl configured: receive() writes only the IN row — no $transaction, no outbox row, no relay POST (byte-identical old path)', async () => {
    setGate(undefined);
    const t = mkWired();
    t.svc.onModuleInit();
    try {
      expect(t.prisma.commsProductConfig.findUnique).not.toHaveBeenCalled(); // even the config is not read when the switch is off
      const row = await t.hub.receive({ channel: 'SMS', from: '+201000000444', text: 'synthetic gate-off message', providerRef: 'smpp.GATE.OFF.1' });
      expect(row).toMatchObject({ direction: 'IN', channel: 'SMS' });
      expect(t.prisma.$transaction).not.toHaveBeenCalled();
      expect(t.prisma.outboxEvent.createMany).not.toHaveBeenCalled();
      expect(t.outboxRows).toHaveLength(0);
      expect(t.logRows).toHaveLength(1);
      expect((t.logRows[0] as any).body).toBe('synthetic gate-off message');
    } finally { t.svc.onModuleDestroy(); }
  });

  it('switch ON: WHATSAPP goes through the transaction and creates the HELD relay row (then releases after no router claim); SMS/EMAIL still take the old direct path', async () => {
    setGate('true');
    const on = mkWired();
    on.svc.onModuleInit();
    try {
      // SMS is not a relay channel: no transaction, no relay row even though the switch is ON and callbackUrl exists.
      await on.hub.receive({ channel: 'SMS', from: '+201000000555', text: 'synthetic sms on', providerRef: 'smpp.GATE.ON.SMS.1' });
      expect(on.prisma.$transaction).not.toHaveBeenCalled();
      expect(on.outboxRows).toHaveLength(0);

      const wa = await on.hub.receive({ channel: 'WHATSAPP', from: '+201000000556', text: 'synthetic wa on', providerRef: 'wamid.GATE.ON.WA.1' });
      expect(wa).toMatchObject({ direction: 'IN', channel: 'WHATSAPP' });
      expect(on.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(on.outboxRows).toHaveLength(1);
      expect(on.outboxRows[0]).toMatchObject({ type: INBOUND_RELAY_TYPE, dedupeKey: 'wamid.GATE.ON.WA.1', status: 'PENDING', target: 'PRODUCT:marketplace' });
      const createArg = (on.prisma.outboxEvent.createMany as jest.Mock).mock.calls[0][0].data[0];
      expect(createArg.payload).toMatchObject({ type: 'MessagingInboundReceived', held: true }); // created HELD in the transaction
      expect(createArg.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 100_000); // +120 s hold at creation
      expect(on.outboxRows[0].payload.held).toBe(false); // released after the routers did not claim it
      expect(on.outboxRows[0].nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + 50);
    } finally { on.svc.onModuleDestroy(); }
  });
});
