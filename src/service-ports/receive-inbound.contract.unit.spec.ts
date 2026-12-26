/** P12-02-4a (W955) part 2, item 2: `notify.receiveInbound` contract (the Marketplace WhatsApp route records the IN row at the owner). Synthetic data only. Red-first. */
import { PORT_DEFS } from './port-definitions';
import { execIdempotent } from './idempotent-exec';
import { MemoryPortStateStore } from './port-state-store';
import { DIRECT_SEND_ERROR, DirectSendInputError, assertReceiveInboundInput, receiveInboundHashBody, receiveInboundKey, toReceiveInboundAnswer } from '../common/ports/direct-send-port';

const SECRET = 'unit-test-pair-secret-0123456789abcdef-xyz';
const SECRET2 = 'unit-test-previous-secret-0123456789abcdef-q';
const FROM = '+201000000001';
const base = (over: Record<string, unknown> = {}) => ({ channel: 'WHATSAPP', from: FROM, text: 'book me tomorrow at ten', providerRef: 'wamid.SYNTHETIC123', ...over });

describe('receiveInbound op definition', () => {
  it('is a mutating, non-durable op (the provider retries) with a keyed hash hook; nothing else in the port changed', () => {
    const o = PORT_DEFS.notify.ops.receiveInbound;
    expect(o).toMatchObject({ mutating: true, timeoutMs: 5000 });
    expect(o.durable).toBeFalsy(); expect(o.retries).toBeUndefined(); expect(typeof o.hashBody).toBe('function');
    expect(Object.keys(PORT_DEFS.notify.ops).sort()).toEqual(['receiveInbound', 'send', 'sendDirect', 'sendSecure']);
  });
});

describe('assertReceiveInboundInput', () => {
  it('accepts the normalised WhatsApp body the Marketplace route builds (from, text, buttonPayload, providerRef)', () => {
    expect(assertReceiveInboundInput(base())).toMatchObject({ channel: 'WHATSAPP', from: FROM, providerRef: 'wamid.SYNTHETIC123' });
    expect(() => assertReceiveInboundInput(base({ text: undefined, buttonPayload: 'CONFIRM:abc123' }))).not.toThrow();
    expect(() => assertReceiveInboundInput({ channel: 'WHATSAPP', from: FROM, kind: 'media' })).not.toThrow();
  });
  it.each([
    ['caller time occurredAtMs (the owner stamps time itself)', { occurredAtMs: 1 }],
    ['caller time receivedAt', { receivedAt: '2026-12-27T10:00:00Z' }],
    ['a caller-chosen log id', { logId: 'x' }],
    ['another channel', { channel: 'SMS' }],
    ['a malformed number', { from: '0100' }],
    ['text over 4096', { text: 'x'.repeat(4097) }],
    ['an unknown kind', { kind: 'sticker' }],
    ['a malformed providerRef', { providerRef: 'has space' }],
    ['a malformed market', { market: 'egypt' }],
    ['an unknown field', { extra: 1 }],
  ])('rejects %s', (_n, over) => { expect(() => assertReceiveInboundInput(base(over))).toThrow(expect.objectContaining({ status: 400, code: DIRECT_SEND_ERROR.BAD_INPUT })); });
  it('never echoes the number or the text in a refusal', () => {
    let m = ''; try { assertReceiveInboundInput(base({ kind: 'sticker' })); } catch (e) { m = JSON.stringify([(e as Error).message, (e as DirectSendInputError).code]); }
    for (const s of [FROM, 'book me', 'SYNTHETIC123']) expect(m).not.toContain(s);
  });
  it('receiveInboundKey is derived from the provider message id; without one there is no key (the caller makes a per-request key)', () => {
    expect(receiveInboundKey(base())).toBe('wa-in:wamid.SYNTHETIC123');
    expect(receiveInboundKey(base({ providerRef: undefined }))).toBeUndefined();
  });
});

describe('answer', () => {
  it('is { logId, duplicate, stopHandled } only', () => {
    expect(toReceiveInboundAnswer({ logId: 'ml_1', duplicate: true, stopHandled: false, from: FROM, text: 'hi', id: 'x' })).toEqual({ logId: 'ml_1', duplicate: true, stopHandled: false });
    expect(toReceiveInboundAnswer({ logId: 'ml_1' })).toEqual({ logId: 'ml_1', duplicate: false, stopHandled: false });
    expect(toReceiveInboundAnswer({ logId: 'ml_1', duplicate: 'true' }).duplicate).toBe(false);
    expect(() => toReceiveInboundAnswer({ duplicate: true })).toThrow();
  });
});

describe('keyed idempotency hash: the message text is not in the stored record', () => {
  const ctx = { secret: SECRET, idempotencyKey: 'wa-in:wamid.SYNTHETIC123' };
  it('same key and same non-text fields hash equal even if the text differs; another sender or message id changes it; another secret changes it', () => {
    const a = receiveInboundHashBody(base(), ctx);
    expect(receiveInboundHashBody(base({ text: 'something else' }), ctx)).toBe(a);
    expect(receiveInboundHashBody(base({ from: '+201000000002' }), ctx)).not.toBe(a);
    expect(receiveInboundHashBody(base({ providerRef: 'wamid.OTHER' }), ctx)).not.toBe(a);
    expect(receiveInboundHashBody(base(), { ...ctx, secret: SECRET2 })).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
  it('end to end: the stored slot holds no text, no number', async () => {
    const store = new MemoryPortStateStore();
    const input = base();
    await execIdempotent(store, 'notify.receiveInbound', 'wa-in:wamid.SYNTHETIC123', PORT_DEFS.notify.ops.receiveInbound.hashBody!(input, JSON.stringify(input), ctx), async () => toReceiveInboundAnswer({ logId: 'ml_1', duplicate: false, stopHandled: false }));
    const slot = JSON.stringify(await store.read('idem:notify.receiveInbound:wa-in:wamid.SYNTHETIC123'));
    for (const s of ['book me', FROM]) expect(slot).not.toContain(s);
  });
  const ctx = { secret: SECRET, idempotencyKey: 'wa-in:wamid.SYNTHETIC123' };
});
