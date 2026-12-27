import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { Controller, Get, Global, INestApplication, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { AUTH_READINESS, AuthKeyReadiness, AuthKeyWarmup } from '../auth/auth-readiness';
import { AuthSessionService } from '../auth/auth-session.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { JoseTokenVerifier, TOKEN_VERIFIER, tokenVerifierProvider } from '../auth/token-verifier';
import { PrismaService } from '../prisma/prisma.service';
import { HealthModule } from './health.module';
import { HealthController } from './health.controller';
import { READINESS_CHECKS, type ReadinessCheck } from './readiness-check';
import { ReadinessModule, AUTH_KEY_WARMUP } from './readiness.module';

/** E2-T2 (risk 4): matrix rows P23 (cold start, no deadlock), P24 (key outage and recovery without restart), P25 (distinct codes), over real HTTP, real guard, real signatures. */
const ISS = 'https://id.example.test';
const AUD = 'kiorly-api';
const saved = { ...process.env };
beforeAll(() => { process.env.OIDC_ISSUER = ISS; process.env.OIDC_PRIVILEGED_ISSUER = ''; process.env.OIDC_AUDIENCE = AUD; });
afterAll(() => { process.env = saved; });

@Controller('probe')
class ProbeController { @Get('protected') protected() { return { ok: true }; } }

async function build(opts: { withReadiness: boolean; extraChecks?: ReadinessCheck[]; dbUp?: () => boolean; gateProbe?: boolean }) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  void (await exportJWK(publicKey));
  let open: () => void = () => undefined;
  const world = { keysUp: true, now: 10_000_000, emptyKeys: false, gate: opts.gateProbe ? new Promise<void>((res) => { open = res; }) : (undefined as undefined | Promise<void>), open: () => open() };
  const outage = () => Object.assign(new Error('timeout'), { code: 'ERR_JWKS_TIMEOUT' });
  const resolver = Object.assign((async () => {
    if (!world.keysUp) throw outage();
    if (world.emptyKeys) throw Object.assign(new Error('no match'), { code: 'ERR_JWKS_NO_MATCHING_KEY' });
    return publicKey;
  }) as never, { jwks: () => ({ keys: world.emptyKeys ? [] : [{ kty: 'RSA' }] }) }) as never;
  const fetchFn = async () => {
    if (world.gate) await world.gate;
    if (!world.keysUp) throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => ({ keys: world.emptyKeys ? [] : [{ kty: 'RSA' }] }) };
  };
  const prismaStub = { $queryRaw: async () => { if (opts.dbUp && !opts.dbUp()) throw new Error('db down'); return [1]; } };
  @Global() @Module({ providers: [{ provide: PrismaService, useValue: prismaStub }], exports: [PrismaService] })
  class PrismaStubModule {}
  const imports: unknown[] = [PrismaStubModule, HealthModule];
  if (opts.withReadiness) imports.push(ReadinessModule.forRoot({ auth: { urls: { access: 'https://id.example.test/jwks' }, hardExpiryMs: 60_000, now: () => world.now, fetchFn: fetchFn as never, setIntervalFn: (() => 1) as never, clearIntervalFn: (() => undefined) as never, jitter: () => 0 }, checks: opts.extraChecks }));
  const mod = await Test.createTestingModule({
    imports: imports as never[],
    controllers: [ProbeController],
    providers: [
      { provide: PrismaService, useValue: prismaStub },
      { provide: AuthSessionService, useValue: { isRevoked: async () => false, touch: async () => undefined } },
      { provide: TOKEN_VERIFIER, useFactory: (r?: AuthKeyReadiness) => new JoseTokenVerifier(resolver, undefined, r ? { readiness: r } : undefined), inject: [{ token: AUTH_READINESS, optional: true }] },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
    ],
  }).compile();
  const app: INestApplication = mod.createNestApplication();
  await app.init();
  const sign = (extra: { exp?: string | number } = {}) => new SignJWT({ kx_roles: ['patient'] }).setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer(ISS).setAudience(AUD).setSubject('u1').setIssuedAt().setExpirationTime(extra.exp ?? '5m').sign(privateKey);
  return { app, world, sign, mod };
}

describe('baseline: no readiness module (every existing role)', () => {
  it('/health/ready is exactly {status:"ready"} for external callers and has no checks key for internal ones', async () => {
    const { app } = await build({ withReadiness: false });
    const ext = await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9');
    expect([ext.status, ext.body]).toEqual([200, { status: 'ready' }]);
    const inn = await request(app.getHttpServer()).get('/health/ready');
    expect(Object.keys(inn.body)).toEqual(['status', 'db', 'providers', 'leadSigning', 'flagDefinitions']);
    await app.close();
  });
  it('database down is still 503 NOT_READY with the same body', async () => {
    let up = true;
    const { app } = await build({ withReadiness: false, dbUp: () => up });
    up = false;
    const r = await request(app.getHttpServer()).get('/health/ready');
    expect([r.status, r.body]).toEqual([503, expect.objectContaining({ code: 'NOT_READY', message: 'database unavailable' })]);
    await app.close();
  });
  it('a key outage keeps the old 401 INVALID_TOKEN without the readiness provider (opt-in only)', async () => {
    const { app, world, sign } = await build({ withReadiness: false });
    world.keysUp = false;
    const r = await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign()}`);
    expect([r.status, r.body.code]).toEqual([401, 'INVALID_TOKEN']);
    await app.close();
  });
});

describe('with the readiness module (Admin runtime)', () => {
  it('P23 cold start: live is 200 at once, ready is 503 AUTH_UNAVAILABLE until the first probe lands, authenticated calls are not deadlocked, then ready turns 200', async () => {
    const { app, world, sign, mod } = await build({ withReadiness: true, gateProbe: true });
    const live = await request(app.getHttpServer()).get('/health/live');
    expect([live.status, live.body]).toEqual([200, { status: 'ok' }]);
    const cold = await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9');
    expect([cold.status, cold.body.code]).toEqual([503, 'AUTH_UNAVAILABLE']);
    const authed = await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign()}`);
    expect(authed.status).toBe(200);
    world.open();
    await mod.get<AuthKeyWarmup>(AUTH_KEY_WARMUP).warm();
    const ready = await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9');
    expect([ready.status, ready.body]).toEqual([200, { status: 'ready' }]);
    await app.close();
  });
  it('P24 key outage: ready 503 AUTH_UNAVAILABLE, authenticated 503 AUTH_UNAVAILABLE, live 200, bad tokens still 401, then recovery without a restart', async () => {
    const { app, world, sign, mod } = await build({ withReadiness: true });
    const warmup = mod.get<AuthKeyWarmup>(AUTH_KEY_WARMUP);
    await warmup.warm();
    expect((await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9')).status).toBe(200);

    world.keysUp = false; world.now += 5_000;
    await warmup.warm();
    const ready = await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9');
    expect([ready.status, ready.body.code]).toEqual([503, 'AUTH_UNAVAILABLE']);
    expect(JSON.stringify(ready.body)).not.toMatch(/jwks|id\.example|access/i);
    const authed = await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign()}`);
    expect([authed.status, authed.body.code]).toEqual([503, 'AUTH_UNAVAILABLE']);
    expect((await request(app.getHttpServer()).get('/health/live')).status).toBe(200);
    // P25 distinct codes: a malformed token and a missing token are still 401 with their own codes while keys are down
    const garbage = await request(app.getHttpServer()).get('/probe/protected').set('authorization', 'Bearer not.a.jwt');
    expect([garbage.status, garbage.body.code]).toEqual([401, 'INVALID_TOKEN']);
    const none = await request(app.getHttpServer()).get('/probe/protected');
    expect([none.status, none.body.code]).toEqual([401, 'UNAUTHENTICATED']);

    world.keysUp = true; world.now += 5_000;
    await warmup.warm();
    expect((await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9')).status).toBe(200);
    expect((await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign()}`)).status).toBe(200);
    await app.close();
  });
  it('hard expiry with a dead refresh loop: no probe for 60 s means ready 503 and authenticated 503 even though the keys came back; the next probe recovers', async () => {
    const { app, world, sign, mod } = await build({ withReadiness: true });
    const warmup = mod.get<AuthKeyWarmup>(AUTH_KEY_WARMUP);
    await warmup.warm();
    world.now += 60_000;
    expect((await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9')).body.code).toBe('AUTH_UNAVAILABLE');
    expect((await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign()}`)).body.code).toBe('AUTH_UNAVAILABLE');
    await warmup.warm();
    expect((await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign()}`)).status).toBe(200);
    await app.close();
  });
  it('blocker 2 over HTTP: an issuer that publishes an empty key set is 503 AUTH_UNAVAILABLE on requests AND on ready (one answer, not 401 on one and 503 on the other), and a good probe restores 200', async () => {
    const { app, world, sign, mod } = await build({ withReadiness: true });
    const warmup = mod.get<AuthKeyWarmup>(AUTH_KEY_WARMUP);
    await warmup.warm();
    world.emptyKeys = true; world.now += 5_000;
    await warmup.warm();
    const ready = await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9');
    expect([ready.status, ready.body.code]).toEqual([503, 'AUTH_UNAVAILABLE']);
    const authed = await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign()}`);
    expect([authed.status, authed.body.code]).toEqual([503, 'AUTH_UNAVAILABLE']);
    world.emptyKeys = false; world.now += 5_000;
    await warmup.warm();
    expect((await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign()}`)).status).toBe(200);
    expect((await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9')).status).toBe(200);
    await app.close();
  });
  it('blocker 1 over HTTP: probes that never succeed do not keep cached keys trusted past the hard expiry (24 h on the injected clock)', async () => {
    const { app, world, sign } = await build({ withReadiness: true, gateProbe: true });
    expect((await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign({ exp: '48h' })}`)).status).toBe(200);
    world.now += 24 * 3_600_000;
    const r = await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign({ exp: '48h' })}`);
    expect([r.status, r.body.code]).toEqual([503, 'AUTH_UNAVAILABLE']);
    await app.close();
  });
  it('forRoot refuses url names the verifier does not record under (hardening)', () => {
    expect(() => ReadinessModule.forRoot({ auth: { urls: { acces: 'https://x.test/jwks' } } })).toThrow();
    expect(() => ReadinessModule.forRoot({ auth: { urls: { access: 'https://x.test/jwks', privileged: 'https://y.test/jwks' } } })).not.toThrow();
  });
  it('an expired token with healthy keys is 401 INVALID_TOKEN, not 503', async () => {
    const { app, mod, sign } = await build({ withReadiness: true });
    await mod.get<AuthKeyWarmup>(AUTH_KEY_WARMUP).warm();
    const r = await request(app.getHttpServer()).get('/probe/protected').set('authorization', `Bearer ${await sign({ exp: Math.floor(Date.now() / 1000) - 3600 })}`);
    expect([r.status, r.body.code]).toEqual([401, 'INVALID_TOKEN']);
    await app.close();
  });
  it('database down wins over everything and stays NOT_READY (distinct from AUTH_UNAVAILABLE)', async () => {
    let up = true;
    const { app, mod } = await build({ withReadiness: true, dbUp: () => up });
    await mod.get<AuthKeyWarmup>(AUTH_KEY_WARMUP).warm();
    up = false;
    const r = await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9');
    expect([r.status, r.body.code]).toEqual([503, 'NOT_READY']);
    await app.close();
  });
  it('an extra check (schema gate) failing is 503 SCHEMA_BEHIND, distinct from the other codes; internal callers see check names, external callers do not', async () => {
    const schema: ReadinessCheck = { name: 'schema', check: () => ({ ok: false, code: 'SCHEMA_BEHIND' }) };
    const { app, mod } = await build({ withReadiness: true, extraChecks: [schema] });
    await mod.get<AuthKeyWarmup>(AUTH_KEY_WARMUP).warm();
    const ext = await request(app.getHttpServer()).get('/health/ready').set('x-forwarded-for', '203.0.113.9');
    expect([ext.status, ext.body.code]).toEqual([503, 'SCHEMA_BEHIND']);
    expect(ext.body.checks).toBeUndefined();
    const inn = await request(app.getHttpServer()).get('/health/ready');
    expect(inn.body.checks).toEqual([{ name: 'auth-keys', ok: true }, { name: 'schema', ok: false }]);
    await app.close();
  });
  it('the readiness checks provider is the only thing HealthController needs (empty array behaves as absent)', async () => {
    const mod = await Test.createTestingModule({ controllers: [HealthController], providers: [{ provide: PrismaService, useValue: { $queryRaw: async () => [1] } }, { provide: READINESS_CHECKS, useValue: [] }] }).compile();
    const body = await mod.get(HealthController).ready({ headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(body).toEqual({ status: 'ready' });
  });
  it('tokenVerifierProvider without AUTH_READINESS builds a plain verifier; with it, a hard-expired readiness refuses before any key work', async () => {
    const plain = await Test.createTestingModule({ providers: [tokenVerifierProvider] }).compile();
    expect(plain.get(TOKEN_VERIFIER)).toBeInstanceOf(JoseTokenVerifier);
    let t = 0;
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 10, now: () => t });
    r.recordSuccess('access'); t = 10;
    const wired = await Test.createTestingModule({ providers: [{ provide: AUTH_READINESS, useValue: r }, tokenVerifierProvider] }).compile();
    await expect(wired.get<JoseTokenVerifier>(TOKEN_VERIFIER).verifyAccess('x')).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE' });
    await expect(plain.get<JoseTokenVerifier>(TOKEN_VERIFIER).verifyAccess('x')).rejects.not.toMatchObject({ code: 'AUTH_UNAVAILABLE' });
  });
});
