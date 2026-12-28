import { Inject, Injectable, Module, Optional, type OnModuleInit } from '@nestjs/common';
import { PORT_DEFS } from '../../common/ports/port-definitions';
import { isPortServed } from '../../common/ports/port-config';
import {
  HttpPortTransport, PortError, PortRegistry, ServicePortsModule, peerUrl, portSecrets,
  type Env, type PortCallContext, type PortHandler,
} from '../../service-ports/service-ports-public';
import {
  AUDIT_CHAIN_COMMS, AUDIT_CHAIN_KIORLY, AUDIT_CHAIN_READER, AuditOwnerUnavailableError,
  type AuditChainId, type AuditChainLatest, type AuditChainLatestInput, type AuditChainReader,
} from '../../outbox/outbox-public';

/**
 * P12-30-F1 (Q-040) owner read port for `AuditChainCheckpoint`: the narrow `auditChain.latest({ chain })` read the Marketplace legal dashboard `auditSeal` card
 * uses, exposed over the existing signed service-ports. Port `audit-chain-reader`, callee `SHARED` (the kernel owner that runs the audit chain), ONE read-only op
 * `latest`. Default OFF, like every port:
 *  - owner composition: import `AuditChainOwnerModule.forRoot(...)` (binds AUDIT_CHAIN_OWNER + AUDIT_CHAIN_READER over the PLAIN owner PrismaService) and
 *    `AuditChainReadPortModule` (registers the handler on the PortRegistry). The op is served over signed HTTP only with
 *    `SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE=true` (PortServerController answers 404 PORT_NOT_SERVED otherwise); the handler is registered on the registry so the
 *    LOCAL in-process adapter works too.
 *  - caller (Marketplace): `new RemoteAuditChainReader({ env })` implements the existing `AuditChainReader` contract (`latest({ chain })`); it is bound to the
 *    `AUDIT_CHAIN_READER` (`KIORLY_AUDIT_CHAIN_READER`) token only when `SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE=true`.
 *
 * Nothing writes here: the op takes exactly `{ chain: 'kiorly' | 'comms' }` and answers exactly `null` or `{ orgId, seq, upToAt, rowCount }`, scoped to the requested
 * chain. Fail closed: a malformed input is a typed 400; an unbound reader, a reader error or any widened/missing/other-chain answer is a typed 503
 * `AUDIT_CHAIN_UNAVAILABLE` on the owner side and the typed `AuditOwnerUnavailableError` (`AUDIT_OWNER_UNAVAILABLE`) on the caller side, which the dashboard renders
 * as the explicit `unavailable` state (never null/0/[] as "never sealed").
 */
export const AUDIT_CHAIN_READ_PORT_NAME = 'audit-chain-reader' as const;
export const AUDIT_CHAIN_READ_PORT_OP = 'latest' as const;

export const AUDIT_CHAIN_READ_ERROR = {
  /** The owner could not answer the read (unbound reader, reader error, malformed/other-chain answer). 503 = unavailable at the dashboard. */
  UNAVAILABLE: 'AUDIT_CHAIN_UNAVAILABLE',
} as const;

/** The wire answer of `audit-chain-reader.latest`: exactly the owner checkpoint fields with `upToAt` as a canonical UTC ISO string, or null (owner answered "no checkpoint"). */
export interface AuditChainLatestWire {
  orgId: AuditChainId;
  seq: number;
  upToAt: string;
  rowCount: number;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const isChainId = (v: unknown): v is AuditChainId => v === AUDIT_CHAIN_KIORLY || v === AUDIT_CHAIN_COMMS;

/** Strict ISO-8601 timestamp with an explicit offset (the canonical wire form is `toISOString()`); a bare date or a locale string is refused. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Input validation of `audit-chain-reader.latest`: ONLY a plain object with exactly one own key `chain` set to `kiorly` or `comms`. No other field (a `seq`, a
 * tenant, a claimed checkpoint), no inherited chain, no prototype tricks. Throws RangeError; the owner handler maps it to the typed 400 INVALID_INPUT.
 */
export function assertAuditChainReadPortInput(input: unknown): AuditChainLatestInput {
  if (!isPlainObject(input)) throw new RangeError('audit-chain-reader.latest input must be a plain object with exactly { chain }');
  const keys = Reflect.ownKeys(input);
  if (keys.length !== 1 || keys[0] !== 'chain') throw new RangeError('audit-chain-reader.latest takes exactly { chain }');
  const chain = input.chain;
  if (!isChainId(chain)) throw new RangeError('audit chain must be one of kiorly, comms');
  return { chain };
}

/**
 * Answer normaliser shared by the owner handler (validates what the bound reader returned before it goes on the wire) and the remote reader (validates what the owner
 * answered before the dashboard sees it). `null` passes through (the owner answered that the requested chain has no checkpoint yet). Otherwise the answer must be a
 * plain object with EXACTLY `{ orgId, seq, upToAt, rowCount }`: `orgId` must equal the requested chain (the comms chain never answers a kiorly read — finding F-1),
 * `seq` a positive safe integer, `rowCount` a non-negative safe integer, `upToAt` a valid Date or a strict ISO-8601 timestamp string
 * (`YYYY-MM-DDTHH:mm:ss(.sss)?(Z|±HH:mm)`; a loose date string such as `01/01/2027` or a bare date is refused). Anything else throws AuditOwnerUnavailableError.
 */
export function normalizeAuditChainLatestAnswer(raw: unknown, expectedChain: AuditChainId): AuditChainLatest | null {
  if (raw === null) return null;
  const fail = (why: string): never => { throw new AuditOwnerUnavailableError(new Error(why)); };
  if (!isChainId(expectedChain)) fail('expected chain must be kiorly or comms');
  if (!isPlainObject(raw)) return fail('audit chain latest answer is not an object');
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== 4 || !['orgId', 'seq', 'upToAt', 'rowCount'].every((k) => Object.prototype.hasOwnProperty.call(raw, k))) {
    return fail('audit chain latest answer must have exactly orgId, seq, upToAt and rowCount');
  }
  const { orgId, seq, upToAt, rowCount } = raw;
  if (orgId !== expectedChain) return fail('audit chain latest answer is for another chain');
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return fail('audit chain latest seq must be a positive integer');
  if (typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || rowCount < 0) return fail('audit chain latest rowCount must be a non-negative integer');
  let at: Date;
  if (upToAt instanceof Date) at = upToAt;
  else if (typeof upToAt === 'string' && ISO_TIMESTAMP.test(upToAt)) at = new Date(upToAt);
  else return fail('audit chain latest upToAt must be a Date or a strict ISO-8601 timestamp string');
  if (Number.isNaN(at.getTime())) return fail('audit chain latest upToAt is not a valid date');
  return { orgId: orgId as AuditChainId, seq, upToAt: new Date(at.getTime()), rowCount };
}

/** Canonical wire form: `null` or exactly `{ orgId, seq, upToAt: ISO-8601 UTC string, rowCount }` (never a Date object on the wire). */
export function toAuditChainLatestWire(latest: AuditChainLatest | null, expectedChain: AuditChainId): AuditChainLatestWire | null {
  if (latest === null) return null;
  const n = normalizeAuditChainLatestAnswer(latest, expectedChain);
  if (n === null) throw new AuditOwnerUnavailableError(new Error('audit chain latest answer vanished during normalisation'));
  return { orgId: n.orgId, seq: n.seq, upToAt: n.upToAt.toISOString(), rowCount: n.rowCount };
}

/**
 * Owner-side handler of `audit-chain-reader.latest`: delegates ONLY to the `AUDIT_CHAIN_READER` bound by `AuditChainOwnerModule.forRoot(...)` in the owner composition
 * and returns the normalised wire answer. Registered on the PortRegistry in `onModuleInit`. Serving without a PortRegistry fails loud at start-up; an unbound reader
 * answers the typed 503 (no fallback read of AuditChainCheckpoint here). Never writes anything.
 */
@Injectable()
export class AuditChainReadPortHandlers implements OnModuleInit {
  constructor(
    @Optional() @Inject(AUDIT_CHAIN_READER) private readonly reader?: AuditChainReader,
    @Optional() private readonly registry?: PortRegistry,
  ) {}

  handler(): PortHandler {
    return async (input: unknown, _ctx?: PortCallContext): Promise<AuditChainLatestWire | null> => {
      let chain: AuditChainId;
      try {
        chain = assertAuditChainReadPortInput(input).chain;
      } catch {
        throw new PortError(400, 'INVALID_INPUT', 'audit-chain-reader.latest takes exactly { chain: "kiorly" | "comms" }');
      }
      if (!this.reader || typeof this.reader.latest !== 'function') {
        throw new PortError(503, AUDIT_CHAIN_READ_ERROR.UNAVAILABLE, 'no audit chain reader is bound on this owner composition');
      }
      try {
        return toAuditChainLatestWire(normalizeAuditChainLatestAnswer(await this.reader.latest({ chain }), chain), chain);
      } catch (e) {
        if (e instanceof PortError) throw e;
        throw new PortError(503, AUDIT_CHAIN_READ_ERROR.UNAVAILABLE, 'audit chain latest could not be read on this owner');
      }
    };
  }

  onModuleInit(): void {
    if (!this.registry) {
      if (isPortServed(AUDIT_CHAIN_READ_PORT_NAME)) throw new Error('SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE=true but no PortRegistry is available to AuditChainReadPortHandlers: import ServicePortsModule next to AuditChainReadPortModule');
      return;
    }
    this.registry.register(AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP, this.handler());
  }
}

/**
 * Owner-side module: provides + exports `AuditChainReadPortHandlers` and imports the existing ServicePortsModule so the handler registers on the app's ONE
 * PortRegistry. It adds no controller, no route, no schema and no write; the port itself is served only when SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE=true. Mount it
 * in the owner composition ONLY, next to `AuditChainOwnerModule.forRoot(...)` (which binds the AUDIT_CHAIN_READER it delegates to).
 */
@Module({ imports: [ServicePortsModule], providers: [AuditChainReadPortHandlers], exports: [AuditChainReadPortHandlers] })
export class AuditChainReadPortModule {}

/** Minimal shape of the signed `audit-chain-reader` port client. */
export interface AuditChainReadPortClient {
  latest(input?: { chain: AuditChainId }): Promise<unknown>;
}

export interface RemoteAuditChainReaderOptions {
  /** Caller-side env (default process.env). Unused when `transport` or `client` is injected. */
  env?: Env;
  /** Signed HTTP transport override (tests only; the real transport is `new HttpPortTransport({ env })`). */
  transport?: Pick<HttpPortTransport, 'call'>;
  /** Signed port client override (e.g. `PortClients.get('audit-chain-reader')` in an in-process composition, or a test double). */
  client?: AuditChainReadPortClient;
}

/** Port remote/local mode for the caller side: trimmed and case-insensitive `true` is REMOTE; unset or `false` is LOCAL; any other value is a start-up error. */
export function auditChainReaderPortMode(env: Env = process.env): 'LOCAL' | 'REMOTE' {
  const v = (env.SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE ?? '').trim().toLowerCase();
  if (v === '' || v === 'false') return 'LOCAL';
  if (v === 'true') return 'REMOTE';
  throw new Error('SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE must be true or false');
}

/** Start-up check for REMOTE mode (fail closed): the shared peer URL and the pair secret must exist; names only, never values. */
export function assertAuditChainReaderPortConfig(env: Env = process.env): 'LOCAL' | 'REMOTE' {
  const mode = auditChainReaderPortMode(env);
  if (mode === 'LOCAL') return mode;
  const missing: string[] = [];
  if (!peerUrl('SHARED', env)) missing.push('SEPARATION_PEER_SHARED_URL');
  if (!portSecrets(env).length) missing.push('SEPARATION_PORT_SECRET (32+ characters)');
  if (missing.length) throw new Error(`SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE=true is on but not configured: ${missing.join(', ')}`);
  return mode;
}

/**
 * Caller-side `AuditChainReader` for the Marketplace legal dashboard (bound to `AUDIT_CHAIN_READER` only when the remote flag is ON). `latest({ chain })` is ONE signed
 * read on the owner's `audit-chain-reader.latest` port (HttpPortTransport: HMAC, nonce, per-op timeout, circuit breaker). It holds no Prisma handle and never reads
 * AuditChainCheckpoint locally. Fail closed: `null` only when the owner answered null; a transport failure/unavailable/timeout, a malformed/widened answer or an
 * answer for another chain is the typed `AuditOwnerUnavailableError` (`code: AUDIT_OWNER_UNAVAILABLE`), which `InternalDashboardsService.legal()` renders as
 * `{ id: 'auditSeal', state: 'unavailable', figures: [] }`. Malformed input is refused before any wire call. Never writes.
 */
export class RemoteAuditChainReader implements AuditChainReader {
  private readonly client?: AuditChainReadPortClient;
  private readonly transport?: Pick<HttpPortTransport, 'call'>;

  constructor(options: RemoteAuditChainReaderOptions = {}) {
    if (options.client !== undefined) {
      if (!options.client || typeof options.client !== 'object' || typeof (options.client as AuditChainReadPortClient).latest !== 'function') {
        throw new Error('RemoteAuditChainReader: client.latest() is required');
      }
      this.client = options.client;
      return;
    }
    if (options.transport !== undefined) {
      if (!options.transport || typeof options.transport.call !== 'function') throw new Error('RemoteAuditChainReader: transport.call() is required');
      this.transport = options.transport;
      return;
    }
    this.transport = new HttpPortTransport({ env: options.env ?? process.env });
  }

  async latest(input: AuditChainLatestInput): Promise<AuditChainLatest | null> {
    const { chain } = assertAuditChainReadPortInput(input);
    let raw: unknown;
    try {
      raw = this.client ? await this.client.latest({ chain }) : await this.transport!.call(PORT_DEFS[AUDIT_CHAIN_READ_PORT_NAME], AUDIT_CHAIN_READ_PORT_OP, { chain });
    } catch (e) {
      throw new AuditOwnerUnavailableError(e);
    }
    return normalizeAuditChainLatestAnswer(raw, chain);
  }
}
