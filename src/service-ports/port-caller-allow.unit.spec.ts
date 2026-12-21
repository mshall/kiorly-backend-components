import { randomBytes } from 'node:crypto';
import { PortServerController } from './port-server';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { signPortRequest } from './port-signing';
import { PORT_PATH_PREFIX } from './service-ports-public';

const SECRET = randomBytes(24).toString('hex');
const PORT = 'service-handle-provider';

describe('port server caller allow-list (SEPARATION_PORT_ALLOWED_CALLERS)', () => {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => { for (const k of ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_SERVE', 'SEPARATION_PORT_ALLOWED_CALLERS']) saved[k] = process.env[k]; process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_SERVE = 'true'; });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  const run = async (caller: string) => {
    const registry = new PortRegistry(); registry.register(PORT as never, 'read', async () => ({ ok: true }));
    const ctl = new PortServerController(registry, new MemoryPortStateStore());
    const body = JSON.stringify({ key: 'x', method: 'y', args: [] }); const path = `${PORT_PATH_PREFIX}/${PORT}/read`;
    const s = signPortRequest({ caller, secret: SECRET, method: 'POST', path, body });
    let status = 0; let out: unknown;
    const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
    await ctl.handle(PORT, 'read', { rawBody: Buffer.from(body), headers: Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])), body: JSON.parse(body) }, res);
    return { status, out };
  };

  it('unset: any holder of the pair secret is accepted (unchanged default)', async () => {
    delete process.env.SEPARATION_PORT_ALLOWED_CALLERS;
    expect((await run('provider')).status).toBe(200);
  });
  it('set: the listed caller is accepted, every other caller is 403 CALLER_NOT_ALLOWED even with a valid signature', async () => {
    process.env.SEPARATION_PORT_ALLOWED_CALLERS = 'marketplace';
    expect((await run('marketplace')).status).toBe(200);
    const other = await run('provider');
    expect(other.status).toBe(403);
    expect(other.out).toEqual({ code: 'CALLER_NOT_ALLOWED' });
  });
});
