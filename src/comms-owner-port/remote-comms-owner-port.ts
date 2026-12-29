import { HttpPortTransport, PortError, PortUnavailableError } from '../service-ports/service-ports-public';
import { PORT_DEFS } from '../common/ports/port-definitions';
import {
  COMMS_OWNER_ERROR, COMMS_OWNER_PORT_NAME, CommsOwnerPortError, assertCommsOwnerCall,
  type ActiveDeviceListAnswer, type AddSuppressionAnswer, type AddSuppressionCommand, type CommsOwnerOp, type CommsOwnerPort, type DeviceByIdAnswer, type DeviceByIdQuery, type DeviceListAnswer, type DeviceListQuery, type DevicesByIdsQuery, type LiftSuppressionAnswer, type LiftSuppressionCommand, type RevokeDeviceAnswer, type RevokeDeviceCommand, type SuppressionListAnswer, type SuppressionListQuery, type SuppressionStatusAnswer, type SuppressionStatusQuery, type CountAnswer, type CountQuery, type InboxAnswer, type InboxQuery, type MarkReadCommand, type MessageStatusAnswer, type MessageStatusQuery, type PreferenceQuery, type TemplateSourceAnswer, type TemplateSourceQuery, type PreferenceView,
  type PreferencesAnswer, type RequeueFailedCommand, type RequeueFailedView, type SentSinceAnswer, type SentSinceQuery, type SetPreferenceCommand,
} from '../common/ports/comms-owner-port';

/** Maps a transport failure to the port's typed error. Timeout, network, 5xx, 429, an open circuit and an unconfigured peer all mean "the outcome is unknown or the owner is down": 503 COMMS_OWNER_UNAVAILABLE, retry with the SAME key. */
export function commsOwnerHttpError(e: unknown): CommsOwnerPortError {
  if (e instanceof CommsOwnerPortError) return e;
  if (e instanceof PortUnavailableError) return new CommsOwnerPortError(503, COMMS_OWNER_ERROR.UNAVAILABLE, `the comms owner did not answer: ${e.code}`, true, { reason: e.code, uncertain: e.uncertain });
  if (e instanceof PortError) return new CommsOwnerPortError(e.status, e.code, e.message, false, e.extra);
  return new CommsOwnerPortError(503, COMMS_OWNER_ERROR.UNAVAILABLE, 'the comms owner call failed', true);
}

/**
 * The caller-side implementation for a service whose own database does not hold `Message` and `NotificationPreference`. It holds NO state and reads or writes NOTHING locally: every operation is one signed call
 * (HttpPortTransport: HMAC, nonce, per-op timeout, circuit breaker, retries with the SAME key only) to the owner's `comms-owner` port. The call is validated first, so a malformed call never leaves the process.
 * A failure is never turned into an answer: no default preference, no empty inbox, no zero count.
 */
export class RemoteCommsOwnerPort implements CommsOwnerPort {
  readonly mode = 'REMOTE' as const;
  constructor(private readonly transport: HttpPortTransport = new HttpPortTransport()) {}

  private async call<T>(op: CommsOwnerOp, input: object): Promise<T> {
    assertCommsOwnerCall(op, input);
    const key = (input as { idempotencyKey?: string }).idempotencyKey;
    try { return (await this.transport.call<T>(PORT_DEFS[COMMS_OWNER_PORT_NAME], op, input, key)) as T; } catch (e) { throw commsOwnerHttpError(e); }
  }
  getPreferences(q: PreferenceQuery) { return this.call<PreferencesAnswer>('getPreferences', q); }
  listInApp(q: InboxQuery) { return this.call<InboxAnswer>('listInApp', q); }
  countRecent(q: CountQuery) { return this.call<CountAnswer>('countRecent', q); }
  marketingSentSince(q: SentSinceQuery) { return this.call<SentSinceAnswer>('marketingSentSince', q); }
  messageStatus(q: MessageStatusQuery) { return this.call<MessageStatusAnswer>('messageStatus', q); }
  activeTemplate(q: TemplateSourceQuery) { return this.call<TemplateSourceAnswer>('activeTemplate', q); }
  listSuppressions(q: SuppressionListQuery) { return this.call<SuppressionListAnswer>('listSuppressions', q); }
  suppressionStatus(q: SuppressionStatusQuery) { return this.call<SuppressionStatusAnswer>('suppressionStatus', q); }
  addSuppression(c: AddSuppressionCommand) { return this.call<AddSuppressionAnswer>('addSuppression', c); }
  liftSuppression(c: LiftSuppressionCommand) { return this.call<LiftSuppressionAnswer>('liftSuppression', c); }
  activeDevices(q: DeviceListQuery) { return this.call<ActiveDeviceListAnswer>('activeDevices', q); }
  listDevices(q: DeviceListQuery) { return this.call<DeviceListAnswer>('listDevices', q); }
  devicesByIds(q: DevicesByIdsQuery) { return this.call<ActiveDeviceListAnswer>('devicesByIds', q); }
  deviceById(q: DeviceByIdQuery) { return this.call<DeviceByIdAnswer>('deviceById', q); }
  revokeDevice(c: RevokeDeviceCommand) { return this.call<RevokeDeviceAnswer>('revokeDevice', c); }
  setPreference(c: SetPreferenceCommand) { return this.call<PreferenceView>('setPreference', c); }
  markRead(c: MarkReadCommand) { return this.call<{ ok: true }>('markRead', c); }
  requeueFailed(c: RequeueFailedCommand) { return this.call<RequeueFailedView>('requeueFailed', c); }
}
