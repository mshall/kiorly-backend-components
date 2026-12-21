import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import { SVC, type ServiceHandles } from '../common/ports/service-handles';
import { CredentialsService, RelationshipsModule } from './relationships-public';

/** Joins the two: the professional system depends on relationships, so relationships cannot import the calendar itself. */
@Module({ imports: [RelationshipsModule] })
export class CalendarReviewModule implements OnModuleInit {
  constructor(private readonly credentials: CredentialsService, @Inject(SVC.professionalCalendar) private readonly calendar: ServiceHandles['professionalCalendar']) {}

  onModuleInit(): void {
    this.credentials.useBookings((practitionerId, from, to) => this.calendar.entries(practitionerId, from, to));
  }
}
