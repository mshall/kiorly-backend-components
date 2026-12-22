import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CredentialsService } from './credentials.service';

type Ref = { kind: string; id: string };

/**
 * The credential decision as a db-free handle (served by the marketplace process, consumed by the provider) (SVC.providerCredentials). The caller never sends a transaction: the owner answers from its own database, so a service that does not
 * own the credential tables (marketplace surgical care) asks the owner instead of reading `identityCredential` through its own client. Reads only: a blocked answer is the same 409
 * IDENTITY_CREDENTIAL_NOT_VALID with the reasons the in-process engine raised.
 */
@Injectable()
export class ProviderCredentialsHandle {
  constructor(private readonly credentials: CredentialsService, private readonly prisma: PrismaService) {}
  blockingReasonsFor(subjects: Ref[], at: Date): Promise<string[]> { return this.credentials.blockingReasonsFor(this.prisma, subjects as never, at); }
  assertCredentialsAllow(q: { accountSub?: string; practitionerId?: string; facilityId?: string }, at: Date): Promise<void> { return this.credentials.assertCredentialsAllow(this.prisma, q, at); }
}
