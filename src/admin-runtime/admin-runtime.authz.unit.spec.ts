/**
 * Matrix row P19 (design 3.5): authorisation of admin/runtime/* through the REAL JwtAuthGuard, the real Reflector and the real route metadata.
 */
import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { TokenVerifier } from '../auth/token-verifier';
import type { AuthSessionService } from '../auth/auth-session.service';
import { routeKeyOf } from '../auth/kiorly-roles';
import { classifyAdminRoute } from '../auth/admin-route-classification';
import { PLATFORM_OWNER_ROLES, internalRole } from '../auth/internal-roles';
import { AdminRuntimeController } from './admin-runtime.controller';
import { RUNTIME_READ_PERMISSION, RUNTIME_READ_SEATS, hasRuntimeRead } from './runtime-permission';

type Handler = 'status' | 'dependencies';
const proto = AdminRuntimeController.prototype as unknown as Record<Handler, () => unknown>;

function run(opts: { handler?: Handler; payload?: Record<string, unknown> | 'invalid'; authorization?: string | null }) {
  const handler = proto[opts.handler ?? 'status'];
  const verifier = {
    verifyAccess: jest.fn<(t: string) => Promise<Record<string, unknown>>>().mockImplementation(async () => {
      if (opts.payload === 'invalid') throw new Error('bad signature');
      return { sub: 'u1', sid: 's1', ...(opts.payload ?? {}) };
    }),
  } as unknown as TokenVerifier;
  const sessions = { isRevoked: jest.fn(async () => false), touch: jest.fn(async () => undefined) } as unknown as AuthSessionService;
  const guard = new JwtAuthGuard(new Reflector(), verifier, sessions, undefined);
  const headers: Record<string, string> = {};
  if (opts.authorization !== null) headers.authorization = opts.authorization ?? 'Bearer t';
  const req = { headers, path: '/api/v1/admin/runtime/' + (opts.handler ?? 'status') };
  const ctx = { getHandler: () => handler, getClass: () => AdminRuntimeController, switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  return guard.canActivate(ctx);
}
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ALLOWED'; } catch (e) { return String((e as { code?: string; response?: { code?: string } }).code ?? (e as { response?: { code?: string } }).response?.code ?? e); }
};
const seat = (role: string) => ({ kx_roles: [role] });

describe('admin/runtime/*: route keys and classification (fail closed)', () => {
  it('the handlers carry the route keys the guard classifies', () => {
    expect(routeKeyOf(AdminRuntimeController, proto.status)).toBe('GET admin/runtime/status');
    expect(routeKeyOf(AdminRuntimeController, proto.dependencies)).toBe('GET admin/runtime/dependencies');
  });
  it('both routes are classified GLOBAL (never unclassified, never PUBLIC, never SHARED)', () => {
    for (const p of ['admin/runtime/status', 'admin/runtime/dependencies']) {
      const c = classifyAdminRoute(p);
      expect(c).not.toBeNull();
      expect(c?.class).toBe('GLOBAL');
      expect(c?.workspace).toBe('global');
    }
  });
  it('an unlisted admin path stays unclassified (the fail-closed default is untouched)', () => {
    expect(classifyAdminRoute('admin/not-a-real-surface/status')).toBeNull();
  });
});

describe('runtime.read permission and seat list', () => {
  it('names the permission and lists a minimal seat set: platform owner seats only', () => {
    expect(RUNTIME_READ_PERMISSION).toBe('runtime.read');
    expect([...RUNTIME_READ_SEATS].sort()).toEqual([...PLATFORM_OWNER_ROLES].sort());
    for (const s of RUNTIME_READ_SEATS) expect(hasRuntimeRead([s])).toBe(true);
  });
  it('no product, finance, support, growth, marketing or Business seat holds it', () => {
    for (const r of ['marketplace_super_admin', 'business_super_admin', 'ops_admin', 'finance', 'support', 'growth_admin', 'marketing', 'sales', 'legal', 'hr', 'kiorly_admin', 'kiorly_ops', 'kiorly_support', 'dpo', 'patient', 'anything']) {
      expect(hasRuntimeRead([r])).toBe(false);
    }
    expect(hasRuntimeRead([])).toBe(false);
  });
  it('every listed seat is an existing internal seat (no invented role)', () => {
    for (const s of RUNTIME_READ_SEATS) expect(internalRole(s)).toBeTruthy();
  });
});

describe('P19: authorisation through the real guard', () => {
  for (const h of ['status', 'dependencies'] as const) {
    describe(`GET admin/runtime/${h}`, () => {
      it('allows a seat with runtime.read', async () => {
        for (const s of RUNTIME_READ_SEATS) expect(await codeOf(run({ handler: h, payload: seat(s) }))).toBe('ALLOWED');
      });
      it('denies an admin seat without runtime.read: 403 FORBIDDEN_ROLE', async () => {
        for (const r of ['ops_admin', 'marketplace_super_admin', 'business_super_admin', 'finance', 'support', 'growth_admin', 'passport_ops_identity']) {
          expect(await codeOf(run({ handler: h, payload: seat(r) }))).toBe('FORBIDDEN_ROLE');
        }
      });
      it('denies scoped department and Business seats (deny by default)', async () => {
        for (const r of ['marketing', 'sales', 'legal', 'hr', 'kiorly_admin', 'kiorly_ops', 'kiorly_support']) {
          expect(await codeOf(run({ handler: h, payload: seat(r) }))).toMatch(/^FORBIDDEN_/);
        }
      });
      it('denies a patient or product token (no internal role) with 403', async () => {
        expect(await codeOf(run({ handler: h, payload: { kx_roles: ['patient'] } }))).toMatch(/^FORBIDDEN_/);
        expect(await codeOf(run({ handler: h, payload: {} }))).toMatch(/^FORBIDDEN_/);
        expect(await codeOf(run({ handler: h, payload: { kx_roles: [] } }))).toMatch(/^FORBIDDEN_/);
      });
      it('denies a mixed token that holds a runtime seat and a Business seat', async () => {
        expect(await codeOf(run({ handler: h, payload: { kx_roles: ['platform_owner', 'kiorly_ops'] } }))).toMatch(/^FORBIDDEN_/);
      });
      it('refuses a missing bearer token with 401 UNAUTHENTICATED and a bad token with 401 INVALID_TOKEN', async () => {
        expect(await codeOf(run({ handler: h, authorization: null }))).toBe('UNAUTHENTICATED');
        expect(await codeOf(run({ handler: h, authorization: 'Basic abc' }))).toBe('UNAUTHENTICATED');
        expect(await codeOf(run({ handler: h, payload: 'invalid' }))).toBe('INVALID_TOKEN');
      });
    });
  }
});
