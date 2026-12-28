/**
 * Item 6: RED tests FIRST for narrow `pay-admin-owner` owner port covering the 4 Marketplace admin probes.
 * Design note (revision 2, addresses DeepSeek design review B1-B8): `design/p12-16-pay-admin-owner-port.md`.
 * Synthetic values only. Expected to FAIL on this draft PR (module/port def not implemented yet); `tsc --noEmit` passes.
 * No production file is edited by this PR.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { isPortRemote } from '../common/ports/port-config';
import { ApiError, AllExceptionsFilter } from '../common/errors';
import { PortError, PortUnavailableError } from '../service-ports/port-contract';
import { HttpException } from '@nestjs/common';

type Q = Record<string, unknown>;
interface OpSpec { mutating?: boolean; timeoutMs?: number; durable?: boolean }
interface ContractMod {
  PAY_ADMIN_OWNER_PORT_NAME: string;
  PAY_ADMIN_OWNER_OPS: Record<string, boolean>;
  PAY_ADMIN_OWNER_ERROR: { BAD_INPUT: string; UNAVAILABLE: string; NOT_LOCAL: string };
  payAdminOwnerRemoteMode: (env?: Record<string, string | undefined>) => boolean;
  payAdminTimerEnabled: (env?: Record<string, string | undefined>) => boolean;
  PAY_ADMIN_OWNER_DOWN_REASON: string;
  mapPayAdminRemoteError: (err: unknown) => Q;
  assertPayAdminOwnerBootEnv: (env?: Record<string, string | undefined>) => void;
  assertPayAdminOwnerInput: (op: string, input?: unknown) => Q;
  assertPayAdminOwnerResult: (op: string, value: unknown) => unknown;
  assertPayAdminDrainKey: (key: unknown) => string;
  newPayAdminDrainKey: (nonce?: string) => string;
  createPayAdminOwnerPortHandler: (op: string, local: Record<string, (...a: unknown[]) => Promise<unknown>>, env?: Record<string, string | undefined>) => (input: unknown, ctx?: { idempotencyKey?: string }) => Promise<unknown>;
}
interface ClientInstance {
  payWebhookInboxList: (input?: Q) => Promise<unknown>;
  payWebhookInboxDrain: (input?: Q, idempotencyKey?: string) => Promise<unknown>;
  pspSettingsView: (market?: string) => Promise<unknown>;
  marketplaceCommissionRules: (market?: string) => Promise<unknown>;
}
interface ClientMod {
  PayAdminOwnerClient: new (deps: { remote?: { call: (port: string, op: string, input: unknown, key?: string) => Promise<unknown> }; newKey?: () => string }) => ClientInstance;
}

async function loadContract(): Promise<ContractMod> {
  const p = '../common/ports/pay-admin-owner-port';
  try { return (await import(p)) as unknown as ContractMod; } catch { throw new Error('RED (expected on design PR): src/common/ports/pay-admin-owner-port.ts is not implemented yet'); }
}
async function loadClient(): Promise<ClientMod> {
  return loadContract() as unknown as Promise<ClientMod>;
}
interface HttpErrorAdapterMod {
  toPayAdminOwnerApiError: (err: unknown) => ApiError;
  wrapPayAdminSeam: <T>(fn: () => Promise<T>) => Promise<T>;
}
interface PortHandlersMod {
  PayAdminOwnerPortHandlers: new (registry: unknown, local: unknown, env?: Record<string, string | undefined>) => { onModuleInit(): void };
}
interface ClientModuleMod {
  PayAdminOwnerClientModule: new (env?: Record<string, string | undefined>) => { onModuleInit(): void };
}
async function loadHttpAdapter(): Promise<HttpErrorAdapterMod> {
  const p = '../pay-admin-owner-port/pay-admin-owner-http-error';
  try { return (await import(p)) as unknown as HttpErrorAdapterMod; } catch { throw new Error('RED (expected on design PR): pay-admin-owner-http-error.ts is not implemented yet'); }
}
async function loadHandlersMod(): Promise<PortHandlersMod> {
  const p = '../pay-admin-owner-port/pay-admin-owner-port-handlers';
  try { return (await import(p)) as unknown as PortHandlersMod; } catch { throw new Error('RED (expected on design PR): pay-admin-owner-port-handlers.ts is not implemented yet'); }
}
async function loadClientModule(): Promise<ClientModuleMod> {
  const p = '../pay-admin-owner-port/pay-admin-owner-client.module';
  try { return (await import(p)) as unknown as ClientModuleMod; } catch { throw new Error('RED (expected on design PR): pay-admin-owner-client.module.ts is not implemented yet'); }
}
async function caught(p: Promise<unknown>): Promise<unknown> {
  try { await p; throw new Error('expected rejection but promise resolved'); } catch (e) { return e; }
}

const META_KEYS_EXACT = ['id', 'psp', 'eventId', 'eventType', 'paymentRef', 'state', 'result', 'attempts', 'failureClass', 'lastError', 'replays', 'lastReplayBy', 'lastReplayAt', 'receivedAt', 'processedAt', 'nextAttemptAt'];
const d1 = new Date('2026-12-28T20:00:00.000Z');

function fullMetaRow(): Record<string, unknown> {
  return {
    id: 'r1', psp: 'paymob', eventId: 'e1', eventType: 'payment.captured', paymentRef: 'p1', state: 'FAILED', result: null,
    attempts: 2, failureClass: 'TRANSIENT', lastError: 'timeout', replays: 0, lastReplayBy: null, lastReplayAt: null,
    receivedAt: d1, processedAt: null, nextAttemptAt: new Date('2026-12-28T20:05:00.000Z'),
  };
}

describe('item 6 pay-admin-owner contract, boot guards and validators (RED until built)', () => {
  it('PORT_DEFS pay-admin-owner: name, callee SHARED, exact 4 ops with mutating/timeout/durable flags', () => {
    const defs = PORT_DEFS as unknown as Record<string, { name?: string; callee?: string; ops?: Record<string, OpSpec> } | undefined>;
    const port = defs['pay-admin-owner'];
    expect(port?.name).toBe('pay-admin-owner');
    expect(port?.callee).toBe('SHARED');
    expect(Object.keys(port?.ops ?? {}).sort()).toEqual(['marketplaceCommissionRules', 'payWebhookInboxDrain', 'payWebhookInboxList', 'pspSettingsView']);
    const expected: Record<string, [boolean, number]> = { payWebhookInboxList: [false, 4000], payWebhookInboxDrain: [true, 15000], pspSettingsView: [false, 4000], marketplaceCommissionRules: [false, 4000] };
    for (const [op, [mut, t]] of Object.entries(expected)) {
      expect(port?.ops?.[op]?.mutating).toBe(mut);
      expect(port?.ops?.[op]?.timeoutMs).toBe(t);
      expect(port?.ops?.[op]?.durable).toBeUndefined();
    }
    expect(META_KEYS_EXACT).toHaveLength(16);
  });

  it('exports port/op maps and error codes (incl. NOT_LOCAL)', async () => {
    const c = await loadContract();
    expect(c.PAY_ADMIN_OWNER_PORT_NAME).toBe('pay-admin-owner');
    expect(c.PAY_ADMIN_OWNER_OPS).toEqual({ payWebhookInboxList: false, payWebhookInboxDrain: true, pspSettingsView: false, marketplaceCommissionRules: false });
    expect(c.PAY_ADMIN_OWNER_ERROR).toEqual({ BAD_INPUT: 'PAY_ADMIN_OWNER_BAD_INPUT', UNAVAILABLE: 'PAY_ADMIN_OWNER_UNAVAILABLE', NOT_LOCAL: 'PAY_ADMIN_OWNER_NOT_LOCAL' });
  });

  it('B5: strict payAdminOwnerRemoteMode parses explicit true/false, rejects typos, and only delegates unset to isPortRemote', async () => {
    const c = await loadContract();
    expect(c.payAdminOwnerRemoteMode({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: ' TRUE ' })).toBe(true);
    const httpFalse = { KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace', SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'false' };
    expect(c.payAdminOwnerRemoteMode(httpFalse)).toBe(false);
    const httpUnset = { KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' };
    expect(c.payAdminOwnerRemoteMode(httpUnset)).toBe(isPortRemote('pay-admin-owner' as Parameters<typeof isPortRemote>[0], httpUnset));
    expect(c.payAdminOwnerRemoteMode({})).toBe(false);
    expect(c.payAdminTimerEnabled({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true' })).toBe(false);
    expect(c.payAdminTimerEnabled({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'false' })).toBe(true);
    expect(c.payAdminTimerEnabled({})).toBe(true);
    expect(c.payAdminTimerEnabled({ KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' })).toBe(false);
    for (const bad of ['yes', '1', 'ture']) {
      expect(() => c.payAdminOwnerRemoteMode({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: bad })).toThrow();
      expect(() => c.payAdminOwnerRemoteMode({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: bad, KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' })).toThrow();
    }
  });

  it('B2/B3: boot env asserts no REMOTE+SERVE together, strict flags, and non-empty SERVE allow-list', async () => {
    const c = await loadContract();
    for (const bad of [
      { SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true', SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' },
      { SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'true' },
      { SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: '' },
      { SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: ' , ' },
      { SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'ture' },
      { SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'ture' },
    ]) expect(() => c.assertPayAdminOwnerBootEnv(bad)).toThrow();
    expect(() => c.assertPayAdminOwnerBootEnv({ SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' })).not.toThrow();
    expect(() => c.assertPayAdminOwnerBootEnv({})).not.toThrow();
  });

  it('input validators: unknown op, list state/take/extra keys and drain bounded limit/no caller clock', async () => {
    const c = await loadContract();
    const expect400 = (fn: () => unknown) => {
      let caught: unknown;
      try { fn(); } catch (e) { caught = e; }
      expect(caught).toBeDefined();
      expect(caught).toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });
    };
    expect400(() => c.assertPayAdminOwnerInput('bogusOp', {}));
    expect(c.assertPayAdminOwnerInput('payWebhookInboxList', {})).toEqual({});
    expect(c.assertPayAdminOwnerInput('payWebhookInboxList', { state: 'FAILED', take: 25 })).toEqual({ state: 'FAILED', take: 25 });
    for (const bad of [{ state: 'BOGUS' }, { take: 0 }, { take: 501 }, { state: 'FAILED', extra: 1 }]) expect400(() => c.assertPayAdminOwnerInput('payWebhookInboxList', bad));
    expect(c.assertPayAdminOwnerInput('payWebhookInboxDrain', {})).toEqual({ limit: 50 });
    expect(c.assertPayAdminOwnerInput('payWebhookInboxDrain', { limit: 10 })).toEqual({ limit: 10 });
    for (const bad of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { now: 'caller-clock' }]) expect400(() => c.assertPayAdminOwnerInput('payWebhookInboxDrain', bad));
  });

  it('input validators: pspSettingsView uppercases 2-letter market only; commission market is VERBATIM like controller (B8)', async () => {
    const c = await loadContract();
    expect(c.assertPayAdminOwnerInput('pspSettingsView', { market: 'eg' })).toEqual({ market: 'EG' });
    expect(c.assertPayAdminOwnerInput('pspSettingsView', {})).toEqual({ market: 'EG' });
    for (const bad of [{ market: '*' }, { market: 'E1' }, { market: 'EG', extra: 1 }]) {
      expect(() => c.assertPayAdminOwnerInput('pspSettingsView', bad)).toThrow();
    }
    for (const m of ['EG', 'eg', '*', 'E1']) {
      expect(c.assertPayAdminOwnerInput('marketplaceCommissionRules', { market: m })).toEqual({ market: m });
    }
    expect(c.assertPayAdminOwnerInput('marketplaceCommissionRules', {})).toEqual({ market: 'EG' });
    expect(() => c.assertPayAdminOwnerInput('marketplaceCommissionRules', { market: 'x'.repeat(65) })).toThrow();
    expect(() => c.assertPayAdminOwnerInput('marketplaceCommissionRules', { market: '' })).toThrow();
  });

  it('B1: drain key validator and nonce generator (never derived from input body, <=120 safe chars)', async () => {
    const c = await loadContract();
    for (const bad of ['', '   ', undefined, null, 'has space', 'x'.repeat(121)]) {
      expect(() => c.assertPayAdminDrainKey(bad)).toThrow();
      try { c.assertPayAdminDrainKey(bad); } catch (e) { expect(e).toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' }); }
    }
    expect(c.assertPayAdminDrainKey('pay-admin-drain:abc-123')).toBe('pay-admin-drain:abc-123');
    expect(c.newPayAdminDrainKey('nonce-1')).toBe('pay-admin-drain:nonce-1');
    const k1 = c.newPayAdminDrainKey(); const k2 = c.newPayAdminDrainKey();
    expect(k1).not.toBe(k2);
    expect(c.assertPayAdminDrainKey(k1)).toBe(k1);
  });

  it('B7: inbox list result returns EXACTLY 16 metadata keys with ISO timestamps, strips eventEnc/rawEnc/payload/extra', async () => {
    const c = await loadContract();
    const dirty = { ...fullMetaRow(), eventEnc: 'cipher1', rawEnc: 'cipher2', payload: 'x', rawBody: 'y', updatedAt: new Date(), secret: 'z' };
    const out = c.assertPayAdminOwnerResult('payWebhookInboxList', [dirty]) as Array<Record<string, unknown>>;
    expect(out).toHaveLength(1);
    expect(Object.keys(out[0]!).sort()).toEqual([...META_KEYS_EXACT].sort());
    expect(out[0]!.receivedAt).toBe('2026-12-28T20:00:00.000Z');
    expect(out[0]!.nextAttemptAt).toBe('2026-12-28T20:05:00.000Z');
    for (const bad of [null, 'not-array', [null], [{ id: 123 }]]) expect(() => c.assertPayAdminOwnerResult('payWebhookInboxList', bad)).toThrow();
  });

  it('B7 residuals: non-null lastReplayAt ISO normalization, deep Date ISO rules clone and malformed residuals (RED)', async () => {
    const c = await loadContract();
    const row = { ...fullMetaRow(), lastReplayAt: new Date('2026-12-28T21:00:00.000Z') };
    const out = c.assertPayAdminOwnerResult('payWebhookInboxList', [row]) as Array<Q>;
    expect(out[0]!.lastReplayAt).toBe('2026-12-28T21:00:00.000Z');
    expect(Object.keys(out[0]!).sort()).toEqual([...META_KEYS_EXACT].sort());
    const rulesIn = { market: 'EG', editorPath: '/p', note: 'n', rules: [{ id: 'r1', createdAt: d1, history: [{ at: d1, note: 'ok' }] }] };
    const rOut = c.assertPayAdminOwnerResult('marketplaceCommissionRules', rulesIn) as Q;
    expect(JSON.parse(JSON.stringify(rOut))).toEqual(rOut);
    const rr0 = (rOut.rules as Array<Q>)[0]!;
    expect(rr0.createdAt).toBe(d1.toISOString());
    expect(((rr0.history as Array<Q>)[0]!).at).toBe(d1.toISOString());
    const noAttempts = fullMetaRow(); delete (noAttempts as Q).attempts;
    for (const [op, bad] of [
      ['payWebhookInboxList', [noAttempts]],
      ['payWebhookInboxList', [{ ...fullMetaRow(), receivedAt: 'not-a-date' }]],
      ['payWebhookInboxList', [{ ...fullMetaRow(), nextAttemptAt: 'bad-date' }]],
      ['pspSettingsView', [{ psp: 'paymob', settings: [], problems: [] }]],
      ['pspSettingsView', [{ psp: 'paymob', settings: null, problems: [] }]],
      ['marketplaceCommissionRules', { market: 'EG', editorPath: '/p', note: 'n', rules: [null] }],
      ['marketplaceCommissionRules', { market: 'EG', editorPath: '/p', note: 'n', rules: ['not-an-object'] }],
      ['marketplaceCommissionRules', { market: 'EG', editorPath: '/p', note: 'n', rules: [{ id: 'r1', history: 'bad' }] }],
      ['marketplaceCommissionRules', { market: 'EG', editorPath: '/p', note: 'n', rules: [{ id: 'r1', history: [null] }] }],
    ] as Array<[string, unknown]>) {
      try { const v = c.assertPayAdminOwnerResult(op, bad); throw new Error(`expected 503 but returned ${JSON.stringify(v)}`); } catch (e) { expect((e as Q).status).toBe(503); expect((e as Q).code).toBe('PAY_ADMIN_OWNER_UNAVAILABLE'); }
    }
  });

  it('B7: drain, PSP view and rules result validators pin exact keys, required fields and reject malformed with 503', async () => {
    const c = await loadContract();
    const expect503 = (fn: () => unknown) => {
      let caught: unknown;
      try { fn(); } catch (e) { caught = e; }
      expect(caught).toBeDefined();
      expect(caught).toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    };
    expect(c.assertPayAdminOwnerResult('payWebhookInboxDrain', { processed: 0, failed: 1, dead: 0, extra: 1 })).toEqual({ processed: 0, failed: 1, dead: 0 });
    for (const bad of [null, { queued: true }, { processed: -1, failed: 0, dead: 0 }, { processed: 1.5, failed: 0, dead: 0 }, { processed: '1', failed: 0, dead: 0 }, { processed: 1, failed: 0 }]) expect503(() => c.assertPayAdminOwnerResult('payWebhookInboxDrain', bad));

    const psr = c.assertPayAdminOwnerResult('pspSettingsView', [{ psp: 'paymob', settings: { enabled: true }, problems: [], extra: 'x' }]) as Array<Q>;
    expect(Object.keys(psr[0]!).sort()).toEqual(['problems', 'psp', 'settings']);
    for (const bad of [null, 'bad', [{ psp: 'paymob', settings: 'bad', problems: [] }], [{ psp: 'paymob', settings: {}, problems: [1] }], [{ psp: '', settings: {}, problems: [] }]]) expect503(() => c.assertPayAdminOwnerResult('pspSettingsView', bad));

    const goodRules = { market: '*', editorPath: '/commissions?tab=marketplace', note: 'note', rules: [{ id: 'r1', history: [] }], extra: 1 };
    const rr = c.assertPayAdminOwnerResult('marketplaceCommissionRules', goodRules) as Q;
    expect(Object.keys(rr).sort()).toEqual(['editorPath', 'market', 'note', 'rules']);
    expect(rr.market).toBe('*');
    for (const bad of [null, { market: 'EG', note: 'n', rules: [] }, { market: 'EG', editorPath: '/p', rules: [] }, { market: 'EG', editorPath: '/p', note: 'n', rules: 'no' }, { market: 'EG', editorPath: '/p', note: 'n', rules: [{ id: 'r1' }] }]) expect503(() => c.assertPayAdminOwnerResult('marketplaceCommissionRules', bad));
    expect503(() => c.assertPayAdminOwnerResult('unknownOp', {}));
  });

  it('B2/B4: pure owner port handler refuses REMOTE mode (NOT_LOCAL), validates input/key, runs local callback and projects result', async () => {
    const c = await loadContract();
    const localList = jest.fn(async () => [{ ...fullMetaRow(), eventEnc: 'x' }]);
    const remoteEnv = { SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true' };
    const hRemote = c.createPayAdminOwnerPortHandler('payWebhookInboxList', { payWebhookInboxList: localList }, remoteEnv);
    await expect(hRemote({}, {})).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_NOT_LOCAL' });
    expect(localList).not.toHaveBeenCalled();

    const localEnv = {};
    const hLocal = c.createPayAdminOwnerPortHandler('payWebhookInboxList', { payWebhookInboxList: localList }, localEnv);
    await expect(hLocal({ take: 0 }, {})).rejects.toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });
    expect(localList).not.toHaveBeenCalled();
    const r = await hLocal({ take: 5 }, {}) as Array<Q>;
    expect(Object.keys(r[0]!).sort()).toEqual([...META_KEYS_EXACT].sort());

    const localDrain = jest.fn(async () => ({ processed: 1, failed: 0, dead: 0 }));
    const hDrain = c.createPayAdminOwnerPortHandler('payWebhookInboxDrain', { payWebhookInboxDrain: localDrain }, localEnv);
    await expect(hDrain({}, {})).rejects.toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });
    expect(localDrain).not.toHaveBeenCalled();
    await expect(hDrain({}, { idempotencyKey: 'pay-admin-drain:key-1' })).resolves.toEqual({ processed: 1, failed: 0, dead: 0 });
    const hBadFlag = c.createPayAdminOwnerPortHandler('payWebhookInboxList', { payWebhookInboxList: localList }, { SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'ture' });
    await expect(hBadFlag({}, {})).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    expect(localList).toHaveBeenCalledTimes(1); // only the earlier valid hLocal call invoked localList
  });
});

describe('PayAdminOwnerClient REMOTE-only transport and error mapping (RED until built)', () => {
  function clientWith(callImpl: (port: string, op: string, input: unknown, key?: string) => Promise<unknown>, newKey?: () => string) {
    return loadClient().then(({ PayAdminOwnerClient }) => {
      const call = jest.fn(callImpl);
      const deps: { remote?: { call: (port: string, op: string, input: unknown, key?: string) => Promise<unknown> }; newKey?: () => string } = { remote: { call } };
      if (newKey) deps.newKey = newKey;
      return { client: new PayAdminOwnerClient(deps), call };
    });
  }

  it('calls the 4 owner ops on pay-admin-owner with validated inputs and drain key generated when omitted / used when given', async () => {
    let n = 0;
    const { client, call } = await clientWith(async (_p, op) => {
      if (op === 'payWebhookInboxDrain') return { processed: 1, failed: 0, dead: 0 };
      if (op === 'payWebhookInboxList') return [fullMetaRow()];
      if (op === 'pspSettingsView') return [{ psp: 'paymob', settings: {}, problems: [] }];
      return { market: 'eg', editorPath: '/p', note: 'n', rules: [] };
    }, () => `pay-admin-drain:fixed-${++n}`);

    await client.payWebhookInboxList({ state: 'FAILED', take: 5 });
    await client.payWebhookInboxDrain({ limit: 20 });
    await client.payWebhookInboxDrain({ limit: 20 });
    await client.pspSettingsView('eg');
    await client.marketplaceCommissionRules('eg');
    expect(call.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ['pay-admin-owner', 'payWebhookInboxList'], ['pay-admin-owner', 'payWebhookInboxDrain'], ['pay-admin-owner', 'payWebhookInboxDrain'],
      ['pay-admin-owner', 'pspSettingsView'], ['pay-admin-owner', 'marketplaceCommissionRules'],
    ]);
    expect(call.mock.calls[1]![3]).toBe('pay-admin-drain:fixed-1');
    expect(call.mock.calls[2]![3]).toBe('pay-admin-drain:fixed-2');
    expect(call.mock.calls[3]![2]).toEqual({ market: 'EG' });
    expect(call.mock.calls[4]![2]).toEqual({ market: 'eg' });
    await expect(client.payWebhookInboxDrain({}, '')).rejects.toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });
    await expect(client.payWebhookInboxDrain({}, '   ')).rejects.toMatchObject({ status: 400 });
    expect(call).toHaveBeenCalledTimes(5);
  });

  it('B4: only exact 400 PAY_ADMIN_OWNER_BAD_INPUT passes through from remote; all other real PortError/PortUnavailableError statuses map to 503 PAY_ADMIN_OWNER_UNAVAILABLE', async () => {
    const c = await loadContract();
    const mTimeout = c.mapPayAdminRemoteError(new PortUnavailableError('PORT_TIMEOUT'));
    expect(mTimeout).toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE', reason: 'PAY_ADMIN_OWNER_DOWN', retryable: true, uncertain: true, retrySameKey: true });
    const mNotServed = c.mapPayAdminRemoteError(new PortError(404, 'PORT_NOT_SERVED'));
    expect(mNotServed).toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE', reason: 'PAY_ADMIN_OWNER_DOWN', retryable: true });
    expect(mNotServed.uncertain).not.toBe(true);
    expect(c.PAY_ADMIN_OWNER_DOWN_REASON).toBe('PAY_ADMIN_OWNER_DOWN');

    const pass = await clientWith(async () => { throw new PortError(400, 'PAY_ADMIN_OWNER_BAD_INPUT'); });
    await expect(pass.client.payWebhookInboxList({})).rejects.toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });

    for (const rej of [
      new PortError(400, 'IDEMPOTENCY_KEY_REQUIRED'),
      new PortError(404, 'PORT_NOT_SERVED'),
      new PortError(403, 'CALLER_NOT_ALLOWED'),
      new PortError(401, 'BAD_SIGNATURE'),
      new PortError(409, 'IDEMPOTENCY_KEY_REUSED'),
      new PortError(409, 'REQUEST_IN_FLIGHT'),
      new PortError(501, 'PORT_OP_NOT_WIRED'),
      new PortUnavailableError('PORT_TIMEOUT'),
      new PortUnavailableError('PORT_NETWORK'),
      new Error('network down'),
    ]) {
      const { client } = await clientWith(async () => { throw rej; });
      await expect(client.payWebhookInboxDrain({}, 'pay-admin-drain:k1')).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
      await expect(client.pspSettingsView('EG')).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    }
  });

  it('missing remote transport or {queued:true} answer fails closed 503 PAY_ADMIN_OWNER_UNAVAILABLE', async () => {
    const { PayAdminOwnerClient } = await loadClient();
    const noRemote = new PayAdminOwnerClient({});
    await expect(noRemote.payWebhookInboxList({})).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    const { client } = await clientWith(async () => ({ queued: true, id: 'outbox1' }));
    await expect(client.payWebhookInboxList({})).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
  });
});

describe('Item 6 revision 3 R1 HTTP error boundary and R2 module boot wiring (RED until built)', () => {
  it('R1: toPayAdminOwnerApiError returns real ApiError(HttpException) with top-level 503 body port/reason/retryable, own 400 passes, AllExceptionsFilter sends 503 not 500, wrapPayAdminSeam converts rejections', async () => {
    const a = await loadHttpAdapter();
    for (const e of [
      new PortError(404, 'PORT_NOT_SERVED'),
      new PortError(403, 'CALLER_NOT_ALLOWED'),
      new PortError(409, 'IDEMPOTENCY_KEY_REUSED'),
      new PortError(409, 'REQUEST_IN_FLIGHT'),
      new PortUnavailableError('PORT_TIMEOUT'),
      new PortUnavailableError('PORT_NETWORK'),
      new Error('network down'),
    ]) {
      const httpErr = a.toPayAdminOwnerApiError(e);
      expect(httpErr).toBeInstanceOf(ApiError);
      expect(httpErr).toBeInstanceOf(HttpException);
      expect(httpErr.getStatus()).toBe(503);
      const b = httpErr.getResponse() as Q;
      expect(b.code).toBe('PAY_ADMIN_OWNER_UNAVAILABLE');
      expect(b.port).toBe('pay-admin-owner');
      expect(typeof b.reason).toBe('string');
      expect(b.reason).not.toBe('');
      expect(b.retryable).toBe(true);
    }
    const u = a.toPayAdminOwnerApiError(new PortUnavailableError('PORT_TIMEOUT')).getResponse() as Q;
    expect(u.uncertain).toBe(true);
    expect(u.retrySameKey).toBe(true);

    const own400 = a.toPayAdminOwnerApiError(new PortError(400, 'PAY_ADMIN_OWNER_BAD_INPUT'));
    expect(own400).toBeInstanceOf(ApiError);
    expect(own400.getStatus()).toBe(400);
    expect((own400.getResponse() as Q).code).toBe('PAY_ADMIN_OWNER_BAD_INPUT');

    const filter = new AllExceptionsFilter();
    let httpStatus = 0; let bodyOut: Q = {};
    const res = { status(s: number) { httpStatus = s; return res; }, json(b: Q) { bodyOut = b; return res; } };
    const host = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as Parameters<AllExceptionsFilter['catch']>[1];
    filter.catch(a.toPayAdminOwnerApiError(new PortError(404, 'PORT_NOT_SERVED')), host);
    expect(httpStatus).toBe(503);
    expect(bodyOut.code).toBe('PAY_ADMIN_OWNER_UNAVAILABLE');
    expect(bodyOut.port).toBe('pay-admin-owner');
    expect(typeof bodyOut.reason).toBe('string');
    expect(bodyOut.retryable).toBe(true);

    const e1 = await caught(a.wrapPayAdminSeam(async () => { throw new PortError(403, 'CALLER_NOT_ALLOWED'); }));
    expect(e1).toBeInstanceOf(ApiError);
    expect((e1 as ApiError).getStatus()).toBe(503);
    expect(((e1 as ApiError).getResponse() as Q).code).toBe('PAY_ADMIN_OWNER_UNAVAILABLE');
    const e2 = await caught(a.wrapPayAdminSeam(async () => { throw new Error('invalid flag value'); }));
    expect(e2).toBeInstanceOf(ApiError);
    expect((e2 as ApiError).getStatus()).toBe(503);
  });

  it('R2: PayAdminOwnerPortHandlers runs assertPayAdminOwnerBootEnv BEFORE any registry.register and serves 4 ops on valid SERVE; PayAdminOwnerClientModule runs boot guard + peer checks', async () => {
    const m = await loadHandlersMod();
    const cm = await loadClientModule();
    const validLocal = {
      payWebhookInboxList: jest.fn(async () => [fullMetaRow()]),
      payWebhookInboxDrain: jest.fn(async () => ({ processed: 0, failed: 0, dead: 0 })),
      pspSettingsView: jest.fn(async () => []),
      marketplaceCommissionRules: jest.fn(async () => ({ market: 'EG', editorPath: '/p', note: 'n', rules: [] })),
    };
    for (const badEnv of [
      { SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'true' },
      { SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: ' , ' },
      { SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true', SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' },
      { SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'ture' },
      { SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'ture' },
    ]) {
      const fakeReg = { register: jest.fn() };
      const h = new m.PayAdminOwnerPortHandlers(fakeReg, validLocal, badEnv);
      expect(() => h.onModuleInit()).toThrow();
      expect(fakeReg.register).not.toHaveBeenCalled();
    }

    const okReg = { register: jest.fn() };
    const hOk = new m.PayAdminOwnerPortHandlers(okReg, validLocal, { SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' });
    expect(() => hOk.onModuleInit()).not.toThrow();
    expect(okReg.register).toHaveBeenCalledTimes(4);
    const calls = okReg.register.mock.calls as Array<[string, string, (i: unknown, ctx?: Q) => Promise<unknown>]>;
    for (const c of calls) expect(c[0]).toBe('pay-admin-owner');
    expect(calls.map((c) => c[1]).sort()).toEqual(['marketplaceCommissionRules', 'payWebhookInboxDrain', 'payWebhookInboxList', 'pspSettingsView']);
    const listFn = calls.find((c) => c[1] === 'payWebhookInboxList')![2];
    const rows = await listFn({}, {}) as Array<Q>;
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!).sort()).toEqual([...META_KEYS_EXACT].sort());
    expect(validLocal.payWebhookInboxList).toHaveBeenCalledTimes(1);

    expect(() => new cm.PayAdminOwnerClientModule({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'ture' }).onModuleInit()).toThrow();
    expect(() => new cm.PayAdminOwnerClientModule({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true' }).onModuleInit()).toThrow(); // REMOTE without peer URL / pair secret refused
    expect(() => new cm.PayAdminOwnerClientModule({}).onModuleInit()).not.toThrow(); // default OFF local safe
    expect(() => new cm.PayAdminOwnerClientModule({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'https://owner.internal.example', SEPARATION_PORT_SECRET: 's'.repeat(32) }).onModuleInit()).not.toThrow();
  });
});
