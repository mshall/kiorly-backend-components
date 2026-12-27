import { HttpPortTransport, PortError, portSecrets, type Env } from '../service-ports/service-ports-public';
import { PORT_DEFS } from '../common/ports/port-definitions';
import {
  JIT_GRANT_ERROR, JIT_GRANT_OP, JIT_GRANT_PORT_NAME, assertActiveJitGrantsQuery,
  type JitGrantReader, type JitGrantScope, type JitReaderGrant, type SignedJitGrantsResult,
} from '../common/ports/jit-grant-port';
import { readJitGrantsFailClosed } from './jit-grant-envelope';

/** Auth-path HTTP timeout of one `activeGrantsFor` call: the op's timeoutMs (500) is also the transport deadline. No retry budget on this path. */
export const JIT_GRANT_HTTP_TIMEOUT_MS = 500 as const;

/**
 * A0G-06 P1b, G1 design sections 5, 6 and D5: the caller-side `JitGrantReader`. It validates the query locally (bad input never leaves the process), makes ONE signed call through the existing
 * `HttpPortTransport` (the retries/deadline/breaker options are set by `JitGrantPortModule`: `retries: 0`, `deadlineMs: 500`, `breakerScope: 'op-class'`) and verifies the answer's inner signed
 * envelope against THIS request (`verifyJitGrantsResult`: signature, subject+scope hash, TTL ceiling 30 s, skew, every row). Any transport or integrity failure rejects with a typed 503
 * (`JitGrantPortError`: `JIT_GRANT_UNAVAILABLE` / `JIT_ENVELOPE_INVALID`); a verified `grants: []` resolves `[]`. There is NO client cache: a revocation is honoured on the next request.
 */
export class RemoteJitGrantReader implements JitGrantReader {
  readonly mode = 'REMOTE' as const;
  constructor(
    private readonly transport: HttpPortTransport,
    private readonly env: Env = process.env,
    private readonly now: () => number = Date.now,
  ) {}

  async activeGrantsFor(sub: string, scope: JitGrantScope): Promise<readonly JitReaderGrant[]> {
    let q: ReturnType<typeof assertActiveJitGrantsQuery>;
    try { q = assertActiveJitGrantsQuery({ sub, scope }); } catch { throw new PortError(400, JIT_GRANT_ERROR.BAD_INPUT, 'jit-grant-owner query refused'); }
    // The same canonical query the owner will validate and hash: assert + canonical already ran locally, so `q` is sent verbatim (canonical scope with all four keys).
    return readJitGrantsFailClosed({
      sub: q.sub,
      scope: q.scope,
      secrets: portSecrets(this.env),
      now: this.now,
      fetchRaw: () => this.transport.call<SignedJitGrantsResult>(PORT_DEFS[JIT_GRANT_PORT_NAME], JIT_GRANT_OP, q),
    });
  }
}
