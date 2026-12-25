import {
  WALLET_ADAPTER_LOCALES, WALLET_ADAPTER_MESSAGE_KEYS, WALLET_ADAPTER_MESSAGES, WALLET_ADAPTER_STRING_REVIEW_STATUS,
  WALLET_CERTIFICATE_ALERT_DAYS, WALLET_PROVIDER_FLAG_KEYS, WALLET_TEMPLATE_IDS,
  adapterConformanceProblems, createAppleIssuerAdapter, createGoogleIssuerAdapter, createHuaweiIssuerAdapter,
  createMemoryWalletStore, createWalletIssuanceService, walletAdapterMessage, walletCertificateAlert,
  type IssueRequest, type IssuerAdapter, type WalletActor, type WalletIssuerAdapterConfig, type WalletIssuerSkeletonKind,
} from './wallet-issuance-public';
import { walletIssuance } from '../entry/wallet-issuance';
import { createMemoryRateLimiter } from '../share-token/share-token-public';
import { counterRandom, PEPPER, patient } from './wallet-issuance.testkit.testutil';

const NOW = Date.parse('2026-12-25T12:00:00.000Z');
const DAY = 86_400_000;

const FACTORIES: Readonly<Record<WalletIssuerSkeletonKind, { factory: (cfg?: WalletIssuerAdapterConfig) => IssuerAdapter; device: 'ios' | 'android' | 'huawei' }>> = {
  apple: { factory: createAppleIssuerAdapter, device: 'ios' },
  google: { factory: createGoogleIssuerAdapter, device: 'android' },
  huawei: { factory: createHuaweiIssuerAdapter, device: 'huawei' },
};

const sample = (kind: WalletIssuerSkeletonKind, over: Partial<IssueRequest> = {}): IssueRequest => ({
  passId: 'wpa_test00000000000000001',
  ref: 'kq2_ref0000000000000000001',
  tenantId: 'ten_a',
  templateId: 'membership',
  templateVersion: 1,
  region: 'EG',
  deviceClass: FACTORIES[kind].device,
  revision: 1,
  expiresAt: NOW + 30 * DAY,
  fields: {},
  idempotencyKey: 'idem_sample_1',
  ...over,
});

describe('WN-03 skeleton describe/health and adapterConformanceProblems', () => {
  it.each(['apple', 'google', 'huawei'] as const)('%s conforms to adapterConformanceProblems with and without a sample probe', async (kind) => {
    for (const cfg of [
      {},
      { now: () => NOW },
      { issuerId: 'test-issuer-ref', certificateExpiresAtIso: '2027-06-01T00:00:00.000Z', kms: { sign: async () => 'never-called' }, now: () => NOW },
      { issuerId: 'test-issuer-ref', certificateExpiresAtIso: '2026-12-24T00:00:00.000Z', kms: { sign: async () => 'never-called' }, now: () => NOW, isEnabled: () => false },
      { isEnabled: () => { throw new Error('flag down'); } },
    ]) {
      const a = FACTORIES[kind].factory(cfg);
      expect(await adapterConformanceProblems(a, sample(kind))).toEqual([]);
      expect(await adapterConformanceProblems(a)).toEqual([]);
    }
  });

  it('describe is pure, exact device classes, empty regions, FIXTURE_TESTED evidence and no optional methods present', () => {
    for (const kind of ['apple', 'google', 'huawei'] as const) {
      const a = FACTORIES[kind].factory({ certificateExpiresAtIso: '2027-06-01T00:00:00.000Z' });
      const d = a.describe();
      expect(d).toEqual(a.describe());
      expect(d.evidence).toBe('FIXTURE_TESTED');
      expect(d.regions).toEqual([]);
      expect(d.deviceClasses).toEqual([FACTORIES[kind].device]);
      expect(d.signing.rotation).toBe('manual');
      expect(typeof a.update).toBe('undefined');
      expect(typeof a.revoke).toBe('undefined');
      expect(typeof a.status).toBe('undefined');
      for (const def of Object.values(d.types)) expect(def?.operations).toEqual(['issue']);
      if (kind === 'huawei') expect(Object.keys(d.types)).toEqual([]);
      else expect(Object.keys(d.types)).not.toContain('queue_ticket');
      expect(Object.isFrozen(d)).toBe(true);
    }
  });

  it('health is never configured and never leaks config, KMS or certificate text', async () => {
    const SECRETISH = 'SENTINEL-issuer-secret-account-991';
    for (const kind of ['apple', 'google', 'huawei'] as const) {
      const a = FACTORIES[kind].factory({
        issuerId: SECRETISH,
        certificateExpiresAtIso: '2027-06-01T00:00:00.000Z',
        kms: { sign: jest.fn(async () => SECRETISH) },
        now: () => NOW,
      });
      const h = await a.health();
      expect(h).toEqual({ configured: false, certificateDaysToExpiry: 157, evidence: 'FIXTURE_TESTED' });
      expect(JSON.stringify(h)).not.toContain(SECRETISH);
      expect(JSON.stringify(a.describe())).not.toContain(SECRETISH);
      expect(h.certificateDaysToExpiry).toBe(Math.floor((Date.parse('2027-06-01T00:00:00.000Z') - NOW) / DAY));
    }
  });

  it('entry barrel walletIssuance namespace exposes the three factories', () => {
    expect(typeof walletIssuance.createAppleIssuerAdapter).toBe('function');
    expect(typeof walletIssuance.createGoogleIssuerAdapter).toBe('function');
    expect(typeof walletIssuance.createHuaweiIssuerAdapter).toBe('function');
    expect(walletIssuance.WALLET_PROVIDER_FLAG_KEYS).toEqual({ apple: 'kuxf.wallet_apple', google: 'kuxf.wallet_google', huawei: 'kuxf.wallet_huawei' });
  });
});

describe('WN-03 issue() closed outcomes, never a provisioned or faked pass', () => {
  it('unconfigured returns NOT_CONFIGURED and never calls kms.sign or returns key material', async () => {
    const kmsSign = jest.fn(async () => 'SENTINEL-SIGNATURE-BYTES');
    for (const kind of ['apple', 'google', 'huawei'] as const) {
      const a = FACTORIES[kind].factory({ kms: { sign: kmsSign }, now: () => NOW });
      const r = await a.issue(sample(kind, { fields: { custom: 'SENTINEL-FIELD-VALUE-777' } }));
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error('never ok');
      expect(['NOT_CONFIGURED', 'UNSUPPORTED']).toContain(r.code);
      expect(JSON.stringify(r)).not.toContain('SENTINEL-SIGNATURE-BYTES');
      expect(JSON.stringify(r)).not.toContain('SENTINEL-FIELD-VALUE-777');
    }
    expect(kmsSign).not.toHaveBeenCalled();
  });

  it('wrong device class or web returns UNSUPPORTED DEVICE_CLASS_UNSUPPORTED', async () => {
    for (const kind of ['apple', 'google', 'huawei'] as const) {
      const otherDevice = kind === 'apple' ? 'android' : 'ios';
      expect(await FACTORIES[kind].factory().issue(sample(kind, { deviceClass: otherDevice }))).toEqual({ ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_CLASS_UNSUPPORTED' });
      expect(await FACTORIES[kind].factory().issue(sample(kind, { deviceClass: 'web' }))).toEqual({ ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_CLASS_UNSUPPORTED' });
    }
  });

  it('template outside declared types, queue_ticket and version 2 return UNSUPPORTED TEMPLATE_UNSUPPORTED', async () => {
    expect(await createAppleIssuerAdapter().issue(sample('apple', { templateId: 'queue_ticket' }))).toEqual({ ok: false, code: 'UNSUPPORTED', reason: 'TEMPLATE_UNSUPPORTED' });
    expect(await createGoogleIssuerAdapter().issue(sample('google', { templateId: 'membership', templateVersion: 2 }))).toEqual({ ok: false, code: 'UNSUPPORTED', reason: 'TEMPLATE_UNSUPPORTED' });
    expect(await createHuaweiIssuerAdapter().issue(sample('huawei'))).toEqual({ ok: false, code: 'UNSUPPORTED', reason: 'TEMPLATE_UNSUPPORTED' });
  });

  it('malformed request fields return INVALID without echoing input', async () => {
    const a = createAppleIssuerAdapter();
    expect(await a.issue(sample('apple', { region: 'eg' }))).toEqual({ ok: false, code: 'INVALID' });
    expect(await a.issue(sample('apple', { region: 'EGy' }))).toEqual({ ok: false, code: 'INVALID' });
    expect(await a.issue({ ...sample('apple'), templateId: 'not_a_template' as never })).toEqual({ ok: false, code: 'INVALID' });
    expect(await a.issue(null as unknown as IssueRequest)).toEqual({ ok: false, code: 'INVALID' });
  });

  it('kill switch callback false or throwing returns NOT_CONFIGURED PROVIDER_DISABLED', async () => {
    for (const cb of [() => false, () => { throw new Error('flag down'); }]) {
      const a = createAppleIssuerAdapter({ isEnabled: cb, issuerId: 'x', certificateExpiresAtIso: '2027-01-01T00:00:00.000Z', kms: { sign: async () => 'x' } });
      expect(await a.issue(sample('apple'))).toEqual({ ok: false, code: 'NOT_CONFIGURED', reason: 'PROVIDER_DISABLED' });
    }
  });

  it('expired, future-expiry boundary and invalid certificates return NOT_CONFIGURED with fixed reason codes', async () => {
    const base = { issuerId: 'fixture-issuer', kms: { sign: async () => 'x' }, now: () => NOW };
    expect(await createAppleIssuerAdapter({ ...base, certificateExpiresAtIso: '2026-12-24T11:59:59.000Z' }).issue(sample('apple'))).toEqual({ ok: false, code: 'NOT_CONFIGURED', reason: 'CERTIFICATE_EXPIRED' });
    expect(await createAppleIssuerAdapter({ ...base, certificateExpiresAtIso: '2026-12-25T12:00:00.000Z' }).issue(sample('apple'))).toEqual({ ok: false, code: 'NOT_CONFIGURED', reason: 'CERTIFICATE_EXPIRED' });
    expect(await createAppleIssuerAdapter({ ...base, certificateExpiresAtIso: 'not-a-date' }).issue(sample('apple'))).toEqual({ ok: false, code: 'NOT_CONFIGURED', reason: 'CERTIFICATE_INVALID' });
    expect(await createAppleIssuerAdapter({ ...base, certificateExpiresAtIso: '2026-12-26T12:00:00.000Z' }).issue(sample('apple'))).toEqual({ ok: false, code: 'NOT_CONFIGURED', reason: 'TRANSPORT_UNVERIFIED' });
    expect((await createAppleIssuerAdapter({ ...base, certificateExpiresAtIso: '2026-12-24T12:00:00.000Z' }).health()).certificateDaysToExpiry).toBe(-1);
  });
});

describe('certificate alert thresholds and localized strings', () => {
  it('alert thresholds follow 60/30/14/7 days and expired boundary', () => {
    expect(WALLET_CERTIFICATE_ALERT_DAYS).toEqual([60, 30, 14, 7]);
    expect(walletCertificateAlert(undefined)).toBe('missing');
    expect(walletCertificateAlert(Number.NaN)).toBe('missing');
    expect(walletCertificateAlert(61)).toBe('ok');
    expect(walletCertificateAlert(60)).toBe('alert_60');
    expect(walletCertificateAlert(30)).toBe('alert_30');
    expect(walletCertificateAlert(14)).toBe('alert_14');
    expect(walletCertificateAlert(7)).toBe('alert_7');
    expect(walletCertificateAlert(1)).toBe('alert_7');
    expect(walletCertificateAlert(0)).toBe('expired');
    expect(walletCertificateAlert(-2)).toBe('expired');
  });

  it('ar/en/fr/es strings complete, static, no placeholders, Latin digits only and English fallback', () => {
    expect(WALLET_ADAPTER_LOCALES).toEqual(['ar', 'en', 'fr', 'es']);
    expect(WALLET_ADAPTER_STRING_REVIEW_STATUS).toBe('MACHINE_DRAFT');
    for (const l of WALLET_ADAPTER_LOCALES) {
      for (const k of WALLET_ADAPTER_MESSAGE_KEYS) {
        const s = walletAdapterMessage(l, k);
        expect(s.length).toBeGreaterThan(10);
        expect(s).not.toContain('{');
        expect(s).not.toContain('}');
        expect(s).not.toMatch(/[٠-٩۰-۹]/);
        expect(s).toBe(WALLET_ADAPTER_MESSAGES[l][k]);
      }
    }
    expect(walletAdapterMessage('de', 'wallet_adapter.unavailable_title')).toBe(WALLET_ADAPTER_MESSAGES.en['wallet_adapter.unavailable_title']);
  });
});

describe('end-to-end through createWalletIssuanceService with WN-03 adapters', () => {
  const actor: WalletActor = patient('sub_1', 'ten_a');

  const buildService = (kind: WalletIssuerSkeletonKind, switches?: { isEnabled?: () => boolean; isProviderEnabled?: (p: string) => boolean }) => {
    let nowT = NOW;
    const store = createMemoryWalletStore();
    const adapter = FACTORIES[kind].factory({ now: () => nowT });
    const limiter = createMemoryRateLimiter(() => nowT);
    const svc = createWalletIssuanceService({
      store,
      adapters: [adapter],
      authorizer: { canIssue: async () => true },
      limiter,
      pepper: PEPPER,
      now: () => nowT,
      randomBytes: counterRandom(),
      ...switches,
    });
    return { svc, store, advance: (ms: number) => { nowT += ms; } };
  };

  it.each([
    ['apple', 'ios'], ['google', 'android'], ['huawei', 'huawei'],
  ] as const)('%s create -> authorize -> sign falls back to in_app_code UNSUPPORTED and never stores a fake pass or artifact', async (kind, deviceClass) => {
    const { svc, store } = buildService(kind);
    const pass = await svc.create({ actor, idempotencyKey: `idem_${kind}_1`, subjectRef: 'sub_1', templateId: 'membership', provider: kind, region: 'EG', deviceClass });
    await svc.authorize(pass.passId, actor);
    const signed = await svc.sign(pass.passId, actor);
    expect(signed.kind).toBe('in_app_code');
    if (signed.kind !== 'in_app_code') throw new Error('expected in_app_code');
    expect(signed.reason).toBe('UNSUPPORTED');
    expect(signed.code).toBe(pass.ref);
    expect(signed.code.startsWith('kq2_')).toBe(true);
    const rec = await store.getPass(pass.passId);
    expect(rec?.state).toBe('AUTHORIZED');
    expect(rec?.artifact).toBeNull();
    expect(JSON.stringify(signed)).not.toContain('artifact');
    const matrix = await svc.capabilityMatrix();
    expect(matrix).toHaveLength(1);
    expect(matrix[0]).toMatchObject({ provider: kind, enabled: true });
    expect(matrix[0]!.capabilities.regions).toEqual([]);
    expect(matrix[0]!.capabilities.evidence).toBe('FIXTURE_TESTED');
  });

  it('provider kill switch isProviderEnabled false yields in_app_code KILL_SWITCH and capabilityMatrix enabled false', async () => {
    const { svc } = buildService('apple', { isProviderEnabled: (p) => p !== 'apple' });
    const pass = await svc.create({ actor, idempotencyKey: 'idem_sw_1', subjectRef: 'sub_1', templateId: 'membership', provider: 'apple', region: 'EG', deviceClass: 'ios' });
    await svc.authorize(pass.passId, actor);
    const s = await svc.sign(pass.passId, actor);
    expect(s).toMatchObject({ kind: 'in_app_code', reason: 'KILL_SWITCH' });
    const matrix = await svc.capabilityMatrix();
    expect(matrix[0]!.enabled).toBe(false);
  });

  it('update on a seeded ACTIVE pass without adapter update method answers UNSUPPORTED replaceInstead true', async () => {
    const { svc, store } = buildService('apple');
    const seed = {
      passId: 'wpa_' + 'a'.repeat(26), ref: 'kq2_' + 'b'.repeat(26), tenantId: 'ten_a', subjectRef: 'sub_1', templateId: 'membership' as const,
      templateVersion: 1, provider: 'apple', region: 'EG', deviceClass: 'ios' as const, state: 'ACTIVE' as const, revision: 2, distribution: 'wallet' as const,
      fields: {}, createdAt: NOW - 1000, expiresAt: NOW + DAY, createdBy: 'act_sub_1', idempotencyKey: 'seed_idem_1', requestHash: 'rh', artifact: 'prior-artifact-ref',
      providerVoid: 'NONE' as const, replacedByRef: null, endedReason: null, correlationId: 'cor_1',
    };
    expect(await store.commit({ writes: [{ record: seed, expected: null }], events: [], audit: [] })).toBe(true);
    const out = await svc.update(seed.passId, { tenantId: 'ten_a', actorId: 'sys', role: 'SYSTEM', consent: true }, { fields: {} });
    expect(out).toEqual({ ok: false, code: 'UNSUPPORTED', reason: 'UNSUPPORTED', replaceInstead: true });
    expect((await store.getPass(seed.passId))?.revision).toBe(2);
  });

  it('revoke, revocation list and point-of-use check keep working with all kill switches OFF after sign fallback', async () => {
    let switchesOn = true;
    const { svc, store } = buildService('apple', { isEnabled: () => switchesOn, isProviderEnabled: () => switchesOn });
    const pass = await svc.create({ actor, idempotencyKey: 'idem_rev_1', subjectRef: 'sub_1', templateId: 'membership', provider: 'apple', region: 'EG', deviceClass: 'ios' });
    await svc.authorize(pass.passId, actor);
    const s = await svc.sign(pass.passId, actor);
    expect(s.kind).toBe('in_app_code');
    switchesOn = false;

    const out = await svc.revoke(pass.passId, actor, 'CONSENT_WITHDRAWN');
    expect(out.pass.state).toBe('REVOKED');
    expect(out.providerVoid).toBe('NONE');
    expect((await store.getPass(pass.passId))?.state).toBe('REVOKED');
    expect(await store.isRevoked('ten_a', pass.ref)).toBe(true);
    expect((await svc.check('ten_a', pass.ref)).valid).toBe(false);
    expect((await svc.revocations({ tenantId: 'ten_a', actorId: 'sys', role: 'SYSTEM' }, 0, 10)).length).toBeGreaterThanOrEqual(1);
    expect(WALLET_TEMPLATE_IDS.length).toBeGreaterThan(0);
  });

  it('revoke on a seeded wallet-distributed ACTIVE pass with all kill switches OFF records providerVoid UNSUPPORTED and local REVOKED', async () => {
    let switchesOn = true;
    const { svc, store } = buildService('google', { isEnabled: () => switchesOn, isProviderEnabled: () => switchesOn });
    switchesOn = false;
    const seed = {
      passId: 'wpa_' + 'c'.repeat(26), ref: 'kq2_' + 'd'.repeat(26), tenantId: 'ten_a', subjectRef: 'sub_1', templateId: 'membership' as const,
      templateVersion: 1, provider: 'google', region: 'EG', deviceClass: 'android' as const, state: 'ACTIVE' as const, revision: 3, distribution: 'wallet' as const,
      fields: {}, createdAt: NOW - 2000, expiresAt: NOW + DAY, createdBy: 'act_other', idempotencyKey: 'seed_idem_2', requestHash: 'rh2', artifact: 'dist-ref',
      providerVoid: 'NONE' as const, replacedByRef: null, endedReason: null, correlationId: 'cor_2',
    };
    expect(await store.commit({ writes: [{ record: seed, expected: null }], events: [], audit: [] })).toBe(true);
    const out = await svc.revoke(seed.passId, actor, 'CONSENT_WITHDRAWN');
    expect(out.pass.state).toBe('REVOKED');
    expect(out.providerVoid).toBe('UNSUPPORTED');
    expect(await store.isRevoked('ten_a', seed.ref)).toBe(true);
    expect((await svc.check('ten_a', seed.ref)).valid).toBe(false);
  });

});
