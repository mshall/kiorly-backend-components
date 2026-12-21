import { Injectable } from '@nestjs/common';
import { WebhookRouteRegistry } from '../common/ports/webhook-routes';
import { SINK_CONSENT_REVOKED, SINK_PATIENT_MERGE, type ConsentRevocationSink, type PatientMergeSink } from '../common/ports/patient-identity-sinks';
import { IdentityLinkEventsService } from './identity-link-events.service';

/** Identity and consent awareness events (contracts 1.21.0). Zone follow-ups (Lab merge, radiology and record purges) arrive as sinks on the registry. */
@Injectable()
export class PatientWebhookRoutes {
  constructor(registry: WebhookRouteRegistry, identityLinks: IdentityLinkEventsService) {
    registry.on('PatientIdentityMerged', (env, ctx) => { // link awareness: the merged patient's Kiorly links follow the survivor (never across two Kiorly accounts)
      if (!ctx.identityValid) return 'IGNORED';
      const sink = registry.sinks<PatientMergeSink>(SINK_PATIENT_MERGE).find((s) => s.handles(ctx));
      return sink ? sink.onMerged(env, ctx) : identityLinks.onMerged(env as any);
    });
    registry.on(['PatientConsentRevoked', 'PatientConsentGranted'], async (env, ctx) => { // consent awareness: MARKETPLACE_SHARING switches every relay of the link off and on
      if (!ctx.identityValid) return 'IGNORED';
      const data = env.data ?? {};
      const link = await identityLinks.onConsent(env.type as 'PatientConsentRevoked' | 'PatientConsentGranted', env as any);
      if (env.type === 'PatientConsentGranted') return link; // a grant re-opens the link only; nothing purged comes back (the Clinic shares again)
      const purpose = String(data.purposeCode ?? ''); const clinics = await identityLinks.clinicsOfTenant(env.tenantId ?? data.tenantId);
      const sink = registry.sinks<ConsentRevocationSink>(SINK_CONSENT_REVOKED).find((s) => s.handles(purpose));
      const more = sink ? await sink.onClinicConsentRevoked({ patientId: String(data.patientId ?? ''), purpose, clinics, consentId: String(data.consentId ?? '') }) : 'IGNORED';
      return link === 'APPLIED' || more === 'APPLIED' ? 'APPLIED' : more;
    });
  }
}
