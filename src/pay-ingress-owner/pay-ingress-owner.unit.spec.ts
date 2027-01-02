/**
 * Q-770 red-first owner-side PSP ingress tests (MOCK PSP only, synthetic data, no database, no network beyond loopback).
 *
 * The owner op `pay-ingress-owner.acceptPspWebhook` is the PLATFORM owner's verified ingress: it verifies the PSP signature against the owner's own PspSetting
 * (the real `PayService.handlePspWebhook` path, FakePspAdapter in sandbox-fake mode here), dedupes on `(psp, provider event id)` through the existing
 * `PayWebhookInbox` unique row, acknowledges `{ status, durable: true }` only after a durable row exists, and fails closed with a typed 503 otherwise.
 * It is reachable only behind the signed service-port transport, SERVE default OFF, never logs query values (or headers/body), never writes locally in
 * caller mode, and never answers 2xx without a durable row.
 */
import 'reflect-metadata';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PORT_DEFS } from '../common/ports/port-definitions';
import type { PortName } from '../service-ports/port-contract';
import { PortRegistry } from '../service-ports/port-registry';
import { MemoryPortStateStore, PortStateStore } from '../service-ports/port-state-store';
import { PortServerController } from '../service-ports/port-server';
import { HttpPortTransport } from '../service-ports/http-port-transport';
import { signPortRequest } from '../service-ports/port-signing';
import { ServicePortsModule } from '../service-ports/service-ports.module';
import { PayService } from '../pay/pay-public';
import { PayWebhookInboxService } from '../pay/pay-webhook-inbox.service';
import { FakePspAdapter, __setPspAdapterOverride } from '../pay/psp';
import {
  PAY_INGRESS_MAX_BODY_BYTES, PAY_INGRESS_MAX_HEADERS, PAY_INGRESS_MAX_HEADER_VALUE, PAY_INGRESS_OWNER_CLIENT, PAY_INGRESS_OWNER_DOWN_REASON, PAY_INGRESS_OWNER_HTTP_BODY_LIMIT_BYTES,
  PAY_INGRESS_OWNER_ENV, PAY_INGRESS_OWNER_ERROR, PAY_INGRESS_OWNER_OPS, PAY_INGRESS_OWNER_PORT_NAME, PayIngressOwnerError, assertPayIngressAck,
  assertPayIngressKey, assertPayIngressOwnerBootEnv, assertPayIngressWebhookInput, createPayIngressOwnerPortHandler, mapPayIngressLocalError,
  mapPayIngressRemoteError, newPayIngressKey,
} from './pay-ingress-owner-contract';
import { PayIngressOwnerClient, type PayIngressOwnerRemoteTransport } from './pay-ingress-owner-client';
import { PayIngressOwnerClientModule, assertPayIngressOwnerClientConfig, buildPayIngressOwnerClientFromEnv } from './pay-ingress-owner-client.module';
import { buildPayIngressLocalHandlers, PAY_INGRESS_OWNER_LOCAL_HANDLERS, type PayIngressLocalHandlers } from './pay-ingress-owner-local-handlers';
import { PayIngressOwnerPortHandlers, toBoundaryPortError } from './pay-ingress-owner-port-handlers';
import { PayIngressOwnerPortModule, configurePayIngressOwnerBodyLimit } from './pay-ingress-owner-port.module';

type Q = Record<string, unknown>;
type Env = Record<string, string | undefined>;

const FAKE_SECRET = 'psp_fake_secret_change_me';
const PAIR_SECRET = 'pay-ingress-owner-loopback-pair-secret-0123456789';
const EVT = (eventId: string, extra: Q = {}): string => JSON.stringify({ eventId, type: 'payment.captured', pspRef: 'ref_1', paymentId: 'pay_1', amountMinor: 15000, occurredAt: '2026-12-31T00:00:00.000Z', ...extra });
const sign = (raw: string, secret = FAKE_SECRET): string => createHmac('sha256', secret).update(raw).digest('hex');
const signedInput = (raw: string, extra: Q = {}) => ({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw) }, query: {}, ...extra });
// Q-770 M3/N1 (q770f): the IGNORED row key is the hash of the adapter-verified content — raw body for whole-body signatures (Stripe/MOCK), canonical signed string for partial coverage (Kashier).
const ignoredKey = (verifiedContent: string): string => 'ignored:' + createHash('sha256').update(verifiedContent, 'utf8').digest('hex');

const ENV_KEYS = [
  'KX_PAY_WEBHOOK_INBOX', 'PAYMENT_MODE', 'PSP_MODE', 'PAYMENT_PROVIDER', 'PSP_FAKE_WEBHOOK_SECRET', 'JOBS_ENABLED',
  'SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE', 'SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE', 'SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE',
  'SEPARATION_PORT_ALLOWED_CALLERS', 'SEPARATION_PORT_SECRET', 'SEPARATION_PORT_CALLER', 'SEPARATION_PEER_SHARED_URL',
  'SEPARATION_PEER_PROVIDER_URL', 'KIORLY_PORT_TRANSPORT', 'KIORLY_SERVICE_ROLE',
] as const;
const saved: Record<string, string | undefined> = {};
const setEnv = (e: Partial<Record<(typeof ENV_KEYS)[number], string>>) => Object.assign(process.env, e);
function resetEnv() {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  setEnv({ KX_PAY_WEBHOOK_INBOX: 'true', PAYMENT_MODE: 'mock', PSP_FAKE_WEBHOOK_SECRET: FAKE_SECRET, JOBS_ENABLED: 'false' });
}
function restoreEnv() { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }

const rejectionOf = async (p: Promise<unknown>): Promise<unknown> => { try { await p; throw new Error('expected rejection'); } catch (e) { return e; } };
const expectOwnerError = (e: unknown, status: number, code: string): PayIngressOwnerError => {
  expect(e).toBeInstanceOf(PayIngressOwnerError);
  expect(e).toMatchObject({ status, code });
  return e as PayIngressOwnerError;
};

/** Durable `PayWebhookInbox` fake keyed on the real unique (psp, eventId) pair; only the columns the inbox service touches. */
function makeInboxDb() {
  const rows: Array<Q & { id: string; psp: string; eventId: string; state: string; attempts: number; eventEnc: string }> = [];
  let seq = 0;
  const prisma = {
    payWebhookInbox: {
      create: jest.fn(async (args: { data: Q }) => {
        const d = args.data;
        if (rows.some((r) => r.psp === d.psp && r.eventId === d.eventId)) {
          const e = new Error('Unique constraint failed on (psp, eventId)');
          (e as { code?: string }).code = 'P2002';
          throw e;
        }
        const row = { result: null, failureClass: null, lastError: null, replays: 0, lastReplayBy: null, lastReplayAt: null, processedAt: null, nextAttemptAt: null, paymentRef: null, receivedAt: new Date(), ...d } as unknown as Q & { id: string; psp: string; eventId: string; state: string; attempts: number; eventEnc: string };
        rows.push(row);
        return row;
      }),
      updateMany: jest.fn(async (args: { where: Q; data: Q }) => {
        const w = args.where; let count = 0;
        for (const r of rows) {
          if (w.id !== undefined && r.id !== w.id) continue;
          const states = (w.state as Q | undefined)?.in as string[] | undefined;
          if (states && !states.includes(r.state)) continue;
          const data = { ...(args.data as Q) } as Q;
          const inc = data.attempts as { increment?: number } | undefined;
          if (inc && typeof inc.increment === 'number') { data.attempts = (r.attempts ?? 0) + inc.increment; }
          Object.assign(r, data);
          count++;
        }
        return { count };
      }),
      findUniqueOrThrow: jest.fn(async (args: { where: { id: string } }) => {
        const r = rows.find((x) => x.id === args.where.id);
        if (!r) throw new Error('not found');
        return r;
      }),
      update: jest.fn(async (args: { where: { id: string }; data: Q }) => {
        const r = rows.find((x) => x.id === args.where.id)!;
        Object.assign(r, args.data);
        return r;
      }),
      findMany: jest.fn(async () => rows),
      count: jest.fn(async () => rows.length),
    },
    auditLog: { create: jest.fn(async () => ({})) },
    webhookReceipt: { create: jest.fn(async () => ({})), findUnique: jest.fn(async () => null), delete: jest.fn(async () => ({})) },
  };
  return { prisma, rows, nextSeq: () => ++seq };
}

/** MOCK adapter for the verified-but-ignored path (the contract of Stripe's `verifiedButIgnored`): a valid HMAC over an unparsed event returns IGNORED before the inbox. */
function installVerifiedButIgnoredAdapter(): void {
  // accepted in two header spellings (a re-formatted verified header) and with unrelated extra headers: none of that may change the IGNORED key (q770f M3/M3-R).
  const verified = (raw: string, headers: Record<string, unknown>) => {
    const sig = String(headers['x-psp-signature'] ?? '');
    return !!sig && (sig === FakePspAdapter.sign(raw) || sig === `alt-${FakePspAdapter.sign(raw)}`);
  };
  const adapter = {
    name: 'paymob',
    verifyWebhook: () => null,
    verifiedButIgnored: (raw: string, headers: Record<string, unknown>) => verified(raw, headers),
    // whole-body signature: the verified content is the raw body, exactly as at the parent head (M3-R)
    verifiedIgnoredContent: (raw: string, headers: Record<string, unknown>) => (verified(raw, headers) ? raw : null),
    createCheckout: async () => { throw new Error('not used'); },
    refund: async () => { throw new Error('not used'); },
  };
  __setPspAdapterOverride(() => adapter as never);
}

/** Real PayService.handlePspWebhook (FakePspAdapter signature verification) + real PayWebhookInboxService (row + dedupe); only the ledger application is stubbed. */
function makeOwnerHarness(extraEnv: Env = {}) {
  Object.assign(process.env, extraEnv);
  const db = makeInboxDb();
  const pay = new PayService(db.prisma as never, {} as never, { register: jest.fn() } as never, {} as never, {} as never);
  const applications = { count: 0 };
  (pay as unknown as { processVerifiedEvent: unknown }).processVerifiedEvent = jest.fn(async () => { applications.count++; return { status: 'CAPTURED' }; });
  const inbox = new PayWebhookInboxService(db.prisma as never, pay as never);
  inbox.onModuleInit();
  const local = buildPayIngressLocalHandlers({ pay });
  const handler = createPayIngressOwnerPortHandler(local, process.env);
  return { db, pay, inbox, local, handler, applications, close: () => inbox.onModuleDestroy() };
}

describe('Q-770 pay-ingress-owner contract, port definition and validators', () => {
  it('PORT_DEFS pay-ingress-owner: callee SHARED, exactly one mutating non-durable op acceptPspWebhook (15000 ms)', () => {
    const portName: PortName = 'pay-ingress-owner';
    const def = PORT_DEFS['pay-ingress-owner'];
    expect(def).toBeDefined();
    expect(portName).toBe('pay-ingress-owner');
    expect(PAY_INGRESS_OWNER_PORT_NAME).toBe('pay-ingress-owner');
    expect(def.name).toBe('pay-ingress-owner');
    expect(def.callee).toBe('SHARED');
    expect(Object.keys(def.ops)).toEqual(['acceptPspWebhook']);
    expect(def.ops.acceptPspWebhook).toMatchObject({ mutating: true, timeoutMs: 15000 });
    expect(def.ops.acceptPspWebhook.durable).toBeUndefined();
    expect(PAY_INGRESS_OWNER_OPS).toEqual({ acceptPspWebhook: true });
  });

  it('error codes: 400 refusals use the guard pass-through code PAY_ADMIN_OWNER_BAD_INPUT; ingress has its own 503 codes and fixed messages', () => {
    expect(PAY_INGRESS_OWNER_ERROR).toEqual({ BAD_INPUT: 'PAY_ADMIN_OWNER_BAD_INPUT', UNAVAILABLE: 'PAY_INGRESS_OWNER_UNAVAILABLE', NOT_LOCAL: 'PAY_INGRESS_OWNER_NOT_LOCAL' });
    expect(PAY_INGRESS_OWNER_DOWN_REASON).toBe('PAY_INGRESS_OWNER_DOWN');
    const e = new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'fixed');
    expect(e.name).toBe('PayIngressOwnerError');
    expect(e.status).toBe(503);
    expect(e.code).toBe('PAY_INGRESS_OWNER_UNAVAILABLE');
  });

  it('input contract: closed keys, lowercase string headers with credential and hop-by-hop headers dropped, query values preserved, never echoed in errors', () => {
    const v = assertPayIngressWebhookInput({
      psp: 'paymob', rawBody: '{"eventId":"e1"}', extra: undefined,
      headers: { 'X-PSP-Signature': 'sig', Cookie: 'sid=secret', Authorization: 'Bearer secret', Host: 'evil.example', 'Content-Length': '12', Connection: 'keep-alive', 'X-Multi': 'a, b' },
      query: { hmac: 'QUERY_VALUE_KEEP_me', mode: 'retry' },
    });
    expect(v).toEqual({ psp: 'paymob', rawBody: '{"eventId":"e1"}', headers: { 'x-psp-signature': 'sig', 'x-multi': 'a, b' }, query: { hmac: 'QUERY_VALUE_KEEP_me', mode: 'retry' } });
    expect(JSON.stringify(v)).not.toContain('sid=secret');
    expect(JSON.stringify(v)).not.toContain('Bearer secret');
    // headers and query are optional and default to {}
    expect(assertPayIngressWebhookInput({ psp: 'fake', rawBody: 'x' })).toEqual({ psp: 'fake', rawBody: 'x', headers: {}, query: {} });
    const bad: unknown[] = [
      undefined, null, 'x', [], {},
      { psp: 'paymob', rawBody: 'x', unknown: 1 },
      { psp: 'PAYMOB', rawBody: 'x' }, { psp: 'pay mob', rawBody: 'x' }, { psp: 'a'.repeat(33), rawBody: 'x' },
      { psp: 'paymob', rawBody: '' }, { psp: 'paymob', rawBody: 'x'.repeat(PAY_INGRESS_MAX_BODY_BYTES + 1) }, { psp: 'paymob', rawBody: 7 },
      { psp: 'paymob', rawBody: 'x', headers: 'no' }, { psp: 'paymob', rawBody: 'x', headers: [] },
      { psp: 'paymob', rawBody: 'x', query: [] }, { psp: 'paymob', rawBody: 'x', query: { hmac: 7 } },
      { psp: 'paymob', rawBody: 'x', query: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`q${i}`, 'v'])) },
      { psp: 'paymob', rawBody: 'x', query: { hmac: 'v'.repeat(2049) } },
    ];
    for (const input of bad) {
      let err: unknown;
      try { assertPayIngressWebhookInput(input); } catch (e) { err = e; }
      expectOwnerError(err, 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
      expect(String((err as Error).message)).not.toContain('QUERY');
    }
  });

  it('M1/L6/L7: unrepresentable headers are dropped, never refusing the delivery; priority is FIXED-LIST, then signature-like adapter names, then the rest; duplicates keep the first value', () => {
    // L6: junk headers are inserted FIRST, so a wire-order copy would fill the 64-header bound before the signature headers; fixed-list priority must decide.
    const headers: Record<string, unknown> = {};
    for (let i = 0; i < PAY_INGRESS_MAX_HEADERS + 10; i++) headers[`x-junk-${i}`] = 'j';
    headers.x_psp_signature_underscore = 'junk'; headers['x-too-long'] = 'v'.repeat(PAY_INGRESS_MAX_HEADER_VALUE + 1); headers['x-num'] = 7; headers['bad header'] = 'v';
    // adapter-named signature headers (group 2) come before the signature-looking junk so they survive while room is left; a flood of signature-looking junk must never push a FIXED-LIST header out (group 1 before group 2).
    headers['x-acme-signature'] = 'acme-sig'; headers['x-acme-hmac'] = 'acme-hmac';
    for (let i = 0; i < PAY_INGRESS_MAX_HEADERS + 10; i++) headers[`x-junk-signature-${i}`] = 'sj';
    headers['x-psp-signature'] = 'sig'; headers['stripe-signature'] = 'sig2'; headers['x-webhook-timestamp'] = '123'; headers['x-webhook-signature'] = 'sig3';
    headers['x-kashier-signature'] = 'sig4'; headers['x-synthetic-signature'] = 'sig5';
    const v = assertPayIngressWebhookInput({ psp: 'paymob', rawBody: 'x', headers });
    for (const keep of ['x-psp-signature', 'stripe-signature', 'x-webhook-timestamp', 'x-webhook-signature', 'x-kashier-signature', 'x-synthetic-signature']) expect(v.headers[keep]).toBeDefined();
    expect(v.headers['x-psp-signature']).toBe('sig');
    // adapter-named signature headers share group 2 with signature-like junk (wire order); with room left they survive too
    expect(v.headers['x-acme-signature']).toBe('acme-sig');
    for (const drop of ['x_psp_signature_underscore', 'x-too-long', 'x-num', 'bad header']) expect(v.headers).not.toHaveProperty(drop);
    expect(Object.keys(v.headers).length).toBeLessThanOrEqual(PAY_INGRESS_MAX_HEADERS);
    // L7 activation note: a signature header name outside the representable form is still dropped on the owner path only (configure an [a-z0-9-] name).
    expect(assertPayIngressWebhookInput({ psp: 'paymob', rawBody: 'x', headers: { x_custom_signature: 'v' } }).headers).toEqual({});
    // two spellings of one header: the first representable value wins, the later duplicate is dropped (never a refusal)
    expect(assertPayIngressWebhookInput({ psp: 'paymob', rawBody: 'x', headers: { 'X-PSP-Signature': 'first', 'x-psp-signature': 'second' } }).headers).toEqual({ 'x-psp-signature': 'first' });
    // dropped headers never make the rest fail: a delivery with only unrepresentable headers normalizes to {}
    expect(assertPayIngressWebhookInput({ psp: 'paymob', rawBody: 'x', headers: { 'x_num': 7, 'x-long': 'v'.repeat(PAY_INGRESS_MAX_HEADER_VALUE + 1) } }).headers).toEqual({});
  });

  it('idempotency key: generated per logical delivery with the pay-ingress prefix and validated; malformed keys refused', () => {
    expect(newPayIngressKey('fixed-1')).toBe('pay-ingress:fixed-1');
    expect(newPayIngressKey()).toMatch(/^pay-ingress:[0-9a-f-]{36}$/);
    expect(assertPayIngressKey('pay-ingress:abc_DEF-1.2')).toBe('pay-ingress:abc_DEF-1.2');
    for (const bad of [undefined, '', ' pay-ingress:x', 'x'.repeat(121), 'pay ingress', 'pay-ingress:\n']) {
      let err: unknown;
      try { assertPayIngressKey(bad); } catch (e) { err = e; }
      expectOwnerError(err, 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    }
  });

  it('ack contract: only { status: /^[A-Za-z_]{1,64}$/, durable: true } is a durable ack (extras stripped); anything else is a fixed 503', () => {
    expect(assertPayIngressAck({ status: 'ACCEPTED', durable: true })).toEqual({ status: 'ACCEPTED', durable: true });
    expect(assertPayIngressAck({ status: 'CAPTURED', durable: true, extra: 'secret', inboxId: 'x' })).toEqual({ status: 'CAPTURED', durable: true });
    for (const bad of [undefined, null, [], 'ACCEPTED', { status: 'ACCEPTED' }, { status: 'ACCEPTED', durable: 'yes' }, { status: 'ACCEPTED', durable: false }, { status: '', durable: true }, { status: 'x'.repeat(65), durable: true }, { status: 'has space', durable: true }, { status: 7, durable: true }]) {
      let err: unknown;
      try { assertPayIngressAck(bad); } catch (e) { err = e; }
      expectOwnerError(err, 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
    }
  });

  it('error mapping: only an owner 400 with the guard pass-through code stays 400; every other failure is a fixed 503 with no peer text', () => {
    expect(mapPayIngressRemoteError({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT', message: 'secret peer detail' })).toEqual({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });
    for (const e of [{ status: 400, code: 'OTHER' }, { status: 401, code: 'BAD_SIGNATURE' }, { status: 403, code: 'CALLER_NOT_ALLOWED' }, { status: 409, code: 'REPLAYED' }, { status: 500, code: 'PORT_HANDLER_FAILED' }, { status: 503, code: 'PORT_TIMEOUT' }, new Error('secret peer detail text'), undefined]) {
      const m = mapPayIngressRemoteError(e);
      expect(m).toEqual({ status: 503, code: 'PAY_INGRESS_OWNER_UNAVAILABLE', reason: 'PAY_INGRESS_OWNER_DOWN', retryable: true });
      expect(JSON.stringify(m)).not.toContain('secret peer detail');
    }
    // Forged / malformed PSP deliveries surface as 400 on the local path; everything unexpected (including other 400 codes) is 503 with a fixed message.
    for (const code of ['INVALID_PSP_SIGNATURE', 'INVALID_PSP_PAYLOAD']) {
      const e = mapPayIngressLocalError(Object.assign(new Error('detail'), { status: 400, code }));
      expect(e).toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT', message: 'invalid PSP delivery' });
    }
    const raw = mapPayIngressLocalError(Object.assign(new Error('QUERY_SECRET_in_message'), { status: 400, code: 'SOMETHING_ELSE' }));
    expect(raw).toMatchObject({ status: 503, code: 'PAY_INGRESS_OWNER_UNAVAILABLE' });
    expect(raw.message).not.toContain('QUERY_SECRET');
    const boom = mapPayIngressLocalError(Object.assign(new Error('QUERY_SECRET_in_message'), { getStatus: () => 500 }));
    expect(boom).toMatchObject({ status: 503, code: 'PAY_INGRESS_OWNER_UNAVAILABLE' });
    expect(boom.message).not.toContain('QUERY_SECRET');
  });
});

describe('Q-770 owner handler: caller mode, fail closed and input/key validation', () => {
  afterEach(() => restoreEnv());
  beforeEach(() => { resetEnv(); jest.restoreAllMocks(); });

  const LOCAL = (): PayIngressLocalHandlers & { calls: unknown[] } => {
    const calls: unknown[] = [];
    return { calls, acceptPspWebhook: async (input) => { calls.push(input); return { status: 'ACCEPTED', durable: true }; } };
  };

  it('caller mode (pay-admin-owner REMOTE) refuses the owner op with 503 NOT_LOCAL and makes 0 local calls; malformed remote flag is 503 UNAVAILABLE', async () => {
    const local = LOCAL();
    const remoteHandler = createPayIngressOwnerPortHandler(local, { SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true' });
    const e1 = await rejectionOf(remoteHandler(signedInput(EVT('e1')), { idempotencyKey: 'pay-ingress:k1' }));
    expectOwnerError(e1, 503, PAY_INGRESS_OWNER_ERROR.NOT_LOCAL);
    const badHandler = createPayIngressOwnerPortHandler(local, { SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'yes' });
    const e2 = await rejectionOf(badHandler(signedInput(EVT('e2')), { idempotencyKey: 'pay-ingress:k2' }));
    expectOwnerError(e2, 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
    expect(local.calls).toHaveLength(0);
  });

  it('invalid input and a missing/malformed idempotency key are 400 before any local work', async () => {
    const local = LOCAL();
    const h = createPayIngressOwnerPortHandler(local, {});
    expectOwnerError(await rejectionOf(h({ psp: 'paymob', rawBody: 'x', unknown: 1 }, { idempotencyKey: 'pay-ingress:k1' })), 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expectOwnerError(await rejectionOf(h(signedInput(EVT('e1'))) ), 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expectOwnerError(await rejectionOf(h(signedInput(EVT('e1')), { idempotencyKey: 'bad key' })), 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(local.calls).toHaveLength(0);
  });

  it('forwards the normalized input (query included) and returns only a durable ack; a non-durable or malformed local ack is never a success', async () => {
    const local = LOCAL();
    const h = createPayIngressOwnerPortHandler(local, {});
    const raw = EVT('e_ok');
    const ack = await h({ psp: 'paymob', rawBody: raw, headers: { 'X-PSP-Signature': sign(raw), Cookie: 'sid=x' }, query: { hmac: 'q-value' } }, { idempotencyKey: 'pay-ingress:k3' });
    expect(ack).toEqual({ status: 'ACCEPTED', durable: true });
    expect(local.calls).toHaveLength(1);
    expect(local.calls[0]).toEqual({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw) }, query: { hmac: 'q-value' } });

    for (const badAck of [{ status: 'ACCEPTED' }, { status: 'ACCEPTED', durable: false }, { status: 'ACCEPTED', durable: 'yes' }, null, 'ACCEPTED', { durable: true }]) {
      const bad = createPayIngressOwnerPortHandler({ acceptPspWebhook: async () => badAck }, {});
      expectOwnerError(await rejectionOf(bad(signedInput(EVT('e_bad_ack')), { idempotencyKey: 'pay-ingress:k4' })), 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
    }
  });

  it('surfaces only a PSP 400 refusal (forged signature/payload) as 400; every other local throw is a fixed 503 with no peer message', async () => {
    const forged = createPayIngressOwnerPortHandler({ acceptPspWebhook: async () => { throw Object.assign(new Error('bad sig detail'), { status: 400, code: 'INVALID_PSP_SIGNATURE' }); } }, {});
    expectOwnerError(await rejectionOf(forged(signedInput(EVT('e_f')), { idempotencyKey: 'pay-ingress:k5' })), 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);

    const down = createPayIngressOwnerPortHandler({ acceptPspWebhook: async () => { throw new Error('db password QUERY_SECRET in message'); } }, {});
    const e = await rejectionOf(down(signedInput(EVT('e_d'), { query: { hmac: 'QUERY_SECRET' } }), { idempotencyKey: 'pay-ingress:k6' }));
    expectOwnerError(e, 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
    expect(String((e as Error).message)).not.toContain('QUERY_SECRET');
    expect(String((e as Error).message)).not.toContain('password');
  });
});

describe('Q-770 owner ingress with the real signature path and real durable inbox', () => {
  let harness: ReturnType<typeof makeOwnerHarness> | undefined;
  afterEach(() => { __setPspAdapterOverride(null); harness?.close(); harness = undefined; restoreEnv(); });
  beforeEach(() => { __setPspAdapterOverride(null); resetEnv(); jest.restoreAllMocks(); });

  it('forged signature is refused (400 BAD_INPUT), stores nothing and never applies the event', async () => {
    harness = makeOwnerHarness();
    const raw = EVT('evt_forged');
    const forged = await rejectionOf(harness.handler({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw, 'wrong-secret') }, query: {} }, { idempotencyKey: 'pay-ingress:forged-1' }));
    expectOwnerError(forged, 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(String((forged as Error).message)).not.toContain('wrong-secret');
    // no signature header at all
    expectOwnerError(await rejectionOf(harness.handler({ psp: 'paymob', rawBody: raw, headers: {}, query: {} }, { idempotencyKey: 'pay-ingress:forged-2' })), 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    // a tampered body under a signature made for the original body
    const tampered = raw.replace('15000', '999999');
    expectOwnerError(await rejectionOf(harness.handler({ psp: 'paymob', rawBody: tampered, headers: { 'x-psp-signature': sign(raw) }, query: {} }, { idempotencyKey: 'pay-ingress:forged-3' })), 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(harness.db.rows).toHaveLength(0);
    expect(harness.applications.count).toBe(0);
    expect(harness.db.prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('L1 (q285): an unknown PSP name is refused 400 BAD_INPUT before any verification; it never falls back to the paymob adapter or stores a row', async () => {
    harness = makeOwnerHarness();
    const raw = EVT('evt_unknown_psp_1');
    const refused = await rejectionOf(harness.handler({ psp: 'evil_psp', rawBody: raw, headers: { 'x-psp-signature': sign(raw) }, query: {} }, { idempotencyKey: 'pay-ingress:l1-unknown-1' }));
    expectOwnerError(refused, 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(String((refused as Error).message)).not.toContain('evil_psp');
    expect(harness.db.rows).toHaveLength(0);
    expect(harness.applications.count).toBe(0);
    // a platform PSP name still works (control), and a differently named unknown name is refused the same way (the name is never a dedupe namespace)
    expect(await harness.handler(signedInput(EVT('evt_known_psp_1')), { idempotencyKey: 'pay-ingress:l1-known-1' })).toEqual({ status: 'CAPTURED', durable: true });
    const raw2 = EVT('evt_known_psp_1');
    expectOwnerError(await rejectionOf(harness.handler({ psp: 'other_unknown', rawBody: raw2, headers: { 'x-psp-signature': sign(raw2) }, query: {} }, { idempotencyKey: 'pay-ingress:l1-unknown-2' })), 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(harness.db.rows).toHaveLength(1);
    expect(harness.db.rows[0]).toMatchObject({ psp: 'paymob' });
  });

  it('L1 (q285): a control-plane provider that has a webhook adapter is accepted through accountAdapters.forWebhook (the other branch of the allow-list)', async () => {
    harness = makeOwnerHarness();
    const cpEvent = { eventId: 'evt_cp_1', type: 'payment.captured', pspRef: 'ref_cp', paymentId: 'pay_cp', amountMinor: 15000, occurredAt: '2026-12-31T00:00:00.000Z' };
    const cpAdapter = { name: 'cp_provider', verifyWebhook: () => cpEvent, createCheckout: async () => { throw new Error('not used'); }, refund: async () => { throw new Error('not used'); } };
    const forWebhook = jest.fn(async (psp: string) => (psp === 'cp_provider' ? cpAdapter : null));
    (harness.pay as unknown as { accountAdapters?: unknown }).accountAdapters = { forWebhook, forPayment: async () => null };
    const raw = JSON.stringify(cpEvent);
    const ack = await harness.handler({ psp: 'cp_provider', rawBody: raw, headers: { 'x-psp-signature': 'cp-sig' }, query: {} }, { idempotencyKey: 'pay-ingress:l1-cp-1' });
    expect(ack).toEqual({ status: 'CAPTURED', durable: true });
    expect(forWebhook).toHaveBeenCalledWith('cp_provider');
    expect(harness.db.rows).toHaveLength(1);
    expect(harness.db.rows[0]).toMatchObject({ psp: 'cp_provider', eventId: 'evt_cp_1', paymentRef: 'pay_cp', state: 'PROCESSED' });
    expect(harness.applications.count).toBe(1);
    // a name without a control-plane webhook adapter stays refused even when accountAdapters exists
    const rawUnknown = EVT('evt_cp_unknown_1');
    expectOwnerError(await rejectionOf(harness.handler({ psp: 'cp_other', rawBody: rawUnknown, headers: { 'x-psp-signature': sign(rawUnknown) }, query: {} }, { idempotencyKey: 'pay-ingress:l1-cp-2' })), 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(harness.db.rows).toHaveLength(1);
  });

  it('a valid signed delivery is acknowledged durable only after exactly one PayWebhookInbox row exists and is applied once', async () => {
    harness = makeOwnerHarness();
    const raw = EVT('evt_ok_1');
    const ack = await harness.handler(signedInput(raw), { idempotencyKey: 'pay-ingress:ok-1' });
    expect(ack).toEqual({ status: 'CAPTURED', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    expect(harness.db.rows[0]).toMatchObject({ psp: 'paymob', eventId: 'evt_ok_1', eventType: 'payment.captured', paymentRef: 'pay_1', state: 'PROCESSED', result: 'CAPTURED', attempts: 1 });
    expect(String(harness.db.rows[0]!.eventEnc)).not.toContain('pay_1'); // encrypted at rest
    expect(harness.applications.count).toBe(1);
  });

  it('duplicate (psp, provider event id): a redelivery is acknowledged DUPLICATE, keeps one row and applies the event once', async () => {
    harness = makeOwnerHarness();
    const raw = EVT('evt_dup_1');
    const first = await harness.handler(signedInput(raw), { idempotencyKey: 'pay-ingress:dup-1' });
    const second = await harness.handler(signedInput(raw), { idempotencyKey: 'pay-ingress:dup-2' });
    expect(first).toEqual({ status: 'CAPTURED', durable: true });
    expect(second).toEqual({ status: 'DUPLICATE', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    expect(harness.applications.count).toBe(1);
  });

  it('replay: a byte-identical signed redelivery is deduped (one row, one application); a conflicting replay of the same event id with a different payload is refused as DUPLICATE and never overwrites the first row', async () => {
    harness = makeOwnerHarness();
    const raw = EVT('evt_replay_1');
    expect(await harness.handler(signedInput(raw), { idempotencyKey: 'pay-ingress:replay-1' })).toEqual({ status: 'CAPTURED', durable: true });
    const encBefore = harness.db.rows[0]!.eventEnc;
    // same signed delivery replayed
    expect(await harness.handler(signedInput(raw), { idempotencyKey: 'pay-ingress:replay-2' })).toEqual({ status: 'DUPLICATE', durable: true });
    // same provider event id, DIFFERENT payload (valid signature for the new body): first row wins, nothing is applied twice
    const conflicting = EVT('evt_replay_1', { amountMinor: 1, paymentRef: 'pay_other' });
    expect(await harness.handler(signedInput(conflicting), { idempotencyKey: 'pay-ingress:replay-3' })).toEqual({ status: 'DUPLICATE', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    expect(harness.db.rows[0]!.eventEnc).toBe(encBefore);
    expect(harness.applications.count).toBe(1);
    expect(harness.db.rows[0]!.eventId).toBe('evt_replay_1');
  });

  it('an unknown but validly signed event type is stored as IGNORED with a durable row and acknowledged durable (never dropped)', async () => {
    harness = makeOwnerHarness();
    const raw = JSON.stringify({ eventId: 'evt_unknown_1', type: 'provider.something.new', pspRef: 'ref_u', paymentId: 'pay_u', amountMinor: 1 });
    const ack = await harness.handler(signedInput(raw), { idempotencyKey: 'pay-ingress:unknown-1' });
    expect(ack).toEqual({ status: 'IGNORED', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    expect(harness.db.rows[0]).toMatchObject({ eventId: 'evt_unknown_1', eventType: 'provider.something.new', state: 'IGNORED', result: 'UNKNOWN_EVENT_TYPE' });
    expect(harness.applications.count).toBe(0);
  });

  it('M1: a validly signed delivery with unrepresentable / over-long / excess headers is still accepted; a forged one with the same headers is still refused', async () => {
    harness = makeOwnerHarness();
    const raw = EVT('evt_m1_1');
    const headers: Record<string, unknown> = { 'x-psp-signature': sign(raw), x_custom_underscore: 'junk', 'x-too-long': 'v'.repeat(PAY_INGRESS_MAX_HEADER_VALUE + 1), 'x-num': 7 };
    for (let i = 0; i < PAY_INGRESS_MAX_HEADERS + 10; i++) headers[`x-junk-${i}`] = 'j';
    const ack = await harness.handler({ psp: 'paymob', rawBody: raw, headers, query: {} }, { idempotencyKey: 'pay-ingress:m1-1' });
    expect(ack).toEqual({ status: 'CAPTURED', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    expect(harness.applications.count).toBe(1);
    const forged = await rejectionOf(harness.handler({ psp: 'paymob', rawBody: EVT('evt_m1_forged'), headers: { ...headers, 'x-psp-signature': 'bad' }, query: {} }, { idempotencyKey: 'pay-ingress:m1-2' }));
    expectOwnerError(forged, 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(harness.db.rows).toHaveLength(1);
    expect(harness.applications.count).toBe(1);
  });

  it('M2/M3/L5: a verified-but-ignored signed event gets a durable IGNORED row keyed on the adapter-verified content (raw body for a whole-body signature), paymentRef null, durable ack; replay dedupes; forged still 400', async () => {
    harness = makeOwnerHarness();
    installVerifiedButIgnoredAdapter();
    const raw = JSON.stringify({ id: 'evt_ignored_1', type: 'customer.created', data: { object: { id: 'cus_1' } } });
    const ack = await harness.handler(signedInput(raw), { idempotencyKey: 'pay-ingress:m2-1' });
    expect(ack).toEqual({ status: 'IGNORED', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    expect(harness.db.rows[0]).toMatchObject({ psp: 'paymob', eventId: ignoredKey(raw), eventType: 'provider.ignored', state: 'IGNORED', result: 'UNKNOWN_EVENT_TYPE', paymentRef: null });
    expect(harness.applications.count).toBe(0);
    // byte-identical replay: DUPLICATE durable, still one row
    expect(await harness.handler(signedInput(raw), { idempotencyKey: 'pay-ingress:m2-2' })).toEqual({ status: 'DUPLICATE', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    // M3/M3-R (q770f): an unrelated extra header, or a re-formatted but still accepted verified header, does not change the key: DUPLICATE, one row
    expect(await harness.handler({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw), 'x-unrelated': 'extra' }, query: {} }, { idempotencyKey: 'pay-ingress:m2-5' })).toEqual({ status: 'DUPLICATE', durable: true });
    expect(await harness.handler({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': `alt-${sign(raw)}` }, query: {} }, { idempotencyKey: 'pay-ingress:m2-6' })).toEqual({ status: 'DUPLICATE', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    // a different ignored event gets its own durable row
    const raw2 = JSON.stringify({ id: 'evt_ignored_2', type: 'customer.updated', data: { object: { id: 'cus_2' } } });
    expect(await harness.handler(signedInput(raw2), { idempotencyKey: 'pay-ingress:m2-3' })).toEqual({ status: 'IGNORED', durable: true });
    expect(harness.db.rows).toHaveLength(2);
    // forged unparsed delivery: still refused 400, nothing stored
    const forged = await rejectionOf(harness.handler({ psp: 'paymob', rawBody: JSON.stringify({ id: 'evt_ignored_forged', type: 'customer.created' }), headers: { 'x-psp-signature': 'bad' }, query: {} }, { idempotencyKey: 'pay-ingress:m2-4' }));
    expectOwnerError(forged, 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(harness.db.rows).toHaveLength(2);
    expect(harness.applications.count).toBe(0);
  });

  it('M3/N1 (q770f): a partial-coverage adapter keys the IGNORED row on the canonical SIGNED content it verified (not the raw body, not the header text); unsigned-byte changes dedupe to one row', async () => {
    harness = makeOwnerHarness();
    const trusted = new Set(['trusted-sig-1', 'trusted-sig-2']);
    __setPspAdapterOverride(() => ({
      name: 'paymob',
      verifyWebhook: () => null,
      verifiedButIgnored: (raw: string, headers: Record<string, unknown>) => {
        try { return typeof JSON.parse(raw)?.signedCore === 'string' && trusted.has(String(headers['x-psp-signature'] ?? '')); } catch { return false; }
      },
      // the adapter reports the canonical SIGNED content it verified (like Kashier's kashierWebhookString); unsigned fields are not part of it
      verifiedIgnoredContent: (raw: string, headers: Record<string, unknown>) => {
        try { const b = JSON.parse(raw); return trusted.has(String(headers['x-psp-signature'] ?? '')) && typeof b?.signedCore === 'string' ? `core:${b.signedCore}` : null; } catch { return null; }
      },
      createCheckout: async () => { throw new Error('not used'); },
      refund: async () => { throw new Error('not used'); },
    }) as never);
    const post = (raw: string, sig: string, key: string, extraHeaders: Record<string, string> = {}) => harness!.handler({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sig, ...extraHeaders }, query: {} }, { idempotencyKey: `pay-ingress:${key}` });
    // first verified delivery of signed content 'v1': one durable IGNORED row keyed on the SIGNED content (never the raw body)
    expect(await post(JSON.stringify({ signedCore: 'v1', unsigned: 'a' }), 'trusted-sig-1', 'm3-1')).toEqual({ status: 'IGNORED', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    expect(harness.db.rows[0]).toMatchObject({ eventId: ignoredKey('core:v1'), paymentRef: null, state: 'IGNORED' });
    // same signed content + changed UNSIGNED bytes: DUPLICATE, still one row (M3: unsigned bytes cannot mint rows)
    expect(await post(JSON.stringify({ signedCore: 'v1', unsigned: 'b' }), 'trusted-sig-1', 'm3-2')).toEqual({ status: 'DUPLICATE', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    // different accepted header value / unrelated extra header with the same signed content: header text is NOT in the key -> DUPLICATE
    expect(await post(JSON.stringify({ signedCore: 'v1', unsigned: 'c' }), 'trusted-sig-2', 'm3-3', { 'x-unrelated': 'extra' })).toEqual({ status: 'DUPLICATE', durable: true });
    expect(harness.db.rows).toHaveLength(1);
    // different SIGNED content is a different verified delivery: its own row (N1 collapse applies only to events sharing the same signed values)
    expect(await post(JSON.stringify({ signedCore: 'v2', unsigned: 'a' }), 'trusted-sig-2', 'm3-4')).toEqual({ status: 'IGNORED', durable: true });
    expect(harness.db.rows).toHaveLength(2);
    // unsigned change with no valid signature is still refused 400 and stores nothing
    expectOwnerError(await rejectionOf(post(JSON.stringify({ signedCore: 'v3', unsigned: 'd' }), 'not-trusted', 'm3-5')), 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(harness.db.rows).toHaveLength(2);
    expect(harness.applications.count).toBe(0);
  });

  it('never 2xx without a durable row: owner inbox off, no inbox attached, or an ack with no durable row all fail closed 503 with 0 rows / 0 applications', async () => {
    // owner inbox flag OFF: the platform path would process without an inbox row -> must not be acknowledged as durable
    harness = makeOwnerHarness();
    delete process.env.KX_PAY_WEBHOOK_INBOX;
    expectOwnerError(await rejectionOf(harness.handler(signedInput(EVT('evt_no_inbox')), { idempotencyKey: 'pay-ingress:noinbox-1' })), 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
    expect(harness.db.rows).toHaveLength(0);
    expect(harness.applications.count).toBe(0);
    harness.close(); harness = undefined;

    // a PayService whose handlePspWebhook answers a status without durable inbox evidence (missing inboxId / verified-but-ignored IGNORED)
    for (const result of [{ status: 'ACCEPTED' }, { status: 'CAPTURED' }, { status: 'IGNORED' }, { status: 'DUPLICATE' }]) {
      const calls: unknown[] = [];
      const local = buildPayIngressLocalHandlers({ pay: { webhookInbox: { enabled: () => true }, handlePspWebhook: async (...args: unknown[]) => { calls.push(args); return result; } } as never });
      // DUPLICATE without inboxId is the only status that is durable by itself (prior unique row) - covered above; the fake returns DUPLICATE here as a non-durable proof only when it carries no inbox evidence AND is not guaranteed by the real inbox.
      const h = createPayIngressOwnerPortHandler(local, {});
      if (result.status === 'DUPLICATE') continue;
      expectOwnerError(await rejectionOf(h(signedInput(EVT('evt_fake')), { idempotencyKey: 'pay-ingress:fake-1' })), 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
      expect(calls).toHaveLength(1);
    }

    // inbox not even attached (PayWebhookInboxService not mounted): fail closed before any PayService call
    let payCalls = 0;
    const local = buildPayIngressLocalHandlers({ pay: { handlePspWebhook: async () => { payCalls++; return { status: 'CAPTURED', inboxId: 'pwi_x' }; } } as never });
    expectOwnerError(await rejectionOf(createPayIngressOwnerPortHandler(local, {})(signedInput(EVT('evt_no_inbox_service')), { idempotencyKey: 'pay-ingress:noinbox-2' })), 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
    expect(payCalls).toBe(0);
  });

  it('L6: an IGNORED accept that reports no durable row (no inboxId) is a 503, never a durable ack; DUPLICATE without inboxId is the existing row', async () => {
    const handlerWith = (accept: () => Promise<unknown>) => createPayIngressOwnerPortHandler(buildPayIngressLocalHandlers({ pay: { webhookInbox: { enabled: () => true, accept }, handlePspWebhook: async () => ({ status: 'IGNORED' }) } as never }), {});
    for (const result of [{ status: 'IGNORED' }, {}, undefined, { status: 'ACCEPTED' }, { status: 'IGNORED', inboxId: '' }]) {
      expectOwnerError(await rejectionOf(handlerWith(async () => result)(signedInput(EVT('evt_l6')), { idempotencyKey: 'pay-ingress:l6-1' })), 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
    }
    expect(await handlerWith(async () => ({ status: 'DUPLICATE' }))(signedInput(EVT('evt_l6')), { idempotencyKey: 'pay-ingress:l6-2' })).toEqual({ status: 'DUPLICATE', durable: true });
    expect(await handlerWith(async () => ({ status: 'IGNORED', inboxId: 'pwi_x' }))(signedInput(EVT('evt_l6')), { idempotencyKey: 'pay-ingress:l6-3' })).toEqual({ status: 'IGNORED', durable: true });
  });

  it('query values, headers and body never reach owner logs or error answers (valid, forged and invalid deliveries)', async () => {
    harness = makeOwnerHarness();
    const SENTINEL = 'q770_query_secret_sentinel_9f3a';
    const logCalls: unknown[][] = [];
    for (const m of ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const) {
      const spy = jest.spyOn(Logger.prototype, m as never) as unknown as { mockImplementation: (f: (...args: unknown[]) => unknown) => unknown };
      spy.mockImplementation((...args: unknown[]) => { logCalls.push([m, ...args]); return undefined; });
      expect(spy).toBeDefined();
    }
    for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) {
      const spy = jest.spyOn(console, m as never) as unknown as { mockImplementation: (f: (...args: unknown[]) => unknown) => unknown };
      spy.mockImplementation((...args: unknown[]) => { logCalls.push([`console.${m}`, ...args]); return undefined; });
    }
    const raw = EVT('evt_log_1');
    const valid = await harness.handler({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw), 'x-trace': SENTINEL }, query: { hmac: SENTINEL, returnUrl: SENTINEL } }, { idempotencyKey: 'pay-ingress:log-1' });
    expect(valid).toEqual({ status: 'CAPTURED', durable: true });
    const forged = await rejectionOf(harness.handler({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': 'bad' }, query: { hmac: SENTINEL } }, { idempotencyKey: 'pay-ingress:log-2' }));
    expectOwnerError(forged, 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(String((forged as Error).message)).not.toContain(SENTINEL);
    // oversize query value: refused 400 with a fixed message
    const tooBig = await rejectionOf(harness.handler({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw) }, query: { hmac: SENTINEL.repeat(100) } }, { idempotencyKey: 'pay-ingress:log-3' }));
    expectOwnerError(tooBig, 400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT);
    expect(JSON.stringify(logCalls)).not.toContain(SENTINEL);
    expect(JSON.stringify(forged)).not.toContain(SENTINEL);
    expect(JSON.stringify(tooBig)).not.toContain(SENTINEL);
    expect(harness.db.rows).toHaveLength(1);
  });
});

describe('Q-770 owner boot env, SERVE default OFF and the signed port transport', () => {
  let harness: ReturnType<typeof makeOwnerHarness> | undefined;
  afterEach(() => { harness?.close(); harness = undefined; restoreEnv(); jest.restoreAllMocks(); });
  beforeEach(() => { resetEnv(); jest.restoreAllMocks(); });

  it('boot env: SERVE default OFF; a typo, SERVE without a caller allow-list, or SERVE together with pay-admin-owner caller mode is refused', () => {
    expect(() => assertPayIngressOwnerBootEnv({})).not.toThrow();
    expect(() => assertPayIngressOwnerBootEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'false' })).not.toThrow();
    expect(() => assertPayIngressOwnerBootEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: ' TRUE ' })).toThrow(/SEPARATION_PORT_ALLOWED_CALLERS/);
    expect(() => assertPayIngressOwnerBootEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: ' TRUE ', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' })).not.toThrow();
    for (const bad of ['yes', '1', 'ture']) expect(() => assertPayIngressOwnerBootEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: bad })).toThrow(/SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE/);
    expect(() => assertPayIngressOwnerBootEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: ' , ' })).toThrow(/SEPARATION_PORT_ALLOWED_CALLERS/);
    expect(() => assertPayIngressOwnerBootEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace', SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true' })).toThrow(/cannot be combined/);
    expect(() => assertPayIngressOwnerBootEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace', SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'yes' })).toThrow();
  });

  it('L1 (Nest boot): PayIngressOwnerPortHandlers.onModuleInit refuses SERVE without a caller allow-list and a malformed SERVE before registering any handler', async () => {
    const local = buildPayIngressLocalHandlers({ pay: { webhookInbox: { enabled: () => true }, handlePspWebhook: async () => ({ status: 'CAPTURED', inboxId: 'pwi_x' }) } as never });
    for (const [badEnv, re] of [
      [{ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true' }, /SEPARATION_PORT_ALLOWED_CALLERS/],
      [{ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'yes' }, /SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE/],
    ] as const) {
      const registry = new PortRegistry();
      const register = jest.spyOn(registry, 'register');
      const mod = await Test.createTestingModule({
        providers: [
          { provide: PortRegistry, useValue: registry },
          { provide: PAY_INGRESS_OWNER_LOCAL_HANDLERS, useValue: local },
          { provide: PAY_INGRESS_OWNER_ENV, useValue: badEnv },
          PayIngressOwnerPortHandlers,
        ],
      }).compile();
      await expect(mod.init()).rejects.toThrow(re);
      expect(register).not.toHaveBeenCalled();
      await mod.close().catch(() => undefined);
    }
  });

  it('L2: forOwner fails closed at module build on a malformed SERVE, SERVE without callers, or SERVE together with caller mode (never a silent empty module)', () => {
    const local = buildPayIngressLocalHandlers({ pay: { webhookInbox: { enabled: () => true }, handlePspWebhook: async () => ({ status: 'CAPTURED', inboxId: 'pwi_x' }) } as never });
    expect(() => PayIngressOwnerPortModule.forOwner({ useFactory: () => local }, { SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'yes' })).toThrow(/SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE/);
    expect(() => PayIngressOwnerPortModule.forOwner({ useFactory: () => local }, { SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true' })).toThrow(/SEPARATION_PORT_ALLOWED_CALLERS/);
    expect(() => PayIngressOwnerPortModule.forOwner({ useFactory: () => local }, { SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace', SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true' })).toThrow(/cannot be combined/);
    // SERVE off / false stays the inert empty module (default OFF, no boot error)
    expect(PayIngressOwnerPortModule.forOwner({ useFactory: () => local }, {}).providers ?? []).toEqual([]);
    expect(PayIngressOwnerPortModule.forOwner({ useFactory: () => local }, { SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'false' }).providers ?? []).toEqual([]);
  });

  it('PayIngressOwnerPortModule.forOwner registers nothing while SERVE is off, and the port server answers 404 PORT_NOT_SERVED', async () => {
    const local = buildPayIngressLocalHandlers({ pay: { webhookInbox: { enabled: () => true }, handlePspWebhook: async () => ({ status: 'CAPTURED', inboxId: 'pwi_x' }) } as never });
    const off = PayIngressOwnerPortModule.forOwner({ useFactory: () => local }, {});
    expect(off.providers ?? []).toEqual([]);
    expect(off.imports ?? []).toEqual([]);
    const on = PayIngressOwnerPortModule.forOwner({ useFactory: () => local }, { SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' } as Env);
    expect((on.imports ?? []).length).toBe(1);
    const provs = on.providers ?? [];
    expect(provs.some((p) => p === PayIngressOwnerPortHandlers)).toBe(true);
    expect(provs.some((p) => (p as { provide?: unknown }).provide === PAY_INGRESS_OWNER_LOCAL_HANDLERS)).toBe(true);

    // Port server with SERVE off: the route does not exist (404 PORT_NOT_SERVED), no handler invoked.
    delete process.env.SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE;
    const registry = new PortRegistry();
    const store = new MemoryPortStateStore();
    const mod = await Test.createTestingModule({ controllers: [PortServerController], providers: [{ provide: PortRegistry, useValue: registry }, { provide: PortStateStore, useValue: store }] }).compile();
    const app = mod.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    await app.listen(0, '127.0.0.1');
    try {
      const port = (app.getHttpServer().address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/internal/ports/pay-ingress-owner/acceptPspWebhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'PORT_NOT_SERVED' });
    } finally { await app.close(); }
  });

  it('behind the signed transport: loopback PortServerController + HttpPortTransport; signed calls work, bad signature 401, unlisted caller 403, forged PSP 400 passes through, non-durable ack 503, non-typed throw clean 503', async () => {
    harness = makeOwnerHarness();
    setEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace', SEPARATION_PORT_SECRET: PAIR_SECRET, SEPARATION_PORT_CALLER: 'marketplace' });

    const registry = new PortRegistry();
    const store = new MemoryPortStateStore();
    const portHandlers = new PayIngressOwnerPortHandlers(registry, harness.local, process.env);
    portHandlers.onModuleInit();
    const mod = await Test.createTestingModule({ controllers: [PortServerController], providers: [{ provide: PortRegistry, useValue: registry }, { provide: PortStateStore, useValue: store }] }).compile();
    const app = mod.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    await app.listen(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
    const transport = (envOver: Env = {}) => new HttpPortTransport({
      env: { SEPARATION_PEER_SHARED_URL: baseUrl, SEPARATION_PORT_SECRET: PAIR_SECRET, SEPARATION_PORT_CALLER: 'marketplace', KIORLY_SERVICE_ROLE: 'marketplace', ...envOver },
      retries: 0, sleep: async () => {},
    });
    const client = (envOver: Env = {}) => {
      const t = transport(envOver);
      return new PayIngressOwnerClient({ remote: { call: (port, op, input, key) => t.call(PORT_DEFS['pay-ingress-owner'], op, input, key) } });
    };
    try {
      const raw = EVT('evt_wire_1');
      const ack = await client().acceptPspWebhook({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw), cookie: 'sid=x' }, query: { hmac: 'q' } });
      expect(ack).toEqual({ status: 'CAPTURED', durable: true });
      expect(harness.db.rows).toHaveLength(1);
      expect(harness.db.rows[0]).toMatchObject({ eventId: 'evt_wire_1', psp: 'paymob', state: 'PROCESSED' });

      // duplicate over the wire: fresh idempotency key per logical delivery -> DUPLICATE, still one row / one application
      expect(await client().acceptPspWebhook({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw) }, query: {} })).toEqual({ status: 'DUPLICATE', durable: true });
      expect(harness.db.rows).toHaveLength(1);
      expect(harness.applications.count).toBe(1);

      // forged PSP delivery: the owner refuses 400 PAY_ADMIN_OWNER_BAD_INPUT (the code the Marketplace guard passes through as 400)
      const forged = await rejectionOf(client().acceptPspWebhook({ psp: 'paymob', rawBody: EVT('evt_wire_forged'), headers: { 'x-psp-signature': 'forged' }, query: {} }));
      expect(forged).toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });
      expect(harness.db.rows).toHaveLength(1);
      expect(harness.applications.count).toBe(1);

      // bad port signature: 401 on the wire, client maps to 503 UNAVAILABLE
      const wrongSecret = await rejectionOf(client({ SEPARATION_PORT_SECRET: 'wrong-pair-secret-000000000000000000000000' }).acceptPspWebhook(signedInput(EVT('evt_wire_bad_sig'))));
      expect(wrongSecret).toMatchObject({ status: 503, code: 'PAY_INGRESS_OWNER_UNAVAILABLE' });
      // caller not on the allow-list: 403 on the wire, client maps to 503
      const unlisted = await rejectionOf(client({ SEPARATION_PORT_CALLER: 'provider' }).acceptPspWebhook(signedInput(EVT('evt_wire_unlisted'))));
      expect(unlisted).toMatchObject({ status: 503, code: 'PAY_INGRESS_OWNER_UNAVAILABLE' });
      expect(harness.db.rows).toHaveLength(1);

      // an owner that cannot prove durability answers a clean 503 (not 2xx, not 500)
      const failingLocal: PayIngressLocalHandlers = { acceptPspWebhook: async () => ({ status: 'ACCEPTED' }) };
      const registry2 = new PortRegistry();
      new PayIngressOwnerPortHandlers(registry2, failingLocal, process.env).onModuleInit();
      const mod2 = await Test.createTestingModule({ controllers: [PortServerController], providers: [{ provide: PortRegistry, useValue: registry2 }, { provide: PortStateStore, useValue: store }] }).compile();
      const app2 = mod2.createNestApplication({ rawBody: true });
      app2.setGlobalPrefix('api/v1');
      await app2.listen(0, '127.0.0.1');
      try {
        const t2 = new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: `http://127.0.0.1:${(app2.getHttpServer().address() as { port: number }).port}`, SEPARATION_PORT_SECRET: PAIR_SECRET, SEPARATION_PORT_CALLER: 'marketplace' }, retries: 0, sleep: async () => {} });
        const c2 = new PayIngressOwnerClient({ remote: { call: (p, op, input, key) => t2.call(PORT_DEFS['pay-ingress-owner'], op, input, key) } });
        const e = await rejectionOf(c2.acceptPspWebhook(signedInput(EVT('evt_wire_nodurable'))));
        expect(e).toMatchObject({ status: 503, code: 'PAY_INGRESS_OWNER_UNAVAILABLE' });
      } finally { await app2.close(); }
    } finally { await app.close(); }
  });

  it('signed-transport replay: reusing the exact signed port request (same nonce) is refused 409 REPLAYED and runs the owner handler once', async () => {
    harness = makeOwnerHarness();
    setEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace', SEPARATION_PORT_SECRET: PAIR_SECRET, SEPARATION_PORT_CALLER: 'marketplace' });
    const registry = new PortRegistry();
    const store = new MemoryPortStateStore();
    new PayIngressOwnerPortHandlers(registry, harness.local, process.env).onModuleInit();
    const mod = await Test.createTestingModule({ controllers: [PortServerController], providers: [{ provide: PortRegistry, useValue: registry }, { provide: PortStateStore, useValue: store }] }).compile();
    const app = mod.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    await app.listen(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
    try {
      const raw = EVT('evt_transport_replay');
      const input = { psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw) }, query: {} };
      const body = JSON.stringify(input);
      const path = '/api/v1/internal/ports/pay-ingress-owner/acceptPspWebhook';
      const signed = signPortRequest({ caller: 'marketplace', secret: PAIR_SECRET, method: 'POST', path, body, idempotencyKey: 'pay-ingress:replay-key-1', now: Date.now(), nonce: 'q770-fixed-nonce' });
      const headers = { ...signed.headers, 'content-type': 'application/json' };
      const first = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body });
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ result: { status: 'CAPTURED', durable: true } });
      const second = await fetch(`${baseUrl}${path}`, { method: 'POST', headers, body });
      expect(second.status).toBe(409);
      expect(await second.json()).toEqual({ code: 'REPLAYED' });
      expect(harness.db.rows).toHaveLength(1);
      expect(harness.applications.count).toBe(1);
    } finally { await app.close(); }
  });

  it('the port server requires an idempotency key for the mutating op, and a same-key retry replays the ack without a second application', async () => {
    harness = makeOwnerHarness();
    setEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace', SEPARATION_PORT_SECRET: PAIR_SECRET, SEPARATION_PORT_CALLER: 'marketplace' });
    const registry = new PortRegistry();
    const store = new MemoryPortStateStore();
    new PayIngressOwnerPortHandlers(registry, harness.local, process.env).onModuleInit();
    const mod = await Test.createTestingModule({ controllers: [PortServerController], providers: [{ provide: PortRegistry, useValue: registry }, { provide: PortStateStore, useValue: store }] }).compile();
    const app = mod.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    await app.listen(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
    try {
      const raw = EVT('evt_key_1');
      const input = { psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw) }, query: {} };
      const body = JSON.stringify(input);
      const path = '/api/v1/internal/ports/pay-ingress-owner/acceptPspWebhook';
      const unsignedKey = signPortRequest({ caller: 'marketplace', secret: PAIR_SECRET, method: 'POST', path, body, now: Date.now() });
      const noKey = await fetch(`${baseUrl}${path}`, { method: 'POST', headers: { ...unsignedKey.headers, 'content-type': 'application/json' }, body });
      expect(noKey.status).toBe(400);
      expect(await noKey.json()).toEqual({ code: 'IDEMPOTENCY_KEY_REQUIRED' });

      const t = new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: baseUrl, SEPARATION_PORT_SECRET: PAIR_SECRET, SEPARATION_PORT_CALLER: 'marketplace' }, retries: 0, sleep: async () => {} });
      const fixedClient = new PayIngressOwnerClient({ remote: { call: (p, op, i, key) => t.call(PORT_DEFS['pay-ingress-owner'], op, i, key) }, newKey: () => 'pay-ingress:same-key-1' });
      const r1 = await fixedClient.acceptPspWebhook({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw) }, query: {} });
      const r2 = await fixedClient.acceptPspWebhook({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw) }, query: {} });
      expect(r1).toEqual({ status: 'CAPTURED', durable: true });
      expect(r2).toEqual(r1);
      expect(harness.db.rows).toHaveLength(1);
      expect(harness.applications.count).toBe(1);
    } finally { await app.close(); }
  });

  it('L3 (q285): with the owner body limit configured, a signed port delivery up to the 1 MiB contract bound is accepted; an over-bound body is refused 400 BAD_INPUT (never 413/503)', async () => {
    harness = makeOwnerHarness();
    setEnv({ SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace', SEPARATION_PORT_SECRET: PAIR_SECRET, SEPARATION_PORT_CALLER: 'marketplace' });
    const registry = new PortRegistry();
    const store = new MemoryPortStateStore();
    new PayIngressOwnerPortHandlers(registry, harness.local, process.env).onModuleInit();
    const mod = await Test.createTestingModule({ controllers: [PortServerController], providers: [{ provide: PortRegistry, useValue: registry }, { provide: PortStateStore, useValue: store }] }).compile();
    const app = mod.createNestApplication({ rawBody: true });
    configurePayIngressOwnerBodyLimit(app); // q285 L3: raises the owner JSON limit to PAY_INGRESS_OWNER_HTTP_BODY_LIMIT_BYTES (8 MiB); the framework default is ~100 kB
    app.setGlobalPrefix('api/v1');
    await app.listen(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
    const t = new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: baseUrl, SEPARATION_PORT_SECRET: PAIR_SECRET, SEPARATION_PORT_CALLER: 'marketplace', KIORLY_SERVICE_ROLE: 'marketplace' }, retries: 0, sleep: async () => {} });
    const client = new PayIngressOwnerClient({ remote: { call: (port, op, input, key) => t.call(PORT_DEFS['pay-ingress-owner'], op, input, key) } });
    try {
      expect(PAY_INGRESS_OWNER_HTTP_BODY_LIMIT_BYTES).toBeGreaterThanOrEqual(2 * PAY_INGRESS_MAX_BODY_BYTES);
      // 1) a signed delivery that fills the contract bound (rawBody <= 1 MiB) passes the HTTP parser and reaches the handler intact
      const base = EVT('evt_l3_big');
      const pad = PAY_INGRESS_MAX_BODY_BYTES - Buffer.byteLength(base, 'utf8') - 20; // the "padding":"" overhead stays inside the bound
      const raw = EVT('evt_l3_big', { padding: 'x'.repeat(pad) });
      expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(PAY_INGRESS_MAX_BODY_BYTES);
      expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(100 * 1024); // far over the framework default limit
      const ack = await client.acceptPspWebhook({ psp: 'paymob', rawBody: raw, headers: { 'x-psp-signature': sign(raw) }, query: {} });
      expect(ack).toEqual({ status: 'CAPTURED', durable: true });
      expect(harness.db.rows).toHaveLength(1);
      // 2) over the contract bound (but inside the HTTP limit): the closed input contract refuses 400 BAD_INPUT, never a 413/503
      const over = EVT('evt_l3_over', { padding: 'x'.repeat(PAY_INGRESS_MAX_BODY_BYTES) });
      expect(Buffer.byteLength(over, 'utf8')).toBeGreaterThan(PAY_INGRESS_MAX_BODY_BYTES);
      const err = await rejectionOf(client.acceptPspWebhook({ psp: 'paymob', rawBody: over, headers: { 'x-psp-signature': sign(over) }, query: {} }));
      expect(err).toMatchObject({ status: 400, code: PAY_INGRESS_OWNER_ERROR.BAD_INPUT });
      expect(harness.db.rows).toHaveLength(1);
      expect(harness.applications.count).toBe(1);
    } finally { await app.close(); }
  });
});

describe('Q-770 REMOTE client and @Global client module (inert by default, fail closed)', () => {
  afterEach(() => restoreEnv());
  beforeEach(() => { resetEnv(); });

  it('client: validates input, generates a pay-ingress idempotency key, maps transport failures to fixed 503 and only owner 400 BAD_INPUT to 400', async () => {
    const calls: Array<{ port: string; op: string; input: unknown; key?: string }> = [];
    let next: () => Promise<unknown> = async () => ({ status: 'ACCEPTED', durable: true });
    const transport: PayIngressOwnerRemoteTransport = { call: async (port, op, input, key) => { calls.push({ port, op, input, key }); return next(); } };
    const c = new PayIngressOwnerClient({ remote: transport, newKey: () => 'pay-ingress:unit-1' });
    const input = signedInput(EVT('evt_client_1'), { query: { hmac: 'q' } });
    expect(await c.acceptPspWebhook(input)).toEqual({ status: 'ACCEPTED', durable: true });
    expect(calls).toEqual([{ port: 'pay-ingress-owner', op: 'acceptPspWebhook', key: 'pay-ingress:unit-1', input: { psp: 'paymob', rawBody: input.rawBody, headers: input.headers, query: { hmac: 'q' } } }]);

    // invalid input never leaves the process
    await expect(c.acceptPspWebhook({ psp: 'BAD PSP', rawBody: 'x', headers: {}, query: {} })).rejects.toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });
    expect(calls).toHaveLength(1);

    next = async () => { throw { status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT', message: 'peer detail' }; };
    const bad = await rejectionOf(c.acceptPspWebhook(input));
    expectOwnerError(bad, 400, 'PAY_ADMIN_OWNER_BAD_INPUT');
    for (const fail of [{ status: 401, code: 'BAD_SIGNATURE' }, { status: 403, code: 'CALLER_NOT_ALLOWED' }, { status: 409, code: 'REPLAYED' }, { status: 500, code: 'PORT_HANDLER_FAILED' }, { status: 503, code: 'PORT_TIMEOUT' }, new Error('connection refused')]) {
      next = async () => { throw fail; };
      const e = await rejectionOf(c.acceptPspWebhook(input));
      expectOwnerError(e, 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
      expect(String((e as Error).message)).not.toContain('connection refused');
    }
    // malformed or non-durable owner ack is a fixed 503
    for (const ack of [{ status: 'ACCEPTED' }, { status: 'ACCEPTED', durable: false }, { durable: true }, null, { status: '', durable: true }]) {
      next = async () => ack;
      expectOwnerError(await rejectionOf(c.acceptPspWebhook(input)), 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
    }
    // no remote transport with a valid input: fixed 503
    const bare = new PayIngressOwnerClient();
    expectOwnerError(await rejectionOf(bare.acceptPspWebhook(input)), 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);
  });

  it('client config: remote unset/false needs nothing; remote on requires SHARED peer URL and pair secret (names only), refuses SERVE together with caller mode', () => {
    expect(assertPayIngressOwnerClientConfig({})).toBe(false);
    expect(assertPayIngressOwnerClientConfig({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'false' })).toBe(false);
    expect(() => assertPayIngressOwnerClientConfig({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true' })).toThrow(/SEPARATION_PEER_SHARED_URL/);
    expect(() => assertPayIngressOwnerClientConfig({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner.invalid' })).toThrow(/SEPARATION_PORT_SECRET/);
    const ok = { SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: PAIR_SECRET };
    expect(assertPayIngressOwnerClientConfig(ok)).toBe(true);
    expect(() => assertPayIngressOwnerClientConfig({ ...ok, SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' })).toThrow(/cannot be combined/);
    // the missing-settings error never echoes the short secret value
    let msg = '';
    try { assertPayIngressOwnerClientConfig({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: 'short-secret-value' }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/SEPARATION_PORT_SECRET/);
    expect(msg).not.toContain('short-secret-value');
  });

  it('buildPayIngressOwnerClientFromEnv: an unconfigured transport fails closed 503 (never local), and the @Global module provides the client token bound to the composed env', async () => {
    const c = buildPayIngressOwnerClientFromEnv({});
    expectOwnerError(await rejectionOf(c.acceptPspWebhook(signedInput(EVT('evt_unconfigured')))), 503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE);

    setEnv({ SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: PAIR_SECRET, SEPARATION_PORT_CALLER: 'marketplace' });
    const mod = await Test.createTestingModule({ imports: [PayIngressOwnerClientModule] }).compile();
    await mod.init();
    try {
      expect(mod.get(PAY_INGRESS_OWNER_CLIENT, { strict: false })).toBeInstanceOf(PayIngressOwnerClient);
    } finally { await mod.close(); }

    // remote caller mode without peer config refuses the start (typed boot error, names settings only); default OFF needs nothing
    expect(() => new PayIngressOwnerClientModule({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'true' }).onModuleInit()).toThrow(/SEPARATION_PEER_SHARED_URL/);
    expect(() => new PayIngressOwnerClientModule({}).onModuleInit()).not.toThrow();
    expect(() => new PayIngressOwnerClientModule({ SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE: 'ture' }).onModuleInit()).toThrow();
  });

  it('entry façade exports the port module, client module, local handlers and contract; the contract leaf imports no Nest/Prisma/service-ports', async () => {
    const entry = await import('../entry/pay-ingress-owner');
    expect(entry.payIngressOwner.PayIngressOwnerClientModule).toBeDefined();
    expect(entry.payIngressOwner.PayIngressOwnerPortModule).toBeDefined();
    expect(entry.payIngressOwner.PayIngressOwnerClient).toBeDefined();
    expect(entry.payIngressOwner.buildPayIngressLocalHandlers).toBeDefined();
    expect(entry.payIngressOwner.PAY_INGRESS_OWNER_PORT_NAME).toBe('pay-ingress-owner');
    expect(entry.payIngressOwner.PAY_INGRESS_OWNER_LOCAL_HANDLERS).toBe(PAY_INGRESS_OWNER_LOCAL_HANDLERS);
    expect(entry.payIngressOwner.toBoundaryPortError).toBe(toBoundaryPortError);
    expect(ServicePortsModule).toBeDefined();
    const contractSrc = readFileSync(resolve(__dirname, 'pay-ingress-owner-contract.ts'), 'utf8');
    expect(contractSrc).not.toMatch(/from\s+['"][^'"]*@nestjs/);
    expect(contractSrc).not.toMatch(/from\s+['"][^'"]*prisma/);
    expect(contractSrc).not.toMatch(/from\s+['"][^'"]*service-ports/);
  });
});

describe('Q-770 M3 (q770f): real adapters report the content they actually verified', () => {
  it('Stripe (whole-body signature): verifiedIgnoredContent is the raw body, unaffected by an unrelated extra header or a re-signed accepted header; an invalid signature gives null', async () => {
    const { StripePspAdapter } = await import('../pay/psp.vendors');
    const { stripeSignatureHeader } = await import('@kiorly/pay-contract/psp-vendors');
    const secret = 'whsec_q770f_synthetic';
    const adapter = new StripePspAdapter({ STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: secret } as never);
    const raw = JSON.stringify({ id: 'evt_q770f_stripe', type: 'customer.created', data: { object: { id: 'cus_q' } } });
    const h1 = stripeSignatureHeader(secret, raw);
    const h2 = stripeSignatureHeader(secret, raw, Math.floor(Date.now() / 1000) - 1);
    expect(adapter.verifiedButIgnored(raw, { 'stripe-signature': h1 })).toBe(true);
    expect(adapter.verifiedIgnoredContent?.(raw, { 'stripe-signature': h1 })).toBe(raw);
    expect(adapter.verifiedIgnoredContent?.(raw, { 'stripe-signature': h2, 'x-unrelated': 'extra' })).toBe(raw);
    expect(adapter.verifiedIgnoredContent?.(raw, { 'stripe-signature': 't=1,v1=deadbeef' })).toBeNull();
  });

  it('Kashier (partial-coverage signature): verifiedIgnoredContent is the canonical SIGNED string; unsigned body differences keep it, a different signed value changes it, a bad signature gives null', async () => {
    const { KashierPspAdapter, kashierWebhookSignature, kashierWebhookString } = await import('../pay/orchestration/adapters/kashier');
    const env = { merchantId: 'MID-1-1', paymentApiKey: '11111', secretKey: 'ksk_test_fixture' };
    const a = new KashierPspAdapter('kiorly_pay' as never, env as never, 'SANDBOX', async () => { throw new Error('no network in tests'); });
    const data = { merchantOrderId: 'pay_abc', kashierOrderId: 'ko-12345678', transactionId: 'TX-1', status: 'PENDING', amount: '150.00', currency: 'EGP', method: 'card', creationDate: '2026-12-01T00:00:00Z', signatureKeys: ['merchantOrderId', 'amount', 'currency', 'transactionId', 'status'] };
    const sig = kashierWebhookSignature(data, '11111');
    const raw1 = JSON.stringify({ event: 'pay', data: { ...data, unsignedA: 'a' } });
    const raw2 = JSON.stringify({ event: 'other', data: { ...data, unsignedA: 'b' }, unsignedTop: 1 });
    const c1 = a.verifiedIgnoredContent?.(raw1, { 'x-kashier-signature': sig });
    const c2 = a.verifiedIgnoredContent?.(raw2, { 'x-kashier-signature': sig });
    expect(c1).toBe(kashierWebhookString(data));
    expect(c2).toBe(c1);
    expect(c2).not.toBe(raw1);
    const data2 = { ...data, amount: '99.00' };
    expect(a.verifiedIgnoredContent?.(JSON.stringify({ event: 'pay', data: data2 }), { 'x-kashier-signature': kashierWebhookSignature(data2, '11111') })).not.toBe(c1);
    expect(a.verifiedIgnoredContent?.(raw1, { 'x-kashier-signature': 'bad' })).toBeNull();
    // q770g E3: a non-array signatureKeys value is not treated as verified-but-ignored (matches verifiedIgnoredContent's array requirement)
    const weird = { signatureKeys: 'a', a: 'x' };
    const weirdRaw = JSON.stringify({ event: 'pay', data: weird });
    const weirdSig = kashierWebhookSignature(weird, '11111');
    expect(a.verifiedButIgnored(weirdRaw, { 'x-kashier-signature': weirdSig })).toBe(false);
    expect(a.verifiedIgnoredContent?.(weirdRaw, { 'x-kashier-signature': weirdSig })).toBeNull();
  });
});

describe('Q-770 E1 (q770g): the public webhook answer for a verified-but-ignored delivery is exactly { status }', () => {
  afterEach(() => { __setPspAdapterOverride(null); restoreEnv(); });
  beforeEach(() => { __setPspAdapterOverride(null); resetEnv(); });

  it('real Stripe adapter through the real PayService and PayController: answer is exactly { status: "IGNORED" } with no payload; the in-process callback still hands the verified content to the owner path', async () => {
    const { StripePspAdapter } = await import('../pay/psp.vendors');
    const { stripeSignatureHeader } = await import('@kiorly/pay-contract/psp-vendors');
    const { PayController } = await import('../pay/pay.controller');
    const secret = 'whsec_q770g_synthetic';
    const adapter = new StripePspAdapter({ STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: secret } as never);
    __setPspAdapterOverride(() => adapter as never);
    const db = makeInboxDb();
    const pay = new PayService(db.prisma as never, {} as never, { register: jest.fn() } as never, {} as never, {} as never);
    const inbox = new PayWebhookInboxService(db.prisma as never, pay as never);
    inbox.onModuleInit();
    const raw = JSON.stringify({ id: 'evt_q770g_stripe', type: 'customer.created', data: { object: { id: 'cus_synthetic', email: 'synthetic@example.test' } } });
    const header = stripeSignatureHeader(secret, raw);
    // Public controller answer: exactly { status }, never the raw/canonical signed content (MEASURED through the real controller + real Stripe adapter).
    const out = await new PayController(pay).webhook('stripe', { rawBody: Buffer.from(raw), headers: { 'stripe-signature': header }, query: {} });
    expect(out).toEqual({ status: 'IGNORED' });
    expect(Object.keys(out)).toEqual(['status']);
    expect(JSON.stringify(out)).not.toContain('synthetic@example.test');
    // The service return is the same public shape; the verified content travels only to the optional in-process callback.
    const seen: Array<string | null> = [];
    const res = await pay.handlePspWebhook('stripe', raw, { 'stripe-signature': header }, {}, (content) => { seen.push(content); });
    expect(res).toEqual({ status: 'IGNORED' });
    expect(seen).toEqual([raw]);
    // The owner ingress on the real service still keys its durable IGNORED row on the adapter-verified content (raw body for Stripe).
    const local = buildPayIngressLocalHandlers({ pay });
    expect(await createPayIngressOwnerPortHandler(local, process.env)({ psp: 'stripe', rawBody: raw, headers: { 'stripe-signature': header }, query: {} }, { idempotencyKey: 'pay-ingress:e1-stripe-1' })).toEqual({ status: 'IGNORED', durable: true });
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]).toMatchObject({ psp: 'stripe', eventId: ignoredKey(raw), eventType: 'provider.ignored', state: 'IGNORED', paymentRef: null });
    await inbox.onModuleDestroy();
  });
});
