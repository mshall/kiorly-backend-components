/** Practitioner-time port: the module that owns practitioner time registers it with surgical care (shared kernel types). */
export interface SurgicalHoldFact { caseId: string; holdId: string; market: string; clinicianRef: string | null; facilityRef: string; resourceKey: string; startsAt: Date; endsAt: Date; expiresAt: Date; confirmed: boolean }
export interface SurgicalSchedulePort { reserve(h: SurgicalHoldFact): Promise<void>; extend(caseId: string, holdId: string, until: Date): Promise<void>; release(caseId: string): Promise<void> }
