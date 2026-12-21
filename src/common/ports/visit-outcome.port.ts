/** Port: the patient reliability core (shared) registers a handler for visit outcomes of vertical bookings; the verticals zone provides the registrar and never depends on reliability. */
export type VisitOutcomeEvent = { product: string; registrationId: string | null; orgRef: string; data: Record<string, any> };
export type VisitOutcomeHandler = (e: VisitOutcomeEvent) => Promise<'APPLIED' | 'IGNORED'>;
export const VISIT_OUTCOME_REGISTRAR = Symbol('VISIT_OUTCOME_REGISTRAR');
export interface VisitOutcomeRegistrarPort { onVisitOutcome(h: VisitOutcomeHandler): void }
