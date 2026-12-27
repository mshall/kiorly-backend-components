/**
 * Item 6: RED tests FIRST for narrow `pay-admin-owner` owner port covering the 4 Marketplace admin probes
 * (webhook-inbox list, webhook-inbox drain, PSP settings view, marketplace commission rules).
 * Design note: `design/p12-16-pay-admin-owner-port.md`.
 * Synthetic values only. Expected to FAIL on this draft PR (contract/client modules not implemented yet).
 * `tsc --noEmit` passes. No production file is edited by this PR.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { PORT_DEFS } from '../common/ports/port-definitions';

type Q = Record<string, unknown>;
interface OpSpec { mutating?: boolean; timeoutMs?: number }
interface ContractMod {
  PAY_ADMIN_OWNER_PORT_NAME: string;
  PAY_ADMIN_OWNER_OPS: Record<string, boolean>;
  PAY_ADMIN_OWNER_ERROR: { BAD_INPUT: string; UNAVAILABLE: string };
  assertPayAdminOwnerInput: (op: string, input: unknown) => Q;
  assertPayAdminOwnerResult: (op: string, value: unknown) => unknown;
}
interface ClientInstance {
  payWebhookInboxList: (input?: Q) => Promise<unknown>;
  payWebhookInboxDrain: (input?: Q, idempotencyKey?: string) => Promise<unknown>;
  pspSettingsView: (market?: string) => Promise<unknown>;
  marketplaceCommissionRules: (market?: string) => Promise<unknown>;
}
interface ClientMod {
  PayAdminOwnerClient: new (deps: { local: Record<string, (...a: never[]) => Promise<unknown>>; remote?: { call: (port: string, op: string, input: unknown, key?: string) => Promise<unknown> }; env?: Record<string, string | undefined> }) => ClientInstance;
}

async function loadContract(): Promise<ContractMod> {
  const p = '../common/ports/pay-admin-owner-port';
  try { return (await import(p)) as unknown as ContractMod; } catch { throw new Error('RED (expected on design PR): src/common/ports/pay-admin-owner-port.ts is not implemented yet'); }
}
async function loadClient(): Promise<ClientMod> {
  const p = '../common/ports/pay-admin-owner-port';
  try { return (await import(p)) as unknown as ClientMod; } catch { throw new Error('RED (expected on design PR): PayAdminOwnerClient in src/common/ports/pay-admin-owner-port.ts is not implemented yet'); }
}

describe('item 6 narrow pay-admin-owner port contract (RED until built)', () => {
  it('adds port pay-admin-owner to PORT_DEFS with callee SHARED and exactly the 4 typed ops with expected mutating flags', () => {
    const defs = PORT_DEFS as unknown as Record<string, { callee?: string; ops?: Record<string, OpSpec> } | undefined>;
    const port = defs['pay-admin-owner'];
    expect(port).toBeDefined();
    expect(port?.callee).toBe('SHARED');
    expect(Object.keys(port?.ops ?? {}).sort()).toEqual(['marketplaceCommissionRules', 'payWebhookInboxDrain', 'payWebhookInboxList', 'pspSettingsView']);
    expect(port?.ops?.payWebhookInboxList?.mutating).toBe(false);
    expect(port?.ops?.pspSettingsView?.mutating).toBe(false);
    expect(port?.ops?.marketplaceCommissionRules?.mutating).toBe(false);
    expect(port?.ops?.payWebhookInboxDrain?.mutating).toBe(true);
  });

  it('exports matching port name, op mutating map and port-specific error codes (never PAY_OWNER money code)', async () => {
    const c = await loadContract();
    expect(c.PAY_ADMIN_OWNER_PORT_NAME).toBe('pay-admin-owner');
    expect(c.PAY_ADMIN_OWNER_OPS).toEqual({ payWebhookInboxList: false, payWebhookInboxDrain: true, pspSettingsView: false, marketplaceCommissionRules: false });
    expect(c.PAY_ADMIN_OWNER_ERROR).toEqual({ BAD_INPUT: 'PAY_ADMIN_OWNER_BAD_INPUT', UNAVAILABLE: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
  });

  it('validates inbox list input against known states, take 1..500, and closed key set', async () => {
    const c = await loadContract();
    expect(c.assertPayAdminOwnerInput('payWebhookInboxList', {})).toEqual({});
    expect(c.assertPayAdminOwnerInput('payWebhookInboxList', { state: 'FAILED', take: 25 })).toEqual({ state: 'FAILED', take: 25 });
    for (const bad of [{ state: 'BOGUS' }, { take: 0 }, { take: 501 }, { state: 'FAILED', payload: true }]) {
      expect(() => c.assertPayAdminOwnerInput('payWebhookInboxList', bad)).toThrow();
    }
  });

  it('validates drain input limit bounded 1..200 and defaults to bounded limit (never unbounded drain)', async () => {
    const c = await loadContract();
    expect(c.assertPayAdminOwnerInput('payWebhookInboxDrain', {})).toEqual({ limit: 50 });
    expect(c.assertPayAdminOwnerInput('payWebhookInboxDrain', { limit: 10 })).toEqual({ limit: 10 });
    for (const bad of [{ limit: 0 }, { limit: 500 }, { limit: 1.5 }, { now: 'caller-time' }]) {
      expect(() => c.assertPayAdminOwnerInput('payWebhookInboxDrain', bad)).toThrow();
    }
  });

  it('validates PSP view and commission rule market arguments and refuses extra keys', async () => {
    const c = await loadContract();
    expect(c.assertPayAdminOwnerInput('pspSettingsView', { market: 'eg' })).toEqual({ market: 'EG' });
    expect(c.assertPayAdminOwnerInput('pspSettingsView', {})).toEqual({ market: 'EG' });
    expect(c.assertPayAdminOwnerInput('marketplaceCommissionRules', { market: 'SA' })).toEqual({ market: 'SA' });
    for (const bad of [{ market: '*' }, { market: 'E1' }, { market: 'EG', admin: true }]) {
      expect(() => c.assertPayAdminOwnerInput('marketplaceCommissionRules', bad)).toThrow();
    }
    expect(() => c.assertPayAdminOwnerInput('pspSettingsView', { market: '*' })).toThrow();
  });

  it('inbox list result projection returns metadata only and strips payload/rawBody columns on both sides', async () => {
    const c = await loadContract();
    const row = {
      id: 'r1', psp: 'paymob', eventId: 'e1', eventType: 'payment.captured', paymentRef: 'p1', state: 'FAILED', result: null,
      attempts: 2, failureClass: 'TRANSIENT', lastError: 'timeout', replays: 0, lastReplayBy: null, lastReplayAt: null,
      receivedAt: new Date('2026-12-28T20:00:00.000Z'), processedAt: null, nextAttemptAt: new Date('2026-12-28T20:05:00.000Z'),
      payload: 'must-never-cross', rawBody: 'must-never-cross', secret: 'must-never-cross',
    };
    const out = c.assertPayAdminOwnerResult('payWebhookInboxList', [row]) as Array<Record<string, unknown>>;
    expect(Array.isArray(out)).toBe(true);
    expect(out[0]).toEqual(expect.objectContaining({ id: 'r1', state: 'FAILED', attempts: 2 }));
    expect('payload' in out[0]!).toBe(false);
    expect('rawBody' in out[0]!).toBe(false);
    expect('secret' in out[0]!).toBe(false);
  });

  it('result validator fails closed 503 on drain non-integer/negative counts, null lists or queued marker', async () => {
    const c = await loadContract();
    for (const bad of [null, { processed: -1, failed: 0, dead: 0 }, { processed: 1.5, failed: 0, dead: 0 }, { processed: 1, failed: 0 }, { queued: true }]) {
      expect(() => c.assertPayAdminOwnerResult('payWebhookInboxDrain', bad)).toThrow();
      try { c.assertPayAdminOwnerResult('payWebhookInboxDrain', bad); } catch (e) { expect((e as { status?: number }).status).toBe(503); }
    }
    expect(c.assertPayAdminOwnerResult('payWebhookInboxDrain', { processed: 0, failed: 0, dead: 0, extra: 'strip' })).toEqual({ processed: 0, failed: 0, dead: 0 });
    expect(() => c.assertPayAdminOwnerResult('payWebhookInboxList', null)).toThrow();
    expect(() => c.assertPayAdminOwnerResult('pspSettingsView', 'bad')).toThrow();
    expect(() => c.assertPayAdminOwnerResult('marketplaceCommissionRules', { rules: 'not-array' })).toThrow();
  });
});

describe('PayAdminOwnerClient local default OFF and remote fail-closed switch (RED until built)', () => {
  const remoteEnv = { SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true' };
  const metaRow = { id: 'r1', psp: 'paymob', eventId: 'e1', eventType: 'x', paymentRef: 'p', state: 'RECEIVED', result: null, attempts: 0, failureClass: null, lastError: null, replays: 0, lastReplayBy: null, lastReplayAt: null, receivedAt: new Date('2026-12-28T20:00:00.000Z'), processedAt: null, nextAttemptAt: null };

  function buildLocalSpies() {
    return {
      list: jest.fn(async () => [metaRow]),
      drain: jest.fn(async () => ({ processed: 2, failed: 0, dead: 0 })),
      view: jest.fn(async () => [{ psp: 'paymob', settings: { enabled: true }, problems: [] }]),
      rules: jest.fn(async () => ({ market: 'EG', rules: [] })),
    };
  }
  function makeClient(cls: ClientMod['PayAdminOwnerClient'], local: ReturnType<typeof buildLocalSpies>, env: Record<string, string | undefined>, remoteCall?: unknown) {
    const localArg = { listInbox: local.list, drainInbox: local.drain, pspSettingsView: local.view, marketplaceCommissionRules: local.rules } as unknown as Record<string, (...a: never[]) => Promise<unknown>>;
    const deps: { local: Record<string, (...a: never[]) => Promise<unknown>>; env: Record<string, string | undefined>; remote?: { call: (port: string, op: string, input: unknown, key?: string) => Promise<unknown> } } = { local: localArg, env };
    if (remoteCall) deps.remote = { call: remoteCall as unknown as (port: string, op: string, input: unknown, key?: string) => Promise<unknown> };
    return new cls(deps);
  }

  it('default OFF: all 4 methods use local handlers only and never call remote (byte-for-byte local behaviour)', async () => {
    const { PayAdminOwnerClient } = await loadClient();
    const local = buildLocalSpies();
    const remoteCall = jest.fn(async () => { throw new Error('remote must not be called'); });
    const client = makeClient(PayAdminOwnerClient, local, {}, remoteCall);
    await client.payWebhookInboxList({ state: 'RECEIVED' });
    await client.payWebhookInboxDrain({ limit: 10 }, 'k1');
    await client.pspSettingsView('EG');
    await client.marketplaceCommissionRules('EG');
    expect(local.list).toHaveBeenCalledTimes(1);
    expect(local.drain).toHaveBeenCalledTimes(1);
    expect(local.view).toHaveBeenCalledTimes(1);
    expect(local.rules).toHaveBeenCalledTimes(1);
    expect(remoteCall).not.toHaveBeenCalled();
  });

  it('REMOTE on: each probe calls its owner port op on pay-admin-owner and NEVER touches local handlers', async () => {
    const { PayAdminOwnerClient } = await loadClient();
    const local = buildLocalSpies();
    const remoteCall = jest.fn(async (_port: string, op: string, _input: unknown, _key?: string) => {
      if (op === 'payWebhookInboxList') return [metaRow];
      if (op === 'payWebhookInboxDrain') return { processed: 1, failed: 0, dead: 0 };
      if (op === 'pspSettingsView') return [{ psp: 'paymob', settings: {}, problems: [] }];
      return { market: 'EG', rules: [] };
    });
    const client = makeClient(PayAdminOwnerClient, local, remoteEnv, remoteCall);
    await client.payWebhookInboxList({});
    await client.payWebhookInboxDrain({ limit: 20 }, 'drain-key-1');
    await client.pspSettingsView('EG');
    await client.marketplaceCommissionRules('EG');
    expect(remoteCall).toHaveBeenCalledTimes(4);
    for (const c of remoteCall.mock.calls) expect(c[0]).toBe('pay-admin-owner');
    expect(remoteCall.mock.calls.map((c) => c[1])).toEqual(['payWebhookInboxList', 'payWebhookInboxDrain', 'pspSettingsView', 'marketplaceCommissionRules']);
    expect(remoteCall.mock.calls[1]![3]).toBe('drain-key-1');
    expect(local.list).not.toHaveBeenCalled();
    expect(local.drain).not.toHaveBeenCalled();
    expect(local.view).not.toHaveBeenCalled();
    expect(local.rules).not.toHaveBeenCalled();
  });

  it('drain is a mutating op: requires idempotency key on REMOTE (missing key refuses before remote call)', async () => {
    const { PayAdminOwnerClient } = await loadClient();
    const local = buildLocalSpies();
    const remoteCall = jest.fn(async () => ({ processed: 0, failed: 0, dead: 0 }));
    const client = makeClient(PayAdminOwnerClient, local, remoteEnv, remoteCall);
    await expect(client.payWebhookInboxDrain({ limit: 10 }, '')).rejects.toMatchObject({ status: 400 });
    expect(remoteCall).not.toHaveBeenCalled();
  });

  it('owner unreachable / timeout / 5xx on all 4 probes rejects typed 503 PAY_ADMIN_OWNER_UNAVAILABLE with zero local fallback', async () => {
    const { PayAdminOwnerClient } = await loadClient();
    const local = buildLocalSpies();
    const remoteCall = jest.fn(async () => { throw new Error('ECONNREFUSED loopback peer'); });
    const client = makeClient(PayAdminOwnerClient, local, remoteEnv, remoteCall);
    await expect(client.payWebhookInboxList({})).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    await expect(client.payWebhookInboxDrain({}, 'k')).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    await expect(client.pspSettingsView('EG')).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    await expect(client.marketplaceCommissionRules('EG')).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    expect(local.list).not.toHaveBeenCalled();
    expect(local.drain).not.toHaveBeenCalled();
    expect(local.view).not.toHaveBeenCalled();
    expect(local.rules).not.toHaveBeenCalled();
  });

  it('REMOTE on without bound remote transport or with queued/outbox-style answer fails closed 503 (never silent queue or local read)', async () => {
    const { PayAdminOwnerClient } = await loadClient();
    const local = buildLocalSpies();
    const noRemote = makeClient(PayAdminOwnerClient, local, remoteEnv);
    await expect(noRemote.pspSettingsView('EG')).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
    const queuedCall = jest.fn(async () => ({ queued: true, id: 'outbox1' }));
    const queued = makeClient(PayAdminOwnerClient, local, remoteEnv, queuedCall);
    await expect(queued.marketplaceCommissionRules('EG')).rejects.toMatchObject({ status: 503 });
    expect(local.view).not.toHaveBeenCalled();
    expect(local.rules).not.toHaveBeenCalled();
  });

  it('malformed peer answers never reach caller as fake zeros or empty lists', async () => {
    const { PayAdminOwnerClient } = await loadClient();
    const local = buildLocalSpies();
    const remoteCall = jest.fn(async () => ({ processed: 'many', failed: 0, dead: 0 }));
    const client = makeClient(PayAdminOwnerClient, local, remoteEnv, remoteCall);
    await expect(client.payWebhookInboxDrain({}, 'k')).rejects.toMatchObject({ status: 503 });
  });
});
