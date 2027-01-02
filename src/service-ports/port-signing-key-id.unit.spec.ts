import { createHmac } from 'node:crypto';
import { KIORLY_HEADERS } from '@kiorly/contracts';
import { bodyHash, signPortRequest, verifyPortRequest } from './port-signing';

/**
 * Q-125 red-first contract for binding the service-port key id (svc:<caller>) into a domain-separated,
 * length-prefixed v2 canonical string. Producer env SEPARATION_PORT_SIGN_V2 is proposed default OFF;
 * these tests opt in explicitly so the follow-up implementation PR turns them green without changing that default.
 * Synthetic fixed secret only; no production credential or live endpoint.
 */
const SECRET = 'test-only-port-secret-synthetic-alpha-01';
const PATH = '/api/v1/internal/ports/booking/quote';
const BODY = '{"a":1}';
const T0 = 1_900_000_000_000;
const NONCE = 'synthetic-nonce-q125-0001';
const V2_ENV = 'SEPARATION_PORT_SIGN_V2';

const baseInput = (caller: string) => ({ caller, secret: SECRET, method: 'POST', path: PATH, body: BODY, now: T0, nonce: NONCE });
const signatureOf = (headers: Record<string, string>) => headers[KIORLY_HEADERS.signature];

const netstring = (value: string) => `${Buffer.byteLength(value, 'utf8')}:${value},`;
const expectedV2Signature = (i: { timestamp: string; nonce: string; method: string; keyId: string; path: string; bodySha256: string }) => {
  const canonical = 'kiorly-port-hmac-v2\n' + [
    i.timestamp,
    i.nonce,
    i.method.toUpperCase(),
    i.keyId,
    i.path.split('?')[0] ?? i.path,
    i.bodySha256,
  ].map(netstring).join('');
  return 'v2:' + createHmac('sha256', SECRET).update(canonical, 'utf8').digest('base64url');
};

describe('port signing key-id binding (Q-125 red-first design)', () => {
  const saved: string | undefined = process.env[V2_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[V2_ENV];
    else process.env[V2_ENV] = saved;
  });

  it('changes the v2 signature when only the key id caller changes', () => {
    process.env[V2_ENV] = 'true';
    const a = signPortRequest(baseInput('provider'));
    const b = signPortRequest(baseInput('marketplace'));
    expect(a.headers[KIORLY_HEADERS.clientKey]).toBe('svc:provider');
    expect(b.headers[KIORLY_HEADERS.clientKey]).toBe('svc:marketplace');
    expect(signatureOf(a.headers)).not.toBe(signatureOf(b.headers));
  });

  it('rejects a relabelled X-Kiorly-Client-Key header on a v2 request with bad_signature', () => {
    process.env[V2_ENV] = 'true';
    const s = signPortRequest(baseInput('provider'));
    delete process.env[V2_ENV]; // verifier must accept v2 regardless of the local producer flag
    const relabelled = { ...s.headers, [KIORLY_HEADERS.clientKey]: 'svc:marketplace' };
    expect(verifyPortRequest({ headers: relabelled, method: 'POST', path: PATH, body: BODY, secrets: [SECRET], now: T0 })).toMatchObject({ ok: false, reason: 'bad_signature' });
  });

  it('frames key id with length prefixes and the v2 marker so delimiter text and query strings cannot shift field boundaries', () => {
    process.env[V2_ENV] = 'true';
    const caller = 'alpha\n4:beta,svc:other';
    const signedPath = `${PATH}?caller=svc%3Amarketplace&pad=0:1,`;
    const s = signPortRequest({ ...baseInput(caller), path: signedPath });
    const actual = signatureOf(s.headers);
    const expected = expectedV2Signature({ timestamp: String(T0), nonce: NONCE, method: 'POST', keyId: `svc:${caller}`, path: signedPath, bodySha256: bodyHash(BODY) });
    expect(actual.startsWith('v2:')).toBe(true);
    expect(actual).toBe(expected);
  });

  it('positive control: identical inputs with fixed nonce and timestamp produce identical headers in both env states', () => {
    for (const mode of [undefined, 'true'] as const) {
      if (mode === undefined) delete process.env[V2_ENV]; else process.env[V2_ENV] = mode;
      expect(signPortRequest(baseInput('provider')).headers).toEqual(signPortRequest(baseInput('provider')).headers);
    }
  });

  it('positive control: non-key-id payload, path, method, nonce and timestamp changes still change the signature in both env states', () => {
    for (const mode of [undefined, 'true'] as const) {
      if (mode === undefined) delete process.env[V2_ENV]; else process.env[V2_ENV] = mode;
      const baseSig = signatureOf(signPortRequest(baseInput('provider')).headers);
      const variants = [
        { ...baseInput('provider'), body: '{"a":2}' },
        { ...baseInput('provider'), path: '/api/v1/internal/ports/booking/other' },
        { ...baseInput('provider'), method: 'GET' },
        { ...baseInput('provider'), nonce: 'synthetic-nonce-q125-0002' },
        { ...baseInput('provider'), now: T0 + 1_000 },
      ];
      for (const v of variants) expect(signatureOf(signPortRequest(v).headers)).not.toBe(baseSig);
    }
  });

  it('positive control: a correctly signed request verifies for its own caller and never sends the secret in both env states', () => {
    for (const mode of [undefined, 'true'] as const) {
      if (mode === undefined) delete process.env[V2_ENV]; else process.env[V2_ENV] = mode;
      const s = signPortRequest(baseInput('provider'));
      expect(JSON.stringify(s.headers)).not.toContain(SECRET);
      expect(Object.keys(s.headers).map((k) => k.toLowerCase())).not.toContain('x-kiorly-client-secret');
      expect(verifyPortRequest({ headers: s.headers, method: 'POST', path: PATH, body: BODY, secrets: [SECRET], now: T0 })).toMatchObject({ ok: true, caller: 'provider' });
    }
  });
});
