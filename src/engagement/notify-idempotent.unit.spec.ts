import { EngagementService } from './engagement.service';

/** NT-03 flake (Marketplace run 52034878295): two concurrent deliveries of one event both pass the dedupe lookup; the second insert must be a no-op, never an error. */
function setup() {
  const rows = new Map<string, any>();
  let seq = 0;
  const message = {
    findUnique: async ({ where }: any) => { await new Promise((r) => setImmediate(r)); return rows.get(where.dedupeKey) ?? null; }, // the lookup yields, so both callers see "missing"
    create: async ({ data }: any) => {
      await new Promise((r) => setImmediate(r));
      if (rows.has(data.dedupeKey)) throw Object.assign(new Error('Unique constraint failed on the fields: (`dedupeKey`)'), { code: 'P2002', meta: { target: ['dedupeKey'] } });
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
  it('a unique violation on another column is NOT swallowed', async () => {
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
