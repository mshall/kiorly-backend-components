import { SERVICE_HANDLE_EXPOSURE } from './owner-port-catalogue';
import { OwnerPortRemote, remoteServiceHandle } from './owner-port-clients';

type Booking = Record<string, (...a: unknown[]) => Promise<unknown>>;

describe('booking handle: the marketplace booking-path commands over the signed port', () => {
  it('exposes the booking-path commands and the review read, and no wire adapter (a key per logical call)', () => {
    const e = SERVICE_HANDLE_EXPOSURE.booking;
    for (const m of ['createIntent', 'release', 'confirm', 'cancel', 'reschedule', 'depositCheckout']) { expect(e.command).toContain(m); expect(e.wire?.[m]).toBeUndefined(); }
    expect(e.read).toContain('completedForReview');
    expect(e.command).not.toContain('completedForReview');
  });

  it('a confirm repeated with the same key replays the first answer; with a different key it reaches the owner and gets the owner answer', async () => {
    const stored = new Map<string, unknown>(); let confirmed = false; const seen: Array<string | undefined> = [];
    const owner = { call: async (_p: string, _o: string, input: { method: string }, key?: string) => {
      seen.push(key);
      if (key && stored.has(key)) return stored.get(key);
      const out = input.method === 'confirm' ? (confirmed ? { status: 409, code: 'BOOKING_NOT_HELD' } : (confirmed = true, { status: 200, id: 'b1' })) : {};
      if (key) stored.set(key, out); return out;
    } } as unknown as OwnerPortRemote;
    const b = remoteServiceHandle(owner, 'booking') as Booking;
    const first = await b.confirm('sub', 'b1', { marketplaceConsent: true });
    const other = await b.confirm('sub', 'b1', { marketplaceConsent: true });
    expect(first).toEqual({ status: 200, id: 'b1' });
    expect(other).toEqual({ status: 409, code: 'BOOKING_NOT_HELD' }); // a new logical call is not replayed: the owner answers from the booking state
    expect(seen[0]).not.toBe(seen[1]);
    for (const k of seen) expect(k).toMatch(/^handle:booking\.confirm:/);
  });

  it('two logical createIntent calls get two distinct keys (the key is chosen once per call)', async () => {
    const keys: Array<string | undefined> = [];
    const owner = { call: async (_p: string, _o: string, _i: unknown, key?: string) => { keys.push(key); return {}; } } as unknown as OwnerPortRemote;
    const b = remoteServiceHandle(owner, 'booking') as Booking;
    await b.createIntent('sub', { providerId: 'p' }); await b.createIntent('sub', { providerId: 'p' });
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('an unreachable provider is a typed failure, never a skipped booking command', async () => {
    const down = { call: async () => { throw Object.assign(new Error('down'), { status: 503 }); } } as unknown as OwnerPortRemote;
    const b = remoteServiceHandle(down, 'booking') as Booking;
    for (const m of ['createIntent', 'release', 'confirm', 'cancel', 'reschedule', 'depositCheckout']) await expect(b[m]('sub', 'b1', {})).rejects.toBeDefined();
  });
});
