/**
 * Item 6: RED tests FIRST for narrow `pay-admin-owner` owner port covering the 4 Marketplace admin probes.
 * Design note (revision 2, addresses DeepSeek design review B1-B8): `design/p12-16-pay-admin-owner-port.md`.
 * Synthetic values only. Expected to FAIL on this draft PR (module/port def not implemented yet); `tsc --noEmit` passes.
 * No production file is edited by this PR.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { isPortRemote } from '../common/ports/port-config';

type Q = Record<string, unknown>;
interface OpSpec { mutating?: boolean; timeoutMs?: number; durable?: boolean }
interface ContractMod {
  PAY_ADMIN_OWNER_PORT_NAME: string;
  PAY_ADMIN_OWNER_OPS: Record<string, boolean>;
  PAY_ADMIN_OWNER_ERROR: { BAD_INPUT: string; UNAVAILABLE: string; NOT_LOCAL: string };
  payAdminOwnerRemoteMode: (env?: Record<string, string | undefined>) => boolean;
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

  it('B4: only exact 400 PAY_ADMIN_OWNER_BAD_INPUT passes through from remote; all other statuses/codes/errors map to 503 PAY_ADMIN_OWNER_UNAVAILABLE', async () => {
    const pass = await clientWith(async () => { throw { status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' }; });
    await expect(pass.client.payWebhookInboxList({})).rejects.toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });

    for (const rej of [
      { status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' },
      { status: 404, code: 'PORT_NOT_SERVED' },
      { status: 403, code: 'CALLER_NOT_ALLOWED' },
      { status: 401, code: 'BAD_SIGNATURE' },
      { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' },
      { status: 409, code: 'REQUEST_IN_FLIGHT' },
      { status: 501, code: 'PORT_OP_NOT_WIRED' },
      { status: 503, code: 'PORT_TIMEOUT' },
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
