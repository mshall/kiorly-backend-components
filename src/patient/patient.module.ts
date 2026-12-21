import { Global, Module } from '@nestjs/common';
import { ProvidersModule } from '../providers/providers-public';
import { PatientController } from './patient.controller';
import { PatientService } from './patient.service';
import { IdentityLinkEventsService } from './identity-link-events.service';
import { ConsentService } from './consent/consent.service';
import { PreferenceCentreService } from './consent/preference-centre.service';
import { SuppressionService } from './consent/suppression.service';
import { PreferenceCentreController } from './consent/preference-centre.controller';
import { PatientWebhookRoutes } from './patient-webhook.routes';

@Global()
@Module({ imports: [ProvidersModule], controllers: [PatientController, PreferenceCentreController], providers: [PatientService, IdentityLinkEventsService, ConsentService, PreferenceCentreService, SuppressionService, PatientWebhookRoutes], exports: [PatientService, IdentityLinkEventsService, ConsentService, PreferenceCentreService, SuppressionService] })
export class PatientModule {}
