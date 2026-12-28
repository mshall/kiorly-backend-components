import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { PORT_DEFS, PORT_NAMES } from '../../common/ports/port-definitions';
import { isPortRemote, isPortServed } from '../../common/ports/port-config';
import { PortRegistry } from '../../service-ports/port-registry';
import { PortError, portPath, type PortCallContext } from '../../service-ports/port-contract';
import { ServicePortsModule } from '../../service-ports/service-ports.module';
import { AUDIT_CHAIN_READER, AuditOwnerUnavailableError, type AuditChainLatest, type AuditChainReader } from '../../outbox/audit-chain/audit-chain-public';
import * as adminPublic from './audit-chain-admin-public';
import * as auditOutboxPublic from '../audit-outbox-public';
import { auditOutbox as entryAuditOutbox } from '../../entry/audit-outbox';
import {
  AUDIT_CHAIN_READ_ERROR, AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP, AuditChainReadPortHandlers, AuditChainReadPortModule,
  RemoteAuditChainReader, assertAuditChainReadPortInput, assertAuditChainReaderPortConfig, auditChainReaderPortMode,
  normalizeAuditChainLatestAnswer, toAuditChainLatestWire, type AuditChainReadPortClient,
} from './audit-chain-read-port';

const ctx: PortCallContext = { port: AUDIT_CHAIN_READ_PORT_NAME, op: AUDIT_CHAIN_READ_PORT_OP, remote: false };
const KIORLY_AT = '2027-01-01T00:00:00.000Z';
const COMMS_AT = '2027-02-01T00:00:00.000Z';
const kiorlyRow = { orgId: 'kiorly', seq: 4, upToAt: KIORLY_AT, rowCount: 40 } as const;
const commsRow = { orgId: 'comms', seq: 9, upToAt: COMMS_AT, rowCount: 90 } as const;

const meta = (key: string, target: unknown) => Reflect.getMetadata(key, target as object);

function registryWith(reader?: AuditChainReader) {
  const registry = new PortRegistry();
  new AuditChainReadPortHandlers(reader, registry).onModuleInit();
  return registry;
}

/**
 * P12-30-F1 owner read port for `AuditChainCheckpoint`: the narrow `auditChain.latest({ chain })` read the Marketplace legal dashboard `auditSeal` card uses,
 * exposed over the signed service-ports as `audit-chain-reader` (callee SHARED = the kernel owner), ONE read-only op `latest`, default OFF.
 *
 * This suite covers: the port contract (read-only, one op, flags default OFF), the strict input/answer normalisers (never a widened answer, never the other chain),
 * the owner-side handler (registered on the PortRegistry, delegates ONLY to the bound AUDIT_CHAIN_READER, fail-closed when unbound/unavailable, F-1 fixture
 * kiorly seq 4 vs comms seq 9), the remote AuditChainReader used by the Marketplace binding (Date normalisation, null only when the owner answered null, every
 * malformed/failed call is the typed AUDIT_OWNER_UNAVAILABLE error the dashboard renders as `unavailable`), and the audit-outbox public facade exports.
 */
describe('P12-30-F1 audit-chain-reader port contract (signed service-ports): read-only, callee SHARED, default OFF', () => {
  it('PORT_DEFS registers `audit-chain-reader` once, callee SHARED, exactly one read-only op `latest`, bounded timeout <= 3000 ms, non-durable', () => {
    const def = PORT_DEFS[AUDIT_CHAIN_READ_PORT_NAME];
    expect(def).toBeDefined();
    expect(def.name).toBe('audit-chain-reader');
    expect(def.callee).toBe('SHARED');
    expect(Object.keys(def.ops)).toEqual(['latest']);
    expect(def.ops.latest).toMatchObject({ mutating: false });
    expect(def.ops.latest.timeoutMs).toBeGreaterThan(0);
    expect(def.ops.latest.timeoutMs).toBeLessThanOrEqual(3000);
    expect(def.ops.latest.durable).toBeUndefined();
    expect(PORT_NAMES).toContain('audit-chain-reader');
    expect(portPath(AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP)).toBe('/api/v1/internal/ports/audit-chain-reader/latest');
  });

  it('the per-port flags default OFF and are opt-in through SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE / _SERVE', () => {
    expect(isPortRemote('audit-chain-reader', {})).toBe(false);
    expect(isPortServed('audit-chain-reader', {})).toBe(false);
    expect(isPortRemote('audit-chain-reader', { SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: 'true' })).toBe(true);
    expect(isPortServed('audit-chain-reader', { SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE: 'true' })).toBe(true);
    expect(isPortRemote('audit-chain-reader', { SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: 'false' })).toBe(false);
  });

  it('mode helper: unset/false is LOCAL, true is REMOTE, any other value throws (never a silent LOCAL fallback)', () => {
    expect(auditChainReaderPortMode({})).toBe('LOCAL');
    expect(auditChainReaderPortMode({ SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: 'false' })).toBe('LOCAL');
    expect(auditChainReaderPortMode({ SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: ' TRUE ' })).toBe('REMOTE');
    for (const bad of ['1', 'yes', 'on', 'remote', 'enabled']) {
      expect(() => auditChainReaderPortMode({ SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: bad })).toThrow(/SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE/);
    }
  });

  it('startup config: LOCAL always passes; REMOTE fails closed on missing SEPARATION_PEER_SHARED_URL or a short/absent secret and never echoes a value', () => {
    expect(assertAuditChainReaderPortConfig({})).toBe('LOCAL');
    expect(assertAuditChainReaderPortConfig({ SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: 'false' })).toBe('LOCAL');
    const ok = { SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://shared.invalid', SEPARATION_PORT_SECRET: 's'.repeat(32) };
    expect(assertAuditChainReaderPortConfig(ok)).toBe('REMOTE');
    try {
      assertAuditChainReaderPortConfig({ SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: 'true' });
      throw new Error('expected throw');
    } catch (e) {
      expect(String((e as Error).message)).toContain('SEPARATION_PEER_SHARED_URL');
      expect(String((e as Error).message)).toContain('SEPARATION_PORT_SECRET');
    }
    const sentinel = 'SENTINEL_SHORT_SECRET_991';
    try {
      assertAuditChainReaderPortConfig({ SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://shared.invalid', SEPARATION_PORT_SECRET: sentinel });
      throw new Error('expected throw');
    } catch (e) {
      expect(String((e as Error).message)).toContain('SEPARATION_PORT_SECRET');
      expect(String((e as Error).message)).not.toContain(sentinel);
    }
    expect(() => assertAuditChainReaderPortConfig({ SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: 'yes' })).toThrow(/must be/);
  });
});

describe('P12-30-F1 audit-chain-reader input and answer normalisers: exactly one chain, never a widened answer', () => {
  it('input: only a plain object with exactly one own key `chain` set to kiorly or comms is accepted', () => {
    expect(assertAuditChainReadPortInput({ chain: 'kiorly' })).toEqual({ chain: 'kiorly' });
    expect(assertAuditChainReadPortInput({ chain: 'comms' })).toEqual({ chain: 'comms' });
    for (const bad of [null, undefined, [], 'kiorly', 4, true, {}, { chain: 'other' }, { chain: 'KIORLY' }, { chain: 'kiorly', extra: 1 }, { chain: 'kiorly', seq: 9 }, Object.create({ chain: 'kiorly' })]) {
      expect(() => assertAuditChainReadPortInput(bad)).toThrow();
    }
  });

  it('answer: null passes through; the owner kiorly checkpoint (Date or ISO string) normalises to { orgId, seq, upToAt: Date, rowCount }', () => {
    expect(normalizeAuditChainLatestAnswer(null, 'kiorly')).toBeNull();
    expect(normalizeAuditChainLatestAnswer({ orgId: 'kiorly', seq: 4, upToAt: new Date(KIORLY_AT), rowCount: 40 }, 'kiorly')).toEqual({ orgId: 'kiorly', seq: 4, upToAt: new Date(KIORLY_AT), rowCount: 40 });
    expect(normalizeAuditChainLatestAnswer(kiorlyRow, 'kiorly')).toEqual({ orgId: 'kiorly', seq: 4, upToAt: new Date(KIORLY_AT), rowCount: 40 });
    expect(normalizeAuditChainLatestAnswer({ ...kiorlyRow, upToAt: '2027-01-01T03:00:00+03:00' }, 'kiorly')).toEqual({ orgId: 'kiorly', seq: 4, upToAt: new Date(KIORLY_AT), rowCount: 40 });
    expect(normalizeAuditChainLatestAnswer({ orgId: 'comms', seq: 9, upToAt: COMMS_AT, rowCount: 90 }, 'comms')).toEqual({ orgId: 'comms', seq: 9, upToAt: new Date(COMMS_AT), rowCount: 90 });
  });

  it('answer fail closed: the other chain (kiorly asked, comms seq 9 answered), widened, negative/fractional, unparseable or missing fields throw AuditOwnerUnavailableError', () => {
    const bad: unknown[] = [
      undefined, 'ok', 4, [], {}, { ...kiorlyRow, orgId: 'comms' }, { orgId: 'comms', seq: 9, upToAt: COMMS_AT, rowCount: 90 },
      { ...kiorlyRow, seq: 0 }, { ...kiorlyRow, seq: -4 }, { ...kiorlyRow, seq: 4.5 }, { ...kiorlyRow, seq: '4' },
      { ...kiorlyRow, rowCount: -1 }, { ...kiorlyRow, rowCount: 1.5 }, { ...kiorlyRow, rowCount: '40' },
      { ...kiorlyRow, upToAt: 'not-a-date' }, { ...kiorlyRow, upToAt: '01/01/2027' }, { ...kiorlyRow, upToAt: '2027-01-01' }, { ...kiorlyRow, upToAt: ' 2027-01-01T00:00:00.000Z ' }, { ...kiorlyRow, upToAt: 'January 1, 2027 00:00:00 UTC' }, { ...kiorlyRow, upToAt: 1700000000000 }, { ...kiorlyRow, upToAt: null }, { ...kiorlyRow, upToAt: new Date('nope') },
      { ...kiorlyRow, extra: true }, { orgId: 'kiorly', seq: 4, upToAt: KIORLY_AT },
      { ...kiorlyRow, chain: 'kiorly' },
    ];
    for (const answer of bad) {
      expect(() => normalizeAuditChainLatestAnswer(answer, 'kiorly')).toThrow(AuditOwnerUnavailableError);
    }
  });

  it('wire conversion: exactly { orgId, seq, upToAt: ISO-8601 string, rowCount } or null; the local Date is never on the wire', () => {
    expect(toAuditChainLatestWire(null, 'kiorly')).toBeNull();
    expect(toAuditChainLatestWire({ orgId: 'kiorly', seq: 4, upToAt: new Date(KIORLY_AT), rowCount: 40 }, 'kiorly')).toEqual(kiorlyRow);
    expect(() => toAuditChainLatestWire({ orgId: 'comms', seq: 9, upToAt: new Date(COMMS_AT), rowCount: 90 }, 'kiorly')).toThrow(AuditOwnerUnavailableError);
  });
});

describe('P12-30-F1 AuditChainReadPortHandlers: owner-side handler over the bound AUDIT_CHAIN_READER', () => {
  it('registers `audit-chain-reader.latest` on the PortRegistry and answers the owner kiorly checkpoint; F-1 fixture kiorly seq 4 / comms seq 9 shows ONLY kiorly seq 4', async () => {
    const registry = new PortRegistry();
    const reader: AuditChainReader = {
      latest: jest.fn(async ({ chain }): Promise<AuditChainLatest | null> => (chain === 'kiorly'
        ? { orgId: 'kiorly', seq: 4, upToAt: new Date(KIORLY_AT), rowCount: 40 }
        : { orgId: 'comms', seq: 9, upToAt: new Date(COMMS_AT), rowCount: 90 })),
    };
    new AuditChainReadPortHandlers(reader, registry).onModuleInit();
    expect(registry.wired()).toEqual(['audit-chain-reader.latest']);
    await expect(registry.get(AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP)({ chain: 'kiorly' }, ctx)).resolves.toEqual(kiorlyRow);
    expect(reader.latest).toHaveBeenLastCalledWith({ chain: 'kiorly' });
    await expect(registry.get(AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP)({ chain: 'comms' }, ctx)).resolves.toEqual(commsRow);
    expect(reader.latest).toHaveBeenLastCalledWith({ chain: 'comms' });
  });

  it('a reachable owner with no checkpoint answers null (not unavailable, not 0); a malformed input is a typed 400 and never reaches the reader', async () => {
    const reader: AuditChainReader = { latest: jest.fn(async () => null) };
    const registry = registryWith(reader);
    await expect(registry.get(AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP)({ chain: 'kiorly' }, ctx)).resolves.toBeNull();
    expect(reader.latest).toHaveBeenCalledWith({ chain: 'kiorly' });
    const call = registry.get(AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP);
    for (const bad of [{}, { chain: 'bogus' }, { chain: 'kiorly', extra: 1 }, { chain: 'kiorly', seq: 9 }, null, [], 'kiorly']) {
      await expect(call(bad, ctx)).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' });
    }
    expect(reader.latest).toHaveBeenCalledTimes(1);
  });

  it('fail closed: an unbound reader, a throwing reader, a comms-9 answer to a kiorly query or any widened answer is a typed 503 AUDIT_CHAIN_UNAVAILABLE, never null', async () => {
    const unbound = registryWith(undefined);
    await expect(unbound.get(AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP)({ chain: 'kiorly' }, ctx)).rejects.toMatchObject({ status: 503, code: AUDIT_CHAIN_READ_ERROR.UNAVAILABLE });
    await expect(unbound.get(AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP)({ chain: 'kiorly' }, ctx)).rejects.toBeInstanceOf(PortError);

    const throwing = registryWith({ latest: async () => { throw new AuditOwnerUnavailableError(new Error('db down')); } });
    await expect(throwing.get(AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP)({ chain: 'kiorly' }, ctx)).rejects.toMatchObject({ status: 503, code: AUDIT_CHAIN_READ_ERROR.UNAVAILABLE });

    for (const answer of [{ orgId: 'comms', seq: 9, upToAt: new Date(COMMS_AT), rowCount: 90 } as never, { ...kiorlyRow, extra: true } as never, { ...kiorlyRow, seq: -1 } as never, { ...kiorlyRow, upToAt: 'garbage' } as never]) {
      const lying = registryWith({ latest: async () => answer });
      await expect(lying.get(AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP)({ chain: 'kiorly' }, ctx)).rejects.toMatchObject({ status: 503, code: AUDIT_CHAIN_READ_ERROR.UNAVAILABLE });
    }
  });

  it('serving without a PortRegistry fails loud at init when SERVE=true, inert when not served', () => {
    const saved = process.env.SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE;
    try {
      delete process.env.SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE;
      expect(() => new AuditChainReadPortHandlers({ latest: async () => null }, undefined).onModuleInit()).not.toThrow();
      process.env.SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE = 'true';
      expect(() => new AuditChainReadPortHandlers({ latest: async () => null }, undefined).onModuleInit()).toThrow(/PortRegistry/);
    } finally {
      if (saved === undefined) delete process.env.SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE; else process.env.SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE = saved;
    }
  });

  it('AuditChainReadPortModule provides+exports only AuditChainReadPortHandlers, imports ServicePortsModule, and declares no controller or write', () => {
    expect(meta(MODULE_METADATA.IMPORTS, AuditChainReadPortModule)).toEqual([ServicePortsModule]);
    expect(meta(MODULE_METADATA.PROVIDERS, AuditChainReadPortModule)).toEqual([AuditChainReadPortHandlers]);
    expect(meta(MODULE_METADATA.EXPORTS, AuditChainReadPortModule)).toEqual([AuditChainReadPortHandlers]);
    expect(meta(MODULE_METADATA.CONTROLLERS, AuditChainReadPortModule)).toBeUndefined();
  });
});

describe('P12-30-F1 RemoteAuditChainReader: the Marketplace-side AuditChainReader over the signed port', () => {
  it('latest({chain}) calls the signed client on the wire with exactly {chain} and normalises a valid answer (upToAt Date) or null', async () => {
    const client: AuditChainReadPortClient = { latest: jest.fn(async () => ({ ...kiorlyRow })) };
    const reader = new RemoteAuditChainReader({ client });
    await expect(reader.latest({ chain: 'kiorly' })).resolves.toEqual({ orgId: 'kiorly', seq: 4, upToAt: new Date(KIORLY_AT), rowCount: 40 });
    expect(client.latest).toHaveBeenCalledWith({ chain: 'kiorly' });
    const empty = new RemoteAuditChainReader({ client: { latest: async () => null } });
    await expect(empty.latest({ chain: 'kiorly' })).resolves.toBeNull();
  });

  it('the env/transport path calls HttpPortTransport with the `audit-chain-reader` PORT_DEFS entry, op `latest` and the validated input', async () => {
    const call = jest.fn(async (_def: unknown, _op: string, input: { chain: string }) => ({ orgId: input.chain, seq: 4, upToAt: KIORLY_AT, rowCount: 40 }));
    const reader = new RemoteAuditChainReader({ env: { SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE: 'true' }, transport: { call } as never });
    await expect(reader.latest({ chain: 'kiorly' })).resolves.toEqual({ orgId: 'kiorly', seq: 4, upToAt: new Date(KIORLY_AT), rowCount: 40 });
    expect(call).toHaveBeenCalledWith(PORT_DEFS[AUDIT_CHAIN_READ_PORT_NAME], 'latest', { chain: 'kiorly' });
  });

  it('fail closed: malformed, widened, mismatched-chain or missing answers and any transport rejection are AuditOwnerUnavailableError (code AUDIT_OWNER_UNAVAILABLE), never null/0/[]', async () => {
    const bad: unknown[] = [
      undefined, 'ok', [], {}, { ...kiorlyRow, orgId: 'comms' }, { ...kiorlyRow, seq: 0 }, { ...kiorlyRow, rowCount: -1 }, { ...kiorlyRow, extra: true },
      { ...kiorlyRow, upToAt: 'garbage' }, { orgId: 'comms', seq: 9, upToAt: COMMS_AT, rowCount: 90 },
    ];
    for (const answer of bad) {
      const reader = new RemoteAuditChainReader({ client: { latest: async () => answer } });
      await expect(reader.latest({ chain: 'kiorly' })).rejects.toBeInstanceOf(AuditOwnerUnavailableError);
      await expect(new RemoteAuditChainReader({ client: { latest: async () => answer } }).latest({ chain: 'kiorly' })).rejects.toMatchObject({ code: 'AUDIT_OWNER_UNAVAILABLE' });
    }
    const down = new RemoteAuditChainReader({ client: { latest: async () => { throw new PortError(503, 'PORT_5XX'); } } });
    await expect(down.latest({ chain: 'kiorly' })).rejects.toMatchObject({ code: 'AUDIT_OWNER_UNAVAILABLE' });
    const timeout = new RemoteAuditChainReader({ client: { latest: async () => { throw new PortError(503, 'PORT_TIMEOUT'); } } });
    await expect(timeout.latest({ chain: 'kiorly' })).rejects.toBeInstanceOf(AuditOwnerUnavailableError);
  });

  it('input is validated before any wire call: an unknown chain or a widened input never reaches the client', async () => {
    const client = { latest: jest.fn(async () => null) };
    const reader = new RemoteAuditChainReader({ client });
    await expect(reader.latest({ chain: 'bogus' } as never)).rejects.toThrow();
    await expect(reader.latest({ chain: 'kiorly', extra: 1 } as never)).rejects.toThrow();
    await expect(reader.latest({} as never)).rejects.toThrow();
    expect(client.latest).not.toHaveBeenCalled();
  });

  it('construction: a client without latest() or a non-object is refused', () => {
    expect(() => new RemoteAuditChainReader({ client: {} as never })).toThrow(/latest/);
    expect(() => new RemoteAuditChainReader({ client: null as never })).toThrow(/latest/);
  });
});

describe('P12-30-F1 audit-outbox public facade exports the owner read port (audit-outbox entry only)', () => {
  it('exports module, handlers, remote reader, error constant and helpers', () => {
    expect(adminPublic.AuditChainReadPortModule).toBe(AuditChainReadPortModule);
    expect(adminPublic.AuditChainReadPortHandlers).toBe(AuditChainReadPortHandlers);
    expect(adminPublic.RemoteAuditChainReader).toBe(RemoteAuditChainReader);
    expect(adminPublic.AUDIT_CHAIN_READ_PORT_NAME).toBe('audit-chain-reader');
    expect(adminPublic.AUDIT_CHAIN_READ_PORT_OP).toBe('latest');
    expect(adminPublic.AUDIT_CHAIN_READ_ERROR.UNAVAILABLE).toBe('AUDIT_CHAIN_UNAVAILABLE');
    expect(typeof adminPublic.assertAuditChainReadPortInput).toBe('function');
    expect(typeof adminPublic.normalizeAuditChainLatestAnswer).toBe('function');
    expect(typeof adminPublic.assertAuditChainReaderPortConfig).toBe('function');
    expect(typeof adminPublic.auditChainReaderPortMode).toBe('function');
    expect(AUDIT_CHAIN_READER).toBe('KIORLY_AUDIT_CHAIN_READER');
  });

  it('the re-export is pinned through audit-outbox-public.ts and the generated audit-outbox entry (the path consumers and Marketplace PR 703 use)', () => {
    expect(auditOutboxPublic.AuditChainReadPortModule).toBe(AuditChainReadPortModule);
    expect(auditOutboxPublic.AuditChainReadPortHandlers).toBe(AuditChainReadPortHandlers);
    expect(auditOutboxPublic.RemoteAuditChainReader).toBe(RemoteAuditChainReader);
    expect(auditOutboxPublic.AUDIT_CHAIN_READ_PORT_NAME).toBe('audit-chain-reader');
    expect(entryAuditOutbox.AuditChainReadPortModule).toBe(AuditChainReadPortModule);
    expect(entryAuditOutbox.RemoteAuditChainReader).toBe(RemoteAuditChainReader);
    expect(entryAuditOutbox.AUDIT_CHAIN_READ_ERROR.UNAVAILABLE).toBe('AUDIT_CHAIN_UNAVAILABLE');
  });
});
