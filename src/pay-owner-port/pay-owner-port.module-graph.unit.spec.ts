import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { EngagementModule, EngagementService } from '../engagement/engagement-public';
import { FlagsService } from '../control-plane/control-plane-public';
import { PatientModule, PatientService } from '../patient/patient-public';
import { OutboxModule } from '../outbox/outbox-public';
import { PayModule, PayService } from '../pay/pay-public';
import { MemoryPortStateStore, PortRegistry, PortServerController, PortStateStore, PORT_PATH_PREFIX, ServicePortsModule } from '../service-ports/service-ports-public';
import { signPortRequest } from '../service-ports/port-signing';
import { PAY_OWNER_OPS, PAY_OWNER_PORT_NAME } from '../common/ports/pay-owner-port';
import { PayOwnerPortHandlers } from './pay-owner-port-handlers';
import { PayOwnerPortModule } from './pay-owner-port.module';

/**
 * W552: the owner's real module graph, the way the Marketplace boots it (ServicePortsModule + PayOwnerPortModule.register({}), no hand-built registry). The earlier fixture tests built the
 * PortRegistry by hand, so they never noticed that PayOwnerPortHandlers got none (`@Optional()`), registered nothing, and every operation answered 501 PORT_OP_NOT_WIRED on TEST.
 * Only the heavy neighbours (database-backed modules) are replaced by stubs; the two modules under test and the real PortServerController are used as they are.
 */
const SECRET = randomBytes(24).toString('hex');
const ENV_KEYS = ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_PAY_OWNER_SERVE', 'SEPARATION_PORT_ALLOWED_CALLERS'];

const rows = new Map<string, any>();
const fakePay = {
  intentForBooking: async (b: string) => [...rows.values()].find((r) => r.bookingId === b) ?? null,
  getIntent: async (id: string) => { const r = rows.get(id); if (!r) { const e: any = new Error('nf'); e.getStatus = () => 404; e.getResponse = () => ({ code: 'PAYMENT_NOT_FOUND' }); throw e; } return r; },
  createDepositIntent: async (i: any) => { const r = { id: 'pay_1', bookingId: i.bookingId, clinicId: i.clinicId, sub: i.sub, status: 'CREATED', amountMinor: i.amountMinor, currency: i.currency }; rows.set(r.id, r); return r; },
  createOrderIntent: async () => { throw new Error('unused'); },
  refund: async () => ({ id: 'rf_1', paymentId: 'pay_1', amountMinor: 100, status: 'SUCCEEDED' }),
  refundOrder: async () => ({ id: 'rf_2', paymentId: 'pay_1', amountMinor: 100, status: 'SUCCEEDED' }),
  refundForBooking: async () => ({ id: 'rf_3', paymentId: 'pay_1', amountMinor: 100, status: 'SUCCEEDED' }),
  releaseForBooking: async () => 'COMPLETED', releaseOrder: async () => 'RELEASED',
  holdForReview: async () => rows.get('pay_1') ?? null, captureOnConfirmation: async () => 'QUEUED',
  runPayouts: async () => ({ payouts: [] }),
  createPayLink: async (i: any) => ({ token: i.token, clinicId: i.clinicId, amountMinor: i.amountMinor, currency: i.currency ?? 'EGP', status: 'OPEN', expiresAt: new Date(0) }),
};
const stub = (name: string, providers: any[]) => { @Global() @Module({ providers: providers.map((p) => ({ provide: p, useValue: p === PayService ? fakePay : {} })), exports: providers }) class S {} Object.defineProperty(S, 'name', { value: name }); return S; };

async function boot(env: Record<string, string | undefined>) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, { SEPARATION_PORT_SECRET: SECRET }, env);
  const mod = await Test.createTestingModule({ imports: [ServicePortsModule, PayOwnerPortModule.register({})] })
    .overrideModule(PayModule).useModule(stub('PayStub', [PayService]))
    .overrideModule(PatientModule).useModule(stub('PatientStub', [PatientService]))
    .overrideModule(EngagementModule).useModule(stub('EngagementStub', [EngagementService]))
    .overrideModule(OutboxModule).useModule(stub('OutboxStub', [FlagsService]))
    .overrideProvider(PortStateStore).useValue(new MemoryPortStateStore())
    .compile();
  await mod.init();
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  return { mod, restore };
}

const T = { product: 'marketplace', tenantRef: 'clinic_a' };
const COMMANDS: Record<string, object> = {
  createIntent: { ...T, idempotencyKey: 'deposit:bk_1:abcd', kind: 'DEPOSIT', reference: 'bk_1', sub: 'sub_1', amountMinor: 1000, currency: 'EGP' },
  refund: { ...T, idempotencyKey: 'refund:bk_1:CANCEL', bookingId: 'bk_1', reason: 'CANCEL' },
  release: { ...T, idempotencyKey: 'release:bk_1:COMPLETED', bookingId: 'bk_1', kind: 'COMPLETED' },
  capture: { ...T, idempotencyKey: 'capture:bk_1:abcd', bookingId: 'bk_1' },
  hold: { ...T, idempotencyKey: 'hold:bk_1:review', bookingId: 'bk_1', reason: 'review' },
  requestPayout: { ...T, idempotencyKey: 'payout-request:clinic_a:EGP:d1', currency: 'EGP' },
  createPayLink: { ...T, idempotencyKey: 'pay-link:tok_12345678', token: 'tok_12345678', amountMinor: 500, currency: 'EGP' },
  getIntent: { ...T, paymentId: 'pay_unknown' },
  getPaymentTenant: { product: 'marketplace', paymentId: 'pay_unknown' },
};

async function signedCall(ctl: PortServerController, op: string, input: object) {
  const body = JSON.stringify(input); const path = `${PORT_PATH_PREFIX}/${PAY_OWNER_PORT_NAME}/${op}`;
  const key = (input as { idempotencyKey?: string }).idempotencyKey;
  const s = signPortRequest({ caller: 'marketplace', secret: SECRET, method: 'POST', path, body, idempotencyKey: key });
  let status = 0; let out: any;
  const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
  await ctl.handle(PAY_OWNER_PORT_NAME, op, { rawBody: Buffer.from(body), headers: Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])), body: JSON.parse(body) }, res);
  return { status, out };
}

describe('pay-owner port on the real owner module graph (no hand-built registry)', () => {
  it('registers all 9 operations and every signed call is handled (never 501 PORT_OP_NOT_WIRED)', async () => {
    const { mod, restore } = await boot({ SEPARATION_PORT_PAY_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' });
    try {
      const registry = mod.get(PortRegistry, { strict: false });
      const ctl = mod.get(PortServerController, { strict: false });
      const ops = Object.keys(PAY_OWNER_OPS);
      expect(ops).toHaveLength(9);
      for (const op of ops) expect(() => registry.get(PAY_OWNER_PORT_NAME as never, op)).not.toThrow();
      const statuses: Record<string, string> = {};
      for (const op of ops) { const r = await signedCall(ctl, op, COMMANDS[op]); statuses[op] = `${r.status}${r.out?.code ? ' ' + r.out.code : ''}`; }
      for (const [op, s] of Object.entries(statuses)) { expect({ op, notWired: s.startsWith('501') }).toEqual({ op, notWired: false }); }
      expect(statuses).toEqual(Object.fromEntries(ops.map((op) => [op, '200'])));
    } finally { await mod.close(); restore(); }
  });

  it('refuses to start when the owner serve flag is on and no PortRegistry was injected (loud, not @Optional silence); flag off stays silent', () => {
    expect(() => new PayOwnerPortHandlers(undefined, undefined).onModuleInit()).not.toThrow();
    const saved = process.env.SEPARATION_PORT_PAY_OWNER_SERVE; process.env.SEPARATION_PORT_PAY_OWNER_SERVE = 'true';
    try { expect(() => new PayOwnerPortHandlers(undefined, undefined).onModuleInit()).toThrow(/PortRegistry/); }
    finally { if (saved === undefined) delete process.env.SEPARATION_PORT_PAY_OWNER_SERVE; else process.env.SEPARATION_PORT_PAY_OWNER_SERVE = saved; }
  });
  it('a service that does not serve the port (flag off) does not pull the port server into its graph', async () => {
    const m = PayOwnerPortModule.register({ env: {} });
    expect(m.imports ?? []).toEqual([]);
    expect((PayOwnerPortModule.register({ env: { SEPARATION_PORT_PAY_OWNER_SERVE: 'true' } }).imports ?? [])).toContain(ServicePortsModule);
  });
});
