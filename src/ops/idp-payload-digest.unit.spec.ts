import { describe, expect, it } from '@jest/globals';
import { canonicalJson, payloadDigest } from './idp-payload-digest';

describe('idp-payload-digest (Account #72 mirror)', () => {
  it('canonicalJson sorts object keys', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it('payloadDigest matches stable sha256 hex', () => {
    const d = payloadDigest({ action: 'activate', configId: 'IDPCFG-x', configDigest: 'abc' });
    expect(d).toMatch(/^[0-9a-f]{64}$/);
    expect(payloadDigest({ action: 'activate', configId: 'IDPCFG-x', configDigest: 'abc' })).toBe(d);
  });
});