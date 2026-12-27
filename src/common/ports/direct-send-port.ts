/**
 * DirectSendPort contracts (AH-C2 P12-02-4a, design `P12_02_MESSAGELOG_WIRING_DESIGN` revision 5, W948 round-4 items). Two additive ops on the existing `notify` port, for the Marketplace sends
 * that `notify.send` cannot carry:
 *  - `notify.sendDirect`: durable (outbox retry), the 13 non-SECURITY purpose sites; the answer carries `invalidToken` so the CALLER revokes its own dead push-token row;
 *  - `notify.sendSecure`: NON-durable, no transport retry, the two SECURITY purposes (reveal link and one-time code). A one-time code must never reach an outbox row, an idempotency record,
 *    a log line, an answer or a mock `MessageLog` body.
 * Pure rules (no Nest, no Prisma; imports only node:crypto; a contract refusal carries `getStatus()`/`getResponse()` so the port layer maps it to its own 4xx) so `service-ports` and the later owner handlers depend on it without a cycle. Nothing here sends anything, reads a flag or
 * touches a database. Handlers, the owner hub wiring and the Marketplace swaps are LATER PRs (P12-02-4b, -5a to -5d); until they land the ops answer 501 PORT_OP_NOT_WIRED and the
 * serve flag stays OFF.
 *
 * Every refusal names a field, never a value: no recipient, body, code or token is echoed in an error.
 */
import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';

export type DirectSendOp = 'sendDirect' | 'sendSecure';
/** The 12 non-SECURITY purposes plus `OPS_LEAD_ALERT` (partner-leads, through a notifier shim, never queued). Closed list: a new value is a reviewed change of this file. */
export const SEND_DIRECT_PURPOSES = ['WA_BOOKING_REPLY', 'PUSH_PASSPORT_LINK', 'AI_ASSISTANT_REPLY', 'AI_COST_ALERT', 'AVAILABILITY_NOTICE', 'LEAD_ACK_AND_TEAM_NOTICE', 'OPS_LEAD_ALERT'] as const;
/** SECURITY purposes: only `sendSecure` accepts them, and `sendSecure` accepts nothing else. */
export const SEND_SECURE_PURPOSES = ['LEAD_REVEAL_LINK', 'LEAD_REVEAL_OTP'] as const;
export type SendDirectPurpose = (typeof SEND_DIRECT_PURPOSES)[number];
export type SendSecurePurpose = (typeof SEND_SECURE_PURPOSES)[number];
/** The binding that makes "a SECURITY request can never enter an outbox" structural: a durable op has no SECURITY purpose. */
export const DIRECT_SEND_OP_PURPOSES = { sendDirect: SEND_DIRECT_PURPOSES, sendSecure: SEND_SECURE_PURPOSES } as const;

export const DIRECT_SEND_ERROR = {
  BAD_INPUT: 'DIRECT_SEND_BAD_INPUT', STALE: 'DIRECT_SEND_STALE', CALLER_NOT_ALLOWED: 'DIRECT_SEND_CALLER_NOT_ALLOWED',
  NO_ELIGIBLE_CHANNEL: 'DIRECT_SEND_NO_ELIGIBLE_CHANNEL', RATE_LIMITED: 'DIRECT_SEND_RATE_LIMITED', RETRYABLE_FAILURE: 'DIRECT_SEND_RETRYABLE_FAILURE', UNAVAILABLE: 'DIRECT_SEND_UNAVAILABLE',
} as const;

export const DIRECT_SEND_LIMITS = {
  bodyMax: 4096, variablesMax: 20, variableValueMax: 500, targetsMax: 4, dataKeysMax: 8, dataValueMax: 200, futureSkewMs: 60_000,
  /** the owner never works longer than this on a sendSecure call, whatever the relative deadline header says (owner clock, design section 2.5) */
  secureDeadlineCapMs: 6_000,
  /** the stored copy of a SECURITY answer lives 15 minutes at most */
  secureStoredTtlMs: 15 * 60_000,
} as const;

/** Maximum age of a durable command per purpose (design section 2.3). Starting values, config may only go lower; never above the 22 h ceiling (the idempotency record lives 24 h). */
export const DIRECT_SEND_PURPOSE_MAX_AGE_MS: Record<SendDirectPurpose, number> = {
  WA_BOOKING_REPLY: 5 * 60_000, AI_ASSISTANT_REPLY: 5 * 60_000, PUSH_PASSPORT_LINK: 3_600_000, OPS_LEAD_ALERT: 3_600_000, AI_COST_ALERT: 4 * 3_600_000,
  AVAILABILITY_NOTICE: 22 * 3_600_000, LEAD_ACK_AND_TEAM_NOTICE: 22 * 3_600_000,
};

/** A typed 4xx refusal of the contract. The handler layer maps it to a `PortError` with the same status and code. */
export class DirectSendInputError extends Error {
  constructor(public readonly status: number, public readonly code: string, message?: string) { super(message ?? code); this.name = 'DirectSendInputError'; }
  /** The same duck type a Nest HttpException has: `toPortError` (idempotent-exec, port-server, port-clients) turns it into a PortError with this status and code, so bad input answers 400 on the wire, never 500. */
  getStatus(): number { return this.status; }
  getResponse(): { code: string } { return { code: this.code }; }
}

const CHANNELS = ['WHATSAPP', 'PUSH', 'SMS', 'EMAIL'] as const;
const LOCALES = ['ar', 'en', 'fr', 'es'] as const;
const DIRECT_KINDS = ['PHONE_E164', 'EMAIL', 'DEVICE_TOKEN', 'SUB'] as const;
const SECURE_KINDS = ['PHONE_E164', 'EMAIL'] as const;
/** the recipient kind a channel can address (checked together with the channel: an e-mail address on a WhatsApp target is a 400, not a provider error) */
const CHANNEL_KINDS: Record<string, readonly string[]> = { WHATSAPP: ['PHONE_E164'], SMS: ['PHONE_E164'], EMAIL: ['EMAIL'], PUSH: ['DEVICE_TOKEN', 'SUB'] };
type Kind = (typeof DIRECT_KINDS)[number];
export interface Recipient { kind: Kind; value: string }
export interface Target extends Recipient { channel: (typeof CHANNELS)[number] }
interface Common { purpose: string; templateId: string; locale: (typeof LOCALES)[number]; market: string; recipient?: Recipient; targets?: Target[]; variables: Record<string, string>; body?: string; subject?: string; sub?: string; messageClass?: string }
export interface SendDirectInput extends Common { purpose: SendDirectPurpose; issuedAt: string; data?: Record<string, unknown> }
export interface SendSecureInput extends Common { purpose: SendSecurePurpose }

type DataKind = 'push-link' | 'wa-buttons';
/**
 * What each purpose may carry, CONFIRMED against the real call sites (Marketplace origin/main `76a48074`, STATIC), not assumed: every site passes a caller-rendered `body` (and `subject` for e-mail and push; the
 * body is removed by a minor version after P12-29); `data` is exactly the push-link builder shape for `PUSH_PASSPORT_LINK` and WhatsApp `buttons` for `AI_ASSISTANT_REPLY`; the notifier adapter behind
 * `OPS_LEAD_ALERT` sends no `data`.
 */
const PURPOSE_RULES: Record<string, { data?: DataKind }> = {
  PUSH_PASSPORT_LINK: { data: 'push-link' }, AI_ASSISTANT_REPLY: { data: 'wa-buttons' }, WA_BOOKING_REPLY: {}, AI_COST_ALERT: {}, AVAILABILITY_NOTICE: {}, LEAD_ACK_AND_TEAM_NOTICE: {}, OPS_LEAD_ALERT: {}, LEAD_REVEAL_LINK: {}, LEAD_REVEAL_OTP: {},
};
/**
 * Message class per purpose as OBSERVED at the call sites (parity, no behaviour change; this differs from the design table in two places: `AI_COST_ALERT` is sent as SECURITY and `LEAD_REVEAL_LINK` as
 * TRANSACTIONAL). A string = fixed, never a request field; an array = the caller may choose among these (the site varies per call). MARKETING appears nowhere: a marketing send is a class F question.
 */
/** Purposes that are replies inside an open WhatsApp session: the OWNER sets `conversational: true` for these and false elsewhere (never a request field; the Meta adapter's 24 h window decision depends on it). */
export const DIRECT_SEND_CONVERSATIONAL: readonly string[] = ['WA_BOOKING_REPLY', 'AI_ASSISTANT_REPLY'];
/** Explicit channel order of the two secret sends, as the sites pass it today to `sendWithFailover` (parity): the one-time code goes WhatsApp first, the reveal link prefers e-mail. Filtered to the targets given; every other purpose uses the configured order for its class. Never a request field. */
export const DIRECT_SEND_PURPOSE_ORDER: Record<string, readonly string[]> = { LEAD_REVEAL_LINK: ['EMAIL', 'WHATSAPP', 'SMS'], LEAD_REVEAL_OTP: ['WHATSAPP', 'SMS'] };
export const DIRECT_SEND_PURPOSE_CLASS: Record<SendDirectPurpose | SendSecurePurpose, string | readonly string[]> = {
  WA_BOOKING_REPLY: 'TRANSACTIONAL', AI_ASSISTANT_REPLY: 'TRANSACTIONAL', AI_COST_ALERT: 'SECURITY', LEAD_ACK_AND_TEAM_NOTICE: 'TRANSACTIONAL', OPS_LEAD_ALERT: 'TRANSACTIONAL',
  PUSH_PASSPORT_LINK: ['TRANSACTIONAL', 'REMINDER'], AVAILABILITY_NOTICE: ['TRANSACTIONAL', 'REMINDER'], LEAD_REVEAL_LINK: 'TRANSACTIONAL', LEAD_REVEAL_OTP: 'SECURITY',
};
/** The confirmation record: the 15 Marketplace sites (14 direct lines plus the notifier) and the purpose each one maps to. A new site or a moved purpose is a reviewed change of this file. */
export const DIRECT_SEND_SITES: ReadonlyArray<{ purpose: SendDirectPurpose | SendSecurePurpose; site: string }> = [
  { purpose: 'WA_BOOKING_REPLY', site: 'channels/whatsapp-booking.service.ts:49' }, { purpose: 'PUSH_PASSPORT_LINK', site: 'passport-v3-g4/link-notification.service.ts:61' },
  { purpose: 'AVAILABILITY_NOTICE', site: 'availability/availability.service.ts:219' },
  { purpose: 'LEAD_ACK_AND_TEAM_NOTICE', site: 'leads/lead-notifier.ts:40' }, { purpose: 'LEAD_ACK_AND_TEAM_NOTICE', site: 'leads/lead-notifier.ts:48' }, { purpose: 'LEAD_ACK_AND_TEAM_NOTICE', site: 'leads/lead-notifier.ts:70' }, { purpose: 'LEAD_ACK_AND_TEAM_NOTICE', site: 'leads/lead-notifier.ts:91' },
  { purpose: 'LEAD_REVEAL_LINK', site: 'leads/lead-reveal.service.ts:126' }, { purpose: 'LEAD_REVEAL_OTP', site: 'leads/lead-reveal.service.ts:197' },
  { purpose: 'AI_COST_ALERT', site: 'ai-gateway/assistant/assistant.cost.service.ts:321' }, { purpose: 'AI_COST_ALERT', site: 'ai-gateway/assistant/assistant.cost.service.ts:336' },
  { purpose: 'AI_ASSISTANT_REPLY', site: 'ai-gateway/assistant/assistant.orchestrator.ts:336' }, { purpose: 'AI_ASSISTANT_REPLY', site: 'ai-gateway/assistant/assistant.router.ts:45' }, { purpose: 'AI_ASSISTANT_REPLY', site: 'ai-gateway/assistant/assistant.router.ts:90' },
  { purpose: 'OPS_LEAD_ALERT', site: 'partner-leads/lead-alerts.service.ts:143' },
];

const bad = (field: string) => new DirectSendInputError(400, DIRECT_SEND_ERROR.BAD_INPUT, `${field} is invalid`);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:_.\-]{0,119}$/;
const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const DATA_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

function noUnknown(i: Record<string, unknown>, allowed: readonly string[]) { for (const k of Object.keys(i)) if (!allowed.includes(k)) throw bad('request'); }
function oneOf<T extends string>(v: unknown, list: readonly T[], f: string): T { if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) throw bad(f); return v as T; }
function recipientOf(v: unknown, kinds: readonly string[], f: string): Recipient {
  if (!isObj(v)) throw bad(f);
  noUnknown(v, ['kind', 'value']);
  const kind = oneOf(v.kind, kinds as readonly Kind[], f);
  const value = v.value;
  if (typeof value !== 'string') throw bad(f);
  const ok = kind === 'PHONE_E164' ? E164.test(value) : kind === 'EMAIL' ? EMAIL.test(value) : kind === 'SUB' ? SAFE_ID.test(value) : value.length >= 1 && value.length <= 4096 && !/\s/.test(value);
  if (!ok) throw bad(f);
  return { kind, value };
}
function recipientsOf(i: Record<string, unknown>, kinds: readonly string[], channels: readonly string[]): { recipient?: Recipient; targets?: Target[] } {
  const hasR = i.recipient !== undefined, hasT = i.targets !== undefined;
  if (hasR === hasT) throw bad('recipient'); // exactly one of the two forms
  if (hasR) return { recipient: recipientOf(i.recipient, kinds, 'recipient') };
  if (!Array.isArray(i.targets) || !i.targets.length || i.targets.length > DIRECT_SEND_LIMITS.targetsMax) throw bad('targets');
  const seen = new Set<string>();
  const targets = i.targets.map((t): Target => {
    if (!isObj(t)) throw bad('targets');
    noUnknown(t, ['channel', 'kind', 'value']);
    const channel = oneOf(t.channel, channels as typeof CHANNELS, 'targets');
    if (seen.has(channel)) throw bad('targets'); // one per channel
    seen.add(channel);
    const r = recipientOf({ kind: t.kind, value: t.value }, kinds, 'targets');
    if (!CHANNEL_KINDS[channel]!.includes(r.kind)) throw bad('targets');
    return { channel, ...r };
  });
  return { targets };
}
function stringMap(v: unknown, f: string, maxKeys: number, maxLen: number): Record<string, string> {
  if (!isObj(v)) throw bad(f);
  const keys = Object.keys(v);
  if (keys.length > maxKeys) throw bad(f);
  const out: Record<string, string> = {};
  for (const k of keys) { if (!DATA_KEY.test(k)) throw bad(f); const x = v[k]; if (typeof x !== 'string' || x.length > maxLen) throw bad(f); out[k] = x; }
  return out;
}
const exactKeys = (o: Record<string, unknown>, keys: string[], f: string) => { const k = Object.keys(o); if (k.length !== keys.length || !keys.every((x) => k.includes(x))) throw bad(f); };
/** The data the owner accepts, per purpose: nothing else crosses (ids and opaque references only, never PHI). */
function dataOf(kind: DataKind, v: unknown): Record<string, unknown> {
  if (!isObj(v)) throw bad('data');
  if (kind === 'push-link') { // buildLockScreenPayload: { i: opaque intent reference, v: 1 } plus the collapse id
    exactKeys(v, ['i', 'v', 'collapseId'], 'data');
    if (typeof v.i !== 'string' || !/^li_[A-Za-z0-9_-]{22}$/.test(v.i) || v.v !== 1 || typeof v.collapseId !== 'string' || !/^kx:[0-9a-f]{16}$/.test(v.collapseId)) throw bad('data');
    return { i: v.i, v: 1, collapseId: v.collapseId };
  }
  exactKeys(v, ['buttons'], 'data'); // WhatsApp interactive buttons (max 3); `list` is closed until a call site uses it
  if (!Array.isArray(v.buttons) || !v.buttons.length || v.buttons.length > 3) throw bad('data');
  return { buttons: v.buttons.map((b) => { if (!isObj(b)) throw bad('data'); exactKeys(b, ['id', 'title'], 'data'); if (typeof b.id !== 'string' || !b.id.length || b.id.length > 256 || typeof b.title !== 'string' || !b.title.length || b.title.length > 24) throw bad('data'); return { id: b.id, title: b.title }; }) };
}
function common(i: Record<string, unknown>, purposes: readonly string[], kinds: readonly string[], channels: readonly string[]): Common {
  const purpose = oneOf(i.purpose, purposes, 'purpose');
  const templateId = i.templateId; if (typeof templateId !== 'string' || !SAFE_ID.test(templateId)) throw bad('templateId');
  const locale = oneOf(i.locale, LOCALES, 'locale');
  const market = i.market; if (typeof market !== 'string' || !/^[A-Z]{2}$/.test(market)) throw bad('market');
  const c: Common = { purpose, templateId, locale, market, ...recipientsOf(i, kinds, channels), variables: i.variables === undefined ? {} : stringMap(i.variables, 'variables', DIRECT_SEND_LIMITS.variablesMax, DIRECT_SEND_LIMITS.variableValueMax) };
  // `body` is REQUIRED: every real site sends a caller-rendered body, and the owner never sends an empty message
  if (typeof i.body !== 'string' || !i.body.length || i.body.length > DIRECT_SEND_LIMITS.bodyMax) throw bad('body');
  c.body = i.body;
  if (i.subject !== undefined) { if (typeof i.subject !== 'string' || !i.subject.length || i.subject.length > 200) throw bad('subject'); c.subject = i.subject; }
  if (i.sub !== undefined) { if (typeof i.sub !== 'string' || !SAFE_ID.test(i.sub)) throw bad('sub'); c.sub = i.sub; }
  if (i.messageClass !== undefined) { const allowed = DIRECT_SEND_PURPOSE_CLASS[purpose as SendDirectPurpose]; if (typeof allowed === 'string' || typeof i.messageClass !== 'string' || !(allowed as readonly string[]).includes(i.messageClass)) throw bad('messageClass'); c.messageClass = i.messageClass; }
  return c;
}

/** Validates a `notify.sendDirect` request on BOTH sides of the wire. `issuedAt` is set once by the caller before any enqueue; the per-purpose age bounds the durable retry. */
export function assertSendDirectInput(input: unknown, now: number = Date.now()): SendDirectInput {
  if (!isObj(input)) throw bad('request');
  noUnknown(input, ['purpose', 'templateId', 'locale', 'market', 'recipient', 'targets', 'variables', 'body', 'subject', 'sub', 'messageClass', 'data', 'issuedAt']);
  const c = common(input, SEND_DIRECT_PURPOSES, DIRECT_KINDS, CHANNELS) as Common & { purpose: SendDirectPurpose };
  const issued = typeof input.issuedAt === 'string' ? Date.parse(input.issuedAt) : NaN;
  if (Number.isNaN(issued) || issued > now + DIRECT_SEND_LIMITS.futureSkewMs) throw bad('issuedAt');
  if (now - issued > DIRECT_SEND_PURPOSE_MAX_AGE_MS[c.purpose]) throw new DirectSendInputError(400, DIRECT_SEND_ERROR.STALE, 'command is older than its purpose allows');
  const out: SendDirectInput = { ...c, issuedAt: input.issuedAt as string };
  const kind = PURPOSE_RULES[c.purpose]?.data;
  if (input.data !== undefined) { if (!kind) throw bad('data'); out.data = dataOf(kind, input.data); }
  return out;
}

/** Validates a `notify.sendSecure` request. No `issuedAt` (freshness is the signed transport timestamp), no `data`, no device token, no list. */
export function assertSendSecureInput(input: unknown): SendSecureInput {
  if (!isObj(input)) throw bad('request');
  noUnknown(input, ['purpose', 'templateId', 'locale', 'market', 'recipient', 'targets', 'variables', 'body', 'subject', 'sub']);
  return common(input, SEND_SECURE_PURPOSES, SECURE_KINDS, ['WHATSAPP', 'SMS', 'EMAIL']) as SendSecureInput;
}

/* ---------------------------------------------------------------- answers (never a recipient, body, code or token) */

export type SendOutcome = 'SENT' | 'FAILED' | 'SUPPRESSED' | 'ACCEPTED';
export interface SendDirectAnswer { outcome: SendOutcome; channel: string | null; messageLogId: string | null; retryable: boolean; /** true only when the provider reported the push token dead: the CALLER revokes its own row (the owner revokes in a database the caller does not read) */ invalidToken: boolean }
export interface SendSecureAnswer { outcome: 'SENT' | 'FAILED' | 'SUPPRESSED'; channel: string | null; messageLogId: string | null }
const pick = (raw: unknown, outcomes: readonly string[]) => {
  if (!isObj(raw) || typeof raw.outcome !== 'string' || !outcomes.includes(raw.outcome)) throw new Error('DIRECT_SEND_BAD_ANSWER');
  const channel = typeof raw.channel === 'string' && (CHANNELS as readonly string[]).includes(raw.channel) ? raw.channel : null;
  const messageLogId = typeof raw.messageLogId === 'string' && SAFE_ID.test(raw.messageLogId) ? raw.messageLogId : null;
  return { outcome: raw.outcome, channel, messageLogId, raw };
};
/** Maps the hub's result to the wire answer: allow-listed fields only, `invalidToken` and `retryable` strictly boolean. */
export function toSendDirectAnswer(raw: unknown): SendDirectAnswer {
  const p = pick(raw, ['SENT', 'FAILED', 'SUPPRESSED', 'ACCEPTED']);
  const r = p.raw as Record<string, unknown>;
  return { outcome: p.outcome as SendOutcome, channel: p.channel, messageLogId: p.messageLogId, retryable: r.retryable === true, invalidToken: r.invalidToken === true };
}
export function toSendSecureAnswer(raw: unknown): SendSecureAnswer {
  const p = pick(raw, ['SENT', 'FAILED', 'SUPPRESSED']);
  return { outcome: p.outcome as SendSecureAnswer['outcome'], channel: p.channel, messageLogId: p.messageLogId };
}

/* ---------------------------------------------------------------- receiveInbound (the Marketplace WhatsApp route records the IN row at the owner) */

export interface ReceiveInboundInput { channel: 'WHATSAPP'; from: string; text?: string; buttonPayload?: string; providerRef?: string; kind?: 'media' | 'location' | 'contacts'; contextRef?: string; market?: string }
/** printable non-space ASCII, up to 200: the provider's own message id as the route it replaces accepts it (parity; the hash and the `wa-in:` key are unaffected) */
const PROVIDER_REF = /^[\x21-\x7E]{1,200}$/;
/**
 * Validates a `notify.receiveInbound` request. There is NO caller time: the owner stamps the receive time itself and uses it for the 24 h window (a caller could otherwise open a window
 * for a number that never wrote). The fields are exactly what the Marketplace route hands to `hub.receive` today (from, text, buttonPayload, providerRef).
 */
export function assertReceiveInboundInput(input: unknown): ReceiveInboundInput {
  if (!isObj(input)) throw bad('request');
  noUnknown(input, ['channel', 'from', 'text', 'buttonPayload', 'providerRef', 'kind', 'contextRef', 'market']);
  const out: ReceiveInboundInput = { channel: oneOf(input.channel, ['WHATSAPP'] as const, 'channel'), from: recipientOf({ kind: 'PHONE_E164', value: input.from }, ['PHONE_E164'], 'from').value };
  const str = (f: 'text' | 'buttonPayload' | 'providerRef' | 'contextRef', max: number, re?: RegExp) => {
    const v = input[f]; if (v === undefined) return;
    if (typeof v !== 'string' || !v.length || v.length > max || (re && !re.test(v))) throw bad(f);
    out[f] = v;
  };
  str('text', DIRECT_SEND_LIMITS.bodyMax); str('buttonPayload', 256); str('providerRef', 200, PROVIDER_REF); str('contextRef', 200, PROVIDER_REF);
  if (input.kind !== undefined) out.kind = oneOf(input.kind, ['media', 'location', 'contacts'] as const, 'kind');
  if (input.market !== undefined) { if (typeof input.market !== 'string' || !/^[A-Z]{2}$/.test(input.market)) throw bad('market'); out.market = input.market; }
  return out;
}
/** Idempotency key of the op: derived from the provider message id; without one the caller builds a per-request key (no dedupe is possible, as today). */
export const receiveInboundKey = (i: { providerRef?: string }): string | undefined => (i.providerRef ? `wa-in:${i.providerRef}` : undefined);
export interface ReceiveInboundAnswer { logId: string; duplicate: boolean; stopHandled: boolean }
export function toReceiveInboundAnswer(raw: unknown): ReceiveInboundAnswer {
  if (!isObj(raw) || typeof raw.logId !== 'string' || !SAFE_ID.test(raw.logId)) throw new Error('DIRECT_SEND_BAD_ANSWER');
  return { logId: raw.logId, duplicate: raw.duplicate === true, stopHandled: raw.stopHandled === true };
}
/** Keyed hash of the NON-text fields, so the stored idempotency record never holds a patient's message text (a plain sha256 of a short text is guessable). Label `notify.receiveInbound.bodyhash`. */
export function receiveInboundHashBody(input: unknown, ctx: { secret?: string; idempotencyKey?: string }): string {
  const i = assertReceiveInboundInput(input); // B2 (W1002): a malformed delivery is a 400 BEFORE hashing and before the idempotency key is claimed, so it can never be stored under the key of a clean one
  const canonical = JSON.stringify(['notify.receiveInbound.v1', String(i.channel ?? ''), String(i.from ?? ''), String(i.providerRef ?? ''), String(i.kind ?? ''), String(i.contextRef ?? ''), String(i.market ?? ''), ctx.idempotencyKey ?? '']);
  return createHmac('sha256', ctx.secret ? hkdfKey(ctx.secret, 'notify.receiveInbound.bodyhash') : ephemeralKey()).update(canonical).digest('hex');
}

/* ---------------------------------------------------------------- idempotency of the SECURITY op (F1) */

/** HKDF-SHA256 of the secret that verified the request, label `notify.sendSecure.bodyhash`: a per-op key, never the transport secret itself. */
const hkdfKey = (secret: string, label: string): Buffer => Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.alloc(0), label, 32));
export function deriveSendSecureHashKey(secret: string): Buffer { return hkdfKey(secret, 'notify.sendSecure.bodyhash'); }
let ephemeral: Buffer | undefined;
/** Without a configured secret (LOCAL development) a random per-process key is used: stable inside the process, never guessable, never shared. */
const ephemeralKey = () => (ephemeral ??= randomBytes(32));

/**
 * The idempotency body hash of `notify.sendSecure`: HMAC-SHA256 over the NON-SECRET fields only (purpose, template, locale, market, channel set, recipient, `sub`, idempotency key; `subject`, like `body` and `variables`, is caller-rendered content and is NOT hashed). The code, the
 * rendered body, the variables and the link are NOT in the hashed value, so the stored hash cannot be used to test code guesses offline (a plain sha256 of the body could). Consequence: the
 * same key with the same non-secret fields is a replay even if the code differs, which is safe because the caller builds the key from the business event including the attempt number.
 * Rotation rule: the key comes from the secret that VERIFIED the request on the callee (the primary on the caller); a replay verified by another secret answers 409 IDEMPOTENCY_KEY_REUSED,
 * which is benign and fail-safe (no second send).
 */
export function sendSecureHashBody(input: unknown, ctx: { secret?: string; idempotencyKey?: string }): string {
  const i = assertSendSecureInput(input); // a malformed shape is a 400 BEFORE hashing: it can never hash like a clean one
  const rec = (r: Recipient | undefined) => (r ? [r.kind, r.value] : []);
  const targets = (i.targets ?? []).map((t) => [t.channel, ...rec(t)]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1));
  const canonical = JSON.stringify(['notify.sendSecure.v2', i.purpose, i.templateId, i.locale, i.market, targets.map((t) => t[0]), rec(i.recipient), targets, i.sub ?? '', ctx.idempotencyKey ?? '']);
  return createHmac('sha256', ctx.secret ? deriveSendSecureHashKey(ctx.secret) : ephemeralKey()).update(canonical).digest('hex');
}

/** Recursive key-sorted JSON: the same logical body hashes the same whatever the caller's key order. */
const stable = (v: unknown): unknown => (Array.isArray(v) ? v.map(stable) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v);
/**
 * The idempotency body hash of `notify.sendDirect` (P12-02 BC-2): sha256 over the whole body EXCEPT `issuedAt`. `issuedAt` is set when the caller builds the command, so a re-run of the SAME logical message
 * (operator re-run, sweeper retry, a crash between send and state update) carries a new `issuedAt`; hashing it made that a 409 IDEMPOTENCY_KEY_REUSED instead of a replay. Every other field stays in the hash,
 * so a key reused for a DIFFERENT message is still a 409. No secret field exists in this op (a code goes through sendSecure), so a plain hash is enough. No contract assert here: an old `issuedAt` must not make a replay a 400.
 */
export function sendDirectHashBody(input: unknown, _ctx?: { secret?: string; idempotencyKey?: string }): string {
  const { issuedAt: _omit, ...rest } = isObj(input) ? input : ({} as Record<string, unknown>);
  return createHash('sha256').update(JSON.stringify(['notify.sendDirect.v2', stable(rest)])).digest('hex');
}

const sendSecureStored = (b: unknown) => (isObj(b) ? { outcome: b.outcome, channel: b.channel, messageLogId: b.messageLogId } : b);
/** Storage rules of the SECURITY answer: three fields, 15 minutes. The first call answers the same shape, so no answer carries a code either. */
export const SEND_SECURE_IDEMPOTENCY = { redactStored: sendSecureStored, replayBody: sendSecureStored, ttlMs: DIRECT_SEND_LIMITS.secureStoredTtlMs };

/** Purposes whose rendered body IS the secret (the one-time code, the bearer reveal link). Chosen by PURPOSE, never by variable names or message class (`AI_COST_ALERT` is SECURITY by class and carries no secret; `LEAD_REVEAL_LINK` is TRANSACTIONAL by class and is the secret). */
export const SECRET_BODY_PURPOSES: readonly string[] = ['LEAD_REVEAL_LINK', 'LEAD_REVEAL_OTP'];
/** The body a MOCK `MessageLog` row keeps: a fixed placeholder for a secret purpose (the adapter still gets the real body, real mode stores null), the body unchanged otherwise. No regex on caller key names. */
export function maskSecurityBody(purpose: string, body: string | undefined): string {
  return SECRET_BODY_PURPOSES.includes(purpose) ? `[redacted:${purpose}]` : (body ?? '');
}

/* ---------------------------------------------------------------- abuse budgets (design section 2.9) */

export interface DirectSendBudgets {
  perRecipientPurposePerHour: number; perRecipientPurposePerDay?: number; perRecipientAllPurposesPerDay: number; perCallerPerMinute: number; globalPerHour?: number; globalPerDay: number;
  /** distinct NEW recipients per caller and purpose per hour (sendSecure only) */ newRecipientsPerHour?: number;
}
/** CODE CEILINGS: configuration may lower a value, never raise it. */
export const DIRECT_SEND_BUDGETS: Record<DirectSendOp, DirectSendBudgets> = {
  sendDirect: { perRecipientPurposePerHour: 20, perRecipientAllPurposesPerDay: 60, perCallerPerMinute: 120, globalPerDay: 5000 },
  sendSecure: { perRecipientPurposePerHour: 3, perRecipientPurposePerDay: 10, perRecipientAllPurposesPerDay: 10, perCallerPerMinute: 20, globalPerHour: 300, globalPerDay: 2000, newRecipientsPerHour: 200 },
};
export function resolveDirectSendBudgets(op: DirectSendOp, overrides: Partial<Record<keyof DirectSendBudgets, number>> = {}): DirectSendBudgets {
  const out: Record<string, number> = {};
  for (const [k, ceiling] of Object.entries(DIRECT_SEND_BUDGETS[op])) {
    const o = overrides[k as keyof DirectSendBudgets];
    out[k] = typeof o === 'number' && Number.isSafeInteger(o) && o > 0 ? Math.min(o, ceiling as number) : (ceiling as number);
  }
  return out as unknown as DirectSendBudgets;
}
