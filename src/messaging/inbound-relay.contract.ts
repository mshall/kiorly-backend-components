import type { InboundMessage } from './messaging.types';

/**
 * P12-02-6: the seam the communications layer registers on the hub (`setInboundRelay`). The decision and the state changes stay inside
 * `MessagingHub.receive` (the IN row and the HELD relay row are created in one transaction, then settled after the reply routers); this
 * participant only performs the relay-row work declared by the design (section 3.2, R2/C2). No participant = today's behaviour byte for byte.
 */
export interface InboundRelayParticipant {
  /** F2: true only for the channels the relay/receiver handles (WHATSAPP); other channels keep the original receive path byte for byte (no transaction). */
  handles(channel: string): boolean;
  /** Inside the IN-row transaction: create the HELD relay row when product `marketplace` has a `callbackUrl`; no-op otherwise. */
  hold(tx: unknown, m: InboundMessage, row: { id: string }): Promise<void>;
  /** After window, STOP and replyRouters: a router claim cancels the relay row; no claim releases it. */
  afterRouters(m: InboundMessage, row: { id: string }, claimed: boolean): Promise<void>;
  /** Duplicate-providerRef branch (outside the transaction): a HELD or missing row is evaluated with wouldRoute; released/cancelled left alone. */
  onDuplicate(m: InboundMessage, row: { id: string }): Promise<void>;
}
