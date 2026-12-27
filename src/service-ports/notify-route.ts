import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { isPortRemote } from '../common/ports/port-config';
import { PortError, PortUnavailableError } from './port-contract';
import { PortClients } from './port-clients';
import { EngagementService } from '../engagement/engagement-public';

/**
 * P12-02-1: the notify route step. When the notify port is REMOTE (the shared notify pipeline and the MessageLog/Message rows belong to the owner process), the template-send
 * method of this process's EngagementService is replaced, on that one instance, by a call to the existing durable `notify.send` port. Nothing else changes: callers keep
 * calling `engagement.notify(sub, { kind, ... })` and receive the Message id array they always got. LOCAL mode never installs it (behaviour unchanged).
 *
 * Every other local write of the queue is either ROUTED or DENIED with a typed 503 NOTIFY_ROUTE_NOT_AVAILABLE: it is never executed on this database and never silently
 * dropped. `scheduleReviewInvite` and `scheduleBookingReminders` call `this.notify(...)` and therefore go through the port without a wrapper. `registerDeliveryGuard`
 * keeps its signature; a guard registered on this instance does not run at the owner (the documented P12-02-6 gap), so it is not denied here.
 */
export const NOTIFY_ROUTE_ERROR = { UNAVAILABLE: 'NOTIFY_ROUTE_UNAVAILABLE', NOT_AVAILABLE: 'NOTIFY_ROUTE_NOT_AVAILABLE' } as const;
/** The methods the route replaces on the EngagementService instance when notify is REMOTE. */
export const NOTIFY_ROUTE_ROUTED = ['notify'] as const;
/** The local queue methods the route denies when notify is REMOTE: they are served by the owner's EngagementService, never here. */
export const NOTIFY_ROUTE_DENIED = ['deliver', 'processDue', 'cancelBookingMessages'] as const;
export type NotifyRouteDenied = (typeof NOTIFY_ROUTE_DENIED)[number];

/** Reserved for additive options of the route; the caller's `dedupeKey` is always the port idempotency key and the durable queue option stays the port default. */
export interface NotifyRouteOptions {}

export interface NotifyRouteInstallation {
  /** The methods that were replaced by owner calls (`notify`). */
  routed: string[];
  /** The methods that now answer the typed 503 (`deliver`, `processDue`, `cancelBookingMessages`). */
  denied: string[];
  /** Restores every original method (rollback without a restart in tests). */
  uninstall(): void;
}

interface NotifyRouteCall {
  kind: string;
  bookingId?: string;
  params?: Record<string, unknown>;
  scheduledFor?: Date;
  dedupeKey: string;
  channels?: string[];
  exact?: boolean;
}

/** A PortUnavailableError becomes the typed 503 with the same shape the Pay owner route returns (retrySameKey + reason + uncertain); a PortError keeps its status and code. */
function toApiError(e: unknown): unknown {
  if (e instanceof ApiError) return e;
  if (e instanceof PortUnavailableError) return new ApiError(503, NOTIFY_ROUTE_ERROR.UNAVAILABLE, `the notify owner did not answer: ${e.code}`, { reason: e.code, retrySameKey: true, uncertain: e.uncertain });
  if (e instanceof PortError) return new ApiError(e.status, e.code, e.message || e.code, { ...(e.extra ?? {}) });
  return e;
}

export function installNotifyRoute(engagement: object, clients: Pick<PortClients, 'get'>, _opts: NotifyRouteOptions = {}): NotifyRouteInstallation {
  const target = engagement as Record<string, unknown>;
  const original = new Map<string, { own: boolean; value: unknown }>();
  const patch = (name: string, fn: (...a: any[]) => Promise<unknown>): boolean => {
    if (typeof target[name] !== 'function') return false;
    original.set(name, { own: Object.prototype.hasOwnProperty.call(target, name), value: target[name] });
    target[name] = async (...a: unknown[]) => { try { return await fn(...a); } catch (e) { throw toApiError(e); } };
    return true;
  };
  const routed: string[] = [];
  const denied: string[] = [];
  const notifyPort = clients.get('notify');
  const routedNotify = patch('notify', async (sub: string, o: NotifyRouteCall) => {
    const input = {
      sub,
      kind: o.kind,
      ...(o.bookingId ? { bookingId: o.bookingId } : {}),
      ...(o.params !== undefined ? { params: o.params } : {}),
      ...(o.scheduledFor ? { scheduledFor: o.scheduledFor.toISOString() } : {}),
      dedupeKey: o.dedupeKey,
      ...(o.channels !== undefined ? { channels: o.channels } : {}),
      ...(o.exact !== undefined ? { exact: o.exact } : {}),
    };
    // The caller's existing dedupeKey is the port idempotency key (never a digest of the values): a replay returns the stored messageIds, the owner does not run again.
    // A durable queued send answers `{ queued: true }`: that is an accepted-for-retry send with no synchronous id, so the route returns [] as the design's D3 default.
    const r = await notifyPort.send(input, { idempotencyKey: o.dedupeKey });
    return Array.isArray(r?.messageIds) ? r.messageIds : [];
  });
  if (routedNotify) routed.push('notify');
  for (const name of NOTIFY_ROUTE_DENIED) {
    if (patch(name, async () => { throw new ApiError(503, NOTIFY_ROUTE_ERROR.NOT_AVAILABLE, `${name} is served by the notify owner, not by this service`); })) denied.push(name);
  }
  return {
    routed,
    denied,
    uninstall: () => { for (const [name, o2] of original) { if (o2.own) target[name] = o2.value; else delete target[name]; } original.clear(); },
  };
}

/**
 * Installed by ServicePortsModule (the module that already imports EngagementModule and provides PortClients). In REMOTE mode the route is installed once the application is
 * up; in LOCAL mode nothing is touched. The decision uses the same env the PortClients instance reads, so an explicit SEPARATION_PORT_NOTIFY_REMOTE=false always wins over
 * the global KIORLY_PORT_TRANSPORT=http switch and a process that SERVES notify keeps its local pipeline and timers.
 */
@Injectable()
export class NotifyRouteInstaller implements OnApplicationBootstrap {
  /** The installed route in REMOTE mode; undefined in LOCAL (nothing installed). */
  installed?: NotifyRouteInstallation;
  constructor(private readonly engagement: EngagementService, private readonly clients: PortClients) {}
  onApplicationBootstrap(): void {
    if (!isPortRemote('notify', this.clients.env)) return;
    this.installed = installNotifyRoute(this.engagement, this.clients);
  }
}
