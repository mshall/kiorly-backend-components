/** P12-02-4a review R2 (W966, Kimi C3, DeepSeek N1): `sub` is in the sendSecure idempotency hash, and a malformed shape is refused BEFORE hashing. Red first. */
import { PORT_DEFS } from '../common/ports/port-definitions';
import { execIdempotent } from './idempotent-exec';
import { MemoryPortStateStore } from './port-state-store';
import { sendSecureHashBody } from '../common/ports/direct-send-port';

const SECRET = 'unit-test-pair-secret-0123456789abcdef-xyz';
const ok = (o: Record<string, unknown> = {}) => ({ purpose: 'LEAD_REVEAL_OTP', templateId: 't', locale: 'en', market: 'EG', recipient: { kind: 'PHONE_E164', value: '+201000000001' }, variables: { code: '482913' }, body: 'code 482913', ...o });
const h = (i: unknown) => sendSecureHashBody(i, { secret: SECRET, idempotencyKey: 'k1' });

describe('R2', () => {
  it('a different sub under the same key is a different hash, and a stored replay is refused with 409 (never another subject\'s answer)', async () => {
    expect(h(ok({ sub: 'sub_A' }))).not.toBe(h(ok({ sub: 'sub_B' })));
    expect(h(ok())).not.toBe(h(ok({ sub: 'sub_A' })));
    const store = new MemoryPortStateStore();
    let runs = 0;
    const run = (sub: string) => execIdempotent(store, 'notify.sendSecure', 'k1', h(ok({ sub })), async () => { runs++; return { outcome: 'SENT' }; });
    await run('sub_A');
    await expect(run('sub_B')).rejects.toMatchObject({ status: 409 });
    expect(runs).toBe(1);
  });
  it('a malformed shape is refused before hashing (400), it never hashes like the clean one', () => {
    const clean: any = ok({ recipient: undefined, targets: [{ channel: 'SMS', kind: 'PHONE_E164', value: '+201000000001' }] });
    expect(() => h({ ...clean, targets: [...(clean.targets as unknown[]), 'x'] })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => h(ok({ recipient: 'nope' }))).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => h(ok({ recipient: undefined, targets: undefined }))).toThrow(expect.objectContaining({ status: 400 }));
  });
  it('the op definition uses the same rule', () => {
    expect(() => PORT_DEFS.notify.ops.sendSecure.hashBody!(ok({ recipient: 5 }), '', { secret: SECRET, idempotencyKey: 'k' })).toThrow(expect.objectContaining({ status: 400 }));
  });
});
