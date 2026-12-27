import { HttpPortTransport, PortError, PortUnavailableError } from '../service-ports/service-ports-public';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { peerUrl, portSecrets, type Env } from '../service-ports/port-config';
import {
  PRODUCT_KEY_OWNER_ERROR, PRODUCT_KEY_OWNER_PORT_NAME, ProductKeyOwnerPortError, assertProductKeyOwnerCall, normalizeProductSecretAnswer,
  productKeyOwnerPortMode, type ProductKeyOwnerPort, type ProductKeyOwnerPortMode, type ProductSecretAnswer,
} from '../common/ports/product-key-owner-port';

/** Maps a transport failure to the port's typed error. Timeout, network, 5xx, 429, an open circuit and an unconfigured peer all mean "the secret is unknown": typed 503, never null. */
export function productKeyOwnerHttpError(e: unknown): ProductKeyOwnerPortError {
  if (e instanceof ProductKeyOwnerPortError) return e;
  if (e instanceof PortUnavailableError) return new ProductKeyOwnerPortError(503, PRODUCT_KEY_OWNER_ERROR.UNAVAILABLE, `the product-key owner did not answer: ${e.code}`, { reason: e.code });
  if (e instanceof PortError) return new ProductKeyOwnerPortError(e.status, e.code, e.message, e.extra);
  return new ProductKeyOwnerPortError(503, PRODUCT_KEY_OWNER_ERROR.UNAVAILABLE, 'the product-key owner call failed');
}

/** Start-up check of REMOTE mode (fail closed): the shared peer URL and the pair secret must exist, or the service refuses to start instead of routing product-key auth it cannot complete. Names only, never values. */
export function assertProductKeyOwnerPortConfig(env: Env = process.env): ProductKeyOwnerPortMode {
  const mode = productKeyOwnerPortMode(env);
  if (mode === 'LOCAL') return mode;
  const missing: string[] = [];
  if (!peerUrl('SHARED', env)) missing.push('SEPARATION_PEER_SHARED_URL');
  if (!portSecrets(env).length) missing.push('SEPARATION_PORT_SECRET (32+ characters)');
  if (missing.length) throw new Error(`SEPARATION_PORT_PRODUCT_KEY_OWNER_REMOTE=true is on but not configured: ${missing.join(', ')}`);
  return mode;
}

/**
 * Caller side for a service whose database does not hold `ProductRegistration`. Holds NO state and reads NOTHING locally: every lookup is one signed read on the
 * owner's `product-key-owner` port (HttpPortTransport: HMAC, nonce, per-op timeout, circuit breaker). Malformed input never leaves the process (typed 400).
 * A transport failure is a typed 503, never an answer; the HMAC key itself is transmitted in the answer, so the caller never logs it.
 */
export class RemoteProductKeyOwnerPort implements ProductKeyOwnerPort {
  readonly mode = 'REMOTE' as const;
  private readonly transport: HttpPortTransport;
  constructor(options: { env?: Env; transport?: HttpPortTransport } = {}) {
    this.transport = options.transport ?? new HttpPortTransport({ env: options.env ?? process.env });
  }
  async productSecret(keyId: string): Promise<ProductSecretAnswer> {
    const input = assertProductKeyOwnerCall('productSecret', { keyId });
    let res: unknown;
    try {
      res = await this.transport.call(PORT_DEFS[PRODUCT_KEY_OWNER_PORT_NAME], 'productSecret', input);
    } catch (e) {
      throw productKeyOwnerHttpError(e);
    }
    return normalizeProductSecretAnswer(res);
  }
}
