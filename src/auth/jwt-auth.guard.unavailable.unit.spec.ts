import { describe, expect, it, jest } from '@jest/globals';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { IS_PUBLIC, ROLES_KEY } from '../common/auth';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AuthUnavailableError } from './auth-readiness';
import type { AuthSessionService } from './auth-session.service';
import type { TokenVerifier } from './token-verifier';

/** E2-T2 (risk 4): the guard separates "keys unavailable" (503) from "bad token" (401) and from "no token" (401); distinct stable codes (matrix row P25). */
function harness(opts: { verify: () => Promise<Record<string, unknown>>; meta?: Record<string, unknown>; authorization?: string }) {
  const reflector = { getAllAndOverride: (k: string) => opts.meta?.[k] } as unknown as Reflector;
  const verifier = { verifyAccess: jest.fn(opts.verify) } as unknown as TokenVerifier;
  const sessions = { isRevoked: jest.fn(async () => false), touch: jest.fn() } as unknown as AuthSessionService;
  const guard = new JwtAuthGuard(reflector, verifier, sessions, { auditLog: { create: jest.fn() } } as never);
  const req = { headers: opts.authorization === undefined ? {} : { authorization: opts.authorization }, path: '/api/v1/admin/runtime/status', url: '/api/v1/admin/runtime/status' };
  const ctx = { getHandler: () => function h() { /* */ }, getClass: () => class C {}, switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  return { run: () => guard.canActivate(ctx), verifier };
}
const rejection = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a rejection'); }, (e: { getStatus?: () => number; code?: string; getResponse?: () => unknown }) => ({ status: e.getStatus?.(), code: e.code, body: e.getResponse?.() as Record<string, unknown> }));

describe('JwtAuthGuard: AUTH_UNAVAILABLE is mapped before the 401 catch', () => {
  it('AuthUnavailableError from the verifier is 503 AUTH_UNAVAILABLE with a generic message', async () => {
    const h = harness({ authorization: 'Bearer t', verify: async () => { throw new AuthUnavailableError(); } });
    const r = await rejection(h.run());
    expect(r.status).toBe(503);
    expect(r.code).toBe('AUTH_UNAVAILABLE');
    expect(JSON.stringify(r.body)).not.toMatch(/jwks|http|issuer|kid/i);
  });
  it('recognised by code too (a second copy of the package in the process)', async () => {
    const h = harness({ authorization: 'Bearer t', verify: async () => { throw Object.assign(new Error('x'), { code: 'AUTH_UNAVAILABLE' }); } });
    expect((await rejection(h.run())).status).toBe(503);
  });
  it('a generic verifier error stays 401 INVALID_TOKEN (existing behaviour, unchanged)', async () => {
    const h = harness({ authorization: 'Bearer t', verify: async () => { throw new Error('anything else'); } });
    const r = await rejection(h.run());
    expect([r.status, r.code]).toEqual([401, 'INVALID_TOKEN']);
  });
  it('no token is 401 UNAUTHENTICATED and the verifier is never asked, so a key outage cannot turn it into 503', async () => {
    const h = harness({ verify: async () => { throw new AuthUnavailableError(); } });
    const r = await rejection(h.run());
    expect([r.status, r.code]).toEqual([401, 'UNAUTHENTICATED']);
    expect(h.verifier.verifyAccess).not.toHaveBeenCalled();
  });
  it('a non-bearer scheme is 401 UNAUTHENTICATED', async () => {
    const h = harness({ authorization: 'Basic abc', verify: async () => ({}) });
    expect((await rejection(h.run())).code).toBe('UNAUTHENTICATED');
  });
  it('a public route (health) is served during a key outage: liveness never depends on keys', async () => {
    const h = harness({ meta: { [IS_PUBLIC]: true }, verify: async () => { throw new AuthUnavailableError(); } });
    await expect(h.run()).resolves.toBe(true);
    expect(h.verifier.verifyAccess).not.toHaveBeenCalled();
  });
  it('wrong role is 403 FORBIDDEN_ROLE, not 401 or 503, when the keys are fine', async () => {
    const h = harness({ authorization: 'Bearer t', meta: { [ROLES_KEY]: ['platform_owner'] }, verify: async () => ({ sub: 'u1', kx_roles: ['patient'] }) });
    const r = await rejection(h.run());
    expect([r.status, r.code]).toEqual([403, 'FORBIDDEN_ROLE']);
  });
  it('the three distinct codes are distinct', () => {
    expect(new Set(['AUTH_UNAVAILABLE', 'INVALID_TOKEN', 'UNAUTHENTICATED']).size).toBe(3);
  });
});
