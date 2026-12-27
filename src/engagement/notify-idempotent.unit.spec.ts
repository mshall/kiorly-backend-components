import { EngagementService } from './engagement.service';

/** NT-03 flake (Marketplace run 52034878295): two concurrent deliveries of one event both pass the dedupe lookup; the second insert must be a no-op, never an error. */
function setup() {
  const rows = new Map<string, any>();
  let seq = 0;
  const message = {
    findUnique: async ({ where }: any) => { await new Promise((r) => setImmediate(r)); return rows.get(where.dedupeKey) ?? null; }, // the lookup yields, so both callers see "missing"
    create: async ({ data }: any) => {
      await new Promise((r) => setImmediate(r));
      if (rows.has(data.dedupeKey)) throw Object.assign(new Error('Unique constraint failed on the fields: (`dedupeKey`)'), { code: 'P2002', meta: { driverAdapterError: { cause: { constraint: { index: 'Message_dedupeKey_key' } } } } });
      const row = { id: `m${++seq}`, ...data };
      rows.set(data.dedupeKey, row);
      return row;
    },
  };
  const svc: any = Object.create(EngagementService.prototype);
  svc.prisma = { message };
  svc.patients = { profileBySub: async () => ({ preferredLocale: 'en' }) };
  svc.deliver = async () => 'SENT';
  return { svc: svc as EngagementService, rows, message };
}
const opts = { kind: 'REVIEW_INVITATION' as const, bookingId: 'b1', params: {}, scheduledFor: new Date(Date.now() + 3600_000), dedupeKey: 'REVIEW_INVITATION:b1', channels: [] as string[] };

describe('EngagementService.notify idempotency under concurrency', () => {
  it('two concurrent notifies with one dedupeKey create one row and neither throws', async () => {
    const { svc, rows } = setup();
    const [a, b] = await Promise.all([svc.notify('s1', opts), svc.notify('s1', opts)]);
    expect(rows.size).toBe(1);
    expect(a.length + b.length).toBe(1);
  });
  // The REAL Prisma 7 PrismaPg shape (measured on PostgreSQL 16 by the BC 209 review): no meta.target, the index name is in the driver-adapter cause.
  const adapterP2002 = (index?: string) => Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { driverAdapterError: { name: 'DriverAdapterError', cause: { originalCode: '23505', kind: 'UniqueConstraintViolation', constraint: index ? { index } : undefined, table: 'Message' } }, modelName: 'Message' } });
  it('adapter-shaped P2002 on Message_dedupeKey_key is a duplicate (no-op)', async () => {
    const { svc, message } = setup();
    message.create = async () => { throw adapterP2002('Message_dedupeKey_key'); };
    await expect(svc.notify('s1', opts)).resolves.toEqual([]);
  });
  it('adapter-shaped P2002 on ANOTHER unique index is NOT swallowed', async () => {
    const { svc, message } = setup();
    message.create = async () => { throw adapterP2002('Message_sub_key'); };
    await expect(svc.notify('s1', opts)).rejects.toThrow('Unique constraint failed');
  });
  it('P2002 that names no constraint at all is NOT swallowed (fail closed)', async () => {
    const { svc, message } = setup();
    message.create = async () => { throw Object.assign(new Error('unknown unique'), { code: 'P2002', meta: {} }); };
    await expect(svc.notify('s1', opts)).rejects.toThrow('unknown unique');
    message.create = async () => { throw Object.assign(new Error('no meta'), { code: 'P2002' }); };
    await expect(svc.notify('s1', opts)).rejects.toThrow('no meta');
  });
  it('legacy meta.target: another column is NOT swallowed', async () => {
    const { svc, message } = setup();
    message.create = async () => { throw Object.assign(new Error('pk'), { code: 'P2002', meta: { target: ['id'] } }); };
    await expect(svc.notify('s1', opts)).rejects.toThrow('pk');
  });
  it('a non-unique error is rethrown', async () => {
    const { svc, message } = setup();
    message.create = async () => { throw new Error('db down'); };
    await expect(svc.notify('s1', opts)).rejects.toThrow('db down');
  });
});
