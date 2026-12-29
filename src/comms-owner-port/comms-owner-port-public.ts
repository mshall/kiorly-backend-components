export {
  COMMS_OWNER_PORT, COMMS_OWNER_PORT_NAME, COMMS_OWNER_OPS, COMMS_OWNER_ERROR, COMMS_CHANNELS, COMMS_PREFERENCE_SOURCES, COMMS_REQUEUE_PREFIXES, COMMS_LIMITS, CommsOwnerPortError, assertCommsOwnerCall, commsOwnerPortMode, isCommsTemplateKey, commsOwnerKey,
  readPreferenceFailClosed, countRecentFailClosed,
  type CommsOwnerPort, type CommsOwnerOp, type CommsOwnerPortMode, type CommsChannel, type CommsPreferenceSource, type PreferenceView, type PreferencesAnswer, type InboxAnswer, type CountAnswer, type SentSinceAnswer, type MessageStatusView, type MessageStatusAnswer,
  type PreferenceQuery, type InboxQuery, type CountQuery, type SentSinceQuery, type MessageStatusQuery, type TemplateSourceQuery, type TemplateSourceAnswer, type TemplateSourceView, type SetPreferenceCommand, type MarkReadCommand, type RequeueFailedCommand, type RequeueFailedView,
} from '../common/ports/comms-owner-port';
export { LocalCommsOwnerPort, PrismaCommsOwnerStore, preferenceViews, type CommsOwnerEngagement, type CommsOwnerStore, type CommsOwnerPrisma, type PreferenceRow, type MessageRow, type TemplateSourceRow } from './local-comms-owner-port';
export { RemoteCommsOwnerPort, commsOwnerHttpError } from './remote-comms-owner-port';
export { CommsOwnerPortHandlers } from './comms-owner-port-handlers';
export { CommsOwnerPortModule, assertCommsOwnerPortConfig, type CommsOwnerLocalFactory } from './comms-owner-port.module';
