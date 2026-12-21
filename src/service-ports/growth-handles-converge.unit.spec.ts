import { randomBytes } from 'node:crypto';
import { OwnerPortHandlers } from './owner-port-handlers';
import { PortServerController } from './port-server';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { signPortRequest } from './port-signing';
import { PORT_PATH_PREFIX } from './service-ports-public';
import { SERVICE_HANDLE_EXPOSURE } from './owner-port-catalogue';
import { PrismaService } from '../prisma/prisma.service';
import { REWARDS_PORT } from '../common/ports/growth.port';

const SECRET = randomBytes(24).toString('hex');
const PORT = 'service-handle-marketplace';

/**
 * DEFECT-11 (capture and redeem are no longer one transaction): the provider calls the marketplace's rewards handle from inside its capture transaction. When the first call is lost (the owner applied it,
 * the answer never arrived) the provider retries with the SAME business key and gets the FIRST answer: the redeem is applied once, in the owner's own transaction.
 */
describe('growth handles over the signed port: a lost first call converges on the retry (rewards.redeemOnCapture)', () => {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => { for (const k of ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_SERVE']) saved[k] = process.env[k]; process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_SERVE = 'true'; });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it('applies the redeem once in the owner transaction, answers the first result to the retry, and a different payment is a new request', async () => {
    const redeems: Array<{ tx: unknown; i: unknown }> = []; const txs: unknown[] = [];
    const target = { redeemOnCapture: async (tx: unknown, i: { paymentId: string }) => { redeems.push({ tx, i }); return { totalMinor: 700, paymentId: i.paymentId, n: redeems.length }; } };
    const prisma = { $transaction: async (fn: (tx: unknown) => Promise<unknown>) => { const tx = { owner: 'marketplace-tx' }; txs.push(tx); return fn(tx); } };
    const moduleRef = { get: (t: unknown) => (t === REWARDS_PORT ? target : t === PrismaService ? prisma : null) };
    const registry = new PortRegistry();
    new OwnerPortHandlers(registry, moduleRef as never).onModuleInit();
    const ctl = new PortServerController(registry, new MemoryPortStateStore());
    const send = async (paymentId: string) => {
      // the caller's wire: the provider's transaction argument is dropped, the key comes from the payment
      const w = SERVICE_HANDLE_EXPOSURE.rewards.wire!.redeemOnCapture([{ providerTx: true }, { bookingId: 'b1', paymentId }]);
      const body = JSON.stringify({ key: 'rewards', method: 'redeemOnCapture', args: w.args });
      const path = `${PORT_PATH_PREFIX}/${PORT}/command`;
      const s = signPortRequest({ caller: 'provider', secret: SECRET, method: 'POST', path, body, idempotencyKey: `handle:rewards.redeemOnCapture:${w.businessKey}` });
      let status = 0; let out: any; const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
      await ctl.handle(PORT, 'command', { rawBody: Buffer.from(body), headers: Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])), body: JSON.parse(body) }, res);
      return { status, out };
    };
    const first = await send('p1'); // applied by the owner; imagine the answer was lost on the way back
    const retry = await send('p1'); // the provider retries with a new nonce and the same business key
    expect(first.status).toBe(200); expect(retry.status).toBe(200);
    expect(retry.out).toEqual(first.out);
    expect(redeems).toHaveLength(1); // applied once
    expect(redeems[0].tx).toEqual({ owner: 'marketplace-tx' }); // inside the OWNER's transaction, never the provider's
    expect(redeems[0].i).toEqual({ bookingId: 'b1', paymentId: 'p1' });
    const other = await send('p2'); expect(other.status).toBe(200); expect(redeems).toHaveLength(2);
  });
});
