/**
 * CommsOwnerPort (AH-C2 Phase B wave W1, task G2, W771). The comms owner keeps the `Message` and `NotificationPreference` tables. A service whose OWN database does not hold them (the Marketplace after the
 * split) reads the inbox, the channel switches, the frequency counts and the delivery status, and changes a channel switch, through this port instead of through its own Prisma client. Sends stay on the
 * `notify` port. Pure types and rules (no Nest, no Prisma, no imports) so `service-ports` and the implementations in `comms-owner-port` depend on it without a cycle.
 *
 * Rules of every call (enforced by `assertCommsOwnerCall`, on BOTH sides of the wire):
 *  - subject scoped: `sub` is required (a subject id is not an address and carries no PHI); there is no list-all and no cross-subject read;
 *  - fail closed: an owner that does not answer is a typed 503 `COMMS_OWNER_UNAVAILABLE`; the REMOTE client never answers a default, an empty list, a zero count or "enabled". The caller helper
 *    `readPreferenceFailClosed` turns that failure into "not enabled, not known", so a send that needs the switch is not sent;
 *  - one-way consent ratchet: only `source: 'PATIENT'` may send `enabled: true`; `STOP_KEYWORD` and `SYSTEM` may only disable or change quiet hours (no read-before-write, so no race);
 *  - a state change needs an idempotency key, one per LOGICAL call (never a digest of the values: ON, OFF, ON must be three effects);
 *  - a remote `liftSuppression` (like a remote `setPreference enabled: true`) is refused with `403 COMMS_OWNER_RATCHET` unless the owner opted in with `SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE=true` (default off); LOCAL is unaffected;
 *  - bounded: windows, template sets, page sizes, the `since` lower bound, the answer rows and the requeue prefix allow-list are closed; nothing else is accepted (the owner reads only the known fields);
 *  - suppression admin ops (W1 slice 2) are the one deliberate exception to subject scoping: `listSuppressions` / `suppressionStatus` / `addSuppression` / `liftSuppression` serve the
 *    super-admin suppression console and the inbound STOP path. Reads never return an address or a full hash (the last six hash characters only), the list is bounded (take <= 200),
 *    `addSuppression` carries the keyed address hash only (never the raw address: the caller hashes with the shared platform key) and both writes are keyed commands.
 *  - W1 slice 3 (DeviceToken registry gap ops): `activeDevices` / `listDevices` / `devicesByIds` / `deviceById` / `revokeDevice` serve the push-device registry the owner keeps. Reads are subject-scoped
 *    (`devicesByIds` is the bounded explicit-id read: 1..20 distinct ids for notification bindings, of `sub` only) and bounded (at most 10 active devices per subject); `listDevices` and `deviceById` never return the
 *    push token, while `activeDevices` / `devicesByIds` carry the token a sender needs (never logged). `revokeDevice` is a keyed restrict-only command: by id AND subject, or by token alone (registration parity: 16..4096 characters).
 *  - `source` is a CLAIM of the caller, not proof: over the wire the owner accepts `enabled: true` only when it has opted in (`SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE=true`, default off), and only a caller on its allow-list reaches it;
 *  - a command carries `issuedAt` and is refused when older than 15 minutes, so an old command cannot be replayed after the 24 h idempotency record expired.
 */
export const COMMS_OWNER_PORT = Symbol('COMMS_OWNER_PORT');
export const COMMS_OWNER_PORT_NAME = 'comms-owner' as const;

export const COMMS_CHANNELS = ['WHATSAPP', 'PUSH', 'SMS', 'EMAIL'] as const;
export type CommsChannel = (typeof COMMS_CHANNELS)[number];
export const COMMS_PREFERENCE_SOURCES = ['PATIENT', 'STOP_KEYWORD', 'SYSTEM'] as const;
export type CommsPreferenceSource = (typeof COMMS_PREFERENCE_SOURCES)[number];
/** Closed allow-list of the dedupe-key prefixes `requeueFailed` may touch. Adding a prefix is a reviewed change of this file. */
export const COMMS_REQUEUE_PREFIXES: readonly string[] = ['LAB_RESULT_RELEASED:'];
/** `requeuePerCall`: FAILED messages one requeue call may touch and deliver serially (small, so the call ends inside the 10 s port timeout). `sentSince`: rows one marketingSentSince answer carries. `commandMaxAgeMs` and `clockSkewMs`: a command's `issuedAt` must be this fresh (far below the 24 h idempotency record), so an old command can never be replayed after its record expired. */
export const COMMS_LIMITS = { inbox: 100, windows: 4, templates: 50, statusPage: 20, requeuePerCall: 5, sentSince: 200, suppressions: 200, suppressionTake: 100, devices: 10, deviceIds: 20, deviceTokenMin: 16, deviceToken: 4096, maxWindowMs: 31 * 86_400_000, commandMaxAgeMs: 15 * 60_000, clockSkewMs: 60_000 } as const;

export interface PreferenceView { channel: CommsChannel; enabled: boolean; quietStart: number | null; quietEnd: number | null; /** ROW: stored by the person or the system; DEFAULT: no row, the owner's default applies */ source: 'ROW' | 'DEFAULT' }
export interface PreferencesAnswer { items: PreferenceView[]; asOf: string }
export interface InboxAnswer { items: Array<Record<string, unknown>>; asOf: string }
export interface CountAnswer { counts: number[]; asOf: string }
/** newest first, at most COMMS_LIMITS.sentSince rows; `truncated` is true when there were more */
export interface SentSinceAnswer { sentAt: string[]; truncated: boolean; asOf: string }
export interface MessageStatusView { id: string; status: string; channel: string; createdAt: string; sentAt: string | null; /** the template identifier of the row (an id, never a body or an address): patient-notice.resolve checks it against its notice set */ templateId: string; /** only the keys `kind`, `ref`, `refType` of the message params, never a body or an address */ noticeParams?: { kind?: string; ref?: string; refType?: string } }
export interface MessageStatusAnswer { items: MessageStatusView[]; asOf: string }

/** W1 comms owner-port addition (CommsTemplate source read): one ACTIVE template by key, newest version; no list-all. */
export interface TemplateSourceView { key: string; version: number; subjectEn: string | null; subjectAr: string | null; textEn: string; textAr: string }
export interface TemplateSourceAnswer { template: TemplateSourceView | null; asOf: string }

/** W1 slice 2 (CommunicationSuppression): the super-admin list and STOP/inbound write. `addressHash` never leaves the owner — only its last 6 characters (`hashTail`). */
export const COMMS_SUPPRESSION_CHANNELS = ['WHATSAPP', 'SMS', 'EMAIL', 'PUSH', 'ALL'] as const;
export type CommsSuppressionChannel = (typeof COMMS_SUPPRESSION_CHANNELS)[number];
export const COMMS_SUPPRESSION_REASONS = ['STOP', 'BOUNCE', 'COMPLAINT', 'WITHDRAWAL', 'MANUAL'] as const;
export type CommsSuppressionReason = (typeof COMMS_SUPPRESSION_REASONS)[number];
export interface SuppressionView { id: string; market: string; channel: string; reason: string; source: string; createdAt: string; liftedAt: string | null; hashTail: string }
export interface SuppressionListAnswer { items: SuppressionView[]; asOf: string }
export interface SuppressionStatusView { id: string; liftedAt: string | null }
export interface SuppressionStatusAnswer { suppression: SuppressionStatusView | null; asOf: string }
export interface AddSuppressionAnswer { suppression: SuppressionView; asOf: string }
export interface LiftSuppressionAnswer { lifted: boolean; asOf: string }

/** W1 slice 3 (DeviceToken registry): one active push device as presented to a UI — the token is never part of this view. */
export interface DeviceView { id: string; platform: string; appVersion: string | null; locale: string | null; createdAt: string; lastSeenAt: string }
/** W1 slice 3: one active push device as a sender needs it (carries the push token; the caller never logs it). */
export interface ActiveDeviceView extends DeviceView { token: string }
export interface DeviceListAnswer { items: DeviceView[]; asOf: string }
export interface ActiveDeviceListAnswer { items: ActiveDeviceView[]; asOf: string }
export interface DeviceByIdAnswer { device: { id: string } | null; asOf: string }
export interface RevokeDeviceAnswer { revoked: boolean; asOf: string }

export interface PreferenceQuery { sub: string; channel?: CommsChannel }
export interface InboxQuery { sub: string; limit?: number }
export interface CountQuery { sub: string; windowsMs: number[]; templateIds: string[]; excludeChannel?: 'INAPP'; statuses: Array<'SENT' | 'SCHEDULED'> }
export interface SentSinceQuery { sub: string; since: string; excludeDedupeKey?: string }
/** Template key of one comms template (`<product>.<name>`, e.g. `kiorly.otp`); a key is not personal data. */
export interface TemplateSourceQuery { key: string }
/** `sub` is required in every form: a status read never crosses subjects (finding F1) */
export type MessageStatusQuery = { sub: string } & ({ id: string } | { dedupeKey: string } | { dedupeKeyPrefix: string; limit?: number });
export interface SetPreferenceCommand { sub: string; channel: CommsChannel; enabled?: boolean; quietStart?: number | null; quietEnd?: number | null; source: CommsPreferenceSource; idempotencyKey: string; /** ISO time the command was built; the owner refuses it when older than COMMS_LIMITS.commandMaxAgeMs */ issuedAt: string }
export interface MarkReadCommand { sub: string; id: string; idempotencyKey: string; issuedAt: string }
/** subject scoped: only the FAILED messages of `sub` under the allow-listed prefix, at most COMMS_LIMITS.requeuePerCall per call */
export interface RequeueFailedCommand { sub: string; dedupeKeyPrefix: string; idempotencyKey: string; issuedAt: string }
export interface RequeueFailedView { retried: number; delivered: number }
/** W1 slice 2: super-admin list; `includeLifted` absent/false = active rows only; `take` 1..COMMS_LIMITS.suppressions (default suppressionTake). */
export interface SuppressionListQuery { includeLifted?: boolean; take?: number }
export interface SuppressionStatusQuery { id: string }
/** `addressHash` is the keyed hash (`addressHash(address)` with the shared platform key), never the raw address; upsert semantics of SuppressionService.add. */
export interface AddSuppressionCommand { market: string; channel: CommsSuppressionChannel; reason: CommsSuppressionReason; source: string; addressHash: string; idempotencyKey: string; issuedAt: string }
/** compare-and-set: id + liftedAt null -> now; a second lift of the same row answers lifted: false */
export interface LiftSuppressionCommand { id: string; idempotencyKey: string; issuedAt: string }
/** W1 slice 3: active devices of one subject, newest `lastSeenAt` first; `take` 1..COMMS_LIMITS.devices (default COMMS_LIMITS.devices). */
export interface DeviceListQuery { sub: string; take?: number }
/** W1 slice 3: active device rows of ONE subject for explicit ids (notification bindings); 1..COMMS_LIMITS.deviceIds distinct safe ids. */
export interface DevicesByIdsQuery { sub: string; ids: string[] }
/** W1 slice 3: one active device by id AND subject; another subject's device reads like a missing one. */
export interface DeviceByIdQuery { id: string; sub: string }
/** W1 slice 3: revoke ONE active device by row id (with `sub`) or by push token (alone; exactly one of the two). Restrict-only, keyed command; `revoked` false when no active row matched. */
export interface RevokeDeviceCommand { id?: string; token?: string; sub?: string; idempotencyKey: string; issuedAt: string }

/** The one interface. LOCAL: in this process, on the database that owns the tables. REMOTE: a signed call to the comms owner service. */
export interface CommsOwnerPort {
  readonly mode: 'LOCAL' | 'REMOTE';
  getPreferences(q: PreferenceQuery): Promise<PreferencesAnswer>;
  listInApp(q: InboxQuery): Promise<InboxAnswer>;
  countRecent(q: CountQuery): Promise<CountAnswer>;
  marketingSentSince(q: SentSinceQuery): Promise<SentSinceAnswer>;
  messageStatus(q: MessageStatusQuery): Promise<MessageStatusAnswer>;
  /** W1: the ACTIVE `CommsTemplate` row for a key (newest version) as its source texts, or null; read-only, bounded, never a local read. */
  activeTemplate(q: TemplateSourceQuery): Promise<TemplateSourceAnswer>;
  /** W1 slice 2: super-admin suppression list, newest first, bounded; cross-subject by design (no address, hash tail only). */
  listSuppressions(q: SuppressionListQuery): Promise<SuppressionListAnswer>;
  /** W1 slice 2: one row's id/liftedAt for the lift-request guard, or null; no address or hash. */
  suppressionStatus(q: SuppressionStatusQuery): Promise<SuppressionStatusAnswer>;
  /** W1 slice 2: add or refresh a suppression by keyed address hash (manual admin add / inbound STOP). */
  addSuppression(c: AddSuppressionCommand): Promise<AddSuppressionAnswer>;
  /** W1 slice 2: lift one active suppression (CAS); answers whether a row was lifted. */
  liftSuppression(c: LiftSuppressionCommand): Promise<LiftSuppressionAnswer>;
  /** W1 slice 3: active push devices of one subject, newest first, bounded (token included: the caller addresses a push, never logs it). */
  activeDevices(q: DeviceListQuery): Promise<ActiveDeviceListAnswer>;
  /** W1 slice 3: the presented device list (same active rows WITHOUT the push token; counts / device-list UI). */
  listDevices(q: DeviceListQuery): Promise<DeviceListAnswer>;
  /** W1 slice 3: active push devices of `sub` for explicit ids (notification bindings), bounded; token included. */
  devicesByIds(q: DevicesByIdsQuery): Promise<ActiveDeviceListAnswer>;
  /** W1 slice 3: one active device by id + sub, `{ id }` only; null otherwise. */
  deviceById(q: DeviceByIdQuery): Promise<DeviceByIdAnswer>;
  /** W1 slice 3: revoke one active device by id+sub or by token (restrict-only, keyed command). */
  revokeDevice(c: RevokeDeviceCommand): Promise<RevokeDeviceAnswer>;
  setPreference(c: SetPreferenceCommand): Promise<PreferenceView>;
  markRead(c: MarkReadCommand): Promise<{ ok: true }>;
  requeueFailed(c: RequeueFailedCommand): Promise<RequeueFailedView>;
}

/** Operations of the port: which are state-changing (an idempotency key is required on the wire). */
export const COMMS_OWNER_OPS = { getPreferences: false, listInApp: false, countRecent: false, marketingSentSince: false, messageStatus: false, activeTemplate: false, listSuppressions: false, suppressionStatus: false, activeDevices: false, listDevices: false, devicesByIds: false, deviceById: false, setPreference: true, markRead: true, requeueFailed: true, addSuppression: true, liftSuppression: true, revokeDevice: true } as const;
export type CommsOwnerOp = keyof typeof COMMS_OWNER_OPS;

export type CommsOwnerPortMode = 'LOCAL' | 'REMOTE';
/** `COMMS_OWNER_PORT_REMOTE`: unset or false = LOCAL (today's behaviour, the default); true = REMOTE. Anything else is a start-up error (a typo must never silently keep or drop the routing). */
export function commsOwnerPortMode(env: Record<string, string | undefined> = process.env): CommsOwnerPortMode {
  const v = (env.COMMS_OWNER_PORT_REMOTE ?? '').trim().toLowerCase();
  if (!v || v === 'false') return 'LOCAL';
  if (v === 'true') return 'REMOTE';
  throw new Error(`COMMS_OWNER_PORT_REMOTE must be true or false (got "${v}")`);
}

/** A typed failure of the port. `retrySameKey` is true when the outcome is UNKNOWN (timeout, network, 5xx): the caller retries with the SAME key. */
export class CommsOwnerPortError extends Error {
  constructor(public readonly status: number, public readonly code: string, message?: string, public readonly retrySameKey = false, public readonly extra?: Record<string, unknown>) { super(message ?? code); }
}
export const COMMS_OWNER_ERROR = { BAD_INPUT: 'COMMS_OWNER_BAD_INPUT', UNAVAILABLE: 'COMMS_OWNER_UNAVAILABLE', RATCHET: 'COMMS_OWNER_RATCHET', NOT_LOCAL: 'COMMS_OWNER_NOT_LOCAL', STALE: 'COMMS_OWNER_STALE_COMMAND' } as const;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:_.\-@]{0,119}$/;
/** A comms template source key: `<product>.<name>` or the generic seed key `*.<name>` that in-code COMMS_TEMPLATE sources are keyed by (e.g. `*.otp`). */
const COMMS_TEMPLATE_KEY = /^(?:\*\.)?[A-Za-z0-9][A-Za-z0-9:_.\-@]*$/;
export function isCommsTemplateKey(key: unknown): key is string { return typeof key === 'string' && key.length >= 1 && key.length <= 120 && COMMS_TEMPLATE_KEY.test(key); }
const bad = (m: string) => new CommsOwnerPortError(400, COMMS_OWNER_ERROR.BAD_INPUT, m);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const safeId = (c: Record<string, unknown>, f: string, optional = false): string | undefined => {
  const v = c[f];
  if (v === undefined || v === null) { if (optional) return undefined; throw bad(`${f} is required`); }
  if (typeof v !== 'string' || !SAFE_ID.test(v)) throw bad(`${f} is malformed`);
  return v;
};
const oneOf = (c: Record<string, unknown>, f: string, allowed: readonly string[], optional = false) => {
  const v = c[f];
  if (v === undefined && optional) return;
  if (typeof v !== 'string' || !allowed.includes(v)) throw bad(`${f} must be one of ${allowed.join(', ')}`);
};
const hour = (c: Record<string, unknown>, f: string) => { const v = c[f]; if (v === undefined || v === null) return; if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 23) throw bad(`${f} must be an hour 0 to 23 or null`); };
/** W1 slice 3: `take` of the device reads — integer 1..COMMS_LIMITS.devices (the owner returns at most 10 active rows per subject). */
const deviceTake = (c: Record<string, unknown>) => { if (c.take !== undefined && (typeof c.take !== 'number' || !Number.isInteger(c.take) || c.take < 1 || c.take > COMMS_LIMITS.devices)) throw bad(`take must be an integer 1 to ${COMMS_LIMITS.devices}`); };
const iso = (c: Record<string, unknown>, f: string): number => { const v = c[f]; const t = typeof v === 'string' ? Date.parse(v) : NaN; if (Number.isNaN(t)) throw bad(`${f} must be an ISO date-time`); return t; };

/** Validates a call BEFORE any state is touched (caller side and owner side both run it). Throws a CommsOwnerPortError (400). Returns the same object so it composes. */
export function assertCommsOwnerCall<T extends object>(op: CommsOwnerOp, input: T, now: number = Date.now()): T {
  if (!isObj(input)) throw bad('the call must be an object');
  const c = input as Record<string, unknown>;
  if (COMMS_OWNER_OPS[op]) { const k = c.idempotencyKey; if (typeof k !== 'string' || k.length < 8 || k.length > 120 || !SAFE_ID.test(k)) throw bad('idempotencyKey (8 to 120 safe characters) is required');
    // a command is fresh (finding F3): an old command, replayed with its old key after the idempotency record expired, is refused instead of executed again
    const at = iso(c, 'issuedAt');
    if (at < now - COMMS_LIMITS.commandMaxAgeMs || at > now + COMMS_LIMITS.clockSkewMs) throw new CommsOwnerPortError(400, COMMS_OWNER_ERROR.STALE, 'the command is too old or from the future; build a new command with a new key');
  }
  switch (op) {
    case 'activeTemplate': if (!isCommsTemplateKey(c.key)) throw bad('key must be <product>.<name> or *.<name>'); break;
    case 'getPreferences': safeId(c, 'sub'); oneOf(c, 'channel', COMMS_CHANNELS, true); break;
    case 'listInApp': {
      safeId(c, 'sub');
      if (c.limit !== undefined && (typeof c.limit !== 'number' || !Number.isInteger(c.limit) || c.limit < 1 || c.limit > COMMS_LIMITS.inbox)) throw bad(`limit must be an integer 1 to ${COMMS_LIMITS.inbox}`);
      break;
    }
    case 'countRecent': {
      safeId(c, 'sub');
      const w = c.windowsMs;
      if (!Array.isArray(w) || w.length < 1 || w.length > COMMS_LIMITS.windows || w.some((x) => typeof x !== 'number' || !Number.isInteger(x) || x < 1 || x > COMMS_LIMITS.maxWindowMs)) throw bad(`windowsMs must be 1 to ${COMMS_LIMITS.windows} integers of 1 to ${COMMS_LIMITS.maxWindowMs} ms`);
      const t = c.templateIds;
      if (!Array.isArray(t) || t.length < 1 || t.length > COMMS_LIMITS.templates || t.some((x) => typeof x !== 'string' || !SAFE_ID.test(x))) throw bad(`templateIds must be 1 to ${COMMS_LIMITS.templates} safe ids`);
      oneOf(c, 'excludeChannel', ['INAPP'], true);
      const s = c.statuses;
      if (!Array.isArray(s) || s.length < 1 || s.length > 2 || s.some((x) => x !== 'SENT' && x !== 'SCHEDULED')) throw bad('statuses must be SENT and or SCHEDULED');
      break;
    }
    case 'marketingSentSince': { safeId(c, 'sub'); const s = iso(c, 'since'); if (s < now - COMMS_LIMITS.maxWindowMs || s > now + COMMS_LIMITS.clockSkewMs) throw bad(`since must lie within the last ${COMMS_LIMITS.maxWindowMs} ms`); if (c.excludeDedupeKey !== undefined && c.excludeDedupeKey !== null && (typeof c.excludeDedupeKey !== 'string' || c.excludeDedupeKey.length > 190)) throw bad('excludeDedupeKey is malformed'); break; }
    case 'messageStatus': {
      safeId(c, 'sub');
      const forms = ['id', 'dedupeKey', 'dedupeKeyPrefix'].filter((f) => c[f] !== undefined);
      if (forms.length !== 1) throw bad('exactly one of id, dedupeKey and dedupeKeyPrefix is required');
      if (c.id !== undefined) safeId(c, 'id');
      if (c.dedupeKey !== undefined && (typeof c.dedupeKey !== 'string' || !c.dedupeKey || c.dedupeKey.length > 190)) throw bad('dedupeKey is malformed');
      if (c.dedupeKeyPrefix !== undefined) {
        if (typeof c.dedupeKeyPrefix !== 'string' || c.dedupeKeyPrefix.length > 190 || !COMMS_REQUEUE_PREFIXES.some((p) => (c.dedupeKeyPrefix as string).startsWith(p))) throw bad('dedupeKeyPrefix is not on the allow-list');
        if (c.limit !== undefined && (typeof c.limit !== 'number' || !Number.isInteger(c.limit) || c.limit < 1 || c.limit > COMMS_LIMITS.statusPage)) throw bad(`limit must be an integer 1 to ${COMMS_LIMITS.statusPage}`);
      }
      break;
    }
    case 'setPreference': {
      safeId(c, 'sub'); oneOf(c, 'channel', COMMS_CHANNELS); oneOf(c, 'source', COMMS_PREFERENCE_SOURCES);
      if (c.enabled !== undefined && typeof c.enabled !== 'boolean') throw bad('enabled must be a boolean');
      if (c.enabled === undefined && c.quietStart === undefined && c.quietEnd === undefined) throw bad('nothing to change');
      hour(c, 'quietStart'); hour(c, 'quietEnd');
      if (c.enabled === true && c.source !== 'PATIENT') throw new CommsOwnerPortError(403, COMMS_OWNER_ERROR.RATCHET, 'only the person can turn a channel on');
      break;
    }
    case 'markRead': safeId(c, 'sub'); safeId(c, 'id'); break;
    case 'requeueFailed': {
      safeId(c, 'sub');
      const p = c.dedupeKeyPrefix;
      if (typeof p !== 'string' || p.length > 190 || !COMMS_REQUEUE_PREFIXES.some((x) => p.startsWith(x))) throw bad('dedupeKeyPrefix is not on the allow-list');
      break;
    }
    case 'listSuppressions': {
      if (c.includeLifted !== undefined && typeof c.includeLifted !== 'boolean') throw bad('includeLifted must be a boolean');
      if (c.take !== undefined && (typeof c.take !== 'number' || !Number.isInteger(c.take) || c.take < 1 || c.take > COMMS_LIMITS.suppressions)) throw bad(`take must be an integer 1 to ${COMMS_LIMITS.suppressions}`);
      break;
    }
    case 'suppressionStatus': safeId(c, 'id'); break;
    case 'addSuppression': {
      safeId(c, 'market'); safeId(c, 'source'); oneOf(c, 'channel', COMMS_SUPPRESSION_CHANNELS); oneOf(c, 'reason', COMMS_SUPPRESSION_REASONS);
      if (typeof c.addressHash !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(c.addressHash)) throw bad('addressHash must be the keyed hash of an address (32 to 64 url-safe characters)');
      break;
    }
    case 'liftSuppression': safeId(c, 'id'); break;
    case 'activeDevices': safeId(c, 'sub'); deviceTake(c); break;
    case 'listDevices': safeId(c, 'sub'); deviceTake(c); break; // kimi non-blocking note 2: same take validation as activeDevices
    case 'devicesByIds': {
      safeId(c, 'sub'); // F2: explicit-id read is scoped to the caller's subject
      const ids = c.ids;
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > COMMS_LIMITS.deviceIds || ids.some((x) => typeof x !== 'string' || !SAFE_ID.test(x))) throw bad(`ids must be 1 to ${COMMS_LIMITS.deviceIds} safe device ids`);
      if (new Set(ids).size !== ids.length) throw bad('ids must be distinct');
      break;
    }
    case 'deviceById': safeId(c, 'id'); safeId(c, 'sub'); break;
    case 'revokeDevice': {
      const hasId = c.id !== undefined; const hasToken = c.token !== undefined;
      if (hasId === hasToken) throw bad('exactly one of id and token is required');
      if (hasId) { safeId(c, 'id'); safeId(c, 'sub'); } // F2: revoke by id is scoped to the caller's subject; token revoke stays standalone
      if (hasToken) {
        const t = c.token;
        // F1: registration (engagement.controller DeviceBody) stores 16..4096 characters with no character rule; revoke accepts exactly that set.
        if (typeof t !== 'string' || t.length < COMMS_LIMITS.deviceTokenMin || t.length > COMMS_LIMITS.deviceToken) throw bad(`token must be ${COMMS_LIMITS.deviceTokenMin} to ${COMMS_LIMITS.deviceToken} characters, as registration stores it`);
      }
      break;
    }
  }
  return input;
}

/**
 * Caller helper for a send that needs the channel switch. Any failure of the owner (not only a CommsOwnerPortError) means the switch is UNKNOWN: the answer is `{ enabled: false, known: false }`
 * and the caller does not send. A row-less answer from the owner is `known: true` with the owner's default; only the owner may say that.
 */
export async function readPreferenceFailClosed(port: Pick<CommsOwnerPort, 'getPreferences'>, q: { sub: string; channel: CommsChannel }): Promise<{ enabled: boolean; known: boolean; quietStart: number | null; quietEnd: number | null }> {
  try {
    const a = await port.getPreferences(q);
    const p = a?.items?.find((i) => i.channel === q.channel);
    if (!p || typeof p.enabled !== 'boolean') return { enabled: false, known: false, quietStart: null, quietEnd: null };
    return { enabled: p.enabled, known: true, quietStart: p.quietStart ?? null, quietEnd: p.quietEnd ?? null };
  } catch { return { enabled: false, known: false, quietStart: null, quietEnd: null }; }
}

/** Counts for a frequency cap, or `null` when the owner did not answer: the cap is then UNKNOWN and the caller defers (a zero is never invented). */
export async function countRecentFailClosed(port: Pick<CommsOwnerPort, 'countRecent'>, q: CountQuery): Promise<number[] | null> {
  try {
    const a = await port.countRecent(q);
    return Array.isArray(a?.counts) && a.counts.length === q.windowsMs.length && a.counts.every((n) => Number.isInteger(n) && n >= 0) ? a.counts : null;
  } catch { return null; }
}

/** Keys for the commands: one per LOGICAL call (the random nonce comes first, so the 120 character cut never drops it), a transport retry reuses the same key. The owner methods are upserts, so a second logical call converges. */
export const commsOwnerKey = {
  setPreference: (sub: string, channel: string, nonce: string) => `comms-pref:${nonce}:${sub}:${channel}`.replace(/[^A-Za-z0-9:_.\-@]/g, '_').slice(0, 120),
  markRead: (sub: string, id: string, nonce: string) => `comms-read:${nonce}:${sub}:${id}`.replace(/[^A-Za-z0-9:_.\-@]/g, '_').slice(0, 120),
  requeueFailed: (sub: string, prefix: string, nonce: string) => `comms-requeue:${nonce}:${sub}:${prefix}`.replace(/[^A-Za-z0-9:_.\-@]/g, '_').slice(0, 120),
  addSuppression: (market: string, channel: string, nonce: string) => `comms-supp:${nonce}:${market}:${channel}`.replace(/[^A-Za-z0-9:_.\-@]/g, '_').slice(0, 120),
  liftSuppression: (id: string, nonce: string) => `comms-lift:${nonce}:${id}`.replace(/[^A-Za-z0-9:_.\-@]/g, '_').slice(0, 120),
  /** W1 slice 3: the key carries ONLY the random nonce (never a push token or a device id). */
  revokeDevice: (nonce: string) => `comms-devrev:${nonce}`.replace(/[^A-Za-z0-9:_.\-@]/g, '_').slice(0, 120),
} as const;
