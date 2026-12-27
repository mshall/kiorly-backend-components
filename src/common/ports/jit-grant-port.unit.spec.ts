/** A0G-06 P1a: leaf contract of the `jit-grant-owner` read port. INTERNAL, nothing imports it: these tests pin the contract, the PORT_DEFS entry and that the new PortName cannot break existing sites. */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  JIT_GRANT_OP, JIT_GRANT_PORT_NAME, JIT_GRANT_READER, JitGrantContractError, MAX_JIT_READER_GRANTS, JIT_GRANT_ENVELOPE_MAX_TTL_MS,
  assertActiveJitGrantsQuery, canonicalJitScope, type JitGrantScope, type JitGrantReader,
} from './jit-grant-port';
import { PORT_DEFS } from './port-definitions';
import type { PortDef, PortName } from '../../service-ports/port-contract';
import type { JitRequestContext } from '../../auth/control-center-jit';
import { PortServerController } from '../../service-ports/port-server';
import { PortRegistry } from '../../service-ports/port-registry';
import { MemoryPortStateStore } from '../../service-ports/port-state-store';
import { signPortRequest } from '../../service-ports/port-signing';
import { PORT_PATH_PREFIX } from '../../service-ports/service-ports-public';
import { isPortServed } from './port-config';

// compile-time pin: JitGrantScope and JitRequestContext are mutually assignable, so the leaf can never drift from the guard's context
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const scopeIsRequestContext: Mutual<JitGrantScope, JitRequestContext> = true;
// compile-time pin: the new name is a PortName and a Record<PortName, ...> built the way the existing site does it still has the new key
const asRecord: Record<PortName, PortDef> = PORT_DEFS;
const reader: JitGrantReader = { activeGrantsFor: async () => [] };

const code = (f: () => unknown) => { try { f(); return 'OK'; } catch (e) { return e instanceof JitGrantContractError ? `${e.status} ${e.code}` : `?${(e as Error).message}`; } };

describe('jit-grant-port leaf contract', () => {
  it('constants and compile-time pins', () => {
    expect(scopeIsRequestContext).toBe(true);
    expect(JIT_GRANT_PORT_NAME).toBe('jit-grant-owner'); expect(JIT_GRANT_OP).toBe('activeGrantsFor');
    expect(MAX_JIT_READER_GRANTS).toBe(20); expect(JIT_GRANT_ENVELOPE_MAX_TTL_MS).toBe(30_000);
    expect(typeof JIT_GRANT_READER).toBe('symbol'); expect(reader.activeGrantsFor).toBeDefined();
    expect(asRecord['jit-grant-owner'].name).toBe('jit-grant-owner');
  });

  describe('query validation (fail closed, 400 JIT_GRANT_BAD_INPUT)', () => {
    it.each([
      ['not an object', null], ['array', []], ['string', 'x'], ['no sub', {}], ['empty sub', { sub: '' }], ['sub too long', { sub: 'a'.repeat(129) }], ['sub bad char', { sub: 'a b' }], ['sub slash', { sub: 'a/b' }], ['numeric sub', { sub: 5 }],
      ['scope array', { sub: 's1', scope: [] }], ['scope string', { sub: 's1', scope: 'x' }], ['bad workspace', { sub: 's1', scope: { workspace: 'admin' } }], ['market too long', { sub: 's1', scope: { market: 'x'.repeat(17) } }],
      ['empty market', { sub: 's1', scope: { market: '' } }], ['vertical number', { sub: 's1', scope: { vertical: 3 } }], ['orgId too long', { sub: 's1', scope: { orgId: 'o'.repeat(129) } }],
    ])('%s is refused', (_n, input) => { expect(code(() => assertActiveJitGrantsQuery(input))).toBe('400 JIT_GRANT_BAD_INPUT'); });

    it('canonical scope: all four keys, null when unset, unknown keys dropped, absent scope = {}', () => {
      const empty = { market: null, workspace: null, vertical: null, orgId: null };
      expect(canonicalJitScope(undefined)).toEqual(empty); expect(canonicalJitScope(null)).toEqual(empty); expect(canonicalJitScope({})).toEqual(empty);
      expect(canonicalJitScope({ market: 'EG', admin: true, isAdmin: 1 })).toEqual({ ...empty, market: 'EG' });
      expect(Object.keys(canonicalJitScope({ orgId: 'o1' })).sort()).toEqual(['market', 'orgId', 'vertical', 'workspace']);
      expect(assertActiveJitGrantsQuery({ sub: 'user:1', scope: { workspace: 'business', extra: 'x' } })).toEqual({ sub: 'user:1', scope: { ...empty, workspace: 'business' } });
      expect(assertActiveJitGrantsQuery({ sub: 'user:1' }).scope).toEqual(empty);
    });
  });

  describe('PORT_DEFS entry', () => {
    const def = PORT_DEFS['jit-grant-owner'];
    it('is the single read-only op on the SHARED zone, 500 ms, not durable, no write op', () => {
      expect(def.callee).toBe('SHARED');
      expect(Object.keys(def.ops)).toEqual(['activeGrantsFor']);
      expect(def.ops.activeGrantsFor).toEqual({ mutating: false, timeoutMs: 500 });
      expect(Object.values(def.ops).every((o) => o.mutating === false && !o.durable)).toBe(true);
    });
    it('is not served unless the serve flag is set (default OFF)', () => {
      const prev = process.env.SEPARATION_PORT_JIT_GRANT_OWNER_SERVE; delete process.env.SEPARATION_PORT_JIT_GRANT_OWNER_SERVE;
      try { expect(isPortServed('jit-grant-owner')).toBe(false); } finally { if (prev !== undefined) process.env.SEPARATION_PORT_JIT_GRANT_OWNER_SERVE = prev; }
    });
    it('the port server answers 404 PORT_NOT_SERVED (even with a valid signature) while the serve flag is unset', async () => {
      const SECRET = randomBytes(24).toString('hex');
      const saved = { s: process.env.SEPARATION_PORT_SECRET, f: process.env.SEPARATION_PORT_JIT_GRANT_OWNER_SERVE };
      process.env.SEPARATION_PORT_SECRET = SECRET; delete process.env.SEPARATION_PORT_JIT_GRANT_OWNER_SERVE;
      try {
        const registry = new PortRegistry(); const ctl = new PortServerController(registry, new MemoryPortStateStore());
        const body = JSON.stringify({ sub: 'user:1', scope: {} }); const path = `${PORT_PATH_PREFIX}/jit-grant-owner/activeGrantsFor`;
        const s = signPortRequest({ caller: 'marketplace', secret: SECRET, method: 'POST', path, body });
        let status = 0; let out: any; const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
        await ctl.handle('jit-grant-owner', 'activeGrantsFor', { rawBody: Buffer.from(body), headers: Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])), body: JSON.parse(body) }, res);
        expect(status).toBe(404); expect(out).toMatchObject({ code: 'PORT_NOT_SERVED' });
      } finally { for (const [k, v] of [['SEPARATION_PORT_SECRET', saved.s], ['SEPARATION_PORT_JIT_GRANT_OWNER_SERVE', saved.f]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    });
  });

  describe('the new PortName cannot break existing sites', () => {
    const walk = (d: string, out: string[] = []): string[] => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p, out); else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p); } return out; };
    it('the only `Record<PortName, ...>` site in src is the PORT_DEFS cast (no exhaustive literal that a new member could break)', () => {
      const sites = walk(join(__dirname, '..', '..')).filter((f) => /Record<PortName\b/.test(readFileSync(f, 'utf8'))).map((f) => f.slice(f.indexOf('src/')));
      expect(sites).toEqual(['src/common/ports/port-definitions.ts']);
    });
    it('the leaf imports nothing (no Nest, no Prisma, no src/auth); P1b wires only the intended consumers to it', () => {
      const leaf = readFileSync(join(__dirname, 'jit-grant-port.ts'), 'utf8');
      expect(/^\s*(import|export .* from)\b/m.test(leaf)).toBe(false);
      const users = walk(join(__dirname, '..', '..')).filter((f) => !/jit-grant-port\.ts$|jit-grant-envelope\.ts$|jit-grant-port-public\.ts$/.test(f) && /jit-grant-port(-public)?['"]|jit-grant-envelope['"]/.test(readFileSync(f, 'utf8'))).map((f) => f.slice(f.indexOf('src/')));
      expect(users.sort()).toEqual([
        'src/auth/auth-public.ts',
        'src/auth/jwt-auth.guard.ts',
        'src/jit-grant-port/jit-grant-port-handlers.ts',
        'src/jit-grant-port/jit-grant-port.module.ts',
        'src/jit-grant-port/local-jit-grant-reader.ts',
        'src/jit-grant-port/remote-jit-grant-reader.ts',
      ].sort());
    });
  });
});
