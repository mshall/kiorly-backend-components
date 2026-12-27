export { CommsModule } from './comms.module';
export { CommsService } from './comms.service';
export { COMMS_TEMPLATES, templateOf } from './comms-templates';
export { CommsAdminService } from './comms-admin.service';
export { wouldRoute, type ReplyRouteDecision, type ReplyRouteClaim, type ReplyRouteNoClaim, type ReplyRouteReason } from './reply-routing';
export { InboundRelayService, INBOUND_RELAY_TYPE, MESSAGING_INBOUND_RECEIVED, INBOUND_RELAY_PRODUCT, INBOUND_RELAY_HOLD_MS, INBOUND_RELAY_DEAD_SCRUB_MS, INBOUND_RELAY_ENABLED_FLAG, INBOUND_RELAY_CHANNELS, ROUTER_CLAIMED_REASON, isInboundRelayEnabled, inboundRelayDedupeKey, inboundRelayEventId, encodeInboundRelayPayload, decodeInboundRelayPayload, scrubInboundRelayPayload, type InboundRelayMessage, type InboundRelayPayload } from './inbound-relay';
