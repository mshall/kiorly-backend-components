/** P12-02-4a (W955) part 2, item 3: `OutboundMessage.logBody`. In mock mode the hub writes the rendered body to the MessageLog row; for a SECURITY purpose the caller passes a masked copy that the row keeps while the adapter still gets the real body. Synthetic code. Red-first. */
import { MessagingHub } from './messaging.hub';
import { maskSecurityBody } from '../common/ports/direct-send-port';

const OTP = '482913';
const body = `Your code is ${OTP}`;
const mk = (mode: 'mock' | 'real') => {
  const rows: any[] = [];
  const prisma: any = {
    messageLog: { create: jest.fn(async ({ data }: any) => { const r = { id: 'ml_1', ...data }; rows.push(r); return r; }), update: jest.fn(async ({ data }: any) => ({ id: 'ml_1', ...data })) },
    communicationSuppression: { count: jest.fn(async () => 0) },
  };
  const hub = new MessagingHub(prisma);
  const adapterSend = jest.fn(async () => ({ ok: true, providerRef: 'p1' }));
  jest.spyOn(hub as any, 'config').mockResolvedValue({});
  jest.spyOn(hub as any, 'adapter').mockReturnValue({ mode, send: adapterSend });
  return { hub, rows, adapterSend };
};
const msg = (over: Record<string, unknown> = {}) => ({ channel: 'SMS' as const, to: '+201000000001', templateId: 'lead_reveal_otp', locale: 'en', body, variables: { code: OTP }, messageClass: 'SECURITY' as const, ...over });

describe('hub.send logBody', () => {
  it('mock mode: the row keeps logBody (no code), the adapter still receives the real body', async () => {
    const { hub, rows, adapterSend } = mk('mock');
    await hub.send(msg({ logBody: maskSecurityBody('LEAD_REVEAL_OTP', body) }) as any);
    expect(rows[0].body).not.toContain(OTP);
    expect(rows[0].body.length).toBeGreaterThan(0);
    expect((adapterSend.mock.calls[0] as any[])[0].body).toBe(body);
  });
  it('unchanged without logBody: mock keeps the body, real mode keeps null', async () => {
    const m = mk('mock'); await m.hub.send(msg() as any); expect(m.rows[0].body).toBe(body);
    const r = mk('real'); await r.hub.send(msg({ logBody: 'masked' }) as any); expect(r.rows[0].body).toBeNull(); // real mode never stores a body, logBody or not
  });
  it('the whole row of a SECURITY send carries the code nowhere in mock mode when logBody is given', async () => {
    const { hub, rows } = mk('mock');
    await hub.send(msg({ logBody: maskSecurityBody('LEAD_REVEAL_OTP', body) }) as any);
    expect(JSON.stringify(rows)).not.toContain(OTP);
  });
});
