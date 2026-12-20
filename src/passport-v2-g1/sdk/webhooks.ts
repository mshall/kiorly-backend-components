import { createHmac, timingSafeEqual } from 'node:crypto';
import { PassportSdkError } from './errors';
import { SDK_EVENTS, type WebhookEnvelope } from './events';
import { validate } from './schema';

/** Signed webhooks: `Kiorly-Signature: t=<unix ms>,v1=<hex hmac-sha256(secret, t + "." + rawBody)>`. Secrets rotate with up to two active. */
export const SIGNATURE_HEADER = 'kiorly-signature';
export const DEFAULT_TOLERANCE_MS = 5 * 60_000;
/** Consumer retry guidance: the sender retries on non-2xx for this schedule, then dead-letters. Consumers must be idempotent on envelope id. */
export const WEBHOOK_RETRY_SCHEDULE_MS = [0, 30_000, 120_000, 600_000, 3_600_000, 21_600_000] as const;

export function signWebhook(secret: string, rawBody: string, nowMs: number): string {
  const v1 = createHmac('sha256', secret).update(`${nowMs}.${rawBody}`).digest('hex');
  return `t=${nowMs},v1=${v1}`;
}
export function verifyWebhook(opts: { secrets: readonly string[]; header: string | undefined; rawBody: string; nowMs: number; toleranceMs?: number }): void {
  const h = opts.header ?? '';
  const t = /(?:^|,)t=(\d{10,16})(?:,|$)/.exec(h)?.[1];
  const sigs = [...h.matchAll(/(?:^|,)v1=([0-9a-f]{64})(?=,|$)/g)].map((m) => m[1]);
  if (!t || !sigs.length || !opts.secrets.length) throw new PassportSdkError('WEBHOOK_SIGNATURE_INVALID');
  let ok = false;
  for (const secret of opts.secrets) {
    const expected = createHmac('sha256', secret).update(`${t}.${opts.rawBody}`).digest();
    for (const s of sigs) { const got = Buffer.from(s, 'hex'); if (got.length === expected.length && timingSafeEqual(got, expected)) ok = true; }
  }
  if (!ok) throw new PassportSdkError('WEBHOOK_SIGNATURE_INVALID');
  if (Math.abs(opts.nowMs - Number(t)) > (opts.toleranceMs ?? DEFAULT_TOLERANCE_MS)) throw new PassportSdkError('WEBHOOK_REPLAYED', { message: 'Timestamp outside the tolerance window' });
}
/** Verify, parse and schema-check an event, and reject an envelope id that was already handled. */
export function receiveWebhook(opts: { secrets: readonly string[]; header: string | undefined; rawBody: string; nowMs: number; seen: { has(id: string): boolean; add(id: string): void } }): WebhookEnvelope {
  verifyWebhook(opts);
  let env: WebhookEnvelope;
  try { env = JSON.parse(opts.rawBody) as WebhookEnvelope; } catch { throw new PassportSdkError('VALIDATION_FAILED', { message: 'Body is not JSON' }); }
  const def = SDK_EVENTS[env?.type];
  if (!def || env.schemaVersion !== def.schemaVersion) throw new PassportSdkError('VALIDATION_FAILED', { message: 'Unknown event type or schema version' });
  const v = validate(def.payload, env.data);
  if (v.length) throw new PassportSdkError('VALIDATION_FAILED', { details: v });
  if (opts.seen.has(env.id)) throw new PassportSdkError('WEBHOOK_REPLAYED');
  opts.seen.add(env.id);
  return env;
}
