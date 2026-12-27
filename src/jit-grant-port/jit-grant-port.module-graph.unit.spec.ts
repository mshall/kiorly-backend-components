import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuthModule } from '../auth/auth-public';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { TOKEN_VERIFIER } from '../auth/token-verifier';
import { AuthSessionService } from '../auth/auth-session.service';
import { OutboxModule, OutboxService } from '../outbox/outbox-public';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { EngagementModule, EngagementService } from '../engagement/engagement-public';
import { FlagsService } from '../control-plane/control-plane-public';
import { PatientModule, PatientService } from '../patient/patient-public';
import { PayModule, PayService } from '../pay/pay-public';
import { HttpPortTransport, MemoryPortStateStore, PortRegistry, PortServerController, PortStateStore, ServicePortsModule } from '../service-ports/service-ports-public';
import { signPortRequest } from '../service-ports/port-signing';
import { JIT_GRANT_OP, JIT_GRANT_PORT_NAME, JIT_GRANT_READER, type JitGrantReader } from '../common/ports/jit-grant-port';
import { JitGrantPortModule, assertJitGrantPortConfig } from './jit-grant-port.module';
import { RemoteJitGrantReader } from './remote-jit-grant-reader';
import { LocalJitGrantReader } from './local-jit-grant-reader';
import { JitGrantPortHandlers } from './jit-grant-port-handlers';
import { verifyJitGrantsResult, signJitGrantsResult } from './jit-grant-envelope';

const SECRET = randomBytes(24).toString('hex');
const ENV_KEYS = ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_SECRET_PREVIOUS', 'SEPARATION_PORT_JIT_GRANT_OWNER_SERVE', 'SEPARATION_PORT_ALLOWED_CALLERS', 'SEPARATION_PORT_CALLER', 'KIORLY_SERVICE_ROLE', 'KIORLY_PORT_TRANSPORT'];
const saveEnv = () => Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const restoreEnv = (saved: Record<string, string | undefined>) => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };

const future = (ms = 3_600_000) => new Date(Date.now() + ms);
const jitRow = (over: Record<string, unknown> = {}) => ({
  id: 'g1', granteeSub: 'admin-jit', grantedBy: 'approver_1', grantedRoles: ['marketplace_super_admin'], reason: 'unit cover', status: 'ACTIVE', expiresAt: future(), revokedAt: null as Date | null,
  scopeProduct: null as string | null, scopeMarket: null as string | null, scopeVertical: null as string | null, scopeOrgId: null as string | null, ...over,
});
const fakeJitPrisma = (rows: any[]) => ({
  controlCenterJitGrant: {
    findMany: async (args: any) => rows.filter((g) => g.granteeSub === args.where.granteeSub && g.status === args.where.status && g.revokedAt === args.where.revokedAt && g.expiresAt.getTime() > args.where.expiresAt.gt.getTime()),
  },
  auditLog: { create: async () => ({}) },
});

/** A tiny probe module: makes JwtAuthGuard resolvable from the testing module so its injected reader can be observed. */
@Module({ providers: [JwtAuthGuard], exports: [JwtAuthGuard] })
class GuardProbeModule {}

@Module({})
class InfraProbeModule {}

const remoteEnv = (extra: Record<string, string | undefined> = {}) => ({
  SEPARATION_PORT_JIT_GRANT_OWNER_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace', KIORLY_SERVICE_ROLE: 'marketplace', ...extra,
});

function ctxFor(payload: Record<string, unknown>, headers: Record<string, string> = {}) {
  const req: Record<string, unknown> = { headers: { authorization: 'Bearer t', ...headers } };
  const ctx = {
    getHandler: () => function handler() { /* no route metadata */ },
    getClass: () => class Ctl {},
    switchToHttp: () => ({ getRequest: () => req }),
  };
  return { req, ctx: ctx as never };
}

describe('JitGrantPortModule DI and config', () => {
  it('remote withReader:true is a @Global module exporting the SAME JIT_GRANT_READER token, imports nothing heavy, and creates a zero-retry/500ms/op-class transport', async () => {
    const env = remoteEnv();
    const m = JitGrantPortModule.register({ env, withReader: true });
    expect((m.imports ?? [])).toEqual([]);
    expect((m.providers ?? []).some((p: any) => p.provide === JIT_GRANT_READER)).toBe(true);
    expect(m.exports).toEqual([JIT_GRANT_READER]);
    const mod = await Test.createTestingModule({ imports: [JitGrantPortModule.register({ env, withReader: true })] }).compile();
    const reader = mod.get<JitGrantReader>(JIT_GRANT_READER);
    expect(reader).toBeInstanceOf(RemoteJitGrantReader);
    const transport = (reader as unknown as { transport: HttpPortTransport; env: unknown }).transport;
    expect(transport).toBeInstanceOf(HttpPortTransport);
    const o = (transport as unknown as { o: Record<string, unknown> }).o;
    expect(o).toMatchObject({ retries: 0, retryBudget: false, deadlineMs: 500, breakerScope: 'op-class', breakerThreshold: 5, breakerResetMs: 15_000 });
    expect(o.env).toBe(env);
    await mod.close();
  });

  it('withReader:false (default) neither provides nor exports JIT_GRANT_READER', async () => {
    for (const m of [JitGrantPortModule.register({ env: {} }), JitGrantPortModule.register({ env: remoteEnv() })]) {
      expect((m.providers ?? []).some((p: any) => p.provide === JIT_GRANT_READER)).toBe(false);
      expect(m.exports ?? []).toEqual([]);
      const mod = await Test.createTestingModule({ imports: [m] }).compile();
      expect(() => mod.get(JIT_GRANT_READER)).toThrow();
      await mod.close();
    }
  });

  it('remote mode with missing URL or missing/too-short secret refuses at register() naming variables only (never values)', () => {
    expect(() => JitGrantPortModule.register({ env: { SEPARATION_PORT_JIT_GRANT_OWNER_REMOTE: 'true' }, withReader: true })).toThrow(/SEPARATION_PEER_SHARED_URL/);
    expect(() => JitGrantPortModule.register({ env: { SEPARATION_PORT_JIT_GRANT_OWNER_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: 'too-short' }, withReader: true })).toThrow(/SEPARATION_PORT_SECRET/);
    try { JitGrantPortModule.register({ env: { SEPARATION_PORT_JIT_GRANT_OWNER_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: 'too-short' }, withReader: true }); } catch (e) { expect(String((e as Error).message)).not.toContain('too-short'); }
    expect(assertJitGrantPortConfig({} as never)).toBe(false);
    expect(assertJitGrantPortConfig(remoteEnv() as never)).toBe(true);
  });

  it('a remote caller with withReader:true never instantiates Prisma or imports PrismaModule/ServicePortsModule', async () => {
    const m = JitGrantPortModule.register({ env: remoteEnv(), withReader: true });
    expect((m.imports ?? []).length).toBe(0);
    expect((m.providers ?? []).some((p: any) => p.provide === PrismaService)).toBe(false);
    // even with a Prisma provider whose factory would throw if constructed, compiling and reading the remote reader succeeds
    const mod = await Test.createTestingModule({
      imports: [m],
      providers: [{ provide: PrismaService, useFactory: () => { throw new Error('Prisma must not be constructed for a remote reader'); } }],
    }).compile();
    expect(mod.get(JIT_GRANT_READER)).toBeInstanceOf(RemoteJitGrantReader);
    await mod.close();
  });
});

describe('JitGrantPortModule DI visibility into AuthModule and the guard port branch through real Nest wiring', () => {
  it('JwtAuthGuard inside an AuthModule graph receives the remote JIT_GRANT_READER from the @Global JitGrantPortModule and uses it end-to-end', async () => {
    const saved = saveEnv(); for (const k of ENV_KEYS) delete process.env[k];
    try {
      const payload = { sub: 'admin-merge', kx_roles: ['ops_admin'] };
      const envelope = signJitGrantsResult({
        sub: 'admin-merge', scope: { workspace: null, market: null },
        grants: [{ id: 'g1', roles: ['marketplace_super_admin'], grantedBy: 'approver_1', expiresAt: future().toISOString(), scopeProduct: null, scopeMarket: null, scopeVertical: null, scopeOrgId: null }],
        secret: SECRET, nowMs: Date.now(),
      });
      const transport = { call: async () => envelope };
      const fakePrisma = { get controlCenterJitGrant(): never { throw new Error('controlCenterJitGrant table access forbidden in port mode'); }, auditLog: { create: async () => ({}) } };
      const verifier = { verifyAccess: async () => payload };
      const sessions = { isRevoked: async () => false, touch: async () => undefined };

      @Global()
      @Module({ providers: [{ provide: OutboxService, useValue: {} }, { provide: PrismaService, useValue: fakePrisma }], exports: [OutboxService, PrismaService] })
      class AuthDepsProbeModule {}

      const mod = await Test.createTestingModule({
        imports: [AuthModule, AuthDepsProbeModule, GuardProbeModule, JitGrantPortModule.register({ env: remoteEnv(), transport: transport as never, withReader: true })],
      })
        .overrideProvider(TOKEN_VERIFIER).useValue(verifier)
        .overrideProvider(AuthSessionService).useValue(sessions)
        .compile();

      const guard = mod.get(JwtAuthGuard);
      expect((guard as unknown as { jitReader?: unknown }).jitReader).toBeInstanceOf(RemoteJitGrantReader);
      const { req, ctx } = ctxFor(payload);
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
      expect((req.user as { roles: string[] }).roles).toEqual(['ops_admin', 'marketplace_super_admin']);
      expect(req.controlCenterElevation).toEqual({ tokenRoles: ['ops_admin'], jitGrantIds: ['g1'] });
      expect(transport.call).toHaveBeenCalledTimes(1);
      await mod.close();
    } finally { restoreEnv(saved); }
  });

  it('AuthModule alone boots with jitReader undefined and runs the unchanged legacy Prisma path', async () => {
    const saved = saveEnv(); for (const k of ENV_KEYS) delete process.env[k];
    try {
      const payload = { sub: 'admin-merge', kx_roles: ['ops_admin'] };
      const rows = [jitRow({ granteeSub: 'admin-merge' })];
      const findMany = jest.fn(async () => rows);
      const legacyPrisma = { controlCenterJitGrant: { findMany }, auditLog: { create: async () => ({}) } };
      @Global()
      @Module({ providers: [{ provide: OutboxService, useValue: {} }, { provide: PrismaService, useValue: legacyPrisma }], exports: [OutboxService, PrismaService] })
      class AuthDepsProbeModule {}

      const mod = await Test.createTestingModule({ imports: [AuthModule, AuthDepsProbeModule, GuardProbeModule] })
        .overrideProvider(TOKEN_VERIFIER).useValue({ verifyAccess: async () => payload })
        .overrideProvider(AuthSessionService).useValue({ isRevoked: async () => false, touch: async () => undefined })
        .compile();
      const guard = mod.get(JwtAuthGuard);
      expect((guard as unknown as { jitReader?: unknown }).jitReader).toBeUndefined();
      const { req, ctx } = ctxFor(payload);
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
      expect((req.user as { roles: string[] }).roles).toEqual(['ops_admin', 'marketplace_super_admin']);
      expect(findMany).toHaveBeenCalled();
      await mod.close();
    } finally { restoreEnv(saved); }
  });
});

describe('jit-grant-owner served on the real owner module graph (no hand-built registry)', () => {
  const stub = (name: string, providers: any[]) => { @Global() @Module({ providers: providers.map((p) => ({ provide: p, useValue: {} })), exports: providers }) class S {} Object.defineProperty(S, 'name', { value: name }); return S; };

  async function boot(env: Record<string, string | undefined>, rows: any[]) {
    const saved = saveEnv(); for (const k of ENV_KEYS) delete process.env[k];
    process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_JIT_GRANT_OWNER_SERVE = 'true';
    process.env.SEPARATION_PORT_CALLER = 'marketplace';
    const mod = await Test.createTestingModule({ imports: [ServicePortsModule, JitGrantPortModule.register({ env: { SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_JIT_GRANT_OWNER_SERVE: 'true', ...env } })] })
      .overrideModule(PayModule).useModule(stub('PayStub', [PayService]))
      .overrideModule(PatientModule).useModule(stub('PatientStub', [PatientService]))
      .overrideModule(EngagementModule).useModule(stub('EngagementStub', [EngagementService]))
      .overrideModule(OutboxModule).useModule(stub('OutboxStub', [FlagsService]))
      .overrideProvider(PrismaService).useValue(fakeJitPrisma(rows))
      .overrideProvider(PortStateStore).useValue(new MemoryPortStateStore())
      .compile();
    await mod.init();
    return { mod, restore: () => restoreEnv(saved) };
  }

  async function signedCall(ctl: PortServerController, input: object) {
    const body = JSON.stringify(input); const path = `/api/v1/internal/ports/${JIT_GRANT_PORT_NAME}/${JIT_GRANT_OP}`;
    const s = signPortRequest({ caller: 'marketplace', secret: SECRET, method: 'POST', path, body });
    let status = 0; let out: any;
    const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; return res; }, setHeader() {} };
    await ctl.handle(JIT_GRANT_PORT_NAME, JIT_GRANT_OP, { rawBody: Buffer.from(body), headers: Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])), body: JSON.parse(body) }, res);
    return { status, out };
  }

  it('registers activeGrantsFor on the owner graph and answers a signed call with a verifiable signed envelope (never 501/404)', async () => {
    const rows = [jitRow({ id: 'g-served' })];
    const { mod, restore } = await boot({}, rows);
    try {
      const registry = mod.get(PortRegistry, { strict: false });
      const ctl = mod.get(PortServerController, { strict: false });
      expect(() => registry.get(JIT_GRANT_PORT_NAME as never, JIT_GRANT_OP)).not.toThrow();
      const r = await signedCall(ctl, { sub: 'admin-jit', scope: {} });
      expect(r.status).toBe(200);
      expect(r.out.result.meta).toMatchObject({ v: 1, port: 'jit-grant-owner', op: 'activeGrantsFor' });
      const grants = verifyJitGrantsResult({ raw: r.out.result, sub: 'admin-jit', scope: {}, secrets: [SECRET], nowMs: Date.now() });
      expect(grants.map((g: { id: string }) => g.id)).toEqual(['g-served']);
      expect(JSON.stringify(r.out)).not.toContain('unit cover');
      // replaying the identical raw signed request is refused once by the nonce store
      const body = JSON.stringify({ sub: 'admin-jit', scope: {} }); const path = `/api/v1/internal/ports/${JIT_GRANT_PORT_NAME}/${JIT_GRANT_OP}`;
      const s = signPortRequest({ caller: 'marketplace', secret: SECRET, method: 'POST', path, body });
      // (a second fresh signed call still succeeds; the captured one is replayed via its own headers below)
      const r2 = await signedCall(ctl, { sub: 'admin-jit', scope: {} });
      expect(r2.status).toBe(200);
      let replayStatus = 0; let replayOut: any;
      const res: any = { status(n: number) { replayStatus = n; return res; }, json(b: unknown) { replayOut = b; return res; }, setHeader() {} };
      const hdr = Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v]));
      await ctl.handle(JIT_GRANT_PORT_NAME, JIT_GRANT_OP, { rawBody: Buffer.from(body), headers: hdr, body: JSON.parse(body) }, res);
      await ctl.handle(JIT_GRANT_PORT_NAME, JIT_GRANT_OP, { rawBody: Buffer.from(body), headers: hdr, body: JSON.parse(body) }, res);
      expect(replayStatus).toBe(409); expect(replayOut.code).toBe('REPLAYED');
    } finally { await mod.close(); restore(); }
  });

  it('a bad signed input is refused by the handler with 400 JIT_GRANT_BAD_INPUT (contract validated owner-side)', async () => {
    const { mod, restore } = await boot({}, [jitRow()]);
    try {
      const ctl = mod.get(PortServerController, { strict: false });
      const r = await signedCall(ctl, { sub: '', scope: {} });
      expect(r.status).toBe(400); expect(r.out.code).toBe('JIT_GRANT_BAD_INPUT');
    } finally { await mod.close(); restore(); }
  });

  it('SERVE=true without a PortRegistry fails loudly at onModuleInit; flag off stays silent; non-local handler refuses with 503 JIT_GRANT_OWNER_NOT_LOCAL', async () => {
    expect(() => new JitGrantPortHandlers(undefined, undefined, {}).onModuleInit()).not.toThrow();
    expect(() => new JitGrantPortHandlers(undefined, new LocalJitGrantReader({} as never), { SEPARATION_PORT_JIT_GRANT_OWNER_SERVE: 'true' }).onModuleInit()).toThrow(/PortRegistry/);
    const h = new JitGrantPortHandlers(undefined, undefined, {});
    await expect(h.handler()({ sub: 's1' })).rejects.toMatchObject({ status: 503, code: 'JIT_GRANT_OWNER_NOT_LOCAL' });
  });

  it('serves the port only when the serve flag is true (module imports/dynamic providers appear then)', () => {
    const off = JitGrantPortModule.register({ env: {} });
    expect((off.imports ?? [])).toEqual([]);
    expect((off.providers ?? []).length).toBe(0);
    const on = JitGrantPortModule.register({ env: { SEPARATION_PORT_JIT_GRANT_OWNER_SERVE: 'true', SEPARATION_PORT_SECRET: SECRET } });
    expect((on.imports ?? [])).toContain(ServicePortsModule);
    expect((on.providers ?? []).some((p: any) => p.provide === JitGrantPortHandlers)).toBe(true);
    expect((on.exports ?? [])).toEqual([]);
  });
});

// PrismaModule must be importable and @Global (documented owner-DI assumption); its token stays optional for remote callers.
import { PrismaModule as _PrismaModule } from '../prisma/prisma.module';
expect(_PrismaModule).toBeDefined();
