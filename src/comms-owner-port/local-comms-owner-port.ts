import {
  COMMS_CHANNELS, COMMS_LIMITS, COMMS_OWNER_ERROR, CommsOwnerPortError, assertCommsOwnerCall,
  type ActiveDeviceListAnswer, type ActiveDeviceView, type AddSuppressionAnswer, type AddSuppressionCommand, type CommsChannel, type CommsOwnerPort, type DeviceByIdAnswer, type DeviceByIdQuery, type DeviceListAnswer, type DeviceListQuery, type DevicesByIdsQuery, type DeviceView, type LiftSuppressionAnswer, type LiftSuppressionCommand, type RevokeDeviceAnswer, type RevokeDeviceCommand, type SuppressionListAnswer, type SuppressionListQuery, type SuppressionStatusAnswer, type SuppressionStatusQuery, type SuppressionView, type CountAnswer, type CountQuery, type InboxAnswer, type InboxQuery, type MarkReadCommand, type MessageStatusAnswer, type MessageStatusQuery, type TemplateSourceAnswer, type TemplateSourceQuery, type MessageStatusView,
  type PreferenceQuery, type PreferenceView, type PreferencesAnswer, type RequeueFailedCommand, type RequeueFailedView, type SentSinceAnswer, type SentSinceQuery, type SetPreferenceCommand,
} from '../common/ports/comms-owner-port';

/** The slice of EngagementService the port uses (structural, so the unit suite drives it with a fake and the real service satisfies it). Nothing of its logic is copied here. */
export interface CommsOwnerEngagement {
  inbox(sub: string): Promise<Array<Record<string, unknown>>>;
  markRead(sub: string, id: string): Promise<unknown>;
  setPreference(sub: string, channel: string, p: { enabled?: boolean; quietStart?: number | null; quietEnd?: number | null }): Promise<unknown>;
  marketingSentSince(sub: string, since: Date, excludeDedupeKey?: string | null): Promise<Date[]>;
  /** delivers one SCHEDULED message now; answers its final status */
  deliver(id: string): Promise<string>;
}
export interface PreferenceRow { channel: string; enabled: boolean; quietStart: number | null; quietEnd: number | null }
/** One ACTIVE comms template row as the source layer needs it (no bodies of other kinds, no variables/purposes). */
export interface TemplateSourceRow { key: string; version: number; subjectEn: string | null; subjectAr: string | null; textEn: string; textAr: string }
export interface MessageRow { id: string; sub?: string; status: string; channel: string; templateId: string; createdAt: Date; sentAt: Date | null; params?: unknown }
/** W1 slice 2: one CommunicationSuppression row (the owner keeps it; only `hashTail` leaves through the port). */
export interface SuppressionRow { id: string; market: string; channel: string; reason: string; source: string; addressHash: string; createdAt: Date; liftedAt: Date | null }
/** W1 slice 3: one DeviceToken row (the owner keeps it; `token` leaves through `activeDevices`/`devicesByIds` only). */
export interface DeviceTokenRow { id: string; sub?: string; platform: string; token: string; appVersion: string | null; locale: string | null; createdAt: Date; lastSeenAt: Date; revokedAt: Date | null }
/** The owner-side reads and the one bulk write that EngagementService has no method for (they moved here from the Marketplace call sites; see PrismaCommsOwnerStore). */
export interface CommsOwnerStore {
  preferences(sub: string, channel?: string): Promise<PreferenceRow[]>;
  count(i: { sub: string; since: Date; templateIds: string[]; excludeChannel?: 'INAPP'; statuses: string[] }): Promise<number>;
  messages(q: { sub: string; id?: string; dedupeKey?: string; dedupeKeyPrefix?: string; limit?: number }): Promise<MessageRow[]>;
  /** FAILED to SCHEDULED for the ids of ONE subject that are still FAILED (a compare-and-set, so a concurrent retry does not double); at most `limit`; answers the ids it changed */
  requeueFailed(sub: string, prefix: string, now: Date, limit: number): Promise<string[]>;
  /** W1: the ACTIVE template row for one key, newest version; null when there is none. Read-only. */
  templateSource(key: string): Promise<TemplateSourceRow | null>;
  /** W1 slice 2: super-admin suppression rows, newest first; includeLifted false = active only; take bounded by the caller. */
  listSuppressions(q: { includeLifted: boolean; take: number }): Promise<SuppressionRow[]>;
  suppressionStatus(id: string): Promise<{ id: string; liftedAt: Date | null } | null>;
  /** upsert by (market, channel, addressHash); a repeat suppresses again (liftedAt null, reason/source updated), as SuppressionService.add. */
  addSuppression(i: { market: string; channel: string; reason: string; source: string; addressHash: string }): Promise<SuppressionRow>;
  /** CAS: id + liftedAt null -> now; true when a row was lifted. */
  liftSuppression(id: string): Promise<boolean>;
  /** W1 slice 3: active push devices of one subject, newest lastSeenAt first, bounded (take already capped). */
  activeDevices(sub: string, take: number): Promise<DeviceTokenRow[]>;
  /** W1 slice 3: active push devices of ONE subject for explicit ids (caller-bounded), newest first. */
  devicesByIds(sub: string, ids: string[]): Promise<DeviceTokenRow[]>;
  /** W1 slice 3: one active device by id AND subject; `{ id }` only (never the token), or null. */
  deviceById(id: string, sub: string): Promise<{ id: string } | null>;
  /** W1 slice 3: revoke ONE active row by id+sub or by token (CAS on revokedAt null); true when a row was active and is now revoked. */
  revokeDevice(i: { id: string; sub: string } | { token: string }, now: Date): Promise<boolean>;
}

const NOTICE_KEYS = ['kind', 'ref', 'refType'] as const;
const noticeParams = (params: unknown): MessageStatusView['noticeParams'] | undefined => {
  if (!params || typeof params !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const k of NOTICE_KEYS) { const v = (params as Record<string, unknown>)[k]; if (typeof v === 'string') out[k] = v.slice(0, 120); }
  return Object.keys(out).length ? out : undefined;
};
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
const asOf = () => new Date().toISOString();
/** W1 slice 2: the suppression admin view carries only the last six hash characters (never the address or the full hash). */
const suppressionView = (r: SuppressionRow): SuppressionView => ({ id: r.id, market: r.market, channel: r.channel, reason: r.reason, source: r.source, createdAt: iso(r.createdAt)!, liftedAt: iso(r.liftedAt), hashTail: r.addressHash.slice(-6) });
/** W1 slice 3: sender view carries the push token; presented view (listDevices, deviceById) never does. */
const activeDeviceView = (r: DeviceTokenRow): ActiveDeviceView => ({ id: r.id, platform: r.platform, token: r.token, appVersion: r.appVersion ?? null, locale: r.locale ?? null, createdAt: iso(r.createdAt)!, lastSeenAt: iso(r.lastSeenAt)! });
const deviceView = (r: DeviceTokenRow): DeviceView => ({ id: r.id, platform: r.platform, appVersion: r.appVersion ?? null, locale: r.locale ?? null, createdAt: iso(r.createdAt)!, lastSeenAt: iso(r.lastSeenAt)! });

/** The preference view the owner answers today (`EngagementService.preferences`): all four channels, the row where there is one, else the default (enabled, no quiet hours) marked DEFAULT. */
export function preferenceViews(rows: PreferenceRow[], channel?: CommsChannel): PreferenceView[] {
  return COMMS_CHANNELS.filter((c) => !channel || c === channel).map((c) => {
    const r = rows.find((x) => x.channel === c);
    return r ? { channel: c, enabled: r.enabled, quietStart: r.quietStart ?? null, quietEnd: r.quietEnd ?? null, source: 'ROW' as const } : { channel: c, enabled: true, quietStart: null, quietEnd: null, source: 'DEFAULT' as const };
  });
}

/**
 * The owner-side implementation: today's behaviour behind the port, in the process that owns the tables. Every input is validated again (never trust the caller). It holds no remote state; it is the object
 * the owner serves to other services (`CommsOwnerPortHandlers`) and the default for a service that owns the tables itself.
 */
export class LocalCommsOwnerPort implements CommsOwnerPort {
  readonly mode = 'LOCAL' as const;
  constructor(private readonly engagement: CommsOwnerEngagement, private readonly store: CommsOwnerStore) {}

  async getPreferences(q: PreferenceQuery): Promise<PreferencesAnswer> {
    assertCommsOwnerCall('getPreferences', q);
    return { items: preferenceViews(await this.store.preferences(q.sub, q.channel), q.channel), asOf: asOf() };
  }
  /** W1: ACTIVE template source texts by key (newest version), mapped explicitly so no other column leaves the owner. */
  async activeTemplate(q: TemplateSourceQuery): Promise<TemplateSourceAnswer> {
    assertCommsOwnerCall('activeTemplate', q);
    const r = await this.store.templateSource(q.key);
    return { template: r ? { key: r.key, version: r.version, subjectEn: r.subjectEn ?? null, subjectAr: r.subjectAr ?? null, textEn: r.textEn, textAr: r.textAr } : null, asOf: asOf() };
  }
  async listInApp(q: InboxQuery): Promise<InboxAnswer> {
    assertCommsOwnerCall('listInApp', q);
    // JSON round trip: dates become ISO strings, so LOCAL answers exactly what REMOTE decodes (one shape for both modes)
    const items = (await this.engagement.inbox(q.sub)).slice(0, q.limit ?? COMMS_LIMITS.inbox);
    return { items: JSON.parse(JSON.stringify(items)) as Array<Record<string, unknown>>, asOf: asOf() };
  }
  async countRecent(q: CountQuery): Promise<CountAnswer> {
    assertCommsOwnerCall('countRecent', q);
    const now = Date.now();
    const counts = await Promise.all(q.windowsMs.map((w) => this.store.count({ sub: q.sub, since: new Date(now - w), templateIds: q.templateIds, excludeChannel: q.excludeChannel, statuses: q.statuses })));
    return { counts, asOf: asOf() };
  }
  async marketingSentSince(q: SentSinceQuery): Promise<SentSinceAnswer> {
    assertCommsOwnerCall('marketingSentSince', q);
    const rows = (await this.engagement.marketingSentSince(q.sub, new Date(q.since), q.excludeDedupeKey ?? null)).map((d) => new Date(d).getTime()).sort((a, b) => b - a);
    return { sentAt: rows.slice(0, COMMS_LIMITS.sentSince).map((t) => new Date(t).toISOString()), truncated: rows.length > COMMS_LIMITS.sentSince, asOf: asOf() };
  }
  async messageStatus(q: MessageStatusQuery): Promise<MessageStatusAnswer> {
    assertCommsOwnerCall('messageStatus', q);
    const rows = await this.store.messages(q as { sub: string; id?: string; dedupeKey?: string; dedupeKeyPrefix?: string; limit?: number });
    // a message of another subject (or without a subject) answers exactly like a missing one, whatever the store returned
    const mine = rows.filter((r) => r.sub === q.sub);
    return { items: mine.map((r) => ({ id: r.id, status: r.status, channel: r.channel, createdAt: iso(r.createdAt)!, sentAt: iso(r.sentAt), templateId: r.templateId, ...(noticeParams(r.params) ? { noticeParams: noticeParams(r.params) } : {}) })), asOf: asOf() };
  }
  async setPreference(c: SetPreferenceCommand): Promise<PreferenceView> {
    assertCommsOwnerCall('setPreference', c);
    const p: { enabled?: boolean; quietStart?: number | null; quietEnd?: number | null } = {};
    if (c.enabled !== undefined) p.enabled = c.enabled;
    if (c.quietStart !== undefined) p.quietStart = c.quietStart;
    if (c.quietEnd !== undefined) p.quietEnd = c.quietEnd;
    await this.engagement.setPreference(c.sub, c.channel, p);
    return preferenceViews(await this.store.preferences(c.sub, c.channel), c.channel)[0]!;
  }
  async markRead(c: MarkReadCommand): Promise<{ ok: true }> {
    assertCommsOwnerCall('markRead', c);
    await this.engagement.markRead(c.sub, c.id);
    return { ok: true };
  }
  async requeueFailed(c: RequeueFailedCommand): Promise<RequeueFailedView> {
    assertCommsOwnerCall('requeueFailed', c);
    const ids = await this.store.requeueFailed(c.sub, c.dedupeKeyPrefix, new Date(), COMMS_LIMITS.requeuePerCall);
    let delivered = 0;
    for (const id of ids) if ((await this.engagement.deliver(id)) === 'SENT') delivered++;
    return { retried: ids.length, delivered };
  }
  async listSuppressions(q: SuppressionListQuery): Promise<SuppressionListAnswer> {
    assertCommsOwnerCall('listSuppressions', q);
    const rows = await this.store.listSuppressions({ includeLifted: q.includeLifted === true, take: q.take ?? COMMS_LIMITS.suppressionTake });
    return { items: rows.map(suppressionView), asOf: asOf() };
  }
  async suppressionStatus(q: SuppressionStatusQuery): Promise<SuppressionStatusAnswer> {
    assertCommsOwnerCall('suppressionStatus', q);
    const r = await this.store.suppressionStatus(q.id);
    return { suppression: r ? { id: r.id, liftedAt: iso(r.liftedAt) } : null, asOf: asOf() };
  }
  async addSuppression(c: AddSuppressionCommand): Promise<AddSuppressionAnswer> {
    assertCommsOwnerCall('addSuppression', c);
    const row = await this.store.addSuppression({ market: c.market, channel: c.channel, reason: c.reason, source: c.source, addressHash: c.addressHash });
    return { suppression: suppressionView(row), asOf: asOf() };
  }
  async liftSuppression(c: LiftSuppressionCommand): Promise<LiftSuppressionAnswer> {
    assertCommsOwnerCall('liftSuppression', c);
    return { lifted: await this.store.liftSuppression(c.id), asOf: asOf() };
  }
  async activeDevices(q: DeviceListQuery): Promise<ActiveDeviceListAnswer> {
    assertCommsOwnerCall('activeDevices', q);
    const rows = await this.store.activeDevices(q.sub, q.take ?? COMMS_LIMITS.devices);
    return { items: rows.map(activeDeviceView), asOf: asOf() };
  }
  async listDevices(q: DeviceListQuery): Promise<DeviceListAnswer> {
    assertCommsOwnerCall('listDevices', q);
    const rows = await this.store.activeDevices(q.sub, q.take ?? COMMS_LIMITS.devices);
    return { items: rows.map(deviceView), asOf: asOf() };
  }
  async devicesByIds(q: DevicesByIdsQuery): Promise<ActiveDeviceListAnswer> {
    assertCommsOwnerCall('devicesByIds', q);
    const rows = await this.store.devicesByIds(q.sub, q.ids);
    return { items: rows.map(activeDeviceView), asOf: asOf() };
  }
  async deviceById(q: DeviceByIdQuery): Promise<DeviceByIdAnswer> {
    assertCommsOwnerCall('deviceById', q);
    const r = await this.store.deviceById(q.id, q.sub);
    return { device: r ? { id: r.id } : null, asOf: asOf() };
  }
  async revokeDevice(c: RevokeDeviceCommand): Promise<RevokeDeviceAnswer> {
    assertCommsOwnerCall('revokeDevice', c);
    return { revoked: await this.store.revokeDevice(c.id !== undefined ? { id: c.id, sub: c.sub! } : { token: c.token! }, new Date()), asOf: asOf() };
  }
}
export { COMMS_OWNER_ERROR, CommsOwnerPortError };

/** A structural slice of the Prisma delegates the store touches (the real PrismaService satisfies it; the unit suite drives it with a fake). */
export interface CommsOwnerPrisma {
  /** W1: the comms-owned template table (ACTIVE row for a key, newest version). */
  commsTemplate: { findFirst(a: { where: { key: string; status: string }; orderBy: { version: 'desc' } }): Promise<TemplateSourceRow | null> };
  notificationPreference: { findMany(a: { where: { sub: string; channel?: string } }): Promise<PreferenceRow[]> };
  message: {
    count(a: { where: Record<string, unknown> }): Promise<number>;
    findMany(a: { where: Record<string, unknown>; take?: number; orderBy?: Record<string, string> }): Promise<MessageRow[]>;
    findUnique(a: { where: Record<string, unknown> }): Promise<MessageRow | null>;
    updateMany(a: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  /** W1 slice 3: the push device registry the comms owner keeps (only the calls the store makes). */
  deviceToken: {
    findMany(a: { where: Record<string, unknown>; orderBy?: { lastSeenAt: 'desc' }; take?: number }): Promise<DeviceTokenRow[]>;
    findFirst(a: { where: Record<string, unknown>; select: { id: true } }): Promise<{ id: string } | null>;
    updateMany(a: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  /** W1 slice 2: the suppression table the comms owner keeps (only the calls the store makes). */
  communicationSuppression: {
    findMany(a: { where: Record<string, unknown>; orderBy: { createdAt: 'desc' }; take: number }): Promise<SuppressionRow[]>;
    findUnique(a: { where: { id: string } }): Promise<SuppressionRow | null>;
    updateMany(a: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
    upsert(a: { where: { market_channel_addressHash: { market: string; channel: string; addressHash: string } }; create: Record<string, unknown>; update: Record<string, unknown> }): Promise<SuppressionRow>;
  };
}
/** The three Prisma queries that used to sit in the Marketplace (patient-notice counts, handoff lookups and replay), written once on the owner. Semantics are copied verbatim from those call sites and pinned by tests. */
export class PrismaCommsOwnerStore implements CommsOwnerStore {
  constructor(private readonly prisma: CommsOwnerPrisma) {}
  templateSource(key: string) { return this.prisma.commsTemplate.findFirst({ where: { key, status: 'ACTIVE' }, orderBy: { version: 'desc' } }); }
  preferences(sub: string, channel?: string) { return this.prisma.notificationPreference.findMany({ where: { sub, ...(channel ? { channel } : {}) } }); }
  count(i: { sub: string; since: Date; templateIds: string[]; excludeChannel?: 'INAPP'; statuses: string[] }) {
    return this.prisma.message.count({ where: { sub: i.sub, ...(i.excludeChannel ? { channel: { not: i.excludeChannel } } : {}), templateId: { in: i.templateIds }, status: { in: i.statuses }, createdAt: { gte: i.since } } });
  }
  async messages(q: { sub: string; id?: string; dedupeKey?: string; dedupeKeyPrefix?: string; limit?: number }): Promise<MessageRow[]> {
    if (!q.sub) return [];
    if (q.id) { const m = await this.prisma.message.findUnique({ where: { id: q.id } }); return m && m.sub === q.sub ? [m] : []; }
    if (q.dedupeKey) { const m = await this.prisma.message.findUnique({ where: { dedupeKey: q.dedupeKey } }); return m && m.sub === q.sub ? [m] : []; }
    return this.prisma.message.findMany({ where: { dedupeKey: { startsWith: q.dedupeKeyPrefix }, sub: q.sub }, take: q.limit ?? COMMS_LIMITS.statusPage, orderBy: { createdAt: 'asc' } });
  }
  async requeueFailed(sub: string, prefix: string, now: Date, limit: number): Promise<string[]> {
    if (!sub) return [];
    const failed = await this.prisma.message.findMany({ where: { sub, dedupeKey: { startsWith: prefix }, status: 'FAILED' }, take: Math.min(limit, COMMS_LIMITS.requeuePerCall) });
    const ids: string[] = [];
    for (const m of failed) { const r = await this.prisma.message.updateMany({ where: { id: m.id, sub, status: 'FAILED' }, data: { status: 'SCHEDULED', scheduledFor: now, reason: null } }); if (r.count) ids.push(m.id); }
    return ids;
  }
  listSuppressions(q: { includeLifted: boolean; take: number }): Promise<SuppressionRow[]> {
    return this.prisma.communicationSuppression.findMany({ where: q.includeLifted ? {} : { liftedAt: null }, orderBy: { createdAt: 'desc' }, take: Math.min(q.take, COMMS_LIMITS.suppressions) });
  }
  async suppressionStatus(id: string) {
    const r = await this.prisma.communicationSuppression.findUnique({ where: { id } });
    return r ? { id: r.id, liftedAt: r.liftedAt } : null;
  }
  addSuppression(i: { market: string; channel: string; reason: string; source: string; addressHash: string }): Promise<SuppressionRow> {
    return this.prisma.communicationSuppression.upsert({
      where: { market_channel_addressHash: { market: i.market, channel: i.channel, addressHash: i.addressHash } },
      create: { market: i.market, channel: i.channel, addressHash: i.addressHash, reason: i.reason, source: i.source },
      update: { liftedAt: null, reason: i.reason, source: i.source },
    });
  }
  async liftSuppression(id: string): Promise<boolean> {
    const r = await this.prisma.communicationSuppression.updateMany({ where: { id, liftedAt: null }, data: { liftedAt: new Date() } });
    return r.count > 0;
  }
  activeDevices(sub: string, take: number): Promise<DeviceTokenRow[]> {
    return this.prisma.deviceToken.findMany({ where: { sub, revokedAt: null }, orderBy: { lastSeenAt: 'desc' }, take: Math.min(take, COMMS_LIMITS.devices) });
  }
  devicesByIds(sub: string, ids: string[]): Promise<DeviceTokenRow[]> {
    return this.prisma.deviceToken.findMany({ where: { sub, id: { in: ids }, revokedAt: null }, orderBy: { lastSeenAt: 'desc' } });
  }
  deviceById(id: string, sub: string): Promise<{ id: string } | null> {
    return this.prisma.deviceToken.findFirst({ where: { id, sub, revokedAt: null }, select: { id: true } });
  }
  async revokeDevice(i: { id: string; sub: string } | { token: string }, now: Date): Promise<boolean> {
    const where = 'id' in i ? { id: i.id, sub: i.sub, revokedAt: null } : { token: i.token, revokedAt: null };
    const r = await this.prisma.deviceToken.updateMany({ where, data: { revokedAt: now } });
    return r.count > 0;
  }
}
