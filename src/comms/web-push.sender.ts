import { randomUUID } from 'node:crypto';
import type { PrismaService } from '../prisma/prisma.service';
import { realModeDecision } from '../common/providers/mode-guard';
import { outboundFetch } from '../common/outbound-http';
import { defaultSecretResolver, parseSecretRef } from '../channel-config/channel-config-public';
import { b64u, encryptWebPush, vapidAuthorization, vapidKey } from './web-push.crypto';

/** A browser Web Push subscription as the product sends it (contracts 1.40.0 `recipient.webPush`). */
export interface WebPushSubscription { subscriptionRef: string; endpoint: string; keys: { p256dh: string; auth: string } }
export interface WebPushResult { ok: boolean; id?: string; provider: string; error?: string; gone?: boolean }
type Env = Record<string, string | undefined>;
/** POST to the push service; injectable so tests talk to a local stub. Returns the status and the Location header. */
export type PushTransport = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: Buffer }) => Promise<{ status: number; location?: string | null }>;

const defaultTransport: PushTransport = async (url, init) => {
  const r = await outboundFetch(url, { ...init, body: new Uint8Array(init.body), signal: AbortSignal.timeout(5000) });
  return { status: r.status, location: r.headers.get('location') };
};

/**
 * ADR-101 WEB_PUSH sender in the hub, behind the launch-locked flag kiorly.comms_web_push (routing treats the channel as unavailable while it is off).
 *
 * WEB_PUSH_MODE:
 *  - unset or `simulated` (default): one mock MessageLog row per subscription, no network. The endpoint on host `gone.invalid` behaves like a 410.
 *  - `real`: RFC 8291 aes128gcm encryption and an RFC 8292 VAPID JWT, POSTed to the subscription endpoint. Sends only while INTEGRATION_MODES approves `WEB_PUSH`
 *    as real (the same fail-closed gate as every other real adapter) AND the VAPID key pair is configured: WEB_PUSH_VAPID_PUBLIC_KEY (base64url, 65 bytes),
 *    WEB_PUSH_VAPID_SUBJECT (mailto: or https:), WEB_PUSH_VAPID_PRIVATE_KEY_REF (a secret REFERENCE, never the key itself; the founder creates the key pair).
 *  - anything else: refused (REAL_MODE_NOT_APPROVED), no network.
 * In every mode the row keeps only the push-service host and the opaque subscriptionRef (MessageLog.sub), never the endpoint path, keys or (real mode) the body.
 * Push services send no delivery receipt: an accepted message stays SENT, like mobile push.
 */
export class WebPushSender {
  constructor(
    private readonly prisma: PrismaService,
    private readonly env: Env = process.env,
    private readonly transport: PushTransport = defaultTransport,
    private readonly resolveSecret: (ref: string) => Promise<string> = (ref) => defaultSecretResolver(env).resolve(ref),
  ) {}

  get provider(): string { return this.mode() === 'real' ? 'web-push' : 'web-push-simulated'; }
  mode(): 'simulated' | 'real' | 'refused' {
    const m = (this.env.WEB_PUSH_MODE ?? '').trim().toLowerCase();
    return m === '' || m === 'simulated' ? 'simulated' : m === 'real' ? 'real' : 'refused';
  }

  async send(i: { messageId: string; sub: WebPushSubscription; templateId: string; locale: string; title: string; body: string; urgency?: 'normal' | 'high'; ttlSeconds?: number }): Promise<WebPushResult> {
    const mode = this.mode();
    if (mode === 'refused') return { ok: false, provider: this.provider, error: 'REAL_MODE_NOT_APPROVED' };
    if (mode === 'real') return this.sendReal(i);
    const host = maskedHost(i.sub.endpoint);
    const gone = host === 'gone.invalid';
    const row = await this.prisma.messageLog.create({
      data: {
        messageId: i.messageId, channel: 'WEB_PUSH', direction: 'OUT', mode: 'mock', sub: i.sub.subscriptionRef, recipient: null, recipientMasked: `webpush:${host}`,
        templateId: i.templateId, locale: i.locale, body: i.body, status: gone ? 'FAILED' : 'SENT',
        ...(gone ? { error: 'SUBSCRIPTION_GONE', failedAt: new Date() } : { providerRef: `sim-webpush-${randomUUID()}`, sentAt: new Date() }),
      },
    });
    return gone ? { ok: false, id: row.id, provider: this.provider, error: 'SUBSCRIPTION_GONE', gone: true } : { ok: true, id: row.id, provider: this.provider };
  }

  /** Real-mode readiness without sending: names of what is missing (no values). */
  async problems(): Promise<string[]> {
    const p: string[] = [];
    if (!realModeDecision('WEB_PUSH', this.env).allowed) p.push('INTEGRATION_MODES does not approve WEB_PUSH as real');
    if (!/^[A-Za-z0-9_-]{86,88}$/.test(this.env.WEB_PUSH_VAPID_PUBLIC_KEY ?? '')) p.push('WEB_PUSH_VAPID_PUBLIC_KEY (base64url P-256 public key)');
    if (!/^(mailto:|https:\/\/)/.test(this.env.WEB_PUSH_VAPID_SUBJECT ?? '')) p.push('WEB_PUSH_VAPID_SUBJECT (mailto: or https:)');
    const ref = this.env.WEB_PUSH_VAPID_PRIVATE_KEY_REF ?? '';
    if (!ref || !safeIsRef(ref)) p.push('WEB_PUSH_VAPID_PRIVATE_KEY_REF (a secret reference: aws-sm:, huawei-csms: or env:)');
    return p;
  }

  private async sendReal(i: Parameters<WebPushSender['send']>[0]): Promise<WebPushResult> {
    const host = maskedHost(i.sub.endpoint);
    const missing = await this.problems();
    if (missing.length) return this.record(i, host, { ok: false, error: missing[0]!.startsWith('INTEGRATION_MODES') ? 'REAL_MODE_NOT_APPROVED' : 'WEBPUSH_NOT_CONFIGURED' }, false);
    let key;
    try { key = vapidKey(this.env.WEB_PUSH_VAPID_PUBLIC_KEY!, (await this.resolveSecret(this.env.WEB_PUSH_VAPID_PRIVATE_KEY_REF!)).trim()); }
    catch { return this.record(i, host, { ok: false, error: 'WEBPUSH_NOT_CONFIGURED' }, false); }
    let body: Buffer;
    try { body = encryptWebPush({ plaintext: Buffer.from(JSON.stringify({ title: i.title, body: i.body })), uaPublic: b64u.dec(i.sub.keys.p256dh), authSecret: b64u.dec(i.sub.keys.auth) }); }
    catch { return this.record(i, host, { ok: false, error: 'SUBSCRIPTION_GONE', gone: true }, true); } // malformed keys: the subscription is unusable
    const headers = {
      'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', TTL: String(Math.max(0, Math.min(i.ttlSeconds ?? 3600, 28 * 86400))), Urgency: i.urgency ?? 'normal',
      Authorization: vapidAuthorization({ endpoint: i.sub.endpoint, subject: this.env.WEB_PUSH_VAPID_SUBJECT!, publicKey: this.env.WEB_PUSH_VAPID_PUBLIC_KEY!, privateKey: key }),
    };
    let res: { status: number; location?: string | null };
    try { res = await this.transport(i.sub.endpoint, { method: 'POST', headers, body }); }
    catch { return this.record(i, host, { ok: false, error: 'PROVIDER_TEMPORARY' }, true); }
    if (res.status === 201 || res.status === 202 || res.status === 200) return this.record(i, host, { ok: true, providerRef: lastSegment(res.location) ?? `webpush-${randomUUID()}` }, true);
    if (res.status === 404 || res.status === 410) return this.record(i, host, { ok: false, error: 'SUBSCRIPTION_GONE', gone: true }, true);
    if (res.status === 429 || res.status >= 500) return this.record(i, host, { ok: false, error: 'PROVIDER_TEMPORARY' }, true);
    return this.record(i, host, { ok: false, error: `PROVIDER_REJECTED_${res.status}` }, true);
  }

  /** One MessageLog row per attempt (real mode: no body, host and subscriptionRef only). `attempted` = a request reached (or was meant for) the push service. */
  private async record(i: Parameters<WebPushSender['send']>[0], host: string, r: { ok: boolean; providerRef?: string; error?: string; gone?: boolean }, attempted: boolean): Promise<WebPushResult> {
    const row = await this.prisma.messageLog.create({
      data: {
        messageId: i.messageId, channel: 'WEB_PUSH', direction: 'OUT', mode: 'real', sub: i.sub.subscriptionRef, recipient: null, recipientMasked: `webpush:${host}`,
        templateId: i.templateId, locale: i.locale, body: null, status: r.ok ? 'SENT' : 'FAILED',
        ...(r.ok ? { providerRef: r.providerRef, sentAt: new Date() } : { error: `${r.error}${attempted ? '' : ' (not sent)'}`.slice(0, 200), failedAt: new Date() }),
      },
    });
    return { ok: r.ok, id: row.id, provider: this.provider, ...(r.error ? { error: r.error } : {}), ...(r.gone ? { gone: true } : {}) };
  }
}

const safeIsRef = (ref: string): boolean => { try { return !!parseSecretRef(ref); } catch { return false; } };
const lastSegment = (loc?: string | null): string | undefined => { if (!loc) return undefined; const s = loc.split('/').filter(Boolean).pop(); return s ? s.slice(0, 120) : undefined; };

/** Host of the push service only (e.g. fcm.googleapis.com); never the path, which identifies the subscription. */
export function maskedHost(endpoint: string): string {
  try { return new URL(endpoint).host.toLowerCase(); } catch { return 'invalid'; }
}
