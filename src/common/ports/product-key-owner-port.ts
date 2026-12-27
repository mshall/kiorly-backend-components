/**
 * ProductKeyOwnerPort (AH-C2 V22.5 CP-16b, W768 `productSecret` residual). The control-plane owner keeps `ProductRegistration`. A service whose database does not hold
 * the platform tables (the Marketplace business role after the split) resolves the HMAC secret of a product key through this one read-only owner operation instead of
 * reading `ProductRegistration` through its local Prisma handle. The owner keeps the authoritative rule: active registration only, decrypted on the owner.
 *
 * Rules (enforced on BOTH sides of the wire by `assertProductKeyOwnerCall`):
 *  - one read only (`productSecret`), never a list, never a write, no idempotency key;
 *  - input is exactly `{ keyId }`: a plain object with only that key and a non-blank key id of the product-key alphabet; lookup is EXACTLY as sent (no trim, no case folding);
 *  - answer is `{ product, secret }` for an ACTIVE registration or null for an unknown/inactive one; no `secretEnc`, no other Registration field;
 *  - fail closed: an owner that does not answer or answers a malformed result is a typed 503 `PRODUCT_KEY_OWNER_UNAVAILABLE` / `PRODUCT_KEY_OWNER_BAD_RESPONSE`,
 *    never null (null would be read as "unknown key" and hide an outage).
 * Pure types and rules (no Nest, no Prisma, no imports) so `common/ports`, `service-ports` and `product-key-owner-port` depend on it without a cycle.
 */
export const PRODUCT_KEY_OWNER_PORT = Symbol('PRODUCT_KEY_OWNER_PORT');
export const PRODUCT_KEY_OWNER_PORT_NAME = 'product-key-owner' as const;

/** `keyId` alphabet: production key ids are 12-64 characters of [A-Za-z0-9_.-] (`control-plane/product-registration.ts`), development seeds are the same alphabet; 200 is the defensive ceiling. */
export const PRODUCT_KEY_OWNER_LIMITS = { maxKeyIdLength: 200 } as const;
const KEY_ID = /^[A-Za-z0-9_.-]{1,200}$/;

export interface ProductSecretView { product: string; secret: string }
export type ProductSecretAnswer = ProductSecretView | null;

/** The one interface. LOCAL: in this process, on the database that owns `ProductRegistration` (`FlagsService.productSecret`). REMOTE: a signed call to the owner service. */
export interface ProductKeyOwnerPort {
  readonly mode: 'LOCAL' | 'REMOTE';
  productSecret(keyId: string): Promise<ProductSecretAnswer>;
}

/** Operations of the port: read-only, no state-changing operation exists or may be added here. */
export const PRODUCT_KEY_OWNER_OPS = { productSecret: false } as const;
export type ProductKeyOwnerOp = keyof typeof PRODUCT_KEY_OWNER_OPS;
export type ProductKeyOwnerPortMode = 'LOCAL' | 'REMOTE';

/** A typed failure of the port. `extra` carries the owner's own client-facing fields (never echoed secret material). */
export class ProductKeyOwnerPortError extends Error {
  constructor(public readonly status: number, public readonly code: string, message?: string, public readonly extra?: Record<string, unknown>) {
    super(message ?? code);
    this.name = 'ProductKeyOwnerPortError';
  }
}
export const PRODUCT_KEY_OWNER_ERROR = {
  BAD_INPUT: 'PRODUCT_KEY_OWNER_BAD_INPUT',
  UNAVAILABLE: 'PRODUCT_KEY_OWNER_UNAVAILABLE',
  BAD_RESPONSE: 'PRODUCT_KEY_OWNER_BAD_RESPONSE',
} as const;

/**
 * `SEPARATION_PORT_PRODUCT_KEY_OWNER_REMOTE`: unset or false = LOCAL (today's behaviour, the default); true = REMOTE. Anything else is a start-up error
 * (a typo must never silently keep or drop the routing). The port name gives the same environment flag to `isPortRemote` in `port-config.ts`.
 */
export function productKeyOwnerPortMode(env: Record<string, string | undefined> = process.env): ProductKeyOwnerPortMode {
  const raw = (env.SEPARATION_PORT_PRODUCT_KEY_OWNER_REMOTE ?? '').trim().toLowerCase();
  if (!raw || raw === 'false') return 'LOCAL';
  if (raw === 'true') return 'REMOTE';
  throw new Error('SEPARATION_PORT_PRODUCT_KEY_OWNER_REMOTE must be true or false');
}

const bad = (message: string): ProductKeyOwnerPortError => new ProductKeyOwnerPortError(400, PRODUCT_KEY_OWNER_ERROR.BAD_INPUT, message);
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/** Validates one call before any read or wire call. Returns the exact lookup value (never trimmed or coerced) or throws a typed 400 `PRODUCT_KEY_OWNER_BAD_INPUT`. */
export function assertProductKeyOwnerCall(op: string, input: unknown): { keyId: string } {
  if (op !== 'productSecret') throw bad('only productSecret is an operation of this port');
  if (!isPlainObject(input)) throw bad('input must be a plain object');
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== 'keyId') throw bad('input must hold only keyId');
  const keyId = input.keyId;
  if (typeof keyId !== 'string' || !KEY_ID.test(keyId)) throw bad('keyId is malformed');
  return { keyId };
}

/** The owner's answer, checked on the caller side: exactly `{ product, secret }` with non-empty strings, or null. Anything else is a typed 503, never an empty secret. */
export function normalizeProductSecretAnswer(value: unknown): ProductSecretAnswer {
  if (value === null) return null;
  if (isPlainObject(value)) {
    const { product, secret } = value;
    if (Object.keys(value).length === 2 && typeof product === 'string' && product.length > 0 && typeof secret === 'string' && secret.length > 0) return { product, secret };
  }
  throw new ProductKeyOwnerPortError(503, PRODUCT_KEY_OWNER_ERROR.BAD_RESPONSE, 'the product-key owner answered a malformed result');
}
