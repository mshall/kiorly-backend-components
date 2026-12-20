import { issuePassportToken } from '@kiorly/patient-identity';
import { Logger } from '@nestjs/common';
import { PassportKeysGuard, passportKeysFactory } from './passport-keys';
import { guardianMayShare, kiorlyPatientRef, parseKeyring, projectFields, sanitiseFields, signPassport, validScope, verifyPassport } from './passport-core';

const KEYS = [{ kid: 'k2', secret: 'secret-two-0123456789' }, { kid: 'k1', secret: 'secret-one-0123456789' }];
const NOW = new Date('2027-04-12T10:00:00Z');
const sign = (o: Partial<Parameters<typeof signPassport>[0]> = {}) => signPassport({ subjectRef: 'kxs_a', jti: 'j1', providerScope: 'ANY_ON_SCAN', purpose: 'IDENTITY_SHARE', now: NOW, ...o }, KEYS);
const at = (s: number) => new Date(NOW.getTime() + s * 1000);

describe('Health Passport token: issue, verify, scope', () => {
  it('issues a 120 s kxhp1 token with no demographics inside', () => {
    const t = sign();
    expect(t.startsWith('kxhp1.')).toBe(true);
    const payload = JSON.parse(Buffer.from(t.split('.')[1]!, 'base64url').toString());
    expect(payload.exp - payload.iat).toBe(120);
    expect(Object.keys(payload).sort()).toEqual(['alg', 'exp', 'iat', 'jti', 'kid', 'purpose', 'scope', 'sub', 'v']);
    expect(payload.kid).toBe('k2'); // the first key signs
  });
  it('verifies, then refuses after expiry', () => {
    expect(verifyPassport(sign(), KEYS, { now: at(60), providerOrgId: 'org_a' }).ok).toBe(true);
    expect(verifyPassport(sign(), KEYS, { now: at(121), providerOrgId: 'org_a' })).toEqual({ ok: false, code: 'EXPIRED' });
  });
  it('a token scoped to one provider is refused for another and accepted for that one', () => {
    const t = sign({ providerScope: 'org_a' });
    expect(verifyPassport(t, KEYS, { now: at(1), providerOrgId: 'org_a' }).ok).toBe(true);
    expect(verifyPassport(t, KEYS, { now: at(1), providerOrgId: 'org_b' })).toEqual({ ok: false, code: 'WRONG_SCOPE' });
  });
  it('purpose mismatch, tampering and unknown key are refused', () => {
    expect(verifyPassport(sign(), KEYS, { now: at(1), providerOrgId: 'o', expectedPurpose: 'CHECK_IN' })).toEqual({ ok: false, code: 'WRONG_PURPOSE' });
    const parts = sign().split('.'); const body = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()); body.sub = 'kxs_other';
    const forged = [parts[0], Buffer.from(JSON.stringify(body)).toString('base64url'), parts[2]].join('.');
    expect(verifyPassport(forged, KEYS, { now: at(1), providerOrgId: 'o' })).toEqual({ ok: false, code: 'BAD_SIGNATURE' });
    expect(verifyPassport(sign(), [{ kid: 'zz', secret: 'secret-zz-0123456789' }], { now: at(1), providerOrgId: 'o' })).toEqual({ ok: false, code: 'UNKNOWN_KEY' });
    expect(verifyPassport('garbage', KEYS, { now: at(1), providerOrgId: 'o' })).toEqual({ ok: false, code: 'MALFORMED' });
  });
  it('rotation: a token signed with the older key still verifies while it is in the ring', () => {
    const old = issuePassportToken({ subjectRef: 'kxs_a', jti: 'j9', providerScope: 'ANY_ON_SCAN', purpose: 'CHECK_IN', now: NOW, ttlSeconds: 120 }, KEYS[1]!);
    expect(verifyPassport(old, KEYS, { now: at(5), providerOrgId: 'o' }).ok).toBe(true);
  });
  it('scope strings', () => { expect(validScope('ANY_ON_SCAN')).toBe(true); expect(validScope('org_alpha')).toBe(true); expect(validScope('a b')).toBe(false); expect(validScope('x')).toBe(false); });
});

describe('keyring (HEALTH_PASSPORT_KEYS)', () => {
  it('has a dev default only outside production; an absent key in production is an EMPTY ring (safe boot), never a dev key and never a throw', () => {
    expect(parseKeyring(undefined, false)).toHaveLength(1);
    expect(parseKeyring(undefined, true)).toEqual([]);
    expect(parseKeyring('  ', true)).toEqual([]);
  });
  it('safe boot: the factory logs ONE warning without values, and the guard answers 503 HEALTH_PASSPORT_KEYS_NOT_CONFIGURED only for an empty ring', () => {
    const saved = { k: process.env.HEALTH_PASSPORT_KEYS, n: process.env.NODE_ENV };
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      process.env.NODE_ENV = 'production'; delete process.env.HEALTH_PASSPORT_KEYS;
      const keys = passportKeysFactory();
      expect(keys).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain('HEALTH_PASSPORT_KEYS'); expect(String(warn.mock.calls[0]![0])).not.toMatch(/secret|kid/i);
      let err: { getStatus(): number; getResponse(): { code?: string } } | undefined;
      try { new PassportKeysGuard(keys).canActivate(); } catch (e) { err = e as never; }
      expect(err?.getStatus()).toBe(503); expect(JSON.stringify(err?.getResponse())).toContain('HEALTH_PASSPORT_KEYS_NOT_CONFIGURED');
      process.env.HEALTH_PASSPORT_KEYS = '[{"kid":"a","secret":"0123456789abcdef"}]'; warn.mockClear();
      const ok = passportKeysFactory();
      expect(ok).toHaveLength(1); expect(warn).not.toHaveBeenCalled(); expect(new PassportKeysGuard(ok).canActivate()).toBe(true);
      process.env.HEALTH_PASSPORT_KEYS = 'nope'; expect(() => passportKeysFactory()).toThrow(/valid JSON/); // a malformed ring still fails the boot
    } finally {
      if (saved.k === undefined) delete process.env.HEALTH_PASSPORT_KEYS; else process.env.HEALTH_PASSPORT_KEYS = saved.k;
      process.env.NODE_ENV = saved.n; warn.mockRestore();
    }
  });
  it('rejects malformed, short and duplicate keys', () => {
    expect(() => parseKeyring('nope', false)).toThrow(/valid JSON/);
    expect(() => parseKeyring('[]', false)).toThrow();
    expect(() => parseKeyring('[{"kid":"a","secret":"short"}]', false)).toThrow(/at least 16/);
    expect(() => parseKeyring('[{"kid":"a","secret":"0123456789abcdef"},{"kid":"a","secret":"0123456789abcdef"}]', false)).toThrow(/duplicate/);
    expect(parseKeyring('[{"kid":"a","secret":"0123456789abcdef"}]', true)).toEqual([{ kid: 'a', secret: '0123456789abcdef' }]);
  });
});

describe('guardian authority (canActFor over Dependant)', () => {
  const dep = { id: 'd1', guardianSub: 'g1', relationship: 'CHILD', expiresAt: new Date('2030-01-01'), deletedAt: null, createdAt: new Date('2026-01-01') };
  it('the guardian may; a stranger, a deleted or an expired dependant may not', () => {
    expect(guardianMayShare(dep, 'g1', NOW)).toEqual({ allowed: true, code: 'OK' });
    expect(guardianMayShare(dep, 'other', NOW).code).toBe('NOT_GUARDIAN');
    expect(guardianMayShare(null, 'g1', NOW).code).toBe('NOT_GUARDIAN');
    expect(guardianMayShare({ ...dep, deletedAt: new Date() }, 'g1', NOW).code).toBe('NOT_GUARDIAN');
    expect(guardianMayShare({ ...dep, expiresAt: new Date('2027-01-01') }, 'g1', NOW).code).toBe('GUARDIAN_ACCESS_EXPIRED');
  });
});

describe('field policy and projection', () => {
  const src = { nameEn: 'Amira Samy', nameAr: 'أميرة سامي', dateOfBirth: new Date('1990-05-17T00:00:00Z'), gender: 'FEMALE', phone: '+201000000001', market: 'EG', nationalId: '29005170101234' };
  it('defaults to name, dob, sex, phone; never the full national id unless the deployment allows it', () => {
    expect(sanitiseFields(undefined, false).allowed).toEqual(['name', 'dob', 'sex', 'phone']);
    expect(sanitiseFields(['nationalIdFull', 'name', 'bogus'], false)).toEqual({ allowed: ['name'], withheld: ['nationalIdFull'] });
    expect(sanitiseFields(['nationalIdFull'], true).allowed).toEqual(['nationalIdFull']);
  });
  it('releases only granted fields; national id as last 4 only', () => {
    const r = projectFields(src, ['name', 'nationalIdLast4'], undefined, false);
    expect(Object.keys(r.fields).sort()).toEqual(['name', 'nationalIdLast4']);
    expect(r.fields.nationalIdLast4).toBe('1234'); expect(JSON.stringify(r.fields)).not.toContain('29005170101234');
    expect(r.fields.name).toEqual({ ar: 'أميرة سامي', en: 'Amira Samy' });
  });
  it('a requested field that was not granted is reported, not released', () => {
    const r = projectFields(src, ['name'], ['name', 'phone', 'dob'], false);
    expect(r.released).toEqual(['name']); expect(r.notGranted).toEqual(['phone', 'dob']); expect(r.fields).not.toHaveProperty('phone');
  });
  it('a full national id in a grant is not released when the deployment forbids it', () => {
    expect(projectFields(src, ['nationalIdFull', 'dob'], undefined, false).fields).toEqual({ dob: '1990-05-17' });
    expect(projectFields(src, ['nationalIdFull'], undefined, true).fields).toEqual({ nationalIdFull: '29005170101234' });
  });
  it('phone is E.164; an unusable phone is absent, never guessed', () => {
    expect(projectFields({ ...src, phone: '01000000001' }, ['phone'], undefined, false).fields.phone).toBe('+201000000001');
    expect(projectFields({ ...src, phone: '123' }, ['phone'], undefined, false).fields).toEqual({});
  });
});

describe('kiorexPatientRef (pseudonym per provider)', () => {
  it('is stable for one provider and different across providers, products and dependants', () => {
    const a = kiorlyPatientRef('sub_1', null, 'org_a', 'CLINIC');
    expect(a).toBe(kiorlyPatientRef('sub_1', null, 'org_a', 'CLINIC'));
    expect(a).not.toBe(kiorlyPatientRef('sub_1', null, 'org_b', 'CLINIC'));
    expect(a).not.toBe(kiorlyPatientRef('sub_1', null, 'org_a', 'LAB'));
    expect(a).not.toBe(kiorlyPatientRef('sub_1', 'dep_1', 'org_a', 'CLINIC'));
    expect(a).not.toContain('sub_1');
  });
});

