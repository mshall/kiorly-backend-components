/**
 * P12-02-4a (W955): contracts of notify.sendDirect / notify.sendSecure, the keyed idempotency hash, the limiter order, the deadline plumbing and the
 * invalidToken answer. Every recipient, address, code and link below is SYNTHETIC. Nothing is sent: there is no provider, no network and no database.
 * Red-first: this file was written before the code it tests.
 */
import { createHash } from 'node:crypto';
import { PORT_DEFS } from './port-definitions';
import { PortError, PortUnavailableError, portDeadlineAt, type PortCallContext } from './port-contract';
import { execIdempotent } from './idempotent-exec';
import { MemoryPortStateStore, type PortStateStore } from './port-state-store';
import { SlidingWindowLimiter, type RateLimiter } from '../common/rate-limit';
import { HttpPortTransport } from './http-port-transport';
import { PortClients } from './port-clients';
import { PortRegistry } from './port-registry';
import { PortServerController } from './port-server';
import { bodyHash, signPortRequest, verifyPortRequest } from './port-signing';
import {
  DIRECT_SEND_BUDGETS, DIRECT_SEND_ERROR, DIRECT_SEND_LIMITS, DIRECT_SEND_PURPOSE_MAX_AGE_MS, DIRECT_SEND_OP_PURPOSES, SEND_DIRECT_PURPOSES, SEND_SECURE_PURPOSES,
  SEND_SECURE_IDEMPOTENCY, assertSendDirectInput, assertSendSecureInput, deriveSendSecureHashKey, maskSecurityBody, resolveDirectSendBudgets, sendSecureHashBody,
  toSendDirectAnswer, toSendSecureAnswer, DirectSendInputError,
} from '../common/ports/direct-send-port';
import { spendDirectSendBudget } from './direct-send-budget';

const SECRET = 'unit-test-pair-secret-0123456789abcdef-xyz';
const SECRET_PREVIOUS = 'unit-test-previous-secret-0123456789abcdef-q';
const NOW = Date.parse('2026-12-27T10:00:00.000Z');
const OTP = '482913'; // synthetic one-time code
const LINK_TOKEN = 'lnk_SYNTHETIC_reveal_token_7f3a9c1e'; // synthetic link token
const PHONE = '+201000000001'; // synthetic number

const secureInput = (over: Record<string, unknown> = {}) => ({
  purpose: 'LEAD_REVEAL_OTP', templateId: 'lead_reveal_otp', locale: 'en', market: 'EG',
  recipient: { kind: 'PHONE_E164', value: PHONE },
  variables: { code: OTP, link: `https://example.invalid/r/${LINK_TOKEN}` },
  body: `Your code is ${OTP}. Link: https://example.invalid/r/${LINK_TOKEN}`,
  ...over,
});
const directInput = (over: Record<string, unknown> = {}) => ({
  purpose: 'AVAILABILITY_NOTICE', templateId: 'availability_notice', locale: 'en', market: 'EG', issuedAt: new Date(NOW - 1000).toISOString(),
  recipient: { kind: 'EMAIL', value: 'person@example.invalid' }, variables: { slot: 'tomorrow' }, body: 'rendered', ...over,
});

describe('contract: the two ops are bound to disjoint purposes (a SECURITY purpose can never be durable)', () => {
  it('sendDirect is durable and sendSecure is not; sendSecure has no transport retry and its own timeout', () => {
    const ops = PORT_DEFS.notify.ops;
    expect(ops.sendDirect).toMatchObject({ mutating: true, durable: true, timeoutMs: 5000 });
    expect(ops.sendSecure.mutating).toBe(true);
    expect(ops.sendSecure.durable).toBeFalsy();
    expect(ops.sendSecure.retries).toBe(0);
    expect(ops.sendSecure.timeoutMs).toBe(8000);
    expect(typeof ops.sendSecure.hashBody).toBe('function');
    expect(Object.keys(ops).sort()).toEqual(['receiveInbound', 'send', 'sendDirect', 'sendSecure']); // notify.send is not edited
    expect(ops.send).toEqual({ mutating: true, timeoutMs: 5000, durable: true });
  });
  it('no durable op of the notify port accepts a SECURITY purpose (enumerated from PORT_DEFS, not from a hand list)', () => {
    for (const [op, def] of Object.entries(PORT_DEFS.notify.ops)) {
      const purposes: readonly string[] = (DIRECT_SEND_OP_PURPOSES as Record<string, readonly string[]>)[op] ?? [];
      if (def.durable) for (const s of SEND_SECURE_PURPOSES) expect(purposes).not.toContain(s);
    }
    expect(DIRECT_SEND_OP_PURPOSES.sendDirect).toEqual(SEND_DIRECT_PURPOSES);
    expect(DIRECT_SEND_OP_PURPOSES.sendSecure).toEqual(SEND_SECURE_PURPOSES);
  });
  it('sendDirect rejects both SECURITY purposes and sendSecure rejects every other purpose', () => {
    for (const p of SEND_SECURE_PURPOSES) expect(() => assertSendDirectInput(directInput({ purpose: p }), NOW)).toThrow(expect.objectContaining({ status: 400, code: DIRECT_SEND_ERROR.BAD_INPUT }));
    for (const p of SEND_DIRECT_PURPOSES) expect(() => assertSendSecureInput(secureInput({ purpose: p }))).toThrow(expect.objectContaining({ status: 400, code: DIRECT_SEND_ERROR.BAD_INPUT }));
    expect(() => assertSendSecureInput(secureInput({ purpose: 'LEAD_REVEAL_LINK' }))).not.toThrow();
  });
});

describe('contract: input validation (closed lists, bounded, no unknown fields)', () => {
  it('accepts a minimal valid sendDirect and sendSecure', () => {
    expect(() => assertSendDirectInput(directInput(), NOW)).not.toThrow();
    expect(() => assertSendSecureInput(secureInput())).not.toThrow();
  });
  it.each([
    ['unknown field', { extra: 1 }],
    ['unknown locale', { locale: 'de' }],
    ['MARKETING class field', { messageClass: 'MARKETING' }],
    ['caller-supplied sender', { sender: 'x' }],
    ['recipient list', { recipient: [{ kind: 'EMAIL', value: 'a@example.invalid' }] }],
    ['recipient and targets together', { targets: [{ channel: 'EMAIL', kind: 'EMAIL', value: 'a@example.invalid' }] }],
    ['21 variables', { variables: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, 'v'])) }],
    ['variable over 500 characters', { variables: { a: 'x'.repeat(501) } }],
    ['body over 4096 characters', { purpose: 'WA_BOOKING_REPLY', body: 'x'.repeat(4097) }],
    ['data on a non-PUSH purpose', { data: { a: 'b' } }],
  ])('sendDirect rejects %s', (_n, over) => { expect(() => assertSendDirectInput(directInput(over), NOW)).toThrow(DirectSendInputError); });
  it('sendSecure rejects issuedAt, data, DEVICE_TOKEN and SUB recipients, more than 4 targets, and an unknown field', () => {
    expect(() => assertSendSecureInput(secureInput({ issuedAt: new Date(NOW).toISOString() }))).toThrow(DirectSendInputError);
    expect(() => assertSendSecureInput(secureInput({ data: { a: 'b' } }))).toThrow(DirectSendInputError);
    expect(() => assertSendSecureInput(secureInput({ recipient: { kind: 'DEVICE_TOKEN', value: 'tok' } }))).toThrow(DirectSendInputError);
    expect(() => assertSendSecureInput(secureInput({ recipient: { kind: 'SUB', value: 'sub-1' } }))).toThrow(DirectSendInputError);
    const five = Array.from({ length: 5 }, (_, i) => ({ channel: ['SMS', 'WHATSAPP', 'EMAIL', 'PUSH', 'SMS'][i], kind: 'PHONE_E164', value: PHONE }));
    expect(() => assertSendSecureInput(secureInput({ recipient: undefined, targets: five }))).toThrow(DirectSendInputError);
    expect(() => assertSendSecureInput(secureInput({ nope: true }))).toThrow(DirectSendInputError);
  });
  it('a refusal never echoes the recipient, the body or the code', () => {
    let msg = '';
    try { assertSendSecureInput(secureInput({ locale: 'zz' })); } catch (e) { msg = JSON.stringify({ m: (e as Error).message, c: (e as DirectSendInputError).code }); }
    for (const s of [OTP, LINK_TOKEN, PHONE]) expect(msg).not.toContain(s);
  });
});

describe('contract: freshness of sendDirect is a per-purpose age; sendSecure has none', () => {
  it('the table is the design table and never above 22 h', () => {
    expect(DIRECT_SEND_PURPOSE_MAX_AGE_MS.WA_BOOKING_REPLY).toBe(5 * 60_000);
    expect(DIRECT_SEND_PURPOSE_MAX_AGE_MS.AI_ASSISTANT_REPLY).toBe(5 * 60_000);
    expect(DIRECT_SEND_PURPOSE_MAX_AGE_MS.PUSH_PASSPORT_LINK).toBe(3_600_000);
    expect(DIRECT_SEND_PURPOSE_MAX_AGE_MS.AI_COST_ALERT).toBe(4 * 3_600_000);
    expect(DIRECT_SEND_PURPOSE_MAX_AGE_MS.AVAILABILITY_NOTICE).toBe(22 * 3_600_000);
    for (const p of SEND_DIRECT_PURPOSES) expect(DIRECT_SEND_PURPOSE_MAX_AGE_MS[p]).toBeLessThanOrEqual(22 * 3_600_000);
  });
  it('a command older than its purpose age is DIRECT_SEND_STALE; a future one beyond 60 s is refused', () => {
    const stale = directInput({ purpose: 'WA_BOOKING_REPLY', recipient: { kind: 'PHONE_E164', value: PHONE }, issuedAt: new Date(NOW - 5 * 60_000 - 1).toISOString() });
    expect(() => assertSendDirectInput(stale, NOW)).toThrow(expect.objectContaining({ status: 400, code: DIRECT_SEND_ERROR.STALE }));
    expect(() => assertSendDirectInput({ ...stale, issuedAt: new Date(NOW - 5 * 60_000).toISOString() }, NOW)).not.toThrow();
    expect(() => assertSendDirectInput({ ...stale, issuedAt: new Date(NOW + 61_000).toISOString() }, NOW)).toThrow(DirectSendInputError);
  });
});

describe('sendSecure hashBody: the code is never in the idempotency hash (F1)', () => {
  const ctx = { secret: SECRET, idempotencyKey: 'lead-reveal-otp:lead-1:1' };
  it('the same key and the same non-secret fields hash equal even when the code and link differ (replay, not a second send)', () => {
    const a = sendSecureHashBody(secureInput(), ctx);
    const b = sendSecureHashBody(secureInput({ variables: { code: '000111', link: 'https://example.invalid/r/other' }, body: 'Your code is 000111' }), ctx);
    expect(a).toBe(b);
  });
  it('a different recipient, purpose, template, locale, market, channel set or key changes the hash', () => {
    const base = sendSecureHashBody(secureInput(), ctx);
    expect(sendSecureHashBody(secureInput({ recipient: { kind: 'PHONE_E164', value: '+201000000002' } }), ctx)).not.toBe(base);
    expect(sendSecureHashBody(secureInput({ purpose: 'LEAD_REVEAL_LINK' }), ctx)).not.toBe(base);
    expect(sendSecureHashBody(secureInput({ templateId: 'other' }), ctx)).not.toBe(base);
    expect(sendSecureHashBody(secureInput({ locale: 'ar' }), ctx)).not.toBe(base);
    expect(sendSecureHashBody(secureInput({ market: 'AE' }), ctx)).not.toBe(base);
    expect(sendSecureHashBody(secureInput(), { ...ctx, idempotencyKey: 'lead-reveal-otp:lead-1:2' })).not.toBe(base);
  });
  it('an offline attacker who knows every other field cannot test code guesses against the stored hash (a plain sha256 would let them)', () => {
    const real = secureInput();
    const stored = sendSecureHashBody(real, ctx);
    const plain = (code: string) => createHash('sha256').update(JSON.stringify({ ...real, variables: { ...(real.variables as object), code }, body: String(real.body).replace(OTP, code) })).digest('hex');
    // sanity of the attack itself: a plain sha256 of the body DOES match for the right guess (this is the weakness the hook removes)
    expect(plain(OTP)).toBe(createHash('sha256').update(JSON.stringify(real)).digest('hex'));
    for (let g = 482_000; g < 483_000; g++) { const guess = String(g).padStart(6, '0'); expect(stored).not.toBe(plain(guess)); expect(stored).not.toBe(createHash('sha256').update(guess).digest('hex')); }
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).not.toContain(OTP);
  });
  it('is keyed: another secret gives another hash; the key is HKDF-derived, never the transport secret itself', () => {
    expect(sendSecureHashBody(secureInput(), { ...ctx, secret: SECRET_PREVIOUS })).not.toBe(sendSecureHashBody(secureInput(), ctx));
    const k = deriveSendSecureHashKey(SECRET);
    expect(k.length).toBe(32);
    expect(k.toString('utf8')).not.toBe(SECRET);
    expect(deriveSendSecureHashKey(SECRET).equals(k)).toBe(true); // deterministic
    expect(deriveSendSecureHashKey(SECRET_PREVIOUS).equals(k)).toBe(false);
  });
  it('with no secret configured (LOCAL development) it uses a per-process random key: stable in the process, never guessable', () => {
    const a = sendSecureHashBody(secureInput(), { idempotencyKey: ctx.idempotencyKey });
    expect(sendSecureHashBody(secureInput(), { idempotencyKey: ctx.idempotencyKey })).toBe(a);
    expect(a).not.toBe(sendSecureHashBody(secureInput(), ctx));
  });
  it('mutation guard: a hash that included the code would differ for a different code (this must be false for the real hook)', () => {
    const leaky = (i: any) => createHash('sha256').update(JSON.stringify(i)).digest('hex');
    expect(leaky(secureInput())).not.toBe(leaky(secureInput({ variables: { code: '000111' } }))); // the leaky construction is detectable
    expect(sendSecureHashBody(secureInput(), ctx)).toBe(sendSecureHashBody(secureInput({ variables: { code: '000111' } }), ctx));
  });
});

describe('sendSecure end to end through the idempotency layer: the code is in no stored record, answer, log or mock row (secrecy grep)', () => {
  const run = async (store: MemoryPortStateStore, key: string, input: any, secret = SECRET) => {
    const logs: string[] = [], mockRows: any[] = [], answers: unknown[] = [];
    let sends = 0;
    const hash = PORT_DEFS.notify.ops.sendSecure.hashBody!(input, JSON.stringify(input), { secret, idempotencyKey: key });
    const r = await execIdempotent(store, 'notify.sendSecure', key, hash, async () => {
      const v = assertSendSecureInput(input);
      sends++;
      logs.push(`purpose=${v.purpose} channel=SMS outcome=SENT messageLogId=ml-1`);
      mockRows.push({ id: 'ml-1', channel: 'SMS', body: maskSecurityBody(v.purpose, v.body) }); // what the hub writes in mock mode
      return toSendSecureAnswer({ outcome: 'SENT', channel: 'SMS', messageLogId: 'ml-1', code: OTP, recipient: PHONE, body: v.body });
    }, PORT_DEFS.notify.ops.sendSecure.idempotency!(input));
    answers.push(r.body);
    return { r, logs, mockRows, answers, sends: () => sends };
  };
  it('five-way grep after one synthetic OTP run: stored idempotency slot, outbox, MessageLog mock row, logs, answers', async () => {
    const store = new MemoryPortStateStore(() => NOW);
    const o = await run(store, 'lead-reveal-otp:lead-1:1', secureInput());
    const slot = await store.read('idem:notify.sendSecure:lead-reveal-otp:lead-1:1');
    const first = await o.r;
    const replay = (await run(store, 'lead-reveal-otp:lead-1:1', secureInput())).r;
    const everything = JSON.stringify({ slot, logs: o.logs, mock: o.mockRows, answers: o.answers, replay: replay.body });
    for (const secret of [OTP, LINK_TOKEN, PHONE]) expect(everything).not.toContain(secret);
    expect(first.body).toEqual({ outcome: 'SENT', channel: 'SMS', messageLogId: 'ml-1' }); // exactly three fields, no code, no recipient
    expect(replay.body).toEqual({ outcome: 'SENT', channel: 'SMS', messageLogId: 'ml-1' });
    expect(replay.replayed).toBe(true);
    // the outbox: a durable-op enqueue is the only way a payload reaches an outbox row; sendSecure is not durable (also proved in the PortClients test below)
    expect(PORT_DEFS.notify.ops.sendSecure.durable).toBeFalsy();
  });
  it('same key, new code, same non-secret fields: the stored answer, no second send', async () => {
    const store = new MemoryPortStateStore(() => NOW);
    const a = await run(store, 'k-otp-1', secureInput());
    const b = await run(store, 'k-otp-1', secureInput({ variables: { code: '000111' }, body: 'Your code is 000111' }));
    expect(a.sends()).toBe(1); expect(b.sends()).toBe(0); expect(b.r.replayed).toBe(true);
  });
  it('same key, a different recipient: 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const store = new MemoryPortStateStore(() => NOW);
    await run(store, 'k-otp-2', secureInput());
    await expect(run(store, 'k-otp-2', secureInput({ recipient: { kind: 'PHONE_E164', value: '+201000000002' } }))).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  });
  it('rotation (HKDF rule): a replay verified by another secret answers 409 IDEMPOTENCY_KEY_REUSED, never a second send', async () => {
    const store = new MemoryPortStateStore(() => NOW);
    await run(store, 'k-otp-3', secureInput(), SECRET);
    await expect(run(store, 'k-otp-3', secureInput(), SECRET_PREVIOUS)).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  });
  it('the stored copy of a SECURITY answer lives 15 minutes at most', () => {
    expect(SEND_SECURE_IDEMPOTENCY.ttlMs).toBe(15 * 60_000);
    expect(SEND_SECURE_IDEMPOTENCY.redactStored({ outcome: 'SENT', channel: 'SMS', messageLogId: 'ml-1', code: OTP })).toEqual({ outcome: 'SENT', channel: 'SMS', messageLogId: 'ml-1' });
  });
  it('maskSecurityBody removes the code and the link token from the body written to a mock row', () => {
    const v = assertSendSecureInput(secureInput());
    const masked = maskSecurityBody(v.purpose, v.body);
    expect(masked).not.toContain(OTP); expect(masked).not.toContain(LINK_TOKEN);
    expect(masked.length).toBeGreaterThan(0);
  });
});

describe('PortClients: a SECURITY call is never queued (no outbox row, whatever the transport does)', () => {
  it('owner down on a REMOTE sendSecure call: a typed 503 reaches the caller and nothing is enqueued; sendDirect in the same state is queued', async () => {
    const enqueue = jest.fn(async () => undefined);
    const transport = { call: jest.fn(async () => { throw new PortUnavailableError('PORT_NETWORK', 'down'); }) } as unknown as HttpPortTransport;
    const clients = new PortClients(new PortRegistry(), new MemoryPortStateStore(), transport, { enqueue, register: jest.fn() } as any, {} as any);
    clients.env = { SEPARATION_PORT_NOTIFY_SENDSECURE_REMOTE: 'true', SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE: 'true' }; // per-op flags (the port-level flag no longer turns the new ops on)
    await expect(clients.call('notify', 'sendSecure', secureInput(), { idempotencyKey: 'k-sec' })).rejects.toBeInstanceOf(PortUnavailableError);
    expect(enqueue).not.toHaveBeenCalled();
    await expect(clients.call('notify', 'sendDirect', directInput(), { idempotencyKey: 'k-dir' })).resolves.toMatchObject({ queued: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('transport: sendSecure is never retried by the transport (retries 0, no Retry-After wait); sendDirect keeps the default', () => {
  const res = (status: number, headers: Record<string, string> = {}) => ({ status, text: async () => '', headers: { get: (n: string) => headers[n.toLowerCase()] ?? null } }) as unknown as Response;
  const mk = (status: number) => {
    const fetchImpl = jest.fn(async () => res(status, { 'retry-after': '1' }));
    const sleep = jest.fn(async () => undefined);
    const t = new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace' }, fetchImpl: fetchImpl as any, sleep, now: () => NOW, random: () => 0.5 });
    return { t, fetchImpl, sleep };
  };
  it.each([502, 429, 503])('sendSecure on HTTP %i makes exactly one request and never sleeps', async (status) => {
    const { t, fetchImpl, sleep } = mk(status);
    await expect(t.call(PORT_DEFS.notify, 'sendSecure', secureInput(), 'k-1')).rejects.toBeInstanceOf(PortUnavailableError);
    expect(fetchImpl).toHaveBeenCalledTimes(1); expect(sleep).not.toHaveBeenCalled();
  });
  it('sendDirect on HTTP 502 still retries (1 + 2 attempts)', async () => {
    const { t, fetchImpl } = mk(502);
    await expect(t.call(PORT_DEFS.notify, 'sendDirect', directInput(), 'k-2')).rejects.toBeInstanceOf(PortUnavailableError);
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(1);
  });
});

describe('limiter order (R3, N1): peek first, spend after every check', () => {
  const clock = () => { let t = NOW; return { now: () => t, advance: (ms: number) => { t += ms; } }; };
  const req = (over: Record<string, unknown> = {}) => ({ op: 'sendSecure' as const, purpose: 'LEAD_REVEAL_OTP', caller: 'marketplace', recipientHash: 'h-1', ...over });
  const counts = (l: SlidingWindowLimiter, c: ReturnType<typeof clock>) => ({
    first: (h: string) => l.count(`first:LEAD_REVEAL_OTP:marketplace:${h}`, 3_600_000),
    fresh: l.count('new:LEAD_REVEAL_OTP:marketplace', 3_600_000),
  });
  it('ceilings: config can lower a budget, never raise it', () => {
    const b = resolveDirectSendBudgets('sendSecure', { newRecipientsPerHour: 99_999, perCallerPerMinute: 5 });
    expect(b.newRecipientsPerHour).toBe(DIRECT_SEND_BUDGETS.sendSecure.newRecipientsPerHour);
    expect(b.perCallerPerMinute).toBe(5);
    expect(DIRECT_SEND_BUDGETS.sendSecure).toMatchObject({ perRecipientPurposePerHour: 3, perRecipientPurposePerDay: 10, perRecipientAllPurposesPerDay: 10, perCallerPerMinute: 20, globalPerHour: 300, globalPerDay: 2000, newRecipientsPerHour: 200 });
    expect(DIRECT_SEND_BUDGETS.sendDirect).toMatchObject({ perRecipientPurposePerHour: 20, perRecipientAllPurposesPerDay: 60, perCallerPerMinute: 120, globalPerDay: 5000 });
    expect(DIRECT_SEND_BUDGETS.sendDirect.newRecipientsPerHour).toBeUndefined();
  });
  it('RED (R3): at the distinct-recipient cap, a number refused once is refused again on retry (a refused request must not mark it seen)', async () => {
    const c = clock(), l = new SlidingWindowLimiter(c.now);
    const o = { budgets: { newRecipientsPerHour: 2 } };
    await spendDirectSendBudget(l, req({ recipientHash: 'a' }), o);
    await spendDirectSendBudget(l, req({ recipientHash: 'b' }), o);
    for (let i = 0; i < 3; i++) await expect(spendDirectSendBudget(l, req({ recipientHash: 'c' }), o)).rejects.toMatchObject({ status: 429, code: DIRECT_SEND_ERROR.RATE_LIMITED, cacheable: false });
    expect(counts(l, c).first('c')).toBe(0); // never marked seen
    expect(counts(l, c).fresh).toBe(2); // the cap was not exceeded by the refusals
    await expect(spendDirectSendBudget(l, req({ recipientHash: 'a' }), o)).resolves.toBeDefined(); // an already-seen number is not a new recipient
  });
  it('a refused request spends nothing in any scope (peek, then spend)', async () => {
    const c = clock(), l = new SlidingWindowLimiter(c.now);
    const o = { budgets: { perRecipientPurposePerHour: 1 } };
    await spendDirectSendBudget(l, req(), o);
    const snap = () => JSON.stringify([...(l as any).hits.entries()]);
    const before = snap();
    await expect(spendDirectSendBudget(l, req(), o)).rejects.toMatchObject({ status: 429, cacheable: false });
    expect(snap()).toBe(before);
  });
  it('the 429 carries retryAfterSec and no recipient hash', async () => {
    const c = clock(), l = new SlidingWindowLimiter(c.now);
    await spendDirectSendBudget(l, req(), { budgets: { perRecipientPurposePerHour: 1 } });
    const e: PortError = await spendDirectSendBudget(l, req({ recipientHash: 'h-1' }), { budgets: { perRecipientPurposePerHour: 1 } }).catch((x) => x);
    expect(e.extra).toEqual({ retryAfterSec: expect.any(Number) });
    expect(JSON.stringify(e)).not.toContain('h-1');
  });
  it('N1: a refused first-seen hit (two requests racing for one new number) is "already seen", not a 429', async () => {
    const c = clock(), inner = new SlidingWindowLimiter(c.now);
    const racing: RateLimiter = {
      hit: (k, n, w) => (k.startsWith('first:') ? { ok: false, retryAfterSec: 1 } : inner.hit(k, n, w)),
      blocked: (k, n, w) => inner.blocked(k, n, w), reset: () => inner.reset(),
    };
    await expect(spendDirectSendBudget(racing, req())).resolves.toMatchObject({ newRecipient: false }); // R3: the loser of the race is not new
  });
  it('a hit refused after its peek passed (a race on a budget scope) is a 429 cacheable:false; the over-count is accepted', async () => {
    const c = clock(), inner = new SlidingWindowLimiter(c.now);
    const racing: RateLimiter = {
      hit: (k, n, w) => (k.startsWith('new:') ? { ok: false, retryAfterSec: 7 } : inner.hit(k, n, w)),
      blocked: (k, n, w) => inner.blocked(k, n, w), reset: () => inner.reset(),
    };
    await expect(spendDirectSendBudget(racing, req())).rejects.toMatchObject({ status: 429, cacheable: false });
    expect(inner.count('first:LEAD_REVEAL_OTP:marketplace:h-1', 3_600_000)).toBe(0); // new: is spent before first:, so the number is not marked seen
  });
  it('sendDirect has no distinct-recipient budget and no first-seen key', async () => {
    const c = clock(), l = new SlidingWindowLimiter(c.now);
    await spendDirectSendBudget(l, { op: 'sendDirect', purpose: 'AVAILABILITY_NOTICE', caller: 'marketplace', recipientHash: 'x' });
    expect([...(l as any).hits.keys()].some((k: string) => k.startsWith('first:') || k.startsWith('new:'))).toBe(false);
  });
  it('limits per recipient and purpose: 3 per hour for sendSecure, the 4th is refused; keys hold the keyed hash, never an address', async () => {
    const c = clock(), l = new SlidingWindowLimiter(c.now);
    for (let i = 0; i < 3; i++) await spendDirectSendBudget(l, req());
    await expect(spendDirectSendBudget(l, req())).rejects.toMatchObject({ status: 429 });
    expect([...(l as any).hits.keys()].join('|')).not.toMatch(/@|\+20/);
  });
  it('transport attempts spend one unit: a replayed stored answer never reaches the limiter (limiter runs inside the claimed run)', async () => {
    const c = clock(), l = new SlidingWindowLimiter(c.now), store = new MemoryPortStateStore(c.now);
    const attempt = () => execIdempotent(store, 'notify.sendSecure', 'k-budget', 'h', async () => { await spendDirectSendBudget(l, req()); return { outcome: 'SENT', channel: 'SMS', messageLogId: 'ml-1' }; });
    await attempt(); await attempt(); await attempt();
    expect(l.count('first:LEAD_REVEAL_OTP:marketplace:h-1', 3_600_000)).toBe(1);
    expect([...(l as any).hits.entries()].every(([, v]: [string, number[]]) => v.length === 1)).toBe(true); // one unit per scope for three attempts
  });
});

describe('PortError.cacheable and execIdempotent: a 429 is not stored under the key', () => {
  it('cacheable:false releases the key, so a retry after Retry-After can send; a plain 4xx is still stored', async () => {
    const store = new MemoryPortStateStore(() => NOW);
    let n = 0;
    const run = () => execIdempotent(store, 's', 'k', 'h', async () => { n++; if (n === 1) throw new PortError(429, DIRECT_SEND_ERROR.RATE_LIMITED, undefined, { retryAfterSec: 5 }, undefined, false); return { ok: n }; });
    await expect(run()).rejects.toMatchObject({ status: 429, cacheable: false });
    expect(await store.read('idem:s:k')).toBeUndefined(); // released, nothing stored
    await expect(run()).resolves.toMatchObject({ body: { ok: 2 }, replayed: false });
    let m = 0;
    const run400 = () => execIdempotent(store, 's', 'k400', 'h', async () => { m++; throw new PortError(400, 'X'); });
    await expect(run400()).rejects.toMatchObject({ status: 400 }); await expect(run400()).rejects.toMatchObject({ status: 400 });
    expect(m).toBe(1); // the definitive 4xx family is stored (cacheable undefined means cacheable)
  });
  it('PortError.cacheable defaults to undefined (no other op changes)', () => { expect(new PortError(400, 'X').cacheable).toBeUndefined(); });
});

describe('deadline plumbing: the relative header becomes a receive-time deadline on the owner clock (N4)', () => {
  it('portDeadlineAt: receive time + min(cap 6 s, header); absent, zero, negative or garbage = the 6 s default', () => {
    expect(portDeadlineAt('3000', NOW)).toBe(NOW + 3000);
    expect(portDeadlineAt('8000', NOW)).toBe(NOW + 6000);
    expect(portDeadlineAt(undefined, NOW)).toBe(NOW + 6000);
    for (const bad of ['', '0', '-5', 'abc', '1e9x', 'NaN', 'Infinity']) expect(portDeadlineAt(bad, NOW)).toBe(NOW + 6000);
    expect(portDeadlineAt('1', NOW)).toBe(NOW + 1);
  });
  describe('port-server', () => {
    const ENV = { SEPARATION_PORT_NOTIFY_SERVE: 'true', SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_SECRET_PREVIOUS: SECRET_PREVIOUS };
    const saved: Record<string, string | undefined> = {};
    beforeAll(() => { for (const k of Object.keys(ENV)) saved[k] = process.env[k]; Object.assign(process.env, ENV); });
    afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
    const call = async (ctl: PortServerController, op: string, body: unknown, over: { secret?: string; header?: string; key?: string } = {}) => {
      const raw = JSON.stringify(body), path = `/api/v1/internal/ports/notify/${op}`;
      const s = signPortRequest({ caller: 'marketplace', secret: over.secret ?? SECRET, method: 'POST', path, body: raw, idempotencyKey: over.key ?? 'k-srv-1' });
      const headers: Record<string, string> = { ...(s.headers as Record<string, string>) };
      if (over.header !== undefined) headers['x-kiorly-deadline-ms'] = over.header;
      let status = 0, out: any; const res = { setHeader: () => undefined, status(c: number) { status = c; return this; }, json(b: unknown) { out = b; return this; } };
      await ctl.handle('notify', op, { headers, rawBody: Buffer.from(raw) }, res);
      return { status, out };
    };
    const setup = () => {
      const registry = new PortRegistry(), seen: PortCallContext[] = [];
      registry.register('notify', 'sendSecure', async (_i: unknown, ctx: PortCallContext) => { seen.push(ctx); return { outcome: 'SENT', channel: 'SMS', messageLogId: 'ml-1' }; });
      return { ctl: new PortServerController(registry, new MemoryPortStateStore()), seen };
    };
    it('the handler context carries the owner receive time and deadline = receive + min(6 s, header)', async () => {
      const { ctl, seen } = setup();
      const t0 = Date.now();
      expect((await call(ctl, 'sendSecure', secureInput(), { header: '3000', key: 'a' })).status).toBe(200);
      expect((await call(ctl, 'sendSecure', secureInput({ recipient: { kind: 'PHONE_E164', value: '+201000000002' } }), { header: '8000', key: 'b' })).status).toBe(200);
      expect((await call(ctl, 'sendSecure', secureInput({ recipient: { kind: 'PHONE_E164', value: '+201000000003' } }), { key: 'c' })).status).toBe(200);
      const t1 = Date.now();
      expect(seen).toHaveLength(3);
      for (const c of seen) { expect(c.receivedAtMs).toBeGreaterThanOrEqual(t0); expect(c.receivedAtMs).toBeLessThanOrEqual(t1); }
      expect(seen[0].deadlineAtMs! - seen[0].receivedAtMs!).toBe(3000);
      expect(seen[1].deadlineAtMs! - seen[1].receivedAtMs!).toBe(6000);
      expect(seen[2].deadlineAtMs! - seen[2].receivedAtMs!).toBe(6000);
    });
    it('the keyed hash hook is applied by the server: a replay with a different code is the stored answer, a different recipient is 409', async () => {
      const { ctl, seen } = setup();
      expect((await call(ctl, 'sendSecure', secureInput())).status).toBe(200);
      const again = await call(ctl, 'sendSecure', secureInput({ variables: { code: '000111' }, body: 'Your code is 000111' }), { header: '1000' });
      expect(again.status).toBe(200); expect(seen).toHaveLength(1); // replayed, handler not run again
      expect((await call(ctl, 'sendSecure', secureInput({ recipient: { kind: 'PHONE_E164', value: '+201000000009' } }))).status).toBe(409);
    });
    it('rotation on the callee: the hash key comes from the secret that VERIFIED the request (index returned by verifyPortRequest)', async () => {
      const { ctl } = setup();
      expect((await call(ctl, 'sendSecure', secureInput(), { secret: SECRET, key: 'rot' })).status).toBe(200);
      const viaPrevious = await call(ctl, 'sendSecure', secureInput(), { secret: SECRET_PREVIOUS, key: 'rot' });
      expect(viaPrevious.status).toBe(409); expect(viaPrevious.out).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      const r = verifyPortRequest({ headers: signPortRequest({ caller: 'marketplace', secret: SECRET_PREVIOUS, method: 'POST', path: '/p', body: '{}' }).headers, method: 'POST', path: '/p', body: '{}', secrets: [SECRET, SECRET_PREVIOUS] });
      expect(r).toMatchObject({ ok: true, secretIndex: 1 });
    });
    it('a 429 raised by the handler is answered 429 and the key is released (a retry runs again)', async () => {
      const registry = new PortRegistry(); let n = 0;
      registry.register('notify', 'sendSecure', async () => { n++; if (n === 1) throw new PortError(429, DIRECT_SEND_ERROR.RATE_LIMITED, undefined, { retryAfterSec: 3 }, undefined, false); return { outcome: 'SENT', channel: 'SMS', messageLogId: 'ml-2' }; });
      const ctl = new PortServerController(registry, new MemoryPortStateStore());
      expect((await call(ctl, 'sendSecure', secureInput(), { key: 'k429' })).status).toBe(429);
      expect((await call(ctl, 'sendSecure', secureInput(), { key: 'k429' })).status).toBe(200);
      expect(n).toBe(2);
    });
  });
});

describe('invalidToken in the sendDirect answer (R4, C3)', () => {
  it('the answer carries a strict boolean invalidToken, true only when the provider reported the token dead', () => {
    expect(toSendDirectAnswer({ outcome: 'FAILED', channel: 'PUSH', messageLogId: 'ml-3', retryable: false, invalidToken: true })).toEqual({ outcome: 'FAILED', channel: 'PUSH', messageLogId: 'ml-3', retryable: false, invalidToken: true });
    expect(toSendDirectAnswer({ outcome: 'SENT', channel: 'PUSH', messageLogId: 'ml-3' })).toEqual({ outcome: 'SENT', channel: 'PUSH', messageLogId: 'ml-3', retryable: false, invalidToken: false });
    for (const v of ['true', 1, 'yes', {}, null, undefined]) expect(toSendDirectAnswer({ outcome: 'FAILED', channel: 'PUSH', messageLogId: 'm', invalidToken: v }).invalidToken).toBe(false);
  });
  it('the answer never carries a recipient, a token value, a body, a code or any other field', () => {
    const a = toSendDirectAnswer({ outcome: 'FAILED', channel: 'PUSH', messageLogId: 'm', invalidToken: true, to: 'dev-token-1', token: 'dev-token-1', body: 'hello', code: OTP, recipient: PHONE, error: PHONE });
    expect(Object.keys(a).sort()).toEqual(['channel', 'invalidToken', 'messageLogId', 'outcome', 'retryable']);
    expect(JSON.stringify(a)).not.toMatch(/dev-token-1|hello|482913|\+2010/);
  });
  it('an unknown outcome is refused rather than passed through; sendSecure has no invalidToken and no retryable field', () => {
    expect(() => toSendDirectAnswer({ outcome: 'WHATEVER', channel: 'PUSH', messageLogId: 'm' })).toThrow();
    expect(Object.keys(toSendSecureAnswer({ outcome: 'FAILED', channel: 'SMS', messageLogId: 'm', invalidToken: true, retryable: true })).sort()).toEqual(['channel', 'messageLogId', 'outcome']);
  });
});

describe('signing is unchanged for every other op', () => {
  it('bodyHash of a plain op is still the sha256 of the raw body (default hook = today)', () => {
    expect(bodyHash('{"a":1}')).toBe(createHash('sha256').update('{"a":1}').digest('hex'));
    expect(PORT_DEFS.notify.ops.send.hashBody).toBeUndefined();
    expect(PORT_DEFS.booking.ops.hold.hashBody).toBeUndefined();
  });
});
