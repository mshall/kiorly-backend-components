-- Kiorly Pay U2 (recovery and holds): database guard for the accounts the recovery posting layer introduces.
-- PROPOSED additive migration for the Pay schema owner to adopt (this package owns no Prisma schema). No table, column or row changes.
-- A provider receivable, a reserve, a payout hold, a payout in transit and a legal-disposition account can never be driven below zero on their
-- natural side (PROVIDER_RECEIVABLE is debit-normal; the others are credit-normal liabilities). Checked per account and currency at COMMIT, so
-- the legs of one transaction may pass through intermediate states. The service enforces the same rule before it posts; this is the last line.

CREATE OR REPLACE FUNCTION pay_recovery_non_negative() RETURNS trigger AS $$
DECLARE
  d bigint;
  c bigint;
  bal bigint;
BEGIN
  IF NEW."account" !~ '^(PROVIDER_RECEIVABLE|PROVIDER_RESERVE|PAYOUT_HOLD|PAYOUT_IN_TRANSIT|LEGAL_DISPOSITION):' THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(SUM("debitMinor"), 0), COALESCE(SUM("creditMinor"), 0) INTO d, c
    FROM "LedgerEntry" WHERE "account" = NEW."account" AND "currency" = NEW."currency";
  IF NEW."account" LIKE 'PROVIDER_RECEIVABLE:%' THEN bal := d - c; ELSE bal := c - d; END IF;
  IF bal < 0 THEN
    RAISE EXCEPTION 'LEDGER_NEGATIVE_BALANCE: % % would be %', NEW."account", NEW."currency", bal;
  END IF;
  RETURN NULL;
END
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_entry_recovery_non_negative AFTER INSERT ON "LedgerEntry"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pay_recovery_non_negative();
