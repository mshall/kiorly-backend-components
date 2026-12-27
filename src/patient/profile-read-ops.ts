import { hasField, type CompletenessRecordExtended, type RequirementField } from '@kiorly/patient-identity';
import { badRequest } from '../common/errors';
import { addressHash } from '../common/privacy-hash';

/**
 * AH-C2 P12-11b-bc: the narrow PatientProfile read ops of the `patient-identity` port, written as pure functions over minimal delegates so that every rule exists
 * ONCE on the owner and is testable without a database. Op names follow the W949 design (REV2, section 1): N1 `profileFacts`, `surgicalIntakeMissing` (R28),
 * N4 `resolveSubByAccountId`, N6 `scanProfiles`, N7 `contactChannelState`. N5 `maskedAccountCard` lives in `service-ports/patient-account-card-op.ts` (it reuses the ops masks).
 *
 * No new identifying value crosses: booleans, the market and locale (already named by the port contract), opaque ids and counts. NOT in these ops (class F candidates):
 * `createdAt` (a registration timestamp: the P12-10 policy header lists timestamps as needing their own decision), names, phone, email, birth date, gender, `id` of a row
 * the caller did not send. Every input rule is fail closed: a malformed or blank input is the same answer as an unknown subject, without a read.
 */
export const SCAN_PROFILES_MAX = 100;
export const CHANNEL_STATE_MAX = 8;
export const SURGICAL_INTAKE_FIELDS = ['name', 'dob', 'sex', 'mobile'] as const;
export const DEFAULT_SURGICAL_INTAKE_FIELDS = ['name', 'dob', 'sex'] as const;
/** The channels `contactChannelState` answers for. PUSH and INAPP have no address (today's rule: nothing is checked, never suppressed). */
export const CHANNELS = ['WHATSAPP', 'SMS', 'EMAIL', 'PUSH', 'INAPP'] as const;
const DEFAULT_MARKET = 'EG';
const MAX_KEY = 200;

/** The one lookup-key rule of the ops (same as `resolveSubject`): a non-blank string of at most 200 characters, EXACTLY as sent (no trim, no coercion). Anything else is "no such subject" without a read. */
const keyOf = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() && v.length <= MAX_KEY ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

export interface ProfileRow { sub?: string; id?: string; market?: string | null; preferredLocale?: string | null; phone?: string | null; email?: string | null; nameEn?: string | null; nameAr?: string | null; dateOfBirth?: Date | null; gender?: string | null; deletedAt?: Date | null }
export interface ProfileDelegate {
  findUnique(args: { where: Record<string, unknown>; select?: Record<string, boolean> }): Promise<ProfileRow | null>;
  findMany(args: { where: Record<string, unknown>; select: Record<string, boolean>; orderBy: unknown; take: number }): Promise<ProfileRow[]>;
  count(args: { where: Record<string, unknown> }): Promise<number>;
}
export interface SuppressionDelegate { count(args: { where: Record<string, unknown> }): Promise<number> }

/**
 * N1. One answer per subject for the facts the Marketplace reads of a profile. `live` = not deleted (`deletedAt` is null, the inline `!!deletedAt` of R16, R17, R26 and journey-runner:81);
 * `hasPhone` / `hasEmail` = the inline `!!phone` / `!!email` (R21, R26, patient-notice:97): derived booleans, never the value. `market` and `preferredLocale` are the fields `resolveSubject` already names.
 * `createdAt` is NOT here (class F candidate). An unknown or malformed subject answers `{ exists: false, live: false, hasPhone: false, hasEmail: false }`.
 */
export interface ProfileFacts { exists: boolean; live: boolean; hasPhone: boolean; hasEmail: boolean; market?: string; preferredLocale?: string }
export async function profileFacts(db: Pick<ProfileDelegate, 'findUnique'>, input: { sub?: unknown } | undefined): Promise<ProfileFacts> {
  const none: ProfileFacts = { exists: false, live: false, hasPhone: false, hasEmail: false };
  const sub = keyOf(input?.sub);
  if (!sub) return none;
  const p = await db.findUnique({ where: { sub }, select: { sub: true, market: true, preferredLocale: true, phone: true, email: true, deletedAt: true } });
  if (!p) return none;
  return {
    exists: true, live: !p.deletedAt, hasPhone: !!p.phone, hasEmail: !!p.email,
    ...(typeof p.market === 'string' && p.market ? { market: p.market } : {}),
    ...(typeof p.preferredLocale === 'string' && p.preferredLocale ? { preferredLocale: p.preferredLocale } : {}),
  };
}

/**
 * R28. The surgical intake completeness check ON THE OWNER with the shared `hasField` of `@kiorly/patient-identity` (no fork of the rule: a raw presence boolean would open the
 * gate for a non-null invalid `gender`). The mapping is the one of the Marketplace `missingSurgicalIntakeFields`: `name` from `nameEn` / `nameAr`, `dob` as `YYYY-MM-DD`,
 * `sex` as the lower-cased `gender`, `mobile` from `phone`. `required` is the caller's resolved list (it keeps reading its own env); default `name, dob, sex`; any other
 * value or shape is a 400 (a typo must not silently drop a requirement). An unknown or malformed subject is "everything required is missing".
 */
export async function surgicalIntakeMissing(db: Pick<ProfileDelegate, 'findUnique'>, input: { sub?: unknown; required?: unknown } | undefined): Promise<{ missing: RequirementField[] }> {
  let required: RequirementField[] = [...DEFAULT_SURGICAL_INTAKE_FIELDS];
  if (input?.required !== undefined) {
    const r = input.required;
    if (!Array.isArray(r) || r.length > SURGICAL_INTAKE_FIELDS.length * 2 || r.some((f) => typeof f !== 'string' || !(SURGICAL_INTAKE_FIELDS as readonly string[]).includes(f))) throw badRequest('INVALID_INPUT', `required must list only ${SURGICAL_INTAKE_FIELDS.join(', ')}`);
    required = r as RequirementField[];
  }
  const sub = keyOf(input?.sub);
  const p = sub ? await db.findUnique({ where: { sub }, select: { nameEn: true, nameAr: true, dateOfBirth: true, gender: true, phone: true } }) : null;
  const record = {
    nameEn: p?.nameEn ?? undefined, nameAr: p?.nameAr ?? undefined, dob: p?.dateOfBirth?.toISOString().slice(0, 10),
    sex: p?.gender?.toLowerCase() ?? undefined, mobileE164: p?.phone ?? undefined,
  } as unknown as CompletenessRecordExtended;
  return { missing: required.filter((f) => !hasField(record, f)) };
}

/** N4. The subject of an account id (`PatientProfile.id`, the opaque id of the admin lookups R29, R30, R34): `{ sub }` or null. A deleted profile still resolves (today's lookups do not filter `deletedAt`); callers needing liveness ask N1. */
export async function resolveSubByAccountId(db: Pick<ProfileDelegate, 'findUnique'>, input: { accountId?: unknown } | undefined): Promise<{ sub: string } | null> {
  const id = keyOf(input?.accountId);
  if (!id) return null;
  const p = await db.findUnique({ where: { id }, select: { sub: true } });
  return p && typeof p.sub === 'string' ? { sub: p.sub } : null;
}

/**
 * N6. Pseudonymous enumeration of profile subjects for the growth jobs, as narrow as the callers need: `sub` only (no `createdAt`, class F candidate), ordered by `sub` ascending
 * with an `afterSub` keyset cursor (R18), or a count (R36). Filters: `market` (exact), `liveOnly` (`deletedAt` null, the inline filter of R18 and R36). `limit` 1 to 100 (default 100).
 * `next` keeps today's R18 rule: the last `sub` ONLY when the page is full (`items.length === limit`), otherwise null. This is a bulk-enumeration surface (class B review): it never
 * returns more than 100 subjects per call and nothing else about them. A bad shape is a 400, never a partial answer.
 */
export async function scanProfiles(db: Pick<ProfileDelegate, 'findMany' | 'count'>, input: { mode?: unknown; market?: unknown; liveOnly?: unknown; afterSub?: unknown; limit?: unknown } | undefined): Promise<{ items: Array<{ sub: string }>; next: string | null } | { count: number }> {
  const i = input ?? {};
  const mode = i.mode === undefined ? 'list' : i.mode;
  if (mode !== 'list' && mode !== 'count') throw badRequest('INVALID_INPUT', 'mode must be list or count');
  if (i.market !== undefined && (typeof i.market !== 'string' || !i.market.trim() || i.market.length > 32)) throw badRequest('INVALID_INPUT', 'market must be a non-blank string of at most 32 characters');
  if (i.liveOnly !== undefined && typeof i.liveOnly !== 'boolean') throw badRequest('INVALID_INPUT', 'liveOnly must be a boolean');
  const base: Record<string, unknown> = { ...(i.liveOnly === true ? { deletedAt: null } : {}), ...(i.market !== undefined ? { market: i.market } : {}) };
  if (mode === 'count') {
    if (i.afterSub !== undefined || i.limit !== undefined) throw badRequest('INVALID_INPUT', 'count takes no afterSub or limit');
    return { count: await db.count({ where: base }) };
  }
  if (i.afterSub !== undefined && !keyOf(i.afterSub)) throw badRequest('INVALID_INPUT', 'afterSub must be a non-blank string of at most 200 characters');
  const limit = i.limit === undefined ? SCAN_PROFILES_MAX : i.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > SCAN_PROFILES_MAX) throw badRequest('INVALID_INPUT', `limit must be an integer from 1 to ${SCAN_PROFILES_MAX}`);
  const rows = await db.findMany({ where: { ...base, ...(i.afterSub !== undefined ? { sub: { gt: i.afterSub } } : {}) }, select: { sub: true }, orderBy: { sub: 'asc' }, take: limit });
  const items = rows.map((r) => ({ sub: String(r.sub) }));
  return { items, next: items.length === limit ? items[items.length - 1]!.sub : null };
}

/**
 * N7. Per channel `{ hasAddress, suppressed }` with the address hashed ON THE OWNER (no address, hash or phone crosses). The rule is `PreferenceCentreService.get`, `SuppressionService.isSuppressed`
 * and the send-gate / engagement callers: EMAIL uses `email`, PUSH and INAPP use no address (`hasAddress` false, `suppressed` false), every other channel uses `phone`; `suppressed` = a
 * `CommunicationSuppression` row for the market, the address hash and the channel (or `ALL`) that is not lifted. Market: the explicit `market` when sent (the caller's own value wins, as
 * `marketArg ?? profile.market`), else the profile market, else `EG`. An unknown subject has no address (all false). `hasAddress` is the inline truthiness of the column (`!!addr`).
 * Suppression and the profile are both PLATFORM models on the owner database, so this is an owner-local read with no cross-port dependency.
 */
export async function contactChannelState(db: { patientProfile: Pick<ProfileDelegate, 'findUnique'>; communicationSuppression: SuppressionDelegate }, input: { sub?: unknown; channels?: unknown; market?: unknown } | undefined): Promise<{ items: Array<{ channel: string; hasAddress: boolean; suppressed: boolean }> }> {
  const channels = input?.channels;
  if (!Array.isArray(channels) || channels.length === 0 || channels.length > CHANNEL_STATE_MAX || channels.some((c) => typeof c !== 'string' || !(CHANNELS as readonly string[]).includes(c))) throw badRequest('INVALID_INPUT', `channels must hold 1 to ${CHANNEL_STATE_MAX} of ${CHANNELS.join(', ')}`);
  if (input?.market !== undefined && !text(input.market)) throw badRequest('INVALID_INPUT', 'market must be a non-blank string');
  const sub = keyOf(input?.sub);
  const p = sub ? await db.patientProfile.findUnique({ where: { sub }, select: { market: true, phone: true, email: true } }) : null;
  const market = (input?.market as string | undefined) ?? p?.market ?? DEFAULT_MARKET;
  const items: Array<{ channel: string; hasAddress: boolean; suppressed: boolean }> = [];
  for (const channel of channels as string[]) {
    const addr = channel === 'PUSH' || channel === 'INAPP' ? null : channel === 'EMAIL' ? p?.email : p?.phone;
    if (!addr) { items.push({ channel, hasAddress: false, suppressed: false }); continue; }
    const suppressed = (await db.communicationSuppression.count({ where: { market, addressHash: { in: [addressHash(addr)] }, channel: { in: [channel, 'ALL'] }, liftedAt: null } })) > 0;
    items.push({ channel, hasAddress: true, suppressed });
  }
  return { items };
}
