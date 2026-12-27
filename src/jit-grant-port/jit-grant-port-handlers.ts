import { Injectable, OnModuleInit } from '@nestjs/common';
import { PortError, PortRegistry, type PortHandler, portSecrets, type Env } from '../service-ports/service-ports-public';
import { isPortServed } from '../common/ports/port-config';
import {
  JIT_GRANT_ENVELOPE_DEFAULT_TTL_MS, JIT_GRANT_ERROR, JIT_GRANT_OP, JIT_GRANT_PORT_NAME, JitGrantContractError,
  assertActiveJitGrantsQuery, type SignedJitGrantsResult,
} from '../common/ports/jit-grant-port';
import { signJitGrantsResult } from './jit-grant-envelope';
import type { LocalJitGrantReader } from './local-jit-grant-reader';

const asPortError = (e: unknown): unknown => (e instanceof JitGrantContractError ? new PortError(400, JIT_GRANT_ERROR.BAD_INPUT, e.message) : e);

/**
 * A0G-06 P1b, G1 design section 4: owner side of the `jit-grant-owner` port. Registers the ONE read-only op (`activeGrantsFor`) on the PortRegistry after the port server's signature,
 * nonce and caller allow-list checks. It validates the input again (never trust the caller), asks the owner's LOCAL reader and signs the answer for exactly this `(sub, canonical scope)`.
 * Without a local owner reader it refuses with 503 `JIT_GRANT_OWNER_NOT_LOCAL`; a bad command is 400 `JIT_GRANT_BAD_INPUT`; an unexpected bug is the port server's generic 500 (no detail on wire).
 * The handler never branches on the caller label: policy depends only on sub, scope and owner DB truth (G1 D3).
 */
@Injectable()
export class JitGrantPortHandlers implements OnModuleInit {
  constructor(
    private readonly registry?: PortRegistry,
    private readonly local?: LocalJitGrantReader | null,
    private readonly env: Env = process.env,
    private readonly now: () => number = Date.now,
  ) {}

  handler(op: string = JIT_GRANT_OP): PortHandler {
    if (op !== JIT_GRANT_OP) throw new PortError(404, 'PORT_UNKNOWN_OP', `${JIT_GRANT_PORT_NAME}.${op}`);
    return async (input: unknown): Promise<SignedJitGrantsResult> => {
      if (!this.local || this.local.mode !== 'LOCAL') throw new PortError(503, 'JIT_GRANT_OWNER_NOT_LOCAL', 'this service does not own the JIT grant table');
      let q: ReturnType<typeof assertActiveJitGrantsQuery>;
      let grants: { id: string; roles: string[]; grantedBy: string; expiresAt: string; scopeProduct: string | null; scopeMarket: string | null; scopeVertical: string | null; scopeOrgId: string | null }[];
      try {
        q = assertActiveJitGrantsQuery(input);
        grants = [...(await this.local.activeGrantsFor(q.sub, q.scope))];
      } catch (e) { throw asPortError(e); }
      const secret = portSecrets(this.env)[0];
      if (!secret) throw new PortError(503, 'PORT_NOT_CONFIGURED', 'jit-grant-owner signing secret is not configured');
      return signJitGrantsResult({ sub: q.sub, scope: q.scope, grants, secret, nowMs: this.now(), ttlMs: JIT_GRANT_ENVELOPE_DEFAULT_TTL_MS });
    };
  }

  onModuleInit() {
    if (!this.registry) {
      // Loud, not silent: a service that serves the port (SEPARATION_PORT_JIT_GRANT_OWNER_SERVE=true) without a PortRegistry would answer 501 PORT_OP_NOT_WIRED for every request (W552 lesson). Refuse to start.
      if (isPortServed(JIT_GRANT_PORT_NAME, this.env)) throw new Error('SEPARATION_PORT_JIT_GRANT_OWNER_SERVE=true but no PortRegistry is available to JitGrantPortHandlers: import ServicePortsModule next to JitGrantPortModule');
      return;
    }
    this.registry.register(JIT_GRANT_PORT_NAME, JIT_GRANT_OP, this.handler());
  }
}
