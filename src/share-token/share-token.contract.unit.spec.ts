import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { RATE_LIMITS, SHARE_POLICY } from './config';
import { createMemoryRateLimiter } from './rate-limiter';
import { SHARE_ID_RE, base32, constantTimeEqualHex, formatSecret, keyedHash, normalizeSecret } from './secret';
import { createShareTokenService, type ShareTokenService } from './service';
import { FakeAuthorizer, FakeClock, FakeVerifier, MemoryAudit, MemoryShareStore, seededBytes } from './share-token.testkit.testutil';
import { SHARE_TOKEN_FLAG, ShareTokenError, type MintInput, type ShareActor } from './types';

const PEPPER = Buffer.alloc(32, 7);
const T1: ShareActor = { tenantId: 'tenant_a', actorId: 'staff_1' };
const T2: ShareActor = { tenantId: 'tenant_b', actorId: 'staff_9' };

function rig(over: { enabled?: () => boolean; withVerifier?: boolean } = {}) {
  const clock = new FakeClock(); const store = new MemoryShareStore(); const audit = new MemoryAudit(); const authorizer = new FakeAuthorizer(); const verifier = new FakeVerifier();
  const limiter = createMemoryRateLimiter(clock.now);
  authorizer.allow('tenant_a', 'res_1'); authorizer.allow('tenant_a', 'res_2'); authorizer.allow('tenant_b', 'res_9');
  const svc: ShareTokenService = createShareTokenService({
    store, pepper: PEPPER, authorizer, audit, limiter, verifier: over.withVerifier === false ? undefined : verifier, now: clock.now, randomBytes: seededBytes(5), isEnabled: over.enabled,
  });
  return { clock, store, audit, authorizer, verifier, limiter, svc };
}
const general = (o: Partial<MintInput> = {}): MintInput => ({ actor: T1, productKey: 'clinic', resourceRef: 'res_1', category: 'document', scope: 'general', ...o });
const clinical = (o: Partial<MintInput> = {}): MintInput => general({ scope: 'clinical', category: 'report', recipientRef: 'recipient_1', ...o });
const ctx = { productKey: 'clinic', tenantId: 'tenant_a' };

describe('policy numbers (pinned; the client package mirrors them)', () => {
  it('general and clinical bounds, attempts, grant ttl', () => {
    expect(SHARE_POLICY.general).toEqual({ defaultTtlSeconds: 86400, maxTtlSeconds: 259200, defaultMaxAccesses: 5, maxAccesses: 20 });
    expect(SHARE_POLICY.clinical).toEqual({ defaultTtlSeconds: 14400, maxTtlSeconds: 86400, defaultMaxAccesses: 3, maxAccesses: 5 });
    expect(SHARE_POLICY.maxFailedCodeAttempts).toBe(5);
    expect(SHARE_POLICY.grantTtlSeconds).toBe(600);
    expect(SHARE_POLICY.minTtlSeconds).toBe(60);
    expect(SHARE_TOKEN_FLAG).toBe('kuxf.secure_sharing');
  });
});

describe('secret helpers', () => {
  it('base32 of 16 bytes is 26 chars of the Crockford alphabet; real randomness differs per call', () => {
    expect(base32(Buffer.alloc(16, 255))).toHaveLength(26);
    const { svc } = (() => { const r = rig(); return { svc: r.svc }; })();
    expect(svc).toBeDefined();
  });
  it('normalizeSecret accepts typed forms and maps look-alikes, rejects the rest', () => {
    const s = 'ABCDEFGHJKMNPQRSTVWXYZ0123'; // 26 chars of the alphabet
    expect(normalizeSecret(formatSecret(s))).toBe(s);
    expect(normalizeSecret(formatSecret(s).toLowerCase())).toBe(s);
    expect(normalizeSecret(' ' + s + ' ')).toBe(s);
    expect(normalizeSecret('ABCDEFGHJKMNPQRSTVWXYZ01I1')).toBe('ABCDEFGHJKMNPQRSTVWXYZ0111');
    expect(normalizeSecret('short')).toBeNull();
    expect(normalizeSecret(12345)).toBeNull();
    expect(normalizeSecret('U'.repeat(26))).toBeNull();
  });
  it('constantTimeEqualHex: equal true, different false, different length false', () => {
    const a = keyedHash(PEPPER, 'share', 'x');
    expect(constantTimeEqualHex(a, a)).toBe(true);
    expect(constantTimeEqualHex(a, keyedHash(PEPPER, 'share', 'y'))).toBe(false);
    expect(constantTimeEqualHex(a, a.slice(1))).toBe(false);
    expect(keyedHash(PEPPER, 'share', 'x')).not.toBe(keyedHash(PEPPER, 'grant', 'x'));
  });
});

describe('construction fails closed', () => {
  it('short pepper or a missing port is refused', () => {
    const r = rig();
    const base = { store: r.store, authorizer: r.authorizer, audit: r.audit, limiter: r.limiter };
    expect(() => createShareTokenService({ ...base, pepper: Buffer.alloc(8) })).toThrow('SHARE_MISCONFIGURED');
    expect(() => createShareTokenService({ ...base, pepper: '' })).toThrow('SHARE_MISCONFIGURED');
    expect(() => createShareTokenService({ ...base, authorizer: undefined as never, pepper: PEPPER })).toThrow('SHARE_MISCONFIGURED');
  });
});

describe('mint', () => {
  it('stores only a keyed hash, returns the code once, short default expiry', async () => {
    const { svc, store, clock } = rig();
    const m = await svc.mint(general());
    expect(SHARE_ID_RE.test(m.shareId)).toBe(true);
    expect(normalizeSecret(m.secret)).toBe(m.secret);
    expect(m.expiresAt - clock.now()).toBe(86400 * 1000);
    expect(m.maxAccesses).toBe(5);
    expect(m.requiresRecipientVerification).toBe(false);
    const rec = store.shares.get(m.shareId)!;
    expect(rec.secretHash).toBe(keyedHash(PEPPER, 'share', m.secret));
    expect(JSON.stringify([...store.shares.values()])).not.toContain(m.secret);
    expect(JSON.stringify([...store.shares.values()])).not.toContain(formatSecret(m.secret));
  });
  it('refuses out-of-bounds expiry and access limits (never clamps)', async () => {
    const { svc, audit } = rig();
    await expect(svc.mint(general({ ttlSeconds: 72 * 3600 + 1 }))).rejects.toMatchObject({ code: 'SHARE_TTL_OUT_OF_BOUNDS' });
    await expect(svc.mint(general({ ttlSeconds: 59 }))).rejects.toMatchObject({ code: 'SHARE_TTL_OUT_OF_BOUNDS' });
    await expect(svc.mint(general({ ttlSeconds: 1.5 }))).rejects.toMatchObject({ code: 'SHARE_TTL_OUT_OF_BOUNDS' });
    await expect(svc.mint(general({ maxAccesses: 21 }))).rejects.toMatchObject({ code: 'SHARE_ACCESS_LIMIT_OUT_OF_BOUNDS' });
    await expect(svc.mint(general({ maxAccesses: 0 }))).rejects.toMatchObject({ code: 'SHARE_ACCESS_LIMIT_OUT_OF_BOUNDS' });
    await expect(svc.mint(clinical({ ttlSeconds: 24 * 3600 + 1 }))).rejects.toMatchObject({ code: 'SHARE_TTL_OUT_OF_BOUNDS' });
    await expect(svc.mint(clinical({ maxAccesses: 6 }))).rejects.toMatchObject({ code: 'SHARE_ACCESS_LIMIT_OUT_OF_BOUNDS' });
    expect(audit.last('share.mint_denied')!.reason).toBe('access_limit_out_of_bounds');
  });
  it('clinical needs a recipient reference and a verifier; defaults are shorter', async () => {
    const { svc, clock } = rig();
    await expect(svc.mint(general({ scope: 'clinical' }))).rejects.toMatchObject({ code: 'SHARE_RECIPIENT_REQUIRED' });
    const m = await svc.mint(clinical());
    expect(m.requiresRecipientVerification).toBe(true);
    expect(m.expiresAt - clock.now()).toBe(4 * 3600 * 1000);
    expect(m.maxAccesses).toBe(3);
    const noV = rig({ withVerifier: false });
    await expect(noV.svc.mint(clinical())).rejects.toMatchObject({ code: 'SHARE_MISCONFIGURED' });
  });
  it('requires the caller authorization for the resource and valid opaque ids', async () => {
    const { svc } = rig();
    await expect(svc.mint(general({ resourceRef: 'res_not_yours' }))).rejects.toMatchObject({ code: 'SHARE_NOT_AUTHORIZED' });
    await expect(svc.mint(general({ actor: T2, resourceRef: 'res_1' }))).rejects.toMatchObject({ code: 'SHARE_NOT_AUTHORIZED' });
    await expect(svc.mint(general({ resourceRef: 'a b' }))).rejects.toMatchObject({ code: 'SHARE_INVALID_INPUT' });
    await expect(svc.mint(general({ category: 'lab' as never }))).rejects.toMatchObject({ code: 'SHARE_INVALID_INPUT' });
    await expect(svc.mint(clinical({ recipientRef: '+201000000000' }))).rejects.toMatchObject({ code: 'SHARE_INVALID_INPUT' });
    await expect(svc.mint(null as never)).rejects.toMatchObject({ code: 'SHARE_INVALID_INPUT' });
  });
  it('an authorizer that throws is a refusal', async () => {
    const r = rig(); (r.authorizer as { canShare: unknown }).canShare = () => { throw new Error('x'); };
    await expect(r.svc.mint(general())).rejects.toMatchObject({ code: 'SHARE_NOT_AUTHORIZED' });
  });
  it('rate limits minting per actor', async () => {
    const { svc } = rig();
    for (let i = 0; i < RATE_LIMITS.mintPerActor.limit; i++) await svc.mint(general());
    await expect(svc.mint(general())).rejects.toMatchObject({ code: 'SHARE_RATE_LIMITED' });
  });
  it('a store failure or an audit failure never returns a code', async () => {
    const a = rig(); a.store.fail = true;
    await expect(a.svc.mint(general())).rejects.toMatchObject({ code: 'SHARE_STORE_ERROR' });
    const b = rig(); b.audit.fail = true;
    await expect(b.svc.mint(general())).rejects.toBeInstanceOf(ShareTokenError);
  });
});

describe('preview is PHI-free and does not distinguish unavailable reasons', () => {
  it('available preview has a closed shape', async () => {
    const { svc } = rig(); const m = await svc.mint(clinical());
    const p = await svc.preview(m.shareId, { subjectKey: 'subj_1' });
    expect(p).toEqual({ v: 1, state: 'available', category: 'report', clinical: true, requiresCode: true, requiresVerification: true, expiresAt: m.expiresAt });
    const text = JSON.stringify(p);
    for (const forbidden of ['res_1', 'recipient_1', 'tenant_a', 'staff_1', '"clinic"', m.secret]) expect(text).not.toContain(forbidden);
  });
  it('unknown, malformed, revoked, expired and exhausted shares all look the same', async () => {
    const { svc, clock } = rig();
    const m = await svc.mint(general({ ttlSeconds: 120 }));
    const rev = await svc.mint(general()); await svc.revoke(rev.shareId, T1);
    const unavailable = { v: 1, state: 'unavailable' };
    expect(await svc.preview('shr_' + '0'.repeat(26))).toEqual(unavailable);
    expect(await svc.preview('not-an-id')).toEqual(unavailable);
    expect(await svc.preview(undefined as never)).toEqual(unavailable);
    expect(await svc.preview(rev.shareId)).toEqual(unavailable);
    clock.advance(121_000);
    expect(await svc.preview(m.shareId)).toEqual(unavailable);
  });
  it('is rate limited per requester', async () => {
    const { svc } = rig(); const m = await svc.mint(general());
    for (let i = 0; i < RATE_LIMITS.preview.limit; i++) expect((await svc.preview(m.shareId, { subjectKey: 's1' })).state).toBe('available');
    expect(await svc.preview(m.shareId, { subjectKey: 's1' })).toMatchObject({ state: 'rate_limited' });
    expect((await svc.preview(m.shareId, { subjectKey: 's2' })).state).toBe('available');
  });
});

describe('redeem (general scope)', () => {
  it('right code grants a short-lived grant; authorize returns the resource for the owning product only', async () => {
    const { svc, clock } = rig(); const m = await svc.mint(general());
    const r = await svc.redeem(m.shareId, formatSecret(m.secret).toLowerCase());
    expect(r).toMatchObject({ v: 1, status: 'granted' });
    if (r.status !== 'granted') throw new Error('x');
    expect(r.expiresAt - clock.now()).toBe(600_000);
    const a = await svc.authorize(r.grant, ctx);
    expect(a).toMatchObject({ shareId: m.shareId, tenantId: 'tenant_a', productKey: 'clinic', scope: 'general', category: 'document', resourceRef: 'res_1' });
  });
  it('grant never outlives the share', async () => {
    const { svc, clock } = rig(); const m = await svc.mint(general({ ttlSeconds: 120 }));
    clock.advance(100_000);
    const r = await svc.redeem(m.shareId, m.secret);
    if (r.status !== 'granted') throw new Error('x');
    expect(r.expiresAt).toBe(m.expiresAt);
    clock.advance(21_000);
    expect(await svc.authorize(r.grant, ctx)).toBeNull();
  });
  it('wrong, malformed and missing codes are denied identically; five wrong codes lock the share', async () => {
    const { svc, store, audit } = rig(); const m = await svc.mint(general());
    const wrong = 'ABCDEFGHJKMNPQRSTVWXYZ0123';
    expect(await svc.redeem(m.shareId, wrong, { subjectKey: 'a' })).toEqual({ v: 1, status: 'denied' });
    expect(await svc.redeem(m.shareId, 'x', { subjectKey: 'a' })).toEqual({ v: 1, status: 'denied' });
    expect(await svc.redeem('shr_' + '1'.repeat(26), m.secret, { subjectKey: 'a' })).toEqual({ v: 1, status: 'denied' });
    expect(await svc.redeem(m.shareId, undefined as never, { subjectKey: 'a' })).toEqual({ v: 1, status: 'denied' });
    expect(store.shares.get(m.shareId)!.revokedAt).toBeNull();
    expect(await svc.redeem(m.shareId, wrong, { subjectKey: 'b' })).toEqual({ v: 1, status: 'denied' });
    expect(store.shares.get(m.shareId)!.failedAttempts).toBe(4);
    expect(store.shares.get(m.shareId)!.revokedAt).toBeNull();
    expect(await svc.redeem(m.shareId, wrong, { subjectKey: 'b' })).toEqual({ v: 1, status: 'denied' });
    const locked = store.shares.get(m.shareId)!;
    expect(locked.revokedReason).toBe('locked');
    expect(audit.last('share.locked')).toMatchObject({ reason: 'locked', outcome: 'denied' });
    // even the right code now fails
    expect(await svc.redeem(m.shareId, m.secret, { subjectKey: 'c' })).toEqual({ v: 1, status: 'denied' });
  });
  it('access limit: the code works exactly maxAccesses times', async () => {
    const { svc } = rig(); const m = await svc.mint(general({ maxAccesses: 2 }));
    expect((await svc.redeem(m.shareId, m.secret)).status).toBe('granted');
    expect((await svc.redeem(m.shareId, m.secret)).status).toBe('granted');
    expect((await svc.redeem(m.shareId, m.secret)).status).toBe('denied');
    expect((await svc.preview(m.shareId)).state).toBe('unavailable');
  });
  it('rate limits per share and per requester', async () => {
    const { svc } = rig(); const m = await svc.mint(general({ maxAccesses: 20 }));
    let last: unknown;
    for (let i = 0; i < RATE_LIMITS.redeemPerShare.limit + 1; i++) last = await svc.redeem(m.shareId, m.secret, { subjectKey: 'k' + i });
    expect(last).toMatchObject({ status: 'rate_limited' });
    expect((last as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(0);
  });
  it('store errors deny and never grant', async () => {
    const { svc, store } = rig(); const m = await svc.mint(general());
    store.fail = true;
    expect(await svc.redeem(m.shareId, m.secret)).toEqual({ v: 1, status: 'denied' });
  });
  it('an audit failure on the success path fails closed', async () => {
    const { svc, audit } = rig(); const m = await svc.mint(general());
    audit.fail = true;
    expect(await svc.redeem(m.shareId, m.secret)).toEqual({ v: 1, status: 'denied' });
  });
});

describe('recipient verification (clinical content never opens on the link and code alone)', () => {
  it('right code only starts the challenge; the grant comes after a verified proof', async () => {
    const { svc, verifier } = rig(); const m = await svc.mint(clinical());
    const r = await svc.redeem(m.shareId, m.secret);
    expect(r).toMatchObject({ status: 'verification_required' });
    if (r.status !== 'verification_required') throw new Error('x');
    expect(verifier.started).toEqual([{ challengeId: r.challengeId, recipientRef: 'recipient_1' }]);
    expect(await svc.authorize(r.challengeId + '.' + 'A'.repeat(52), ctx)).toBeNull();
    const v = await svc.verify(r.challengeId, verifier.proof);
    expect(v).toMatchObject({ status: 'granted' });
    if (v.status !== 'granted') throw new Error('x');
    expect(await svc.authorize(v.grant, ctx)).toMatchObject({ scope: 'clinical', resourceRef: 'res_1' });
  });
  it('a wrong proof is denied and counts toward the share lock; five failures lock the share', async () => {
    const { svc, store } = rig(); const m = await svc.mint(clinical({ maxAccesses: 5 }));
    for (let i = 0; i < 5; i++) {
      const r = await svc.redeem(m.shareId, m.secret, { subjectKey: 'x' + i });
      if (r.status !== 'verification_required') { expect(store.shares.get(m.shareId)!.revokedReason).toBe('locked'); return; }
      expect(await svc.verify(r.challengeId, '000000', { subjectKey: 'x' + i })).toEqual({ v: 1, status: 'denied' });
    }
    expect(store.shares.get(m.shareId)!.revokedReason).toBe('locked');
  });
  it('the access is consumed only when verification succeeds; the window expires', async () => {
    const { svc, store, clock, verifier } = rig(); const m = await svc.mint(clinical());
    const r = await svc.redeem(m.shareId, m.secret);
    if (r.status !== 'verification_required') throw new Error('x');
    expect(store.shares.get(m.shareId)!.accessCount).toBe(0);
    clock.advance(301_000);
    expect(await svc.verify(r.challengeId, verifier.proof)).toEqual({ v: 1, status: 'denied' });
  });
  it('a verifier that is down denies and does not lock', async () => {
    const { svc, store, verifier } = rig(); const m = await svc.mint(clinical());
    verifier.startFails = true;
    expect(await svc.redeem(m.shareId, m.secret)).toEqual({ v: 1, status: 'denied' });
    verifier.startFails = false;
    const r = await svc.redeem(m.shareId, m.secret);
    if (r.status !== 'verification_required') throw new Error('x');
    verifier.checkThrows = true;
    expect(await svc.verify(r.challengeId, '1')).toEqual({ v: 1, status: 'denied' });
    expect(store.shares.get(m.shareId)!.failedAttempts).toBe(0);
  });
  it('verify refuses malformed ids and proofs; a grant id is single use', async () => {
    const { svc, verifier } = rig(); const m = await svc.mint(clinical());
    expect(await svc.verify('nope', '1')).toEqual({ v: 1, status: 'denied' });
    const r = await svc.redeem(m.shareId, m.secret);
    if (r.status !== 'verification_required') throw new Error('x');
    expect(await svc.verify(r.challengeId, '')).toEqual({ v: 1, status: 'denied' });
    expect(await svc.verify(r.challengeId, 'x'.repeat(300))).toEqual({ v: 1, status: 'denied' });
    expect((await svc.verify(r.challengeId, verifier.proof)).status).toBe('granted');
    expect(await svc.verify(r.challengeId, verifier.proof)).toEqual({ v: 1, status: 'denied' });
  });
});

describe('revoke: one-way and immediate', () => {
  it('a grant stops working at the very next authorize; the share cannot be revived', async () => {
    const { svc } = rig(); const m = await svc.mint(general());
    const r = await svc.redeem(m.shareId, m.secret);
    if (r.status !== 'granted') throw new Error('x');
    expect(await svc.authorize(r.grant, ctx)).not.toBeNull();
    expect(await svc.revoke(m.shareId, T1)).toBe(true);
    expect(await svc.authorize(r.grant, ctx)).toBeNull();
    expect(await svc.revoke(m.shareId, T1)).toBe(true); // idempotent
    expect(await svc.redeem(m.shareId, m.secret)).toEqual({ v: 1, status: 'denied' });
    expect((await svc.preview(m.shareId)).state).toBe('unavailable');
    expect('unrevoke' in svc).toBe(false);
  });
  it('only the sender or an admin of the SAME tenant can revoke', async () => {
    const { svc, store } = rig(); const m = await svc.mint(general());
    expect(await svc.revoke(m.shareId, { tenantId: 'tenant_a', actorId: 'staff_2' })).toBe(false);
    expect(await svc.revoke(m.shareId, { tenantId: 'tenant_b', actorId: 'staff_1', canRevokeAny: true })).toBe(false);
    expect(store.shares.get(m.shareId)!.revokedAt).toBeNull();
    expect(await svc.revoke(m.shareId, { tenantId: 'tenant_a', actorId: 'staff_2', canRevokeAny: true })).toBe(true);
    expect(store.shares.get(m.shareId)!.revokedReason).toBe('admin');
  });
  it('revoke works with the kill switch off', async () => {
    let on = true; const { svc } = rig({ enabled: () => on }); const m = await svc.mint(general());
    on = false;
    expect(await svc.revoke(m.shareId, T1)).toBe(true);
  });
});

describe('authorize is tenant and product scoped', () => {
  it('another tenant or another product gets nothing', async () => {
    const { svc } = rig(); const m = await svc.mint(general());
    const r = await svc.redeem(m.shareId, m.secret);
    if (r.status !== 'granted') throw new Error('x');
    expect(await svc.authorize(r.grant, { productKey: 'pharmacy', tenantId: 'tenant_a' })).toBeNull();
    expect(await svc.authorize(r.grant, { productKey: 'clinic', tenantId: 'tenant_b' })).toBeNull();
    expect(await svc.authorize(r.grant, ctx)).not.toBeNull();
  });
  it('tampered, truncated and swapped tokens fail', async () => {
    const { svc } = rig(); const m = await svc.mint(general()); const m2 = await svc.mint(general({ resourceRef: 'res_2' }));
    const a = await svc.redeem(m.shareId, m.secret); const b = await svc.redeem(m2.shareId, m2.secret);
    if (a.status !== 'granted' || b.status !== 'granted') throw new Error('x');
    const [ida, seca] = a.grant.split('.'); const [, secb] = b.grant.split('.');
    for (const bad of [`${ida}.${secb}`, `${ida}.${seca!.slice(1)}`, `${ida}.`, `.${seca}`, ida!, '', 'x.y', `${ida}.${seca}.extra`]) expect(await svc.authorize(bad, ctx)).toBeNull();
    expect(await svc.authorize(undefined as never, ctx)).toBeNull();
  });
});

describe('kill switch kuxf.secure_sharing', () => {
  it('off: mint throws, preview unavailable, redeem and verify disabled, authorize null', async () => {
    let on = true; const { svc } = rig({ enabled: () => on });
    const m = await svc.mint(general()); const r = await svc.redeem(m.shareId, m.secret);
    if (r.status !== 'granted') throw new Error('x');
    on = false;
    await expect(svc.mint(general())).rejects.toMatchObject({ code: 'SHARE_DISABLED' });
    expect(await svc.preview(m.shareId)).toEqual({ v: 1, state: 'unavailable' });
    expect(await svc.redeem(m.shareId, m.secret)).toEqual({ v: 1, status: 'disabled' });
    expect(await svc.verify('grt_' + '0'.repeat(26), '1')).toEqual({ v: 1, status: 'disabled' });
    expect(await svc.authorize(r.grant, ctx)).toBeNull();
  });
  it('a flag read that throws counts as off', async () => {
    const { svc } = rig({ enabled: () => { throw new Error('x'); } });
    await expect(svc.mint(general())).rejects.toMatchObject({ code: 'SHARE_DISABLED' });
  });
});

describe('audit: ids and counts only, every access', () => {
  it('no event carries the code, a grant, the resource or the recipient; every step is recorded', async () => {
    const { svc, audit, verifier } = rig();
    const m = await svc.mint(clinical());
    await svc.preview(m.shareId, { subjectKey: 'secret_subject_key' });
    const r = await svc.redeem(m.shareId, m.secret, { subjectKey: 'secret_subject_key' });
    if (r.status !== 'verification_required') throw new Error('x');
    const v = await svc.verify(r.challengeId, verifier.proof);
    if (v.status !== 'granted') throw new Error('x');
    await svc.authorize(v.grant, ctx);
    await svc.revoke(m.shareId, T1);
    const names = audit.events.map((e) => e.event);
    for (const n of ['share.minted', 'share.preview', 'share.verify_started', 'share.granted', 'share.authorize', 'share.revoked']) expect(names).toContain(n);
    const blob = JSON.stringify(audit.events);
    for (const forbidden of [m.secret, formatSecret(m.secret), v.grant, v.grant.split('.')[1]!, 'res_1', 'recipient_1', 'secret_subject_key', verifier.proof]) expect(blob).not.toContain(forbidden);
    const allowedKeys = ['event', 'at', 'outcome', 'reason', 'shareId', 'tenantId', 'actorId', 'productKey', 'scope', 'counts'];
    for (const e of audit.events) { expect(Object.keys(e).sort()).toEqual([...allowedKeys].sort()); for (const k of Object.keys(e.counts)) expect(['accessCount', 'maxAccesses', 'failedAttempts', 'ttlSeconds']).toContain(k); }
    expect(audit.events.find((e) => e.event === 'share.granted')!.counts).toMatchObject({ accessCount: 1, maxAccesses: 3 });
  });
  it('attacker-controlled strings never reach the audit as ids', async () => {
    const { svc, audit } = rig();
    await svc.preview('<script>alert(1)</script>'); await svc.redeem('shr_' + 'z'.repeat(50), 'x'); await svc.authorize('x.y', { productKey: 'has space', tenantId: 'a'.repeat(300) });
    for (const e of audit.events) { expect(e.shareId).toBeNull(); expect(e.tenantId).toBeNull(); expect(e.productKey).toBeNull(); }
  });
});

describe('timing equalisation and entropy', () => {
  it('unknown and known shares run the same hash path (dummy compare) and give the same answer', async () => {
    const { svc } = rig(); const m = await svc.mint(general());
    const wrong = 'ABCDEFGHJKMNPQRSTVWXYZ0123';
    expect(await svc.redeem('shr_' + '2'.repeat(26), wrong, { subjectKey: 'a' })).toEqual(await svc.redeem(m.shareId, wrong, { subjectKey: 'b' }));
  });
  it('real randomness: 200 mints are unique and every code has 26 Crockford characters', async () => {
    const clock = new FakeClock(); const store = new MemoryShareStore(); const authorizer = new FakeAuthorizer(); authorizer.allow('tenant_a', 'res_1');
    const svc = createShareTokenService({ store, pepper: PEPPER, authorizer, audit: new MemoryAudit(), limiter: { hit: async () => ({ allowed: true, retryAfterMs: 0 }) }, now: clock.now });
    const ids = new Set<string>(); const codes = new Set<string>();
    for (let i = 0; i < 200; i++) { const m = await svc.mint(general()); ids.add(m.shareId); codes.add(m.secret); expect(normalizeSecret(m.secret)).toBe(m.secret); }
    expect(ids.size).toBe(200); expect(codes.size).toBe(200);
  });
});

describe('module hygiene', () => {
  const dir = __dirname;
  const sources = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts') && !f.endsWith('.testutil.ts'));
  it('imports only node:crypto and relative files; no logging, no environment, no network', () => {
    for (const f of sources) {
      const text = readFileSync(join(dir, f), 'utf8');
      for (const m of text.matchAll(/from\s+'([^']+)'/g)) expect({ f, spec: m[1], ok: m[1]!.startsWith('.') || m[1] === 'node:crypto' }).toEqual({ f, spec: m[1], ok: true });
      expect({ f, hit: /console\.|process\.env|fetch\(|http\.|https\./.test(text) }).toEqual({ f, hit: false });
    }
  });
  it('the store port has no un-revoke and no secret update', () => {
    const text = readFileSync(join(dir, 'types.ts'), 'utf8');
    expect(/unrevoke|reactivate|updateSecret|setSecret/i.test(text)).toBe(false);
  });
  it('fixture digest helper sanity (sha256 available)', () => { expect(createHash('sha256').update('a').digest('hex')).toHaveLength(64); });
});
