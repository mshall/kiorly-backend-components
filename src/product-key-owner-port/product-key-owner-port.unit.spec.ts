import { describe, expect, it, jest } from '@jest/globals';
import { PORT_DEFS } from '../common/ports/port-definitions';
import {
  PRODUCT_KEY_OWNER_ERROR, PRODUCT_KEY_OWNER_OPS, PRODUCT_KEY_OWNER_PORT_NAME, ProductKeyOwnerPortError, assertProductKeyOwnerCall,
  normalizeProductSecretAnswer, productKeyOwnerPortMode, type ProductSecretAnswer,
} from '../common/ports/product-key-owner-port';
import { isPortRemote, isPortServed } from '../service-ports/port-config';
import { PortError, PortUnavailableError } from '../service-ports/port-contract';
import { PortRegistry } from '../service-ports/port-registry';
import { SharedPortHandlers } from '../service-ports/shared-port-handlers';
import { RemoteProductKeyOwnerPort, assertProductKeyOwnerPortConfig, productKeyOwnerHttpError } from './remote-product-key-owner-port';

/**
 * AH-C2 V22.5 CP-16b (W768 `productSecret` residual): the `product-key-owner` port, ONE read-only owner op that resolves an ACTIVE product registration's HMAC secret.
 * Synthetic keys and secrets only (ff_synthetic_* / synthetic-secret-*); no database, no network, no real product key or credential.
 */
const SECRET = 'synthetic-secret-not-a-credential';
const KEY = 'ff_synthetic_dev';

describe('product-key-owner port contract', () => {
  it('PORT_DEFS registers exactly one read-only op, 3000 ms, non-durable, callee SHARED; no write or list op exists', () => {
    const def = PORT_DEFS[PRODUCT_KEY_OWNER_PORT_NAME] as { name: string; callee: string; ops: Record<string, unknown> };
    expect(def.name).toBe('product-key-owner');
    expect(def.callee).toBe('SHARED');
    expect(def.ops).toEqual({ productSecret: { mutating: false, timeoutMs: 3000 } });
    expect(PRODUCT_KEY_OWNER_OPS).toEqual({ productSecret: false });
    const op = def.ops.productSecret as { mutating: boolean; durable?: boolean };
    expect(op.mutating).toBe(false);
    expect(op.durable).toBeUndefined();
  });

  it('mode: unset or false is LOCAL (today\'s behaviour), true is REMOTE, anything else is a start-up error', () => {
    expect(productKeyOwnerPortMode({})).toBe('LOCAL');
    expect(productKeyOwnerPortMode({ SEPARATION_PORT_PRODUCT_KEY_OWNER_REMOTE: 'false' })).toBe('LOCAL');
    expect(productKeyOwnerPortMode({ SEPARATION_PORT_PRODUCT_KEY_OWNER_REMOTE: 'true' })).toBe('REMOTE');
    for (const bad of ['yes', 'on', '1', 'truee']) expect(() => productKeyOwnerPortMode({ SEPARATION_PORT_PRODUCT_KEY_OWNER_REMOTE: bad })).toThrow(/must be true or false/);
  });

  it('the generic port-config flags agree with the port name: remote opt-in and serve opt-in are both default OFF', () => {
    expect(isPortRemote(PRODUCT_KEY_OWNER_PORT_NAME, {})).toBe(false);
    expect(isPortRemote(PRODUCT_KEY_OWNER_PORT_NAME, { SEPARATION_PORT_PRODUCT_KEY_OWNER_REMOTE: 'true' })).toBe(true);
    expect(isPortServed(PRODUCT_KEY_OWNER_PORT_NAME, {})).toBe(false);
    expect(isPortServed(PRODUCT_KEY_OWNER_PORT_NAME, { SEPARATION_PORT_PRODUCT_KEY_OWNER_SERVE: 'true' })).toBe(true);
  });

  it('assertProductKeyOwnerPortConfig fails closed when REMOTE is on without the shared peer URL or pair secret, names only never values', () => {
    expect(assertProductKeyOwnerPortConfig({})).toBe('LOCAL');
    const remote = { SEPARATION_PORT_PRODUCT_KEY_OWNER_REMOTE: 'true' };
    expect(() => assertProductKeyOwnerPortConfig(remote)).toThrow(/SEPARATION_PEER_SHARED_URL/);
    expect(() => assertProductKeyOwnerPortConfig({ ...remote, SEPARATION_PEER_SHARED_URL: 'http://shared.invalid' })).toThrow(/SEPARATION_PORT_SECRET/);
    expect(() => assertProductKeyOwnerPortConfig({ ...remote, SEPARATION_PEER_SHARED_URL: 'http://shared.invalid', SEPARATION_PORT_SECRET: 'too-short' })).toThrow(/SEPARATION_PORT_SECRET/);
    expect(assertProductKeyOwnerPortConfig({ ...remote, SEPARATION_PEER_SHARED_URL: 'http://shared.invalid', SEPARATION_PORT_SECRET: 'p'.repeat(32) })).toBe('REMOTE');
    try { assertProductKeyOwnerPortConfig(remote); } catch (e) { expect(String((e as Error).message)).not.toContain('too-short'); }
  });
});

describe('assertProductKeyOwnerCall: strict input, lookup exactly as sent', () => {
  it('accepts a well-formed keyId unchanged (no trim, no case folding)', () => {
    expect(assertProductKeyOwnerCall('productSecret', { keyId: KEY })).toEqual({ keyId: KEY });
    expect(assertProductKeyOwnerCall('productSecret', { keyId: 'A1.b-c_9' })).toEqual({ keyId: 'A1.b-c_9' });
    const max = 'k'.repeat(200);
    expect(assertProductKeyOwnerCall('productSecret', { keyId: max })).toEqual({ keyId: max });
  });

  it.each<[string, unknown]>([
    ['null', null], ['array', [{ keyId: KEY }]], ['string', KEY], ['number', 7], ['date object', new Date()],
    ['missing key', {}], ['extra field', { keyId: KEY, product: 'kiorly' }], ['prototype-shaped input', Object.create({ keyId: KEY })],
    ['blank', { keyId: '   ' }], ['empty', { keyId: '' }], ['embedded space', { keyId: 'ff_synthetic dev' }], ['leading space (never trimmed)', { keyId: ` ${KEY}` }],
    ['trailing newline', { keyId: `${KEY}\n` }], ['path characters', { keyId: '../ff_synthetic_dev' }], ['colon', { keyId: 'ff_synthetic:dev' }], ['over 200 chars', { keyId: 'k'.repeat(201) }],
    ['non-string', { keyId: 12 }], ['object keyId', { keyId: { toString: () => KEY } }], ['prototype pollution key', JSON.parse('{"__proto__":"x"}')],
  ])('rejects %s with typed 400 PRODUCT_KEY_OWNER_BAD_INPUT', (_label, input) => {
    let err: unknown;
    try { assertProductKeyOwnerCall('productSecret', input); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ProductKeyOwnerPortError);
    expect(err).toMatchObject({ status: 400, code: PRODUCT_KEY_OWNER_ERROR.BAD_INPUT });
  });

  it('rejects any other operation name (only productSecret exists)', () => {
    for (const op of ['list', 'productRegistrations', 'update', 'snapshot', 'toString', '__proto__']) expect(() => assertProductKeyOwnerCall(op, { keyId: KEY })).toThrow(/only productSecret/);
  });
});

describe('normalizeProductSecretAnswer: exactly { product, secret } or null', () => {
  it('answers the two-field view for an active registration and null for an unknown/inactive one', () => {
    expect(normalizeProductSecretAnswer({ product: 'kiorly', secret: SECRET })).toEqual({ product: 'kiorly', secret: SECRET });
    expect(normalizeProductSecretAnswer(null)).toBeNull();
  });

  it.each<[string, unknown]>([
    ['undefined', undefined], ['empty object', {}], ['empty secret', { product: 'kiorly', secret: '' }], ['empty product', { product: '', secret: SECRET }],
    ['non-string secret', { product: 'kiorly', secret: 1 }], ['secretEnc field (never leaves the owner)', { product: 'kiorly', secretEnc: 'cipher' }],
    ['extra registration fields', { product: 'kiorly', secret: SECRET, active: true }], ['array', [{ product: 'kiorly', secret: SECRET }]], ['string', SECRET],
  ])('rejects malformed answer %s as typed 503 PRODUCT_KEY_OWNER_BAD_RESPONSE, never null or a partial secret', (_label, value) => {
    let err: unknown;
    try { normalizeProductSecretAnswer(value); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ProductKeyOwnerPortError);
    expect(err).toMatchObject({ status: 503, code: PRODUCT_KEY_OWNER_ERROR.BAD_RESPONSE });
  });
});

describe('RemoteProductKeyOwnerPort (caller side)', () => {
  const portWith = (call: jest.Mock) => new RemoteProductKeyOwnerPort({ transport: { call } as never });
  it('one signed read on the product-key-owner port with the exact input, no idempotency key; answers decoded', async () => {
    const call = jest.fn(async (..._args: unknown[]) => ({ product: 'kiorly', secret: SECRET }));
    const port = portWith(call);
    expect(port.mode).toBe('REMOTE');
    await expect(port.productSecret(KEY)).resolves.toEqual({ product: 'kiorly', secret: SECRET });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith(PORT_DEFS[PRODUCT_KEY_OWNER_PORT_NAME], 'productSecret', { keyId: KEY });
    expect((call.mock as unknown as { calls: unknown[][] }).calls[0].length).toBe(3); // no idempotency key argument: read-only
  });

  it('an unknown/inactive key is null, distinct from an outage', async () => {
    await expect(portWith(jest.fn(async () => null)).productSecret(KEY)).resolves.toBeNull();
  });

  it('malformed keyId is refused before any transport call', async () => {
    const call = jest.fn(async () => null);
    await expect(portWith(call).productSecret('bad key')).rejects.toMatchObject({ status: 400, code: PRODUCT_KEY_OWNER_ERROR.BAD_INPUT });
    expect(call).not.toHaveBeenCalled();
  });

  it.each<[string, Error, string, number]>([
    ['timeout', new PortUnavailableError('PORT_TIMEOUT'), PRODUCT_KEY_OWNER_ERROR.UNAVAILABLE, 503],
    ['network', new PortUnavailableError('PORT_NETWORK'), PRODUCT_KEY_OWNER_ERROR.UNAVAILABLE, 503],
    ['5xx', new PortUnavailableError('PORT_5XX'), PRODUCT_KEY_OWNER_ERROR.UNAVAILABLE, 503],
    ['circuit open', new PortUnavailableError('PORT_CIRCUIT_OPEN'), PRODUCT_KEY_OWNER_ERROR.UNAVAILABLE, 503],
    ['not configured', new PortUnavailableError('PORT_NOT_CONFIGURED'), PRODUCT_KEY_OWNER_ERROR.UNAVAILABLE, 503],
    ['owner 403 caller not allowed', new PortError(403, 'CALLER_NOT_ALLOWED'), 'CALLER_NOT_ALLOWED', 403],
    ['owner 404 not served', new PortError(404, 'PORT_NOT_SERVED'), 'PORT_NOT_SERVED', 404],
    ['unexpected error', new Error('socket exploded'), PRODUCT_KEY_OWNER_ERROR.UNAVAILABLE, 503],
  ])('%s maps to a typed failure (%s), never null', async (_label, thrown, code, status) => {
    const port = portWith(jest.fn(async () => { throw thrown; }));
    let err: unknown;
    try { await port.productSecret(KEY); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ProductKeyOwnerPortError);
    expect(err).toMatchObject({ status, code });
  });

  it('a malformed owner answer is a typed 503 BAD_RESPONSE, never null and never a partial secret', async () => {
    await expect(portWith(jest.fn(async () => ({ product: 'kiorly' }))).productSecret(KEY)).rejects.toMatchObject({ status: 503, code: PRODUCT_KEY_OWNER_ERROR.BAD_RESPONSE });
    await expect(portWith(jest.fn(async () => ({ product: 'kiorly', secret: '' }))).productSecret(KEY)).rejects.toMatchObject({ status: 503, code: PRODUCT_KEY_OWNER_ERROR.BAD_RESPONSE });
  });

  it('productKeyOwnerHttpError keeps a typed port error unchanged and never echoes a secret', () => {
    const typed = new ProductKeyOwnerPortError(403, 'CALLER_NOT_ALLOWED', 'not allowed');
    expect(productKeyOwnerHttpError(typed)).toBe(typed);
    const mapped = productKeyOwnerHttpError(new PortUnavailableError('PORT_TIMEOUT'));
    expect(mapped.status).toBe(503);
    expect(mapped.code).toBe(PRODUCT_KEY_OWNER_ERROR.UNAVAILABLE);
    expect(mapped.extra).toEqual({ reason: 'PORT_TIMEOUT' });
  });
});

describe('SharedPortHandlers owner side: the lookup is FlagsService.productSecret (same rule as the in-process owner)', () => {
  const registryWith = (flags: { productSecret: unknown }) => {
    const registry = new PortRegistry();
    new SharedPortHandlers(registry, {} as never, {} as never, flags as never, {} as never).onModuleInit();
    return registry;
  };
  const callOwner = (registry: PortRegistry, input: unknown): Promise<unknown> =>
    Promise.resolve((registry.get(PRODUCT_KEY_OWNER_PORT_NAME as never, 'productSecret' as never) as (i: unknown, c: unknown) => Promise<unknown>)(input, {}));

  it('registers productSecret and answers exactly the active registration view or null, with the exact keyId', async () => {
    const flags = { productSecret: jest.fn(async (keyId: string): Promise<ProductSecretAnswer> => (keyId === KEY ? { product: 'kiorly', secret: SECRET } : null)) };
    const registry = registryWith(flags);
    await expect(callOwner(registry, { keyId: KEY })).resolves.toEqual({ product: 'kiorly', secret: SECRET });
    await expect(callOwner(registry, { keyId: 'ff_synthetic_unknown' })).resolves.toBeNull();
    expect(flags.productSecret).toHaveBeenNthCalledWith(1, KEY);
    expect(flags.productSecret).toHaveBeenNthCalledWith(2, 'ff_synthetic_unknown');
  });

  it('projects the owner answer to exactly { product, secret }: extra registration fields never leave the owner', async () => {
    const flags = { productSecret: jest.fn(async (): Promise<Record<string, unknown> | null> => ({ product: 'kiorly', secret: SECRET, active: true, id: 'reg_synthetic_1', keyId: KEY, secretEnc: 'synthetic-cipher', webhookUrl: 'https://example.invalid/hook' })) };
    const registry = registryWith(flags);
    const out = await callOwner(registry, { keyId: KEY });
    expect(out).toEqual({ product: 'kiorly', secret: SECRET });
    expect(Object.keys(out as object).sort()).toEqual(['product', 'secret']);
    expect(JSON.stringify(out)).not.toContain('secretEnc');
    expect(JSON.stringify(out)).not.toContain('synthetic-cipher');
    flags.productSecret.mockResolvedValueOnce(null);
    await expect(callOwner(registry, { keyId: 'ff_synthetic_unknown' })).resolves.toBeNull();
  });

  it('validates again on the owner: malformed or widened input is a typed 400 before FlagsService.productSecret is called', async () => {
    const flags = { productSecret: jest.fn(async () => null) };
    const registry = registryWith(flags);
    for (const input of [null, {}, { keyId: '' }, { keyId: ' bad ' }, { keyId: KEY, product: 'kiorly' }, { keyId: 1 }]) {
      await expect(callOwner(registry, input)).rejects.toMatchObject({ status: 400, code: PRODUCT_KEY_OWNER_ERROR.BAD_INPUT });
    }
    expect(flags.productSecret).not.toHaveBeenCalled();
  });

  it('an owner read error propagates (fail closed), it is never converted to null/unknown key', async () => {
    const flags = { productSecret: jest.fn(async () => { throw new Error('owner database down'); }) };
    const registry = registryWith(flags);
    await expect(callOwner(registry, { keyId: KEY })).rejects.toThrow('owner database down');
  });
});
