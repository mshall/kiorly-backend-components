import { createDecipheriv, createECDH, createHmac, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { b64u, encryptWebPush, vapidAuthorization, vapidKey } from './web-push.crypto';
import { WebPushSender } from './web-push.sender';

// RFC 8291 section 5 / Appendix A example (fixed keys and salt).
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};
const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();

/** The user agent side (what a browser does): decrypt an aes128gcm Web Push body with the UA private key and auth secret. */
function uaDecrypt(body: Buffer, uaPrivate: Buffer, authSecret: Buffer): string {
  const salt = body.subarray(0, 16); const idlen = body[20]!; const asPublic = body.subarray(21, 21 + idlen); const record = body.subarray(21 + idlen);
  const ecdh = createECDH('prime256v1'); ecdh.setPrivateKey(uaPrivate); const uaPublic = ecdh.getPublicKey();
  const prkKey = hmac(authSecret, ecdh.computeSecret(asPublic));
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0', 'latin1'), Buffer.from([1])])).subarray(0, 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([d.update(record.subarray(0, record.length - 16)), d.final()]);
  expect(padded[padded.length - 1]).toBe(2); // last-record delimiter
  return padded.subarray(0, padded.length - 1).toString('utf8');
}

function newVapid() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' }) as { x: string; y: string; d: string };
  const pub = b64u.enc(Buffer.concat([Buffer.from([4]), b64u.dec(jwk.x), b64u.dec(jwk.y)]));
  return { pub, priv: jwk.d, publicKey };
}
function checkVapid(header: string, endpoint: string, publicKey: ReturnType<typeof newVapid>['publicKey'], nowS: number) {
  const m = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(header); expect(m).not.toBeNull();
  const [h, p, s] = m![1]!.split('.');
  expect(JSON.parse(b64u.dec(h!).toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(b64u.dec(p!).toString());
  expect(claims.aud).toBe(new URL(endpoint).origin);
  expect(claims.exp).toBeGreaterThan(nowS); expect(claims.exp).toBeLessThanOrEqual(nowS + 24 * 3600);
  expect(verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, b64u.dec(s!))).toBe(true);
  return { claims, k: m![2] };
}

describe('Web Push crypto (RFC 8291, RFC 8292)', () => {
  it('reproduces the RFC 8291 example body byte for byte, and the user agent decrypts it', () => {
    const out = encryptWebPush({ plaintext: Buffer.from(RFC.plaintext), uaPublic: b64u.dec(RFC.uaPublic), authSecret: b64u.dec(RFC.auth), asPrivate: b64u.dec(RFC.asPrivate), salt: b64u.dec(RFC.salt) });
    expect(b64u.enc(out)).toBe(RFC.body);
    expect(uaDecrypt(out, b64u.dec(RFC.uaPrivate), b64u.dec(RFC.auth))).toBe(RFC.plaintext);
  });
  it('random keys and salt per message: two encryptions differ and both decrypt; bad keys and oversize payloads are refused', () => {
    const a = encryptWebPush({ plaintext: Buffer.from('x'), uaPublic: b64u.dec(RFC.uaPublic), authSecret: b64u.dec(RFC.auth) });
    const b = encryptWebPush({ plaintext: Buffer.from('x'), uaPublic: b64u.dec(RFC.uaPublic), authSecret: b64u.dec(RFC.auth) });
    expect(a.equals(b)).toBe(false);
    expect(uaDecrypt(a, b64u.dec(RFC.uaPrivate), b64u.dec(RFC.auth))).toBe('x');
    expect(() => encryptWebPush({ plaintext: Buffer.from('x'), uaPublic: Buffer.alloc(65), authSecret: b64u.dec(RFC.auth) })).toThrow('WEBPUSH_BAD_P256DH');
    expect(() => encryptWebPush({ plaintext: Buffer.from('x'), uaPublic: b64u.dec(RFC.uaPublic), authSecret: Buffer.alloc(8) })).toThrow('WEBPUSH_BAD_AUTH');
    expect(() => encryptWebPush({ plaintext: Buffer.alloc(5000), uaPublic: b64u.dec(RFC.uaPublic), authSecret: b64u.dec(RFC.auth) })).toThrow('WEBPUSH_PAYLOAD_TOO_LARGE');
  });
  it('VAPID: ES256 JWT that verifies with the public key, aud = push service origin, exp within 24 h, k = public key; bad subject or key refused', () => {
    const v = newVapid(); const now = 1_800_000_000; const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
    const h = vapidAuthorization({ endpoint, subject: 'mailto:ops@example.com', publicKey: v.pub, privateKey: vapidKey(v.pub, v.priv), nowSeconds: now, ttlSeconds: 48 * 3600 });
    const { claims, k } = checkVapid(h, endpoint, v.publicKey, now);
    expect(claims.exp).toBe(now + 24 * 3600); expect(claims.sub).toBe('mailto:ops@example.com'); expect(k).toBe(v.pub);
    expect(() => vapidAuthorization({ endpoint, subject: 'ops@example.com', publicKey: v.pub, privateKey: vapidKey(v.pub, v.priv) })).toThrow('VAPID_BAD_SUBJECT');
    expect(() => vapidKey(v.pub, 'short')).toThrow('VAPID_BAD_KEY');
    expect(createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u.enc(b64u.dec(v.pub).subarray(1, 33)), y: b64u.enc(b64u.dec(v.pub).subarray(33)) }, format: 'jwk' })).toBeTruthy();
  });
});

describe('WebPushSender real mode against a local push-service stub', () => {
  let srv: Server; let port = 0; const got: Array<{ path: string; headers: Record<string, any>; body: Buffer }> = []; let status = 201;
  beforeAll(async () => {
    srv = createServer((req, res) => { const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => { got.push({ path: req.url!, headers: req.headers, body: Buffer.concat(chunks) }); res.statusCode = status; if (status === 201) res.setHeader('Location', `http://127.0.0.1:${port}/m/msg_123`); res.end(); }); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r)); port = (srv.address() as any).port;
  });
  afterAll(() => new Promise((r) => srv.close(r)));
  beforeEach(() => { got.length = 0; status = 201; });

  const rows: any[] = [];
  const prisma = { messageLog: { create: async ({ data }: any) => { rows.push(data); return { id: `ml_${rows.length}`, ...data }; } } } as any;
  const v = newVapid();
  const ua = createECDH('prime256v1'); ua.generateKeys(); const auth = Buffer.alloc(16, 7);
  const sub = (path = 'sub/abc') => ({ subscriptionRef: 'psub_1', endpoint: `http://127.0.0.1:${port}/${path}`, keys: { p256dh: b64u.enc(ua.getPublicKey()), auth: b64u.enc(auth) } });
  const env = (o: Record<string, string> = {}) => ({ WEB_PUSH_MODE: 'real', INTEGRATION_MODES_EXEMPT: 'true', NODE_ENV: 'test', WEB_PUSH_VAPID_PUBLIC_KEY: v.pub, WEB_PUSH_VAPID_SUBJECT: 'mailto:ops@example.com', WEB_PUSH_VAPID_PRIVATE_KEY_REF: 'env:XP_VAPID_PRIVATE', ...o });
  const resolver = (vals: Record<string, string>) => async (ref: string) => { const k = ref.replace(/^env:/, ''); if (!(k in vals)) throw new Error('UNRESOLVED'); return vals[k]!; };
  const send = (s: WebPushSender, path?: string) => s.send({ messageId: 'cm_1:1', sub: sub(path), templateId: 'clinic.staff_alert', locale: 'en', title: 'Items waiting', body: 'Al Nour: you have 3 item(s) waiting.', urgency: 'high', ttlSeconds: 900 });

  it('encrypts, signs and posts; the stub decrypts the payload and verifies VAPID; the row keeps host and ref only, no body', async () => {
    rows.length = 0;
    const s = new WebPushSender(prisma, env(), undefined, resolver({ XP_VAPID_PRIVATE: v.priv }));
    const r = await send(s);
    expect(r).toMatchObject({ ok: true, provider: 'web-push' });
    expect(got).toHaveLength(1);
    const h = got[0]!.headers;
    expect(h['content-encoding']).toBe('aes128gcm'); expect(h.ttl).toBe('900'); expect(h.urgency).toBe('high');
    checkVapid(String(h.authorization), sub().endpoint, v.publicKey, Math.floor(Date.now() / 1000));
    expect(JSON.parse(uaDecrypt(got[0]!.body, ua.getPrivateKey(), auth))).toEqual({ title: 'Items waiting', body: 'Al Nour: you have 3 item(s) waiting.' });
    expect(rows[0]).toMatchObject({ channel: 'WEB_PUSH', mode: 'real', sub: 'psub_1', recipient: null, recipientMasked: `webpush:127.0.0.1:${port}`, body: null, status: 'SENT', providerRef: 'msg_123' });
    expect(JSON.stringify(rows)).not.toContain('sub/abc');
  });
  it('410 from the push service = dead subscription; 429 and 5xx = temporary; 400 = rejected', async () => {
    const s = new WebPushSender(prisma, env(), undefined, resolver({ XP_VAPID_PRIVATE: v.priv }));
    status = 410; expect(await send(s)).toMatchObject({ ok: false, error: 'SUBSCRIPTION_GONE', gone: true });
    status = 429; expect(await send(s)).toMatchObject({ ok: false, error: 'PROVIDER_TEMPORARY' });
    status = 503; expect(await send(s)).toMatchObject({ ok: false, error: 'PROVIDER_TEMPORARY' });
    status = 400; expect(await send(s)).toMatchObject({ ok: false, error: 'PROVIDER_REJECTED_400' });
  });
  it('fails closed without network: no approval, no VAPID key reference (or an inline key), unresolved reference, unknown mode', async () => {
    const calls = () => got.length;
    expect(await send(new WebPushSender(prisma, env({ INTEGRATION_MODES_EXEMPT: 'false' }), undefined, resolver({ XP_VAPID_PRIVATE: v.priv })))).toMatchObject({ ok: false, error: 'REAL_MODE_NOT_APPROVED' });
    expect(await send(new WebPushSender(prisma, env({ WEB_PUSH_VAPID_PRIVATE_KEY_REF: v.priv }), undefined, resolver({})))).toMatchObject({ ok: false, error: 'WEBPUSH_NOT_CONFIGURED' });
    expect(await send(new WebPushSender(prisma, env(), undefined, resolver({})))).toMatchObject({ ok: false, error: 'WEBPUSH_NOT_CONFIGURED' });
    expect(await send(new WebPushSender(prisma, env({ WEB_PUSH_MODE: 'live' }), undefined, resolver({ XP_VAPID_PRIVATE: v.priv })))).toMatchObject({ ok: false, error: 'REAL_MODE_NOT_APPROVED' });
    expect(calls()).toBe(0);
    const p = await new WebPushSender(prisma, env({ INTEGRATION_MODES_EXEMPT: 'false', WEB_PUSH_VAPID_PRIVATE_KEY_REF: 'raw-key-value' })).problems();
    expect(p.join(' ')).toMatch(/INTEGRATION_MODES/); expect(p.join(' ')).toMatch(/secret reference/);
  });
});
