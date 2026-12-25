-- Accounting Period Engine, unit U9: PROPOSED tables for the Pay statement periods (D-FIN-PERIOD-CLOSE-1, design section 9).
-- A PROPOSAL, not a migration: backend-components owns no schema. The Pay schema owner applies it under its own migration prefix (additive only, nothing existing is altered).
-- Tested against a private real PostgreSQL database by src/accounting-period/accounting-period.pg-db.spec.ts (the spec applies exactly this file).
-- Instants are epoch milliseconds in BIGINT: the engine compares stored half-open instants, never a recomputed rule. Money never appears here except per-currency integer minor units inside JSON figures.

CREATE TABLE "AccountingPeriod" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "ledgerId" TEXT NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('DAILY_OPERATIONAL','MONTH','QUARTER','FISCAL_YEAR','CUSTOM')),
  "label" TEXT NOT NULL,
  "localStart" TEXT NOT NULL,
  "localEnd" TEXT NOT NULL,
  "startsAtMs" BIGINT NOT NULL,
  "endsAtMs" BIGINT NOT NULL CHECK ("endsAtMs" > "startsAtMs"),
  "timeZone" TEXT NOT NULL,
  "calendarVersion" INTEGER,
  "parentPeriodId" TEXT REFERENCES "AccountingPeriod"("id"),
  "state" TEXT NOT NULL CHECK ("state" IN ('OPEN','SOFT_CLOSED','UNDER_REVIEW','HARD_CLOSED','REOPEN_REQUESTED','REOPENED','RECLOSED')),
  "version" INTEGER NOT NULL CHECK ("version" >= 1),
  "reopenCount" INTEGER NOT NULL DEFAULT 0,
  "priorLockedState" TEXT CHECK ("priorLockedState" IN ('HARD_CLOSED','RECLOSED')),
  "lockedAtMs" BIGINT,
  "preparerId" TEXT,
  "createdAtMs" BIGINT NOT NULL,
  UNIQUE ("ledgerId","kind","localStart")
);
CREATE INDEX "AccountingPeriod_ledger_kind_start_idx" ON "AccountingPeriod" ("ledgerId","kind","startsAtMs");

-- One hash-chained row per decision (transition, refusal, guard decision, exception, reopen step). Append-only.
CREATE TABLE "PeriodTransition" (
  "id" TEXT PRIMARY KEY,
  "tenantId" TEXT NOT NULL,
  "ledgerId" TEXT NOT NULL,
  "periodId" TEXT REFERENCES "AccountingPeriod"("id"),
  "seq" INTEGER NOT NULL,
  "kind" TEXT NOT NULL,
  "event" TEXT,
  "fromState" TEXT,
  "toState" TEXT,
  "code" TEXT,
  "actorId" TEXT NOT NULL,
  "actorRole" TEXT,
  "reason" TEXT,
  "idempotencyKey" TEXT,
  "fingerprint" TEXT,
  "version" INTEGER,
  "meta" JSONB NOT NULL DEFAULT '{}',
  "atMs" BIGINT NOT NULL,
  "hashPrev" TEXT NOT NULL,
  "hash" TEXT NOT NULL,
  UNIQUE ("ledgerId","seq")
);
CREATE INDEX "PeriodTransition_period_key_idx" ON "PeriodTransition" ("periodId","idempotencyKey");

CREATE TABLE "PeriodCloseRun" (
  "id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "periodId" TEXT NOT NULL REFERENCES "AccountingPeriod"("id"), "ledgerId" TEXT NOT NULL,
  "inputFingerprint" TEXT NOT NULL, "checks" JSONB NOT NULL, "totalsByCurrency" JSONB NOT NULL, "canFinalise" BOOLEAN NOT NULL, "preparedBy" TEXT NOT NULL, "preparedAtMs" BIGINT NOT NULL
);
CREATE TABLE "PeriodClosedFigures" (
  "periodId" TEXT NOT NULL REFERENCES "AccountingPeriod"("id"), "tenantId" TEXT NOT NULL, "closeVersion" INTEGER NOT NULL, "fingerprint" TEXT NOT NULL, "figures" JSONB NOT NULL, "atMs" BIGINT NOT NULL,
  PRIMARY KEY ("periodId","closeVersion")
);
-- An exception is the one record that may be added to a stored run later; it is append-only as well (a new run carries still-valid ones forward as new rows).
CREATE TABLE "PeriodException" (
  "id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "closeRunId" TEXT NOT NULL REFERENCES "PeriodCloseRun"("id"), "periodId" TEXT NOT NULL REFERENCES "AccountingPeriod"("id"),
  "check" TEXT NOT NULL, "currency" TEXT NOT NULL, "amountMinor" BIGINT NOT NULL, "justification" TEXT NOT NULL, "acceptedBy" TEXT NOT NULL, "acceptedRole" TEXT NOT NULL, "expiresAtMs" BIGINT NOT NULL
);
CREATE TABLE "PeriodReopenRequest" (
  "id" TEXT PRIMARY KEY, "tenantId" TEXT NOT NULL, "ledgerId" TEXT NOT NULL, "periodId" TEXT NOT NULL REFERENCES "AccountingPeriod"("id"), "periodKind" TEXT NOT NULL,
  "requesterId" TEXT NOT NULL, "reasonCode" TEXT NOT NULL, "reasonText" TEXT NOT NULL, "scope" JSONB NOT NULL, "windowStartMs" BIGINT NOT NULL, "windowEndMs" BIGINT NOT NULL,
  "status" TEXT NOT NULL CHECK ("status" IN ('PENDING','APPROVED','REJECTED','WITHDRAWN','EXPIRED','COMPLETED')), "approvals" JSONB NOT NULL DEFAULT '[]',
  "requiredApprovers" INTEGER NOT NULL CHECK ("requiredApprovers" IN (1,2)), "priorLockedState" TEXT NOT NULL, "createdAtMs" BIGINT NOT NULL, "approvedAtMs" BIGINT
);

-- Immutability: nothing legitimate updates or deletes these rows (design A-11).
CREATE FUNCTION period_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'APPEND_ONLY: % on "%" is refused', TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation'; END; $$;
CREATE TRIGGER "PeriodTransition_append_only" BEFORE UPDATE OR DELETE ON "PeriodTransition" FOR EACH ROW EXECUTE FUNCTION period_append_only();
CREATE TRIGGER "PeriodCloseRun_append_only" BEFORE UPDATE OR DELETE ON "PeriodCloseRun" FOR EACH ROW EXECUTE FUNCTION period_append_only();
CREATE TRIGGER "PeriodClosedFigures_append_only" BEFORE UPDATE OR DELETE ON "PeriodClosedFigures" FOR EACH ROW EXECUTE FUNCTION period_append_only();
CREATE TRIGGER "PeriodException_append_only" BEFORE UPDATE OR DELETE ON "PeriodException" FOR EACH ROW EXECUTE FUNCTION period_append_only();
