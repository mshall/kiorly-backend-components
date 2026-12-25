-- CP-U3 (W501): the generic country policy store (design: Clinic COUNTRY_FINANCIAL_POLICY_MANAGEMENT_DESIGN.md section 4). Domain-agnostic: Pay is only a registry over it.
-- PROPOSED, ADDITIVE migration (own prefix 20271231600000), applied by the schema owner, not by this package. New tables, functions and triggers only; nothing existing is altered.
-- No legal, accounting or commercial value is seeded: versions are created empty and every parameter is UNVALIDATED until a professional validation record exists.

CREATE TABLE "CountryPolicySet" (
  "id" TEXT NOT NULL, "domain" TEXT NOT NULL, "countryCode" TEXT NOT NULL,
  "legalEntityId" TEXT, "productCode" TEXT, "providerClass" TEXT,
  "createdBy" TEXT NOT NULL, "createdAt" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "CountryPolicySet_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CountryPolicySet_country_chk" CHECK ("countryCode" ~ '^[A-Z]{2}$')
);
CREATE UNIQUE INDEX "CountryPolicySet_scope_key" ON "CountryPolicySet" ("domain", "countryCode", COALESCE("legalEntityId", ''), COALESCE("productCode", ''), COALESCE("providerClass", ''));

CREATE TABLE "CountryPolicyVersion" (
  "id" TEXT NOT NULL, "setId" TEXT NOT NULL, "versionNo" INTEGER NOT NULL, "supersedesId" TEXT,
  "effectiveFrom" TIMESTAMPTZ NOT NULL, "effectiveTo" TIMESTAMPTZ, "reviewDueAt" TIMESTAMPTZ NOT NULL,
  "contentHash" TEXT NOT NULL, "makerId" TEXT NOT NULL, "idempotencyKey" TEXT, "createdAt" TIMESTAMPTZ NOT NULL,
  -- CACHE of the last logged state, written in the same transaction as the event; the append-only event log is the truth.
  "currentState" TEXT NOT NULL DEFAULT 'DRAFT',
  -- CACHE of the earliest CLOSE_WINDOW `closesAt` in the event log (W518, policy-governance core 1.2.0). Version content is immutable, so an early end lives in the log; this column is written ONLY by the
  -- CountryPolicyEvent trigger below, can only move earlier, and feeds the no-overlap exclusion constraint. The window end that counts is LEAST("effectiveTo", "closesAt").
  "closesAt" TIMESTAMPTZ,
  CONSTRAINT "CountryPolicyVersion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CountryPolicyVersion_set_fkey" FOREIGN KEY ("setId") REFERENCES "CountryPolicySet" ("id"),
  CONSTRAINT "CountryPolicyVersion_supersedes_fkey" FOREIGN KEY ("supersedesId") REFERENCES "CountryPolicyVersion" ("id"),
  CONSTRAINT "CountryPolicyVersion_window_chk" CHECK ("effectiveTo" IS NULL OR "effectiveTo" > "effectiveFrom"),
  CONSTRAINT "CountryPolicyVersion_closes_chk" CHECK ("closesAt" IS NULL OR "closesAt" >= "effectiveFrom"),
  CONSTRAINT "CountryPolicyVersion_state_chk" CHECK ("currentState" IN ('DRAFT','PENDING_VALIDATION','VALIDATED','APPROVED','SCHEDULED','ACTIVE','SUSPENDED','EXPIRED','SUPERSEDED'))
);
CREATE UNIQUE INDEX "CountryPolicyVersion_set_no_key" ON "CountryPolicyVersion" ("setId", "versionNo");
CREATE UNIQUE INDEX "CountryPolicyVersion_idem_key" ON "CountryPolicyVersion" ("idempotencyKey") WHERE "idempotencyKey" IS NOT NULL;

-- PROPOSAL (W518): two operational versions of one set can never overlap, using the SHORTENED end. Needs the `btree_gist` extension (trusted since PostgreSQL 13: a database owner may create it); the schema
-- owner decides whether to apply it with this migration. The service already refuses an overlapping schedule; this is the database-level second line.
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "CountryPolicyVersion" ADD CONSTRAINT "CountryPolicyVersion_no_overlap" EXCLUDE USING gist (
  "setId" WITH =, tstzrange("effectiveFrom", COALESCE(LEAST("effectiveTo", "closesAt"), 'infinity'::timestamptz), '[)') WITH &&
) WHERE ("currentState" IN ('SCHEDULED', 'ACTIVE', 'SUSPENDED'));

CREATE TABLE "CountryPolicyParameter" (
  "versionId" TEXT NOT NULL, "key" TEXT NOT NULL, "kind" TEXT NOT NULL, "valueJson" JSONB,
  CONSTRAINT "CountryPolicyParameter_pkey" PRIMARY KEY ("versionId", "key"),
  CONSTRAINT "CountryPolicyParameter_version_fkey" FOREIGN KEY ("versionId") REFERENCES "CountryPolicyVersion" ("id"),
  CONSTRAINT "CountryPolicyParameter_kind_chk" CHECK ("kind" IN ('STRUCTURAL','COMMERCIAL','LEGAL','ACCOUNTING','COMPLIANCE'))
);

-- A written validation by a counsel, accountant or compliance reviewer. Opaque references only: never the opinion text, never a name or an email.
CREATE TABLE "CountryPolicyValidation" (
  "id" TEXT NOT NULL, "versionId" TEXT NOT NULL, "keys" TEXT[] NOT NULL, "validatorKind" TEXT NOT NULL, "validatorRef" TEXT NOT NULL,
  "country" TEXT NOT NULL, "outcome" TEXT NOT NULL, "validFrom" TIMESTAMPTZ NOT NULL, "validUntil" TIMESTAMPTZ, "documentRefs" TEXT[] NOT NULL,
  "recordedBy" TEXT NOT NULL, "recordedAt" TIMESTAMPTZ NOT NULL, "revokedBy" TEXT, "revokedAt" TIMESTAMPTZ, "revokedReason" TEXT,
  CONSTRAINT "CountryPolicyValidation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CountryPolicyValidation_version_fkey" FOREIGN KEY ("versionId") REFERENCES "CountryPolicyVersion" ("id"),
  CONSTRAINT "CountryPolicyValidation_kind_chk" CHECK ("validatorKind" IN ('COUNSEL','ACCOUNTANT','COMPLIANCE')),
  CONSTRAINT "CountryPolicyValidation_outcome_chk" CHECK ("outcome" IN ('VALIDATED','REJECTED')),
  CONSTRAINT "CountryPolicyValidation_window_chk" CHECK ("validUntil" IS NULL OR "validUntil" > "validFrom"),
  CONSTRAINT "CountryPolicyValidation_docs_chk" CHECK (cardinality("documentRefs") >= 1 AND cardinality("keys") >= 1)
);
CREATE INDEX "CountryPolicyValidation_version_idx" ON "CountryPolicyValidation" ("versionId");

-- Governance approval (administrative). It is NOT a professional validation and never substitutes for one.
CREATE TABLE "CountryPolicyApproval" (
  "id" TEXT NOT NULL, "versionId" TEXT NOT NULL, "approverId" TEXT NOT NULL, "mfaFresh" BOOLEAN NOT NULL, "ticketNo" TEXT NOT NULL, "at" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "CountryPolicyApproval_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CountryPolicyApproval_version_fkey" FOREIGN KEY ("versionId") REFERENCES "CountryPolicyVersion" ("id")
);

-- The version lifecycle log: exactly the core's `PolicyEvent` rows, hash-chained per version, append-only.
CREATE TABLE "CountryPolicyEvent" (
  "versionId" TEXT NOT NULL, "seq" INTEGER NOT NULL, "event" TEXT NOT NULL, "fromState" TEXT NOT NULL, "toState" TEXT NOT NULL, "at" TIMESTAMPTZ NOT NULL,
  "actorId" TEXT NOT NULL, "role" TEXT NOT NULL, "reasonCode" TEXT, "parameterKey" TEXT, "prevHash" TEXT NOT NULL, "hash" TEXT NOT NULL,
  -- CLOSE_WINDOW only (core 1.2.0): the instant the version's window ends early. No state change.
  "closesAt" TIMESTAMPTZ,
  CONSTRAINT "CountryPolicyEvent_pkey" PRIMARY KEY ("versionId", "seq"),
  CONSTRAINT "CountryPolicyEvent_closes_chk" CHECK (("event" = 'CLOSE_WINDOW') = ("closesAt" IS NOT NULL)),
  CONSTRAINT "CountryPolicyEvent_version_fkey" FOREIGN KEY ("versionId") REFERENCES "CountryPolicyVersion" ("id")
);

-- Commercial activation windows per operation, country and optional scope. A window is only ever closed (effectiveTo set once); history stays.
CREATE TABLE "CountryPolicyActivation" (
  "id" TEXT NOT NULL, "domain" TEXT NOT NULL, "operation" TEXT NOT NULL, "country" TEXT NOT NULL, "legalEntityId" TEXT, "productCode" TEXT,
  "effectiveFrom" TIMESTAMPTZ NOT NULL, "effectiveTo" TIMESTAMPTZ, "requestedBy" TEXT NOT NULL, "approvedBy" TEXT NOT NULL, "ticketNo" TEXT NOT NULL,
  "endedBy" TEXT, "endedReason" TEXT, "createdAt" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "CountryPolicyActivation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CountryPolicyActivation_window_chk" CHECK ("effectiveTo" IS NULL OR "effectiveTo" >= "effectiveFrom")
);
CREATE UNIQUE INDEX "CountryPolicyActivation_open_key" ON "CountryPolicyActivation" ("domain", "operation", "country", COALESCE("legalEntityId", ''), COALESCE("productCode", '')) WHERE "effectiveTo" IS NULL;

-- Two-person actions (resume, parameter resume, operation activation): the maker requests, a different person approves, the action executes in the approver's transaction.
CREATE TABLE "CountryPolicyAction" (
  "id" TEXT NOT NULL, "kind" TEXT NOT NULL, "subjectKey" TEXT NOT NULL, "payload" JSONB NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDING',
  "requestedBy" TEXT NOT NULL, "requestedAt" TIMESTAMPTZ NOT NULL, "decidedBy" TEXT, "decidedAt" TIMESTAMPTZ, "idempotencyKey" TEXT,
  CONSTRAINT "CountryPolicyAction_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CountryPolicyAction_status_chk" CHECK ("status" IN ('PENDING','EXECUTED','REJECTED'))
);
CREATE UNIQUE INDEX "CountryPolicyAction_idem_key" ON "CountryPolicyAction" ("idempotencyKey") WHERE "idempotencyKey" IS NOT NULL;
CREATE UNIQUE INDEX "CountryPolicyAction_open_key" ON "CountryPolicyAction" ("kind", "subjectKey") WHERE "status" = 'PENDING';

-- Everything else that changes anything: set creation, draft edits, validation records and revocations, approvals, activations, two-person requests, sweeps. One hash chain per chainKey.
CREATE TABLE "CountryPolicyAudit" (
  "chainKey" TEXT NOT NULL, "seq" INTEGER NOT NULL, "subjectType" TEXT NOT NULL, "subjectId" TEXT NOT NULL, "event" TEXT NOT NULL,
  "actorId" TEXT NOT NULL, "actorRole" TEXT NOT NULL, "reasonCode" TEXT NOT NULL, "reasonText" TEXT NOT NULL DEFAULT '', "at" TIMESTAMPTZ NOT NULL,
  "detail" JSONB NOT NULL DEFAULT '{}'::jsonb, "prevHash" TEXT NOT NULL, "hash" TEXT NOT NULL,
  CONSTRAINT "CountryPolicyAudit_pkey" PRIMARY KEY ("chainKey", "seq"),
  CONSTRAINT "CountryPolicyAudit_text_chk" CHECK (char_length("reasonText") <= 500)
);

-- ---------------------------------------------------------------------------------------------------------------------
-- Guards
-- ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION country_policy_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is append-only (% refused)', TG_TABLE_NAME, TG_OP USING ERRCODE = '23000'; END;
$$;
CREATE TRIGGER "CountryPolicyAudit_append_only" BEFORE UPDATE OR DELETE ON "CountryPolicyAudit" FOR EACH ROW EXECUTE FUNCTION country_policy_append_only();
CREATE TRIGGER "CountryPolicyAudit_no_truncate" BEFORE TRUNCATE ON "CountryPolicyAudit" FOR EACH STATEMENT EXECUTE FUNCTION country_policy_append_only();
CREATE TRIGGER "CountryPolicyEvent_append_only" BEFORE UPDATE OR DELETE ON "CountryPolicyEvent" FOR EACH ROW EXECUTE FUNCTION country_policy_append_only();
CREATE TRIGGER "CountryPolicyEvent_no_truncate" BEFORE TRUNCATE ON "CountryPolicyEvent" FOR EACH STATEMENT EXECUTE FUNCTION country_policy_append_only();
CREATE TRIGGER "CountryPolicyApproval_append_only" BEFORE UPDATE OR DELETE ON "CountryPolicyApproval" FOR EACH ROW EXECUTE FUNCTION country_policy_append_only();

-- Content is immutable once a version leaves DRAFT. Corrections are new versions.
CREATE FUNCTION country_policy_parameter_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st TEXT;
BEGIN
  SELECT "currentState" INTO st FROM "CountryPolicyVersion" WHERE "id" = COALESCE(NEW."versionId", OLD."versionId");
  IF st IS NOT NULL AND st <> 'DRAFT' THEN RAISE EXCEPTION 'policy version content is immutable after DRAFT' USING ERRCODE = '23000'; END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;
CREATE TRIGGER "CountryPolicyParameter_immutable" BEFORE INSERT OR UPDATE OR DELETE ON "CountryPolicyParameter" FOR EACH ROW EXECUTE FUNCTION country_policy_parameter_immutable();

CREATE FUNCTION country_policy_version_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."setId" <> OLD."setId" OR NEW."versionNo" <> OLD."versionNo" OR NEW."makerId" <> OLD."makerId" OR NEW."createdAt" <> OLD."createdAt" OR NEW."supersedesId" IS DISTINCT FROM OLD."supersedesId" THEN
    RAISE EXCEPTION 'policy version identity is immutable' USING ERRCODE = '23000';
  END IF;
  IF NEW."closesAt" IS DISTINCT FROM OLD."closesAt" AND (NEW."closesAt" IS NULL OR (OLD."closesAt" IS NOT NULL AND NEW."closesAt" >= OLD."closesAt") OR NEW."closesAt" >= COALESCE(NEW."effectiveTo", 'infinity'::timestamptz)) THEN
    RAISE EXCEPTION 'a policy window end can only move earlier' USING ERRCODE = '23000';
  END IF;
  IF OLD."currentState" <> 'DRAFT' AND (NEW."effectiveFrom" <> OLD."effectiveFrom" OR NEW."effectiveTo" IS DISTINCT FROM OLD."effectiveTo" OR NEW."reviewDueAt" <> OLD."reviewDueAt" OR NEW."contentHash" <> OLD."contentHash") THEN
    RAISE EXCEPTION 'policy version content is immutable after DRAFT' USING ERRCODE = '23000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CountryPolicyVersion_fixed" BEFORE UPDATE ON "CountryPolicyVersion" FOR EACH ROW EXECUTE FUNCTION country_policy_version_fixed();
CREATE FUNCTION country_policy_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% rows are never deleted', TG_TABLE_NAME USING ERRCODE = '23000'; END;
$$;
CREATE TRIGGER "CountryPolicyVersion_no_delete" BEFORE DELETE ON "CountryPolicyVersion" FOR EACH ROW EXECUTE FUNCTION country_policy_no_delete();
CREATE TRIGGER "CountryPolicySet_no_delete" BEFORE DELETE ON "CountryPolicySet" FOR EACH ROW EXECUTE FUNCTION country_policy_no_delete();
CREATE TRIGGER "CountryPolicyActivation_no_delete" BEFORE DELETE ON "CountryPolicyActivation" FOR EACH ROW EXECUTE FUNCTION country_policy_no_delete();

-- A validation record: its country must equal its version's set country, and the only mutation allowed is one revocation.
CREATE FUNCTION country_policy_validation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT s."countryCode" INTO c FROM "CountryPolicyVersion" v JOIN "CountryPolicySet" s ON s."id" = v."setId" WHERE v."id" = NEW."versionId";
    IF c IS DISTINCT FROM NEW."country" THEN RAISE EXCEPTION 'a validation record never validates another country' USING ERRCODE = '23000'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'validation records are never deleted' USING ERRCODE = '23000'; END IF;
  IF OLD."revokedAt" IS NOT NULL THEN RAISE EXCEPTION 'validation record already revoked' USING ERRCODE = '23000'; END IF;
  IF NEW."id" <> OLD."id" OR NEW."versionId" <> OLD."versionId" OR NEW."keys" <> OLD."keys" OR NEW."validatorKind" <> OLD."validatorKind" OR NEW."validatorRef" <> OLD."validatorRef"
     OR NEW."country" <> OLD."country" OR NEW."outcome" <> OLD."outcome" OR NEW."validFrom" <> OLD."validFrom" OR NEW."validUntil" IS DISTINCT FROM OLD."validUntil"
     OR NEW."documentRefs" <> OLD."documentRefs" OR NEW."recordedBy" <> OLD."recordedBy" OR NEW."recordedAt" <> OLD."recordedAt" THEN
    RAISE EXCEPTION 'validation record content is immutable' USING ERRCODE = '23000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CountryPolicyValidation_guard" BEFORE INSERT OR UPDATE OR DELETE ON "CountryPolicyValidation" FOR EACH ROW EXECUTE FUNCTION country_policy_validation_guard();

-- An activation window: only the closing columns may change, once.
CREATE FUNCTION country_policy_activation_close_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."effectiveTo" IS NOT NULL THEN RAISE EXCEPTION 'activation window already closed' USING ERRCODE = '23000'; END IF;
  IF NEW."id" <> OLD."id" OR NEW."domain" <> OLD."domain" OR NEW."operation" <> OLD."operation" OR NEW."country" <> OLD."country" OR NEW."legalEntityId" IS DISTINCT FROM OLD."legalEntityId"
     OR NEW."productCode" IS DISTINCT FROM OLD."productCode" OR NEW."effectiveFrom" <> OLD."effectiveFrom" OR NEW."requestedBy" <> OLD."requestedBy" OR NEW."approvedBy" <> OLD."approvedBy" OR NEW."ticketNo" <> OLD."ticketNo" THEN
    RAISE EXCEPTION 'activation window content is immutable' USING ERRCODE = '23000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CountryPolicyActivation_close_only" BEFORE UPDATE ON "CountryPolicyActivation" FOR EACH ROW EXECUTE FUNCTION country_policy_activation_close_only();

-- CLOSE_WINDOW: the event may only END the window earlier (strictly before the current end) and never before the event's own instant; the version's `closesAt` cache follows the log in the same statement.
CREATE FUNCTION country_policy_event_close_window() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cur TIMESTAMPTZ;
BEGIN
  IF NEW."closesAt" IS NULL THEN RETURN NEW; END IF; -- the CHECK constraint refuses it
  SELECT LEAST("effectiveTo", "closesAt") INTO cur FROM "CountryPolicyVersion" WHERE "id" = NEW."versionId" FOR UPDATE;
  IF NEW."closesAt" < NEW."at" OR (cur IS NOT NULL AND NEW."closesAt" >= cur) THEN
    RAISE EXCEPTION 'a policy window can only be closed earlier than its current end, and not before the event itself' USING ERRCODE = '23000';
  END IF;
  UPDATE "CountryPolicyVersion" SET "closesAt" = NEW."closesAt" WHERE "id" = NEW."versionId";
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CountryPolicyEvent_close_window" BEFORE INSERT ON "CountryPolicyEvent" FOR EACH ROW WHEN (NEW."event" = 'CLOSE_WINDOW') EXECUTE FUNCTION country_policy_event_close_window();
