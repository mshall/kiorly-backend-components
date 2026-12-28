import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Q-588 / AH-C2 criterion 4 blocker B6 (coordinator ANSWER 20261228T1855Z): the four CommercialOffer*
 * models are declared PROVIDER-owned in the shipped owner map.
 *
 * The fixture below is a trimmed excerpt of kiorly-provider-services apps/api/prisma/schema.prisma at
 * origin/main d1eb4b31f2558e1fd5885af88f80044fd2404230 (whole-file sha256 9941ec246d403141c43e58cb6ffc09d623763897e32809f7bd948cd68b17e665).
 * It carries the four model blocks verbatim (doc comments dropped) from the block
 * `// ==== BEGIN provider-only fragments (scripts/provider-only-fragments.mjs; owned by this repository, ...) ====`
 * added by provider commit f30ce41 (PR 66, ADR-212 rule 2, offers API). No other repository is read at
 * test time. FIXTURE_TESTED: no database, no network, no schema, route, flag or gate change.
 */
const PROVIDER_COMMERCIAL_OFFER_MODELS = `
model CommercialOffer {
  id              String                     @id // cof_<id>
  contractRef     String
  version         Int
  kind            String                     @default("PRICE_CHANGE") // PRICE_CHANGE | TERMS_CHANGE | BASELINE
  status          String                     @default("DRAFT") // DRAFT SENT ACCEPTED REJECTED EXPIRED WITHDRAWN
  counterpartySub String // the provider user who may decide
  terms           Json // priceChange, changes, renewalConditions (normalised)
  termsHash       String
  effectiveFrom   DateTime
  renewalDate     DateTime?
  expiresAt       DateTime?
  supersedesId    String?
  createdBy       String
  createdAt       DateTime                   @default(now())
  sentBy          String?
  sentAt          DateTime?
  closedAt        DateTime?
  closeReason     String?
  decision        CommercialOfferDecision?
  exceptions      CommercialOfferException[]

  @@unique([contractRef, version])
  @@index([counterpartySub, status])
}

model CommercialOfferDecision {
  id           String          @id // cod_<id>
  offerId      String          @unique
  decision     String // ACCEPT | REJECT
  decidedBy    String
  channel      String // PORTAL | SIGNED_API | ADMIN_EXCEPTION | BASELINE_BACKFILL
  sessionHash  String?
  termsHash    String
  evidenceHash String
  exceptionId  String?
  note         String?
  decidedAt    DateTime        @default(now())
  offer        CommercialOffer @relation(fields: [offerId], references: [id], onDelete: Restrict)
}

model CommercialOfferException {
  id             String          @id // coe_<id>
  offerId        String
  kind           String          @default("ADMIN_ACCEPT")
  requestedBy    String
  reason         String
  evidenceRef    String
  expiresAt      DateTime
  createdAt      DateTime        @default(now())
  secondApprover String?
  approvedAt     DateTime?
  usedAt         DateTime?
  offer          CommercialOffer @relation(fields: [offerId], references: [id], onDelete: Restrict)

  @@index([offerId])
}

model CommercialOfferIdempotency {
  scope       String
  key         String
  requestHash String
  response    Json
  createdAt   DateTime @default(now())

  @@id([scope, key])
}
`;

const fixtureModelNames = (): string[] =>
  [...PROVIDER_COMMERCIAL_OFFER_MODELS.matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) => m[1]);

describe('CommercialOffer ownership declaration (C4 blocker B6, Q-588)', () => {
  const shipped = JSON.parse(readFileSync(join(process.cwd(), 'src/model-databases.json'), 'utf8')) as Record<string, string>;

  it('the trimmed provider-main fixture carries exactly the four CommercialOffer models', () => {
    expect(fixtureModelNames()).toEqual([
      'CommercialOffer',
      'CommercialOfferDecision',
      'CommercialOfferException',
      'CommercialOfferIdempotency',
    ]);
  });

  it('zero fixture models are missing from the owner map and all four are PROVIDER', () => {
    const names = fixtureModelNames();
    const missing = names.filter((name) => shipped[name] === undefined);
    expect(missing).toEqual([]);
    for (const name of names) expect(shipped[name]).toBe('PROVIDER');
  });

  it('keeps the four keys in alphabetical position and leaves the unrelated ProviderIdempotency (PLATFORM) alone', () => {
    const keys = Object.keys(shipped);
    const at = keys.indexOf('CommercialOffer');
    expect(at).toBeGreaterThan(0);
    expect(keys.slice(at - 1, at + 5)).toEqual([
      'CmsPublishStaging',
      'CommercialOffer',
      'CommercialOfferDecision',
      'CommercialOfferException',
      'CommercialOfferIdempotency',
      'CommissionAttempt',
    ]);
    expect(shipped.ProviderIdempotency).toBe('PLATFORM');
  });
});
