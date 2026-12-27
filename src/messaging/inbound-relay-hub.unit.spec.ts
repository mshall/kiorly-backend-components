/**
 * P12-02-6: `MessagingHub.receive` writes the IN row and the HELD relay row in one transaction, settles the relay after the reply routers,
 * and reconciles on the duplicate branch outside the transaction. Synthetic data; fake participant records the order.
 */
import { MessagingHub } from './messaging.hub';

const MSG = { channel: 'SMS' as const, from: '+201000000222', text: 'synthetic booking reply', providerRef: 'smpp.REPLY.FIXTURE.7' };

function mk() {
  const calls: string[] = [];
  const rows: any[] = [];
  let nextCreateError: any = null;
  let dupRow: any = null;
  const prisma: any = {
    $transaction: jest.fn(async (fn: any) => { calls.push('tx:start'); try { const out = await fn(prisma); calls.push('tx:end'); return out; } catch (e) { calls.push('tx:rollback'); throw e; } }),
    messageLog: {
      create: jest.fn(async ({ data }: any) => { calls.push('create'); if (nextCreateError) { const e = nextCreateError; nextCreateError = null; throw e; } const r = { id: `ml_${rows.length + 1}`, ...data }; rows.push(r); return r; }),
      findFirst: jest.fn(async () => dupRow),
    },
    communicationSuppression: { count: jest.fn(async () => 0) },
  };
  const hub = new MessagingHub(prisma);
  jest.spyOn(hub as any, 'channelMode').mockReturnValue('mock');
  const hold = jest.fn(async (_tx: any, _m: any, row: any) => { calls.push(`hold:${row.id}`); });
  const afterRouters = jest.fn(async (_m: any, _row: any, claimed: boolean) => { calls.push(`afterRouters:${claimed}`); });
  const onDuplicate = jest.fn(async (_m: any, row: any) => { calls.push(`duplicate:${row.id}`); });
  const handles = jest.fn((_channel: string) => true);
  return { prisma, hub, rows, calls, hold, afterRouters, onDuplicate, handles, setDup: (r: any) => { dupRow = r; }, failCreate: (e: any) => { nextCreateError = e; } };
}

describe('MessagingHub.receive with the inbound relay participant', () => {
  it('IN row and HELD relay row are written in ONE transaction; afterRouters(false) settles; the in-process handler runs', async () => {
    const t = mk();
    t.hub.setInboundRelay({ handles: t.handles, hold: t.hold, afterRouters: t.afterRouters, onDuplicate: t.onDuplicate });
    const handler = jest.fn(async () => undefined);
    t.hub.onInbound('SMS', handler);
    const row = await t.hub.receive(MSG);
    expect(row.direction).toBe('IN');
    expect(t.calls).toEqual(['tx:start', 'create', 'hold:ml_1', 'tx:end', 'afterRouters:false']);
    expect(t.afterRouters).toHaveBeenCalledWith(MSG, row, false);
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ logId: 'ml_1', from: MSG.from, text: MSG.text }));
  });

  it('a router claim: afterRouters(true) is called and the in-process handler does NOT run', async () => {
    const t = mk();
    t.hub.setInboundRelay({ handles: t.handles, hold: t.hold, afterRouters: t.afterRouters, onDuplicate: t.onDuplicate });
    t.hub.onReply(async () => true);
    const handler = jest.fn(async () => undefined);
    t.hub.onInbound('SMS', handler);
    const row = await t.hub.receive(MSG);
    expect(t.calls).toEqual(['tx:start', 'create', 'hold:ml_1', 'tx:end', 'afterRouters:true']);
    expect(t.afterRouters).toHaveBeenCalledWith(MSG, row, true);
    expect(handler).not.toHaveBeenCalled();
  });

  it('duplicate providerRef before the create: onDuplicate is called once, no create/hold/router/handler', async () => {
    const t = mk();
    t.setDup({ id: 'ml_dup', channel: 'SMS', direction: 'IN', providerRef: MSG.providerRef });
    t.hub.setInboundRelay({ handles: t.handles, hold: t.hold, afterRouters: t.afterRouters, onDuplicate: t.onDuplicate });
    const router = jest.fn(async () => true);
    t.hub.onReply(router);
    const handler = jest.fn(async () => undefined);
    t.hub.onInbound('SMS', handler);
    const row = await t.hub.receive(MSG);
    expect(row.duplicate).toBe(true);
    expect(t.onDuplicate).toHaveBeenCalledWith(MSG, expect.objectContaining({ id: 'ml_dup' }));
    expect(t.hold).not.toHaveBeenCalled();
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
    expect(router).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('P2002 from the transaction: the duplicate re-read and reconcile run OUTSIDE the rolled-back transaction; no handler/routers twice', async () => {
    const t = mk();
    t.failCreate({ code: 'P2002' });
    const dup = { id: 'ml_dup2', channel: 'SMS', direction: 'IN', providerRef: MSG.providerRef };
    t.setDup(dup);
    t.prisma.messageLog.findFirst.mockImplementationOnce(async () => null); // the pre-create lookup misses; the unique index decides
    t.hub.setInboundRelay({ handles: t.handles, hold: t.hold, afterRouters: t.afterRouters, onDuplicate: t.onDuplicate });
    const handler = jest.fn(async () => undefined);
    t.hub.onInbound('SMS', handler);
    const row = await t.hub.receive(MSG);
    expect(row.duplicate).toBe(true);
    expect(t.calls).toEqual(['tx:start', 'create', 'tx:rollback', 'duplicate:ml_dup2']);
    expect(t.afterRouters).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('without a relay participant the hub keeps the original direct create (no transaction)', async () => {
    const t = mk();
    const row = await t.hub.receive(MSG);
    expect(row.direction).toBe('IN');
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
    expect(t.calls).toEqual(['create']);
  });

  it('F2 channel scope: a channel the participant does not handle (EMAIL) keeps the original direct create — no transaction, no hold, no settle', async () => {
    const t = mk();
    t.handles.mockImplementation((channel: string) => channel === 'WHATSAPP');
    t.hub.setInboundRelay({ handles: t.handles, hold: t.hold, afterRouters: t.afterRouters, onDuplicate: t.onDuplicate });
    const row = await t.hub.receive({ channel: 'EMAIL', from: 'synthetic@example.test', text: 'synthetic inbound e-mail', providerRef: 'ses.INBOUND.FIXTURE.9' });
    expect(row.direction).toBe('IN');
    expect(t.handles).toHaveBeenCalledWith('EMAIL');
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
    expect(t.hold).not.toHaveBeenCalled();
    expect(t.afterRouters).not.toHaveBeenCalled();
    expect(t.calls).toEqual(['create']);
  });
});
