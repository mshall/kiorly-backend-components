/** P12-02-4a review R4 (W966, Kimi C1, DeepSeek C1): a contract refusal is a PortError, so the port server answers 400 with the typed code, never 500. Red first. */
import { randomBytes } from 'node:crypto';
import { PortServerController } from './port-server';
import { PortRegistry } from './port-registry';
import { PortError, toPortError } from './port-contract';
import { MemoryPortStateStore } from './port-state-store';
import { signPortRequest } from './port-signing';
import { PORT_PATH_PREFIX } from './service-ports-public';
import { DirectSendInputError, assertReceiveInboundInput, assertSendDirectInput, assertSendSecureInput } from '../common/ports/direct-send-port';

const SECRET = randomBytes(24).toString('hex');
describe('R4', () => {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => { for (const k of ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_NOTIFY_SERVE']) saved[k] = process.env[k]; process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_NOTIFY_SERVE = 'true'; });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  it('DirectSendInputError maps to a PortError with its status and code', () => {
    const e = toPortError(new DirectSendInputError(400, 'DIRECT_SEND_BAD_INPUT')) as PortError;
    expect(e).toBeInstanceOf(PortError); expect(e.status).toBe(400); expect(e.code).toBe('DIRECT_SEND_BAD_INPUT');
  });
  const run = async (op: string, assertFn: (i: unknown) => unknown) => {
    const registry = new PortRegistry(); registry.register('notify' as never, op, async (i: unknown) => assertFn(i)); // a handler that simply lets the assert throw
    const ctl = new PortServerController(registry, new MemoryPortStateStore());
    const body = JSON.stringify({ nonsense: true }); const path = `${PORT_PATH_PREFIX}/notify/${op}`;
    const s = signPortRequest({ caller: 'marketplace', secret: SECRET, method: 'POST', path, body });
    let status = 0; let out: any; const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
    await ctl.handle('notify', op, { rawBody: Buffer.from(body), headers: { ...Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])), 'idempotency-key': 'k1' }, body: JSON.parse(body) }, res);
    return { status, out };
  };
  it.each([['sendDirect', assertSendDirectInput], ['sendSecure', assertSendSecureInput], ['receiveInbound', assertReceiveInboundInput]] as const)('%s: bad input is 400 with the typed code', async (op, fn) => {
    const r = await run(op, fn as never);
    expect(r.status).toBe(400); expect(r.out).toMatchObject({ code: 'DIRECT_SEND_BAD_INPUT' });
  });
});
