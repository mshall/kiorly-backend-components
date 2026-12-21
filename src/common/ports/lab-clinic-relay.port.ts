/**
 * Port: relay a Lab event to the ordering Clinic and note the performing lab. The Lab zone provides the adapter (LabService); the marketplace-side
 * diagnostics wallet consumes it by token, so it imports no Lab code (service separation R1).
 */
export const LAB_CLINIC_RELAY = Symbol('LAB_CLINIC_RELAY');
export interface LabClinicRelayPort {
  forwardToClinic(type: string, data: Record<string, any>, eventId?: string): Promise<string>;
  notePerformingLab(orderId: string, performingLabId: string): Promise<unknown>;
}
