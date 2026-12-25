-- Reverse of 20271231600000_country_policy_store.up.sql (TEST rollback drill only).
DROP TABLE IF EXISTS "CountryPolicyAudit", "CountryPolicyAction", "CountryPolicyActivation", "CountryPolicyEvent", "CountryPolicyApproval", "CountryPolicyValidation", "CountryPolicyParameter", "CountryPolicyVersion", "CountryPolicySet" CASCADE;
DROP FUNCTION IF EXISTS country_policy_append_only(), country_policy_parameter_immutable(), country_policy_version_fixed(), country_policy_no_delete(), country_policy_validation_guard(), country_policy_activation_close_only(), country_policy_event_close_window();
-- The btree_gist extension is deliberately not dropped: it may be shared with other schemas.
