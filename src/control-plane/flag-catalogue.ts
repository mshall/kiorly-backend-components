/**
 * Full feature-flag catalogue — KX-08 §09 (all products). Every flag defaults ON; launch-locked flags are
 * effective only with gate evidence (ADR-024). Safety controls are NEVER flags (ADR-025, see safety-controls.ts).
 */
import { FLAG_CATALOGUE as CONTRACT_FLAGS } from '@kiorly/contracts';
import type { LocalHierarchyScope } from './flag-hierarchy';

export type FlagClass = 'MODULE' | 'COMMERCIAL' | 'INTEGRATION' | 'AI' | 'LAUNCH_LOCKED';
// COHORT (G-COHORT) is a value scope only, allowed for flags that list ORG; no catalogue entry lists it.
// ENVIRONMENT/PRODUCT/PLAN/BRANCH/ROLE/USER are the D-37 local hierarchy scopes: opt-in per FlagDef via `hierarchyScopes`.
export type FlagScope = 'GLOBAL' | 'MARKET' | 'ORG' | 'COHORT' | LocalHierarchyScope;
/** `kiorly-nurse` keys (KX-23) are catalogue entries of the NURSE edition; Nurse runs inside the Clinic runtime, so they are SERVED in the `kiorly-clinic` snapshot (kiorly-contracts 1.5.0 CHANGELOG, Assumptions). */
export type FlagProduct = 'kiorly-clinic' | 'kiorly-nurse' | 'kiorly' | 'kiorly-account' | 'kiorly-pharmacy' | 'kiorly-lab' | 'kiorly-dental' | 'kiorly-radiology' | 'kiorly-migration-hub' | 'all';
/* `kiorly-dental` keys (contracts 1.20.0, ADR-095) are catalogue entries of the Dental edition; like Nurse they are SERVED in the `kiorly-clinic` snapshot (and listed with the Kiorly effective flags, which gate the Dental category). */

export interface FlagDef {
  key: string;
  product: FlagProduct;
  class: FlagClass;
  scopes: FlagScope[];
  dependsOn: string[];
  description: string;
  whenOff: string;
  launchLocked?: boolean;
  gateHint?: string;
  /** Money-path flags: global/market OFF needs two-person approval (KXM-OP-10). */
  moneyPath?: boolean;
  /** Gate ids that must ALL have human-recorded evidence before a launch-locked flag is effective (e.g. GHV1 + GHV2). Labels only: no gate is ever recorded by code. */
  gateIds?: string[];
  /** NURSE for nurse.* keys (metadata only; the evaluator is unchanged). */
  edition?: 'NURSE';
  /**
   * D-37 local hierarchy levels this flag opts in to for narrower-scope overrides (ENVIRONMENT, PRODUCT, PLAN, BRANCH, ROLE, USER).
   * Absent = none: a flag accepts only the contract scopes (plus COHORT when ORG is allowed), so no existing flag gains a settable scope.
   * Metadata only for the write gate and definition rules; it never sets a value and never changes evaluation of existing rows.
   */
  hierarchyScopes?: readonly LocalHierarchyScope[];
}

const GMO: FlagScope[] = ['GLOBAL', 'MARKET', 'ORG'];
const GM: FlagScope[] = ['GLOBAL', 'MARKET'];
const g = (key: string, product: FlagProduct, cls: FlagClass, scopes: FlagScope[], dependsOn: string[], whenOff: string, extra: Partial<FlagDef> = {}): FlagDef => ({
  key, product, class: cls, scopes, dependsOn, whenOff, description: key, ...extra,
});

export const SPECIALTY_TEMPLATE_CODES = ['dermatology', 'paediatrics', 'obgyn', 'orthopaedics', 'ent', 'internal_medicine', 'cardiology', 'psychiatry', 'ophthalmology', 'urology', 'dentistry'];
/** KX-05 §07: the physio template is launch-locked until GPR2 (specialty board incl. a physiotherapist reviewer). */
export const PHYSIO_TEMPLATE_CODE = 'physio';

export const FLAG_CATALOGUE: FlagDef[] = [
  // contracts 1.89.0 to 1.91.0 (Migration Hub, Free Forever): same key, product, class, scopes, dependencies and gate as the contracts catalogue
  g('migration.hub.enabled', 'kiorly-migration-hub', 'LAUNCH_LOCKED', GMO, [], 'Independent Migration Hub API rejects new projects; Clinic façade alias may still gate legacy Nest module', { launchLocked: true, gateHint: 'legal_residency_connector_cert' }),
  g('migration.router.enabled', 'kiorly-migration-hub', 'LAUNCH_LOCKED', GM, ['migration.hub.enabled'], 'Intelligent Execution Router disabled; only explicitly selected providers run', { launchLocked: true, gateHint: 'router_activation_review' }),
  g('migration.execution.browser_files', 'kiorly-migration-hub', 'MODULE', GMO, ['migration.hub.enabled'], 'Browser file import execution provider unavailable'),
  g('migration.execution.windows_agent', 'kiorly-migration-hub', 'LAUNCH_LOCKED', GMO, ['migration.hub.enabled'], 'Windows Desktop Migration Agent enrollment blocked', { launchLocked: true, gateHint: 'code_signing_and_security_review' }),
  g('migration.execution.cloud_browser', 'kiorly-migration-hub', 'LAUNCH_LOCKED', GM, ['migration.hub.enabled'], 'Cloud Browser RPA workers not scheduled', { launchLocked: true, gateHint: 'ssrf_and_cost_controls' }),
  g('clinic.migration_hub_v1', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Clinic Nest Migration Hub façade disabled (temporary alias during extraction)', { launchLocked: true, gateHint: 'superseded_by_migration.hub.enabled' }),
  g('clinic.free_forever_v1', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'No Free Forever plan: entitlements, patient and appointment creation unchanged; /free-forever routes answer 403', { launchLocked: true, gateHint: 'founder_approval_of_limits_and_per_org_enablement_no_money_collected' }),
  // KIORLY_I18N_FR_ES (contracts 1.91.0): per-language offer flags. Default OFF; the flag never enables messaging or indexing by itself. Public-site serving also needs the renderer to declare the language (SITE_SERVED_LOCALES).
  // KUXF kill switches the Kiorly apps read from the public effective-flags answer / the staff bootstrap (contracts 2.7.0, 2.9.0, 2.13.0): defined here too so a consumer whose installed contracts is older than 2.6.0 still serves them (same key, product, class, scopes, dependencies and text as the contracts catalogue; a unit test pins the parity). Default ON, no launch lock, no gate; the contracts-derived block below skips a key defined here.
  g('kuxf.deep_links', 'all', 'MODULE', GMO, [], 'Shared deep-link resolution stops: apps that adopted @kiorly/deep-links open Home for every incoming link (the sign-in redirect keeps its own handling); in-app navigation and notification taps are unchanged'),
  g('kuxf.barcode', 'all', 'MODULE', GMO, [], 'Camera and hardware scanning is unavailable and the scan control falls back to typing the code; QR images, GS1 parsing and code routing keep working; no data is hidden or removed'),
  g('kuxf.offline', 'all', 'MODULE', GMO, [], 'Shared offline saving stops: apps that adopted @kiorly/offline accept no new offline write, draft or read-cache entry and show the online-only message; writes already stored on the device still replay when the connection returns and nothing is discarded; online behaviour is unchanged'),
  g('platform.i18n_fr', 'all', 'LAUNCH_LOCKED', GMO, [], 'French is not offered anywhere: not in language switchers, not accepted from a URL, a saved preference or Accept-Language, and no outbound message is rendered in it; Arabic and English behave exactly as today', { launchLocked: true, gateHint: 'Founder enables per environment (TEST first); French text is MACHINE_DRAFT until a native reviewer approves it (NEEDS_HUMAN)' }),
  g('platform.i18n_es', 'all', 'LAUNCH_LOCKED', GMO, [], 'Spanish is not offered anywhere: not in language switchers, not accepted from a URL, a saved preference or Accept-Language, and no outbound message is rendered in it; Arabic and English behave exactly as today', { launchLocked: true, gateHint: 'Founder enables per environment (TEST first); Spanish text is MACHINE_DRAFT until a native reviewer approves it (NEEDS_HUMAN)' }),
  // Q-397 shared AI interface master flags: class AI, launch-locked OFF under the existing AI-FOUNDER gate. Definitions only: no value, no gate evidence, no product wiring.
  g('platform.ai_interface', 'all', 'AI', GMO, [], 'The shared AI router refuses every call: no model call is made through the shared ai module; every other product path and flag keeps its current behaviour', { launchLocked: true, gateIds: ['AI-FOUNDER'], gateHint: 'AI-FOUNDER: every AI feature stays off until the founder approves it, with the model, prompts and data sent reviewed (Q-393 policy; Q-397)' }),
  g('platform.ai_external_providers', 'all', 'AI', GMO, [], 'No external AI adapter is reachable: only local, mock and fixture adapters can be considered; no external provider call is made', { launchLocked: true, gateIds: ['AI-FOUNDER'], gateHint: 'AI-FOUNDER: every AI feature stays off until the founder approves it, with the model, prompts and data sent reviewed (Q-393 policy; Q-397)' }),
  // PASSPORT_SCALE_01 (ps-02 to ps-09): registered so the founder can see and gate them in the Control Center. Launch-locked, OFF: registering a key never records a gate or sets a value. Same key, class, scopes and dependencies as the product's own registry; the product repos still carry TODO(contracts) for the shared catalogue.
  g('clinic.passport_portal_v1', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Passport front door actions answer 403 FEATURE_DISABLED; the public portal route answers 404', { launchLocked: true, gateHint: 'PASSPORT_SCALE_01 front door (branded portal draft, check-in codes, patient inbox, activation invitations): Founder super-admin gate with MFA step-up, recorded per organisation in the Control Center (NEEDS_HUMAN)' }),
  g('clinic.passport_identity_v1', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Passport identity actions answer 403 FEATURE_DISABLED', { launchLocked: true, gateHint: 'PASSPORT_SCALE_01 identity (claim of an existing profile, two-person review, dispute/freeze/unlink, account recovery): Founder super-admin gate with MFA step-up, recorded per organisation in the Control Center (NEEDS_HUMAN)' }),
  g('pharmacy.passport_portal', 'kiorly-pharmacy', 'LAUNCH_LOCKED', GMO, ['pharmacy.module'], 'Staff routes answer 403 FEATURE_DISABLED and every public page answers the same 404 as an unknown slug; storefront and the rest of the pharmacy work as today', { launchLocked: true, gateHint: 'PASSPORT_SCALE_01 branded public page: Founder super-admin gate with MFA step-up, recorded per organisation in the Control Center (NEEDS_HUMAN)' }),
  g('lab.passport_portal', 'kiorly-lab', 'LAUNCH_LOCKED', GMO, ['lab.module'], 'Staff routes answer 403 FEATURE_DISABLED and every public page answers the same 404 as an unknown slug; storefront and booking work as today', { launchLocked: true, gateHint: 'PASSPORT_SCALE_01 branded public page: Founder super-admin gate with MFA step-up, recorded per organisation in the Control Center (NEEDS_HUMAN)' }),
  g('radiology.passport_portal_v1', 'kiorly-radiology', 'LAUNCH_LOCKED', GMO, [], 'Public centre page answers the same 404 as an unknown slug; staff routes refused', { launchLocked: true, gateHint: 'PASSPORT_SCALE_01 branded public centre page: Founder super-admin gate with MFA step-up, recorded per organisation in the Control Center (NEEDS_HUMAN)' }),
  g('dental.passport_portal', 'kiorly-dental', 'LAUNCH_LOCKED', GMO, ['dental.enabled'], 'Public practice page answers the same 404 as an unknown page; staff routes refused', { launchLocked: true, gateIds: ['GDN1'], gateHint: 'PASSPORT_SCALE_01 branded public practice page: Founder super-admin gate with MFA step-up, recorded per organisation in the Control Center (NEEDS_HUMAN); the practice must also be activated through GDN1 (dental clinical safety review by a credentialed dentist, NEEDS_HUMAN)' }),
  g('nursing.passport_portal', 'kiorly-nurse', 'LAUNCH_LOCKED', GMO, ['nurse.edition'], 'Nursing home-care public page answers the same 404 as an unknown slug; visit-request and staff routes refused; Nurse edition work as today', { launchLocked: true, edition: 'NURSE', gateIds: ['NURSING-PASSPORT'], gateHint: 'NURSING-PASSPORT branded home-care public page and visit request: nursing advisor review, then Founder super-admin gate with MFA step-up, recorded per organisation in the Control Center (NEEDS_HUMAN)' }),
  // ── Kiorly Clinic
  g('clinic.kiorly_listing', 'kiorly-clinic', 'MODULE', GMO, ['kiorly.marketplace'], 'Listings PAUSED on Kiorly; confirmed bookings honoured; booking link still works'),
  g('clinic.commission_settlement', 'kiorly-clinic', 'COMMERCIAL', GM, ['clinic.kiorly_listing'], 'New commission charges stop; invoices = subscription only; confirmed charges still settle', { moneyPath: true }),
  g('clinic.kiorly_pay_deposits', 'kiorly-clinic', 'COMMERCIAL', GMO, [], 'No new deposit requirements or links; existing deposits refund/convert per policy', { moneyPath: true }),
  // Kiorly Pay WS5 product flags (contracts 1.49.0-1.53.0): each product is a thin client of the Kiorly Pay product API. Launch-locked, OFF; payments already made through Kiorly Pay stay serviceable when off.
  g('clinic.kiorly_pay_gateway', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'New hosted-checkout invoice payments use the Clinic\'s existing gateway path exactly as today; payments already made through Kiorly Pay stay serviceable (callbacks applied, refunds through Kiorly Pay)', { launchLocked: true, moneyPath: true, gateHint: 'Founder enables per organisation once kiorly-platform serves the product API (KX_PAY_ORCHESTRATION), the control plane has an ACTIVE merchant for the clinic, its product key and callback secret are set as secret references, and a sandbox run is on file (NEEDS_HUMAN)' }),
  g('whatsapp_reminders', 'kiorly-clinic', 'INTEGRATION', GMO, [], 'Reminders stop; manual call list shown'),
  g('clinic.whatsapp_inbound', 'kiorly-clinic', 'INTEGRATION', GMO, ['whatsapp_reminders'], 'Replies no longer change appointments; routed to inbox'),
  g('instapay', 'kiorly-clinic', 'INTEGRATION', GMO, [], 'Method hidden at cashier; cash and other methods remain', { moneyPath: true }),
  g('fawry', 'kiorly-clinic', 'INTEGRATION', GMO, [], 'Method hidden at cashier; cash and other methods remain', { moneyPath: true }),
  g('card_payments', 'kiorly-clinic', 'INTEGRATION', GMO, [], 'Method hidden at cashier; cash and other methods remain', { moneyPath: true }),
  g('ai_assistant', 'kiorly-clinic', 'AI', GMO, [], 'Widget hidden; chat returns 403', { launchLocked: true, gateHint: 'Founder rule: AI features stay OFF until the founder approves each one (contracts 1.70.1)' }),
  g('clinic.ai_scribe', 'kiorly-clinic', 'AI', GMO, [], 'Record button hidden; signed notes unaffected', { launchLocked: true, gateHint: 'Founder rule: AI features stay OFF until the founder approves each one (contracts 1.70.1)' }),
  g('clinic.whatsapp_ai_receptionist', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, ['clinic.whatsapp_inbound'], 'Inbound messages go to human inbox', { launchLocked: true, gateHint: 'Meta approval + consent copy' }),
  g('clinic.no_show_risk', 'kiorly-clinic', 'AI', GMO, [], 'Risk chip hidden', { launchLocked: true, gateHint: 'Founder rule: AI features stay OFF until the founder approves each one (contracts 1.70.1)' }),
  g('clinic.waitlist_autofill', 'kiorly-clinic', 'MODULE', GMO, ['whatsapp_reminders'], 'Waitlist kept; no automatic offers'),
  g('clinic.record_share_patient_app', 'kiorly-clinic', 'MODULE', GMO, ['kiorly.record_vault'], 'No new shares; existing shares stay visible to the patient'),
  g('clinic.eprescription_handoff', 'kiorly-clinic', 'MODULE', GMO, ['pharmacy.module'], 'Rx printed / WhatsApp only'),
  g('clinic.lab_order_handoff', 'kiorly-clinic', 'MODULE', GMO, ['lab.module'], 'Lab orders kept as records only'),
  g('clinic.payers_tpa', 'kiorly-clinic', 'MODULE', GMO, [], 'Contract prices kept; no new claims'),
  ...SPECIALTY_TEMPLATE_CODES.map((c) =>
    g(`clinic.specialty_templates.${c}`, 'kiorly-clinic', 'LAUNCH_LOCKED', GM, [], 'Template hidden from new encounters', { launchLocked: true, gateHint: 'Specialty board sign-off (NH010)' }),
  ),
  g(`clinic.specialty_templates.${PHYSIO_TEMPLATE_CODE}`, 'kiorly-clinic', 'LAUNCH_LOCKED', GM, [], 'Template hidden from new encounters', { launchLocked: true, gateIds: ['GPR2'], gateHint: 'Specialty board incl. a physiotherapist reviewer (GPR2)' }),
  // ── Rev 2.3 (KX-05 §06-08, KX-23 §09): professions and home visits, shared by the Clinic and Nurse editions
  g('clinic.profession.physiotherapy', 'kiorly-clinic', 'MODULE', GM, [], 'No new physio sign-ups; existing physios keep working'),
  g('clinic.home_visits', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Home visit types hidden for new bookings; booked visits honoured', { launchLocked: true, gateIds: ['GHV1', 'GHV2'], gateHint: 'GHV1 counsel memo + GHV2 CMO home-visit safety protocol' }),
  g('clinic.home_route_view', 'kiorly-clinic', 'MODULE', GMO, ['clinic.home_visits'], 'List view only'),
  g('clinic.home_dispatch', 'kiorly-clinic', 'MODULE', GMO, ['clinic.home_visits'], 'Manual assignment'),
  g('clinic.referral_rewards', 'kiorly-clinic', 'COMMERCIAL', GM, [], 'No new codes; earned credits honoured'),
  g('clinic.field_rep_onboarding', 'kiorly-clinic', 'COMMERCIAL', GM, [], 'Rep codes rejected at signup; earned commissions honoured'),
  // ── Kiorly
  g('kiorly.marketplace', 'kiorly', 'MODULE', GM, [], 'Search shows clinic phone only; no new bookings; existing bookings honoured'),
  g('kiorly.pay_deposits', 'kiorly', 'COMMERCIAL', GM, ['kiorly.marketplace'], 'Deposit-required visit types bookable without deposit or hidden (per market setting)', { moneyPath: true }),
  g('kiorly.reviews', 'kiorly', 'MODULE', GM, ['kiorly.marketplace'], 'No new reviews; aggregates still displayed'),
  g('kiorly.family_accounts', 'kiorly', 'MODULE', GM, [], 'Existing dependants kept; cannot add new'),
  g('kiorly.health_passport', 'kiorly', 'MODULE', GM, [], 'Digital Health Passport answers 403 FEATURE_DISABLED: no new QR tokens or redeems; existing shares and history stay stored (ADR-023)'),
  g('kiorly.record_vault', 'kiorly', 'MODULE', GM, [], 'Vault read-only'),
  g('kiorly.whatsapp_booking', 'kiorly', 'INTEGRATION', GM, ['kiorly.marketplace'], 'WhatsApp replies with app link'),
  g('kiorly.sponsored_listings', 'kiorly', 'COMMERCIAL', GM, ['kiorly.marketplace'], 'Sponsored slots removed; organic ranking only', { moneyPath: true }),
  g('kiorly.pharmacy_orders', 'kiorly', 'LAUNCH_LOCKED', GM, ['pharmacy.kiorly_orders'], 'Pharmacy tab hidden; open orders completed or refunded', { launchLocked: true, gateHint: 'Merchant-of-record + counsel memo (Q5)', moneyPath: true }),
  g('kiorly.lab_bookings', 'kiorly', 'LAUNCH_LOCKED', GM, ['lab.kiorly_bookings'], 'Lab tab hidden; booked collections honoured', { launchLocked: true, gateHint: 'Counsel memo', moneyPath: true }),
  g('kiorly.workflow_automation', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'Workflow runtime, Studio writes and runs return 403; the control surface stays readable and no workflow starts', { launchLocked: true, gateHint: 'Founder enables per environment after the V5.1 runtime qualification review; OFF by default (V5.1)' }),
  g('kiorly.telemedicine', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'Video option hidden', { launchLocked: true, gateHint: 'Clinical governance sign-off' }),
  // Diagnostics programme (ADR-076..079): every one is launch-locked, so it is OFF until a human records gate evidence (default off, fail-safe).
  g('kiorly.diagnostic_wallet', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.record_vault'], 'Structured results are not stored or shown, shares stop resolving; lab report withdrawals still apply; links to released reports stay as before', { launchLocked: true, gateHint: 'Counsel review of result display wording and pathologist review of the unit table (NH-LB-005/027)' }),
  g('kiorly.lab_compare', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.lab_bookings'], 'Single-lab catalogue search exactly as before; no comparison screen', { launchLocked: true, gateHint: 'Counsel memo NH-LB-014 plus the lab verification state being live (L-P0-2)' }),
  g('kiorly.lab_orders', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.lab_bookings', 'kiorly.telemedicine'], 'Doctors cannot issue electronic lab orders from telemedicine; patients self-book as before', { launchLocked: true, gateHint: 'Clinical governance sign-off for electronic lab orders and counsel memo NH-LB-014' }),
  g('kiorly.lab_order_intake', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.lab_orders'], 'External doctor intake API answers 403 FEATURE_DISABLED', { launchLocked: true, gateHint: 'Partner agreement for external ordering doctors and counsel memo' }),
  // Imaging marketplace (R-P0-10, FD-R05; contracts 1.19.0 events). Launch-locked: no listing, no booking, no referral stored while OFF. TODO(contracts): becomes a contracts key once the radiology flags are vendored.
  g('kiorly.radiology_bookings', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.marketplace'], 'Imaging tab hidden, no centre listed, no referral stored or booked; booked examinations stay readable and cancellable', { launchLocked: true, gateHint: 'FD-R05 imaging marketplace policy, price display and commission (counsel gate) plus FD-R03 self-booking allow-list; no evidence recorded yet' }),
  g('kiorly.wallet_ocr', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.diagnostic_wallet', 'ai_assistant'], 'No OCR of uploaded reports; uploads stay UNVERIFIED files', { launchLocked: true, gateHint: 'AI gateway clinical evaluation (KX11); OCR text is never proof' }),
  g('kiorly.ai_navigation', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'Plain specialty search', { launchLocked: true, gateHint: 'Clinical evaluation (KX11)' }),
  g('kiorly.home_visits', 'kiorly', 'LAUNCH_LOCKED', GM, ['clinic.home_visits'], 'Home filter hidden; booked home visits honoured', { launchLocked: true, gateIds: ['GHV1', 'GHV2'], gateHint: 'GHV1 counsel memo + GHV2 CMO safety protocol; >=50 home-enabled providers per launch cluster; safety console live', moneyPath: true }),
  g('kiorly.category.physiotherapy', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'Physio providers not shown', { launchLocked: true, gateIds: ['GPR1'], gateHint: 'GPR1 (physiotherapy category)' }),
  g('kiorly.category.nursing', 'kiorly', 'MODULE', GM, ['kiorly.home_visits', 'nurse.edition'], 'Home nursing not shown'),
  // Analytics event delivery (W418, contract analytics.event.v1 write half): kill switch of the marketplace recorder. Default ON, no launch lock, no gate. OFF = the recorder acknowledges provider analytics events and stores nothing (best effort by contract: a skipped event loses one count); reads and counts already stored are unchanged.
  g('kiorly.analytics_event_delivery', 'kiorly', 'MODULE', GM, [], 'Provider analytics events are acknowledged and not stored; stored counts and the aggregate read are unchanged'),
  // Care-hub vertical visits (W517, D09 wave 6 step P1): kill switch of the marketplace calendar's read of the provider-owned vertical booking table through the signed ZoneReads port. Default ON, no launch lock, no gate. OFF = the owner is not called and the calendar answers `incomplete: ['CARE_VISIT']` (typed, never an empty success, never a local table read).
  g('kiorly.care_hub_vertical_read_owner', 'kiorly', 'MODULE', GM, [], 'The healthcare calendar does not read vertical visits from the provider and says care visits are missing; every other calendar source is unchanged'),
  // Vertical booking owned store (W528, D09 wave 6 step P4): kill switch of the provider's switch from the Marketplace-owned vertical booking access to its OWN table. Default ON, no launch lock, no gate. OFF = the provider uses the previous Marketplace access path exactly as before the switch (needs the Marketplace port; answers typed 503 when it is not remote).
  g('kiorly.vertical_booking_owned_store', 'kiorly', 'MODULE', GM, [], 'The provider reads and writes vertical bookings through the Marketplace access path of the previous release instead of its own table'),
  // Kiorly Dental (KDE, ADR-095): the Dental category over existing dentist listings. Pilot: OFF until gate evidence is recorded by a human. TODO(contracts 1.20.0): becomes a contracts key, then this entry must match its product/class.
  // Single communication layer (ADR-101, contracts 1.28.0): all launch-locked, OFF until a human records gate evidence.
  g('kiorly.comms_ingress', 'kiorly', 'LAUNCH_LOCKED', GMO, [], 'The communications ingress refuses product requests with 403 COMMS_DISABLED; products keep requests in their outbox and use their existing senders', { launchLocked: true, gateHint: 'ADR-101 cut-over: shadow-mode parity report for the product, provider go-live of the routed channels in the hub, founder approval (NEEDS_HUMAN)' }),
  // contracts 1.41.0-1.43.0 (other streams), carried here when the platform moved to contracts 1.44.0 (ADR-025 parity)
  g('lab.device_gateway', 'kiorly-lab', 'LAUNCH_LOCKED', GMO, ['lab.analyzer_interfaces'], 'The Lab Device Gateway endpoints answer 403 FEATURE_DISABLED; results are entered by hand or through the per-instrument bridge (lab.analyzer_interfaces) as today', { launchLocked: true, gateHint: 'Analyzer go-live: hardware validation of each device model at a pilot lab (HARDWARE_VALIDATED evidence), vendor interface specification on file, founder approval (NEEDS_HUMAN)' }),
  g('pharmacy.supplier_order_link', 'kiorly-pharmacy', 'LAUNCH_LOCKED', GMO, ['pharmacy.module'], 'Purchase orders go to the supplier exactly as today (the document over WhatsApp or e-mail); no link is issued and the public order page answers FEATURE_DISABLED', { launchLocked: true, gateHint: 'Founder enables per organisation once the hub\'s pharmacy.supplier_order template renders the link variable and the public page host is set (NEEDS_HUMAN)' }),
  g('pharmacy.kiorly_pay', 'kiorly-pharmacy', 'LAUNCH_LOCKED', GMO, ['pharmacy.module'], 'No new Pharmacy card, wallet or link payment goes through Kiorly Pay; mock mode works as today and real mode refuses new gateway payments (KIORLY_PAY_DISABLED); payments already made stay serviceable', { launchLocked: true, moneyPath: true, gateHint: 'Founder enables per organisation once kiorly-platform serves the product API (KX_PAY_ORCHESTRATION), the control plane has an ACTIVE merchant for the pharmacy, its product key and callback secret are set as secret references, and a sandbox run is on file (NEEDS_HUMAN)' }),
  g('kiorly.lab_identity_events', 'kiorly', 'LAUNCH_LOCKED', GMO, [], 'Kiorly acknowledges Lab PatientIdentityMerged without acting on it and places Lab results as today', { launchLocked: true, gateHint: 'G-P1-07: PDPL counsel on cross-product identity events, lab.identity_events on at the Lab, ops review of held results staffed (NEEDS_HUMAN)' }),
  g('account.otp_via_hub', 'kiorly-account', 'LAUNCH_LOCKED', GMO, ['kiorly.comms_ingress'], 'Passport sends sign-in codes through its own OTP channel (unchanged)', { launchLocked: true, gateHint: 'ADR-101 cut-over: shadow-mode parity report for the product, provider go-live of the routed channels in the hub, founder approval (NEEDS_HUMAN)' }),
  g('kiorly.comms_web_push', 'kiorly', 'LAUNCH_LOCKED', GMO, ['kiorly.comms_ingress'], 'The hub never routes to WEB_PUSH: the channel counts as unavailable and the chain moves to the next channel; products keep their own Web Push sender', { launchLocked: true, gateHint: 'ADR-101 cut-over: shadow-mode parity report for the product, provider go-live of the routed channels in the hub, founder approval (NEEDS_HUMAN); real Web Push needs a VAPID key pair in the secret store' }),
  g('clinic.comms_via_hub', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, ['kiorly.comms_ingress'], 'Clinic sends through its existing messaging module (unchanged); nothing is sent to the hub', { launchLocked: true, gateHint: 'ADR-101 cut-over: shadow-mode parity report for the product, provider go-live of the routed channels in the hub, founder approval (NEEDS_HUMAN)' }),
  g('pharmacy.comms_via_hub', 'kiorly-pharmacy', 'LAUNCH_LOCKED', GMO, ['kiorly.comms_ingress'], 'Pharmacy sends through its existing providers (unchanged)', { launchLocked: true, gateHint: 'ADR-101 cut-over: shadow-mode parity report for the product, provider go-live of the routed channels in the hub, founder approval (NEEDS_HUMAN)' }),
  g('lab.comms_via_hub', 'kiorly-lab', 'LAUNCH_LOCKED', GMO, ['kiorly.comms_ingress'], 'Lab sends through its existing messaging adapter (unchanged); critical-value escalation is local either way', { launchLocked: true, gateHint: 'ADR-101 cut-over: shadow-mode parity report for the product, provider go-live of the routed channels in the hub, founder approval (NEEDS_HUMAN)' }),
  g('radiology.comms_via_hub', 'kiorly-radiology', 'LAUNCH_LOCKED', GMO, ['kiorly.comms_ingress'], 'Radiology keeps its notification port and ProviderHost push (unchanged)', { launchLocked: true, gateHint: 'ADR-101 cut-over: shadow-mode parity report for the product, provider go-live of the routed channels in the hub, founder approval (NEEDS_HUMAN)' }),
  g('radiology.partner_api', 'kiorly-radiology', 'LAUNCH_LOCKED', GMO, [], 'The partner API answers 403 FEATURE_DISABLED for the organisation; Kiorly keeps its mocked imaging adapter (KX_IMAGING_HTTP_ENABLED off)', { launchLocked: true, gateHint: 'G-XP-01: Passport client-credentials issuance for Kiorly, partner registration of the centre, joint test of booking and cancel, founder approval (NEEDS_HUMAN)' }),
  g('radiology.kiorly_pay', 'kiorly-radiology', 'LAUNCH_LOCKED', GMO, [], 'No new online deposit or payment is started for the centre (FEATURE_DISABLED); payments already made through Kiorly Pay stay serviceable', { launchLocked: true, moneyPath: true, gateHint: 'Founder enables per organisation once kiorly-platform serves the product API (KX_PAY_ORCHESTRATION), the control plane has an ACTIVE merchant for the centre, its product key and callback secret are set as secret references, and a sandbox run is on file (NEEDS_HUMAN); MARKETPLACE bookings also wait for founder decision FD-R05' }),
  g('dental.comms_via_hub', 'kiorly-dental', 'LAUNCH_LOCKED', GMO, ['kiorly.comms_ingress', 'dental.enabled'], 'Dental reminders use the existing Notifier port (simulated unless dental.messaging is on)', { launchLocked: true, gateHint: 'ADR-101 cut-over: shadow-mode parity report for the product, provider go-live of the routed channels in the hub, founder approval (NEEDS_HUMAN)' }),
  g('dental.kiorly_pay', 'kiorly-dental', 'LAUNCH_LOCKED', GMO, [], 'No new online invoice payment is started for the practice (FEATURE_DISABLED); payments already made through Kiorly Pay stay serviceable', { launchLocked: true, moneyPath: true, gateHint: 'Founder enables per organisation once kiorly-platform serves the product API (KX_PAY_ORCHESTRATION), the control plane has an ACTIVE merchant for the practice, its product key and callback secret are set as secret references, and a sandbox run is on file (NEEDS_HUMAN)' }),
  // Kiorly Dental flags of contracts 1.20.0 (all launch-locked, OFF until a human records gate evidence; no behaviour is wired to them in Kiorly yet). dental.marketplace keeps no dependency here so the pilot gate record alone controls the category (the contract also lists kiorly.marketplace and dental.enabled).
  g('dental.enabled', 'kiorly-dental', 'LAUNCH_LOCKED', GMO, [], 'Dental engine hidden for new use; existing dental records, charts, plans and invoices stay readable and exportable', { launchLocked: true, gateIds: ['GDN1'], gateHint: 'GDN1: dental clinical safety review by a credentialed dentist (NEEDS_HUMAN)' }),
  g('dental.imaging', 'kiorly-dental', 'LAUNCH_LOCKED', GMO, ['dental.enabled'], 'New dental imaging requests hidden; existing requests and reports stay readable', { launchLocked: true, gateIds: ['GDN1'], gateHint: 'GDN1: dental clinical safety review by a credentialed dentist (NEEDS_HUMAN)' }),
  g('dental.lab_work_orders', 'kiorly-dental', 'MODULE', GMO, ['dental.enabled'], 'New dental lab work orders cannot be created; existing work orders stay readable and finish their lifecycle'),
  g('dental.staff_app', 'kiorly-dental', 'MODULE', GMO, ['dental.enabled'], 'Dental screens hidden in the Kiorly staff app; records stay readable on the web'),
  // dental.patient_app keeps no dependency in Kiorly (like dental.marketplace): the gate record alone controls the patient views here; the clinic's own dental.enabled is enforced by the clinic when Kiorly asks it.
  g('dental.messaging', 'kiorly-dental', 'LAUNCH_LOCKED', GMO, ['dental.enabled'], 'Appointment and recall reminders are queued and logged, never sent; the front desk calls instead', { launchLocked: true, gateHint: 'Messaging provider go-live: provider account, approved templates and sender registration (NEEDS_HUMAN, KX-24)' }),
  g('dental.erx_handoff', 'kiorly-dental', 'LAUNCH_LOCKED', GMO, ['dental.enabled'], 'Prescription records stay in Kiorly Dental for printing; nothing is sent to Kiorly Clinic eRx', { launchLocked: true, gateIds: ['GDN1'], gateHint: 'GDN1 plus the Clinic eRx hand-off endpoint and the prescriber legal framework confirmed by counsel (NEEDS_HUMAN)' }),
  g('dental.patient_app', 'kiorly-dental', 'LAUNCH_LOCKED', GMO, [], 'The dental care type, plan and visit views in the Kiorly patient app are hidden; the clinic records are unaffected', { launchLocked: true, gateHint: 'Counsel sign-off on sharing dental records with the patient app (NEEDS_HUMAN)' }),
  g('dental.ai', 'kiorly-dental', 'LAUNCH_LOCKED', GMO, ['dental.enabled', 'ai_assistant'], 'Dental AI suggestions hidden; signed dental records unaffected', { launchLocked: true, gateIds: ['GDN1'], gateHint: 'GDN1: dental clinical safety review by a credentialed dentist (NEEDS_HUMAN)' }),
  g('dental.marketplace', 'kiorly-dental', 'LAUNCH_LOCKED', GM, [], 'Dental category not shown; dentists stay in general search', { launchLocked: true, gateHint: 'Kiorly Dental pilot sign-off (no evidence recorded yet)' }),
  g('kiorly.visit_tracking', 'kiorly', 'MODULE', GM, ['kiorly.home_visits'], 'Status timeline without on-the-way updates'),
  // Patient identity programme (contracts 1.21.0; ships ON per ADR-023). Served to the Clinic; Kiorly acts on PatientIdentityMerged and PatientConsentRevoked/Granted (ADR-102) and acknowledges the other Patient* events.
  g('patients.identity_match', 'kiorly-clinic', 'MODULE', GMO, [], 'No match suggestions on new registrations; staff search and manual merge review remain; existing identities and drafts unchanged'),
  g('patients.self_registration', 'kiorly-clinic', 'MODULE', GMO, [], 'QR self-registration links stop accepting new drafts; front-desk registration unaffected; submitted drafts stay reviewable'),
  g('patients.voice_draft', 'kiorly-clinic', 'AI', GMO, [], 'Voice-to-draft hidden; staff type the registration; saved drafts stay reviewable', { launchLocked: true, gateHint: 'Founder rule: AI features stay OFF until the founder approves each one (contracts 1.70.1)' }),
  g('patients.id_ocr_draft', 'kiorly-clinic', 'AI', GMO, [], 'ID-card scan prefill hidden; staff type the fields; saved drafts stay reviewable', { launchLocked: true, gateHint: 'Founder rule: AI features stay OFF until the founder approves each one (contracts 1.70.1)' }),
  g('patients.kiosk', 'kiorly-clinic', 'MODULE', GMO, ['patients.self_registration'], 'Kiosk registration mode unavailable; QR and front-desk registration unaffected; submitted drafts stay reviewable'),
  g('patients.whatsapp_onboarding', 'kiorly-clinic', 'INTEGRATION', GMO, ['patients.self_registration', 'whatsapp_reminders'], 'No new WhatsApp onboarding links are sent; QR and front-desk registration unaffected; existing drafts stay reviewable'),
  g('patients.offline_drafts', 'kiorly-clinic', 'MODULE', GMO, [], 'Offline draft capture hidden in the staff app; drafts already queued still sync and stay reviewable'),
  g('patients.onboarding_analytics', 'kiorly-clinic', 'MODULE', GMO, [], 'Registration funnel analytics stop updating; stored aggregates stay readable'),
  // ── Growth and patient acquisition engine (contracts 1.10.0, ARCH section 16; PROPOSED_DEFAULT: every flag ships ON per ADR-023, counsel-gated ones are launch-locked per ADR-024; safety is never a flag, ADR-025)
  g('growth.provider_links', 'kiorly-clinic', 'MODULE', GMO, [], 'No new links, QR codes or posters can be created; existing links keep resolving and counting; bookings through them stay provider-led and never carry a Kiorly fee'),
  g('growth.attribution', 'kiorly', 'COMMERCIAL', GM, [], 'Every new booking is recorded UNATTRIBUTED and no acquisition block is sent; the CLINIC_LINK rule keeps working; stored decisions stay readable'),
  g('growth.ssr_public_pages', 'kiorly', 'MODULE', GM, [], 'Public routes serve the single-page shell with noindex; sitemaps are empty; existing URLs keep redirecting'),
  g('growth.seo_landing_pages', 'kiorly', 'MODULE', GM, ['growth.ssr_public_pages'], 'Specialty, city and district pages answer 404 with noindex; doctor and clinic pages are unaffected'),
  g('growth.widgets', 'kiorly', 'MODULE', GMO, ['kiorly.marketplace'], 'Embed and SDK answer 403 FEATURE_DISABLED; the provider booking link page keeps working'),
  g('growth.deep_links', 'kiorly', 'MODULE', GM, [], 'Links open the website instead of the app; deep-link files stay served; nothing is hidden'),
  g('growth.analytics_visitor', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'No visitor key or cookie is ever created; only the in-session link token and server-side operational facts are used', { launchLocked: true, gateHint: 'Counsel opinion on Egypt PDPL for analytics cookies and visitor keys + approved consent wording (NEEDS_HUMAN, work-packages section 7 items 1 and 2)' }),
  g('growth.marketing_messaging', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'No marketing message is sent on any channel; transactional, reminder, clinical and security messages are unaffected', { launchLocked: true, gateHint: 'Counsel opinion on direct electronic marketing consent and the reported marketing licence + approved wording (NEEDS_HUMAN)' }),
  g('growth.campaigns', 'kiorly', 'MODULE', GM, ['growth.attribution'], 'Campaign links and budgets are paused; nothing is deleted; attribution of past campaign touches is unchanged'),
  g('growth.patient_referral', 'kiorly', 'LAUNCH_LOCKED', GM, ['growth.attribution'], 'Referral links stop issuing and no new referral relationship starts; qualified rewards already issued stay valid', { launchLocked: true, gateHint: 'Counsel clearance of closed-loop referral rewards and consent wording (NEEDS_HUMAN)' }),
  g('growth.rewards', 'kiorly', 'LAUNCH_LOCKED', GM, ['growth.patient_referral'], 'No new reward credit is issued or applied; existing balances stay visible and expire per policy', { launchLocked: true, gateHint: 'Counsel opinion that closed-loop discount credit is outside stored-value licensing (NEEDS_HUMAN)', moneyPath: true }),
  g('kiorly.whatsapp_ai_assistant', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.whatsapp_booking'], 'The deterministic WhatsApp booking machine answers; no AI orchestration turn runs', { launchLocked: true, gateHint: 'Meta approval + consent copy + clinical-safety review (NEEDS_HUMAN)' }),
  g('growth.experiments', 'kiorly', 'MODULE', GM, ['growth.analytics_visitor'], 'All visitors get the control experience; assignments are not written'),
  // ── Growth Phase 2 (contracts 1.12.0, GRW-P2-X1; same keys, scopes and whenOff text as kiorly-contracts flags/catalogue.json)
  g('growth.campaign_approval_required', 'kiorly', 'MODULE', GM, ['growth.campaigns'], 'Campaign activation no longer needs a second approver below the policy threshold; above CAMPAIGN_POLICY.approvalAboveMinor and for sensitive channels a second approver is still required'),
  g('growth.provider_marketing_v2', 'kiorly-clinic', 'MODULE', GMO, [], 'The provider portal v2 (social templates, shareable slots, statements v2) is hidden; links, QR codes and statements v1 keep working'),
  g('growth.assistant_real_model', 'kiorly', 'LAUNCH_LOCKED', ['GLOBAL'], ['kiorly.whatsapp_ai_assistant'], 'The WhatsApp assistant uses only the deterministic booking machine and the recorded mock model; no real model call is made', { launchLocked: true, gateHint: 'Clinical-safety review of the assistant and the prompt-injection corpus signed by the CMO (NEEDS_HUMAN)' }),
  g('growth.lifecycle_journeys', 'kiorly', 'MODULE', GM, [], 'Lifecycle journeys stop starting; running enrolments end with reason FLAG_OFF; transactional and clinical notifications of the notification layer are unaffected'),
  g('growth.referral_fraud_enforce', 'kiorly', 'MODULE', GM, ['growth.patient_referral'], 'Referral fraud scoring stays in shadow mode: scores and cases are recorded, rewards pass the thresholds that existed before it'),
  ...(['googleads', 'searchconsole', 'ga4', 'playconsole', 'appstoreconnect', 'metaads', 'tiktok', 'whatsappcloud', 'fcmapns', 'crux'] as const).map((k) =>
    g(`growth.integrations.${k}`, 'kiorly', 'INTEGRATION', GM, [], `The ${k} read-only integration stops pulling; stored aggregates stay and the page shows 'not connected'`)),
  // ── Rev 2.6 credit amendment (contracts 1.12.0): patient credit, goodwill, sponsored promotions (all launch-locked), provider credit v2 (Clinic)
  g('growth.patient_credit', 'kiorly', 'LAUNCH_LOCKED', GM, ['growth.rewards'], 'Only coupon mode exists: no patient credit balance is created or applied; existing balances stay visible and expire per policy', { launchLocked: true, gateHint: 'Counsel opinion that closed-loop patient credit is outside stored-value licensing (H-23, NEEDS_HUMAN)' }),
  g('growth.refund_as_credit', 'kiorly', 'LAUNCH_LOCKED', GM, ['growth.patient_credit'], 'The \'keep as credit\' option disappears from the refund flow; every refund goes to the original payment method', { launchLocked: true, gateHint: 'Counsel opinion on refund-as-credit (H-23, NEEDS_HUMAN)' }),
  g('growth.family_credit', 'kiorly', 'LAUNCH_LOCKED', GM, ['growth.patient_credit'], 'Household sharing of patient credit stops; members lose access to the owner\'s credit, nothing moves', { launchLocked: true, gateHint: 'Counsel opinion on household credit (H-23, NEEDS_HUMAN)' }),
  g('growth.support_goodwill', 'kiorly', 'LAUNCH_LOCKED', GM, ['growth.rewards'], 'Support can no longer grant goodwill coupons or credit; existing grants stay valid', { launchLocked: true, gateHint: 'Locked together with growth.rewards (counsel, NEEDS_HUMAN)' }),
  g('growth.sponsored_promotions', 'kiorly', 'LAUNCH_LOCKED', GM, ['growth.attribution'], 'No provider-sponsored promotion is quoted or reserved; running bookings keep their reservation and are settled normally', { launchLocked: true, gateHint: 'Counsel on advertising and accounting for sponsored discounts (H-26 to H-28, NEEDS_HUMAN)' }),
  // ── Growth Phase 4 (contracts 1.14.0 task, not published yet: mirrored here by GRW-P4-A; the catalogue test only requires our list to contain the contract's keys)
  g('growth.cross_product', 'kiorly', 'LAUNCH_LOCKED', GM, ['growth.attribution'], 'No continuity card is shown and no downstream pharmacy, lab or home-visit order is linked to a clinic visit; each order is decided on its own evidence exactly as before', { launchLocked: true, gateHint: 'Counsel review of the continuity consent wording and the in-app prompt copy, plus the kiorly.pharmacy_orders and kiorly.lab_bookings gates (NEEDS_HUMAN)' }),
  g('growth.corporate', 'kiorly', 'LAUNCH_LOCKED', GM, ['growth.attribution'], 'No corporate code can be redeemed and no sponsor-funded benefit is quoted or applied; accounts, leads and aggregate reports stay visible to ops; benefits already reserved are settled normally', { launchLocked: true, gateHint: 'Counsel (employee data, benefit tax treatment) and CFO (invoicing); contract template and prices are NEEDS_HUMAN (H-16)' }),
  // ── Phase 4 loyalty and partnerships (GRW-P4-D; contract entry in the unreleased contracts set): a SEPARATE points ledger, converted only into reward lots of the patient ledger; never cash
  g('growth.loyalty', 'kiorly', 'LAUNCH_LOCKED', GM, ['growth.rewards'], 'No loyalty points accrue, convert or expire and no partnership code can be redeemed; points already earned stay visible, lots already issued are honoured, nothing is deleted', { launchLocked: true, gateHint: 'Counsel (loyalty scheme, consumer promotion and points expiry, NH 11 and 18) and finance (points liability); amounts, tier thresholds and partner legal text are NEEDS_HUMAN' }),
  g('clinic.provider_credit_v2', 'kiorly-clinic', 'MODULE', GMO, [], 'Fee draw-down, dispute-win credit, grants and credit statements are hidden; the credit wallet itself (CR-05) is unchanged'),
  g('clinic.usage_bundles', 'kiorly-clinic', 'COMMERCIAL', GMO, [], 'The prepaid usage bundle skeleton is hidden; no bundle can be bought'),
  // ── Growth Phase 3 wave 8 (GRW-P3-E): mirrored here AHEAD of contracts 1.13.0 so the global kill switch and the launch lock exist today; the 1.13.0 owner must publish the same key, scope, class and whenOff text
  g('growth.automation_journeys', 'kiorly', 'MODULE', GM, ['growth.lifecycle_journeys'], 'The journey builder stops publishing and starting journeys; running enrolments end with AUTOMATION_FLAG_OFF; drafts and reads stay; every MARKETING send still needs growth.marketing_messaging'),
  g('growth.ai_recommendations', 'kiorly', 'LAUNCH_LOCKED', ['GLOBAL'], [], 'No recommendation is generated, approved or rejected and no model summary is requested; stored recommendations stay readable; nothing was ever applied automatically', { launchLocked: true, gateHint: 'KX-11 AI governance review of the recommendation model and prompts (NEEDS_HUMAN); the mock model needs no gate but the feature itself is locked until it is recorded' }),
  // ── Consolidated contracts 1.13.0 (vendored): the remaining Phase 2 to 4 keys, same key, scopes, class, dependencies and whenOff text as kiorly-contracts flags/catalogue.json
  g('growth.attribution_models', 'kiorly', 'MODULE', GM, ['growth.attribution'], 'Reporting models fall back to the position-based default report; no money decision ever reads this flag'),
  g('growth.cohorts_ltv', 'kiorly', 'MODULE', GM, ['growth.attribution'], "Cohort, retention and LTV rollups stop and the ops pages show 'not enabled'; stored estimates stay readable"),
  g('growth.fraud_scoring', 'kiorly', 'MODULE', GM, [], 'No fraud score is computed; referral, reward, widget and touch surfaces keep their hard rules only (self-referral and duplicate-account blocks stay in code)'),
  g('growth.seo_automation', 'kiorly', 'MODULE', GM, ['growth.ssr_public_pages'], 'The SEO quality gate, internal-link planner and Core Web Vitals budget checks stop running; pages keep their last published robots state (auto-noindex additionally needs SEO_AUTOMATION.autoNoindex)'),
  g('growth.market_onboarding', 'kiorly', 'MODULE', ['GLOBAL'], [], 'The ops market onboarding console is read-only; market.<cc>.live stays the human gate'),
  g('clinic.sponsored_promotions', 'kiorly-clinic', 'MODULE', GMO, ['clinic.provider_credit_v2'], 'The provider-sponsored promotion editor, reserve and review routes are hidden and refuse; discounts already reserved are settled normally'),
  // ── contracts 1.13.2: the Clinic has enforced this key since the Pay screens; same key, scopes, class, dependencies, gate and whenOff text as kiorly-contracts flags/catalogue.json
  g('clinic.pay_collections', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'The Pay screens and the staff Pay routes (matching, links, status) are hidden and refuse; public payment links already issued keep working; invoices and payments are unchanged', { launchLocked: true, gateHint: 'Finance and counsel review of the Kiorly Pay screens (mock providers only until LG-COM-18 funds-flow sign-off)' }),
  // ── Kiorly Nurse (edition of Kiorly Clinic, KX-23 / ADR-031): served in the kiorly-clinic snapshot
  g('nurse.edition', 'kiorly-nurse', 'MODULE', GM, [], 'No new Nurse sign-ups; existing tenants read-only with export', { edition: 'NURSE' }),
  g('nurse.individual_tenants', 'kiorly-nurse', 'COMMERCIAL', GM, ['nurse.edition'], 'Solo plans hidden at sign-up; existing solos keep working', { edition: 'NURSE' }),
  g('nurse.care_plans', 'kiorly-nurse', 'LAUNCH_LOCKED', GMO, [], 'Single visits only; active plans complete', { launchLocked: true, gateIds: ['GKN1'], gateHint: 'GKN1 CMO + nursing advisor sign-off', edition: 'NURSE' }),
  g('nurse.mar', 'kiorly-nurse', 'LAUNCH_LOCKED', GMO, [], 'Medication recorded as free text in the visit record', { launchLocked: true, gateIds: ['GKN1'], gateHint: 'GKN1 CMO + nursing advisor sign-off', edition: 'NURSE' }),
  g('nurse.private_duty_shifts', 'kiorly-nurse', 'MODULE', GMO, ['nurse.edition'], 'Shift booking hidden', { edition: 'NURSE' }),
  g('nurse.family_updates', 'kiorly-nurse', 'INTEGRATION', GMO, ['whatsapp_reminders'], 'No family messages', { edition: 'NURSE' }),
  g('nurse.individual_kiorly_listing', 'kiorly-nurse', 'LAUNCH_LOCKED', GM, ['kiorly.home_visits'], 'Solo nurses not listed on Kiorly', { launchLocked: true, gateIds: ['GKN2'], gateHint: 'GKN2 counsel memo on independent home nursing (Q7)', edition: 'NURSE' }),
  // ── Kiorly Passport
  // Alternative sign-in factors (founder decision 19 Dec 2026): `account.passkeys` stays as the umbrella key (alias/dependency: nothing is effective without it) and is now launch-locked;
  // ONE launch-locked flag per surface, each OFF by default in every environment including TEST, each with its own named gate. Only the founder records a gate or turns a flag on.
  g('account.passkeys', 'kiorly-account', 'LAUNCH_LOCKED', GM, [], 'OTP only: no alternative sign-in or step-up factor is offered and the passkey and authenticator routes answer 404', { launchLocked: true, gateIds: ['ALT-FACTORS-BASE'], gateHint: 'Umbrella of the alternative-factor surfaces: technical review of the factor lifecycle (fresh-authentication enrolment, revocation, clone suspension, notices, audit) in Passport, then Founder super-admin gate with MFA step-up (NEEDS_HUMAN). Each surface below also needs its own gate.' }),
  g('account.passkey_signin', 'kiorly-account', 'LAUNCH_LOCKED', GM, ['account.passkeys'], 'Sign-in offers the phone code only: no passkey button and no passkey offer after a code; passkey login answers 404', { launchLocked: true, gateIds: ['PASSKEY-SIGNIN'], gateHint: 'Returning person signs in with a passkey that verifies the user: technical and security review of the sign-in surface (assurance level, downgrade and replay tests), then Founder super-admin gate with MFA step-up (NEEDS_HUMAN)' }),
  g('account.stepup_alt_factors', 'kiorly-account', 'LAUNCH_LOCKED', GM, ['account.passkeys'], 'Step-up with a passkey answers 404; step-up with the authenticator app that a required-MFA role already uses is unchanged', { launchLocked: true, gateIds: ['STEPUP-ALT-FACTORS'], gateHint: 'Step-up for sensitive actions with a passkey that verifies the user: technical and security review, then Founder super-admin gate with MFA step-up (NEEDS_HUMAN)' }),
  g('account.totp_first_factor', 'kiorly-account', 'LAUNCH_LOCKED', GM, ['account.passkeys'], 'The authenticator app is not offered at sign-in; the choice is ignored and the phone code runs as today', { launchLocked: true, gateIds: ['TOTP-FIRST-FACTOR'], gateHint: 'Authenticator code instead of waiting for a phone code, single factor (basic level), for an account that opted in after a fresh strong factor: enumeration-safety review (same page, same failure, same lock-out for every number), rate-limit and replay evidence, then Founder super-admin gate with MFA step-up (NEEDS_HUMAN)' }),
  // Clinic signs in staff and physicians through Passport (no second verifier in Clinic). Additive path; the existing Clinic WhatsApp login and physician second factor stay untouched while OFF.
  g('clinic.passport_signin_v1', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Clinic keeps its own WhatsApp login and physician second factor exactly as today; the Passport sign-in route answers 404 and the login page shows no Passport option', { launchLocked: true, gateIds: ['CLINIC-PASSPORT-SIGNIN'], gateHint: 'Clinic sign-in and physician second factor through Passport instead of a second verifier in Clinic: technical review of the token exchange, role mapping and tenant binding, a rehearsal on TEST with synthetic accounts, then Founder super-admin gate with MFA step-up, recorded per organisation (NEEDS_HUMAN)' }),
  // Direct provider-site booking API (W104, founder decision 5): a new authentication scope (DIRECT_SITE), so launch-locked with its own strict gate and OFF until a human records W104-DSITE on an environment's control plane.
  // Same key, class, scopes, dependencies, whenOff and gate text as the Clinic registry. TODO(contracts): becomes a contracts key, then this entry must match it.
  g('clinic.direct_site_api_v1', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Every /direct/v1 route answers 403 FEATURE_DISABLED; /marketplace/v1 is unchanged', { launchLocked: true, gateIds: ['W104-DSITE'], gateHint: 'Security approval (W104, founder decision 5): the first DIRECT_SITE client, its per-client secret and its clinic allowlist are reviewed and recorded in the control plane before any organisation is enabled' }),
  g('account.provider_sso', 'kiorly-account', 'MODULE', GMO, [], 'Providers use product login'),
  // ── Kiorly Pharmacy
  g('pharmacy.module', 'kiorly-pharmacy', 'MODULE', GMO, [], 'No new sign-ups; existing tenants read-only with export'),
  g('pharmacy.kiorly_orders', 'kiorly-pharmacy', 'MODULE', GMO, ['pharmacy.module'], 'Order inbox hidden; stock not exposed'),
  g('pharmacy.forecasting', 'kiorly-pharmacy', 'AI', GMO, ['pharmacy.module'], 'Min/max reorder only', { launchLocked: true, gateHint: 'Founder rule: AI features stay OFF until the founder approves each one (contracts 1.70.1)' }),
  g('pharmacy.insurer_claims', 'kiorly-pharmacy', 'MODULE', GMO, ['pharmacy.module'], 'Cash/self-pay only'),
  // ── Kiorly Lab
  g('lab.module', 'kiorly-lab', 'MODULE', GMO, [], 'No new sign-ups; existing tenants read-only with export'),
  // contracts 1.37.0/1.38.0 (G-P1-07): identity events from Lab and Pharmacy, launch-locked; carried here when the platform moved to contracts 1.40.0
  g('lab.identity_events', 'kiorly-lab', 'LAUNCH_LOCKED', GMO, ['lab.module'], 'The Lab registry merges patients as today and publishes nothing about it', { launchLocked: true, gateHint: 'G-P1-07: PDPL counsel on cross-product identity events, and a consumer that acts on Lab merges (ADR-102 scopes Kiorly to clinic links today) (NEEDS_HUMAN)' }),
  g('pharmacy.identity_events', 'kiorly-pharmacy', 'LAUNCH_LOCKED', GMO, ['pharmacy.module'], 'Pharmacy merges and shared-phone records stay inside the Pharmacy (audit log only); no identity event leaves', { launchLocked: true, gateHint: 'G-P1-07: PDPL counsel on cross-product identity events, and a consumer that acts on Pharmacy merges and conflicts (ADR-102 scopes Kiorly to clinic links today) (NEEDS_HUMAN)' }),
  g('lab.analyzer_interfaces', 'kiorly-lab', 'INTEGRATION', GMO, ['lab.module'], 'Manual entry with dual control'),
  g('lab.supplier_order_link', 'kiorly-lab', 'LAUNCH_LOCKED', GMO, ['lab.module'], 'Purchase orders are marked sent as today and the supplier is contacted outside Kiorly; no link is issued and the public order page answers FEATURE_DISABLED', { launchLocked: true, gateHint: 'Founder enables per organisation once the hub\'s lab.supplier_order template renders the link variable and the Lab public page host is set (NEEDS_HUMAN)' }), // contracts 1.45.0
  g('lab.kiorly_pay', 'kiorly-lab', 'LAUNCH_LOCKED', GMO, ['lab.module'], 'No new Lab payment goes through Kiorly Pay; mock mode works as today and real mode refuses new pay links and renewal charges (KIORLY_PAY_DISABLED); payments already made stay serviceable', { launchLocked: true, moneyPath: true, gateHint: 'Founder enables per organisation once kiorly-platform serves the product API (KX_PAY_ORCHESTRATION), the control plane has an ACTIVE merchant for the lab, its product key and callback secret are set as secret references, and a sandbox run is on file (NEEDS_HUMAN)' }),
  g('lab.home_collection', 'kiorly-lab', 'MODULE', GMO, ['lab.module'], 'Walk-in collection only'),
  g('lab.kiorly_bookings', 'kiorly-lab', 'MODULE', GMO, ['lab.module'], 'Not bookable from Kiorly'),
  // ── contracts 1.54.0 to 1.56.0 (visit plans, vertical world-class programme wave 0; the growth.integrations.<kind> keys are generated above): same key, product, class, scopes, dependencies, gate and whenOff as kiorly-contracts flags/catalogue.json.
  // org-scoped keys (orgScope editions/packs) are evaluated by the products from their contract code defaults; Kiorly serves the values only.
  g('clinic.session_plans', 'kiorly-clinic', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'Single bookings only; active plans complete and do not renew', { launchLocked: true, gateIds: ['GKN1'], gateHint: 'GKN1' }),
  g('dental.online_booking', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Bookings by staff only; booked visits are honoured'),
  g('radiology.online_booking', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Bookings by staff only; booked visits are honoured'),
  g('nurse.online_booking', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Bookings by staff only; booked visits are honoured', { edition: 'NURSE' }),
  g('clinic.physio_online_booking', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Bookings by staff only; booked visits are honoured'),
  g('dental.waitlist', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No waitlist; existing entries are kept, no offers are sent'),
  g('radiology.waitlist', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No waitlist; existing entries are kept, no offers are sent'),
  g('clinic.physio_waitlist', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No waitlist; existing entries are kept, no offers are sent'),
  g('dental.digital_forms', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Paper or in-app staff entry only; submitted forms stay readable'),
  g('radiology.digital_forms', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Paper or in-app staff entry only; submitted forms stay readable'),
  g('pharmacy.digital_forms', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Paper or in-app staff entry only; submitted forms stay readable'),
  g('nurse.digital_forms', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Paper or in-app staff entry only; submitted forms stay readable', { edition: 'NURSE' }),
  g('clinic.physio_digital_forms', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Paper or in-app staff entry only; submitted forms stay readable'),
  g('clinic.digital_forms', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Paper or in-app staff entry only; submitted forms stay readable'), // contracts 1.62.0: founder FC-WC "For the clinic gaps apply them as well for the new features"
  g('dental.instalments', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Single payments only; existing plans stay readable'),
  g('nurse.instalments', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Single payments only; existing plans stay readable', { edition: 'NURSE' }),
  g('clinic.physio_instalments', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Single payments only; existing plans stay readable'),
  g('dental.insurance_claims', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Self-pay only; recorded claims stay readable'),
  g('radiology.insurance_claims', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Self-pay only; recorded claims stay readable'),
  g('clinic.physio_insurance', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Self-pay only; recorded claims stay readable'),
  g('clinic.insurance_claims', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Self-pay only; recorded claims stay readable'), // contracts 1.62.0: S06 for general clinics (FC-WC)
  g('dental.followup_reminders', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No recall reminders; recall dates stay recorded'),
  g('pharmacy.followup_reminders', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No recall reminders; recall dates stay recorded'),
  g('radiology.followup_reminders', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No recall reminders; recall dates stay recorded'),
  g('clinic.physio_followup_reminders', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No recall reminders; recall dates stay recorded'),
  g('dental.feedback', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No feedback requests; received feedback stays readable'),
  g('radiology.feedback', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No feedback requests; received feedback stays readable'),
  g('pharmacy.feedback', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No feedback requests; received feedback stays readable'),
  g('nurse.feedback', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No feedback requests; received feedback stays readable', { edition: 'NURSE' }),
  g('clinic.physio_feedback', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No feedback requests; received feedback stays readable'),
  g('clinic.feedback', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No feedback requests; received feedback stays readable'), // contracts 1.62.0: founder FC-WC "For the clinic gaps apply them as well for the new features"
  g('dental.analytics', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No dashboards; reports and exports still work'),
  g('radiology.analytics', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No dashboards; reports and exports still work'),
  g('pharmacy.analytics', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No dashboards; reports and exports still work'),
  g('nurse.analytics', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No dashboards; reports and exports still work', { edition: 'NURSE' }),
  g('clinic.physio_analytics', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No dashboards; reports and exports still work'),
  g('dental.inventory', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No stock tracking; recorded stock stays readable'),
  g('radiology.inventory', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No stock tracking; recorded stock stays readable'),
  g('nurse.inventory', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No stock tracking; recorded stock stays readable', { edition: 'NURSE' }),
  g('clinic.physio_inventory', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No stock tracking; recorded stock stays readable'),
  g('dental.equipment', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No equipment register; recorded items stay readable'),
  g('radiology.equipment', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No equipment register; recorded items stay readable'),
  g('clinic.physio_equipment', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No equipment register; recorded items stay readable'),
  g('dental.credential_alerts', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No expiry alerts; the safety block still applies'),
  g('radiology.credential_alerts', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No expiry alerts; the safety block still applies'),
  g('pharmacy.credential_alerts', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No expiry alerts; the safety block still applies'),
  g('nurse.credential_alerts', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No expiry alerts; the safety block still applies', { edition: 'NURSE' }),
  g('clinic.physio_credential_alerts', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No expiry alerts; the safety block still applies'),
  g('clinic.credential_alerts', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No expiry alerts; the safety block still applies'), // contracts 1.62.0: founder FC-WC "For the clinic gaps apply them as well for the new features"
  g('clinic.field_offline', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Online only'),
  g('dental.telehealth', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'In-person visits only'),
  g('nurse.telehealth', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'In-person visits only', { edition: 'NURSE' }),
  g('clinic.physio_telehealth', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'In-person visits only'),
  g('kiorly.patient_plan_acceptance', 'kiorly', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Plans are accepted in person'),
  // contracts 1.58.0 / 1.59.0 (wave 2, wc-patient): products verify a Kiorly family grant; Kiorly consumes the six vertical events
  g('kiorly.vertical_grant_verify', 'kiorly', 'MODULE', ['GLOBAL', 'MARKET'], [], 'Products cannot verify family grants: the family view stays closed (409 GRANT_NOT_ACTIVE) and nothing else changes'),
  g('kiorly.vertical_events', 'kiorly', 'MODULE', ['GLOBAL', 'MARKET'], [], 'The six vertical events are acknowledged and recorded only (no dead letter, no read-model change); products may keep emitting'),
  g('kiorly.survey_page', 'kiorly', 'MODULE', ['GLOBAL', 'MARKET'], [], 'Survey links show "this survey is not available" and nothing is recorded; products keep their own in-app rating'), // contracts 1.63.0
  // OB-19 / OB-36 provider onboarding programme (4 Dec 2026): funnel KPIs (aggregates only) and provider success after activation. Nudges are launch-locked.
  g('kiorly.onboarding_kpis', 'kiorly', 'MODULE', GM, [], 'The onboarding funnel dashboard answers 403; the metrics scrape for alarms keeps working'),
  g('kiorly.provider_success', 'kiorly', 'MODULE', GM, [], 'No provider-success evaluation and no dashboard; signals already recorded are kept'),
  g('kiorly.provider_success_nudges', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.provider_success', 'kiorly.comms_ingress'], 'Signals are detected and shown to ops; no reminder is sent to any provider', { launchLocked: true, gateIds: ['GPS1'], gateHint: 'GPS1: founder approves the reminder wording (AR/EN; hub templates purpose MARKETING, two-person approval), the consent wording and the caps (1 per signal per 7 days, 3 per organisation per 30 days, 10 % holdout); the hub is live (kiorly.comms_ingress) (NEEDS_HUMAN)' }),
  g('dental.vertical_events', 'kiorly-dental', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'The product records its vertical facts as today and emits none of the six vertical events to Kiorly', { launchLocked: true, gateIds: ['VE-WC'], gateHint: 'VE-WC: wc-e2e proves the Kiorly consumers plus founder approval' }), // contracts 1.64.0 (pinned with 1.68.0)
  g('radiology.vertical_events', 'kiorly-radiology', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'The product records its vertical facts as today and emits none of the six vertical events to Kiorly', { launchLocked: true, gateIds: ['VE-WC'], gateHint: 'VE-WC: wc-e2e proves the Kiorly consumers plus founder approval' }), // contracts 1.64.0 (pinned with 1.68.0)
  g('pharmacy.vertical_events', 'kiorly-pharmacy', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'The product records its vertical facts as today and emits none of the six vertical events to Kiorly', { launchLocked: true, gateIds: ['VE-WC'], gateHint: 'VE-WC: wc-e2e proves the Kiorly consumers plus founder approval' }), // contracts 1.64.0 (pinned with 1.68.0)
  g('clinic.vertical_events', 'kiorly-clinic', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'The product records its vertical facts as today and emits none of the six vertical events to Kiorly', { launchLocked: true, gateIds: ['VE-WC'], gateHint: 'VE-WC: wc-e2e proves the Kiorly consumers plus founder approval' }), // contracts 1.64.0 (pinned with 1.68.0)
  // Clinic modifications CM03, CM04, CM06, CM07, CM08, CM09, CM10 and the OB-22 onboarding gate (contracts 1.71.0, 1.73.0): default OFF
  g('clinic.branch_hours_v2', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Branch opening hours use the current schedule editor', { launchLocked: true, gateHint: 'Founder-approved Clinic modification: OFF until the founder records the gate for the organisation (contracts 1.71.0 / 1.73.0)' }),
  g('clinic.patient_profile_v2', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'The current patient profile layout', { launchLocked: true, gateHint: 'Founder-approved Clinic modification: OFF until the founder records the gate for the organisation (contracts 1.71.0 / 1.73.0)' }),
  g('clinic.insurance_v2', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'The current insurance and payer screens', { launchLocked: true, gateHint: 'Founder-approved Clinic modification: OFF until the founder records the gate for the organisation (contracts 1.71.0 / 1.73.0)' }),
  g('clinic.invoice_lifecycle', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Invoices keep the current statuses and actions', { launchLocked: true, gateHint: 'Founder-approved Clinic modification: OFF until the founder records the gate for the organisation (contracts 1.71.0 / 1.73.0)' }),
  g('clinic.accountant_export', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'No accountant export', { launchLocked: true, gateHint: 'Founder-approved Clinic modification: OFF until the founder records the gate for the organisation (contracts 1.71.0 / 1.73.0)' }),
  g('clinic.credential_expiry_v2', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Licence-expiry notices work as today; expired-credential blocking is a safety control and unaffected', { launchLocked: true, gateHint: 'Founder-approved Clinic modification: OFF until the founder records the gate for the organisation (contracts 1.71.0 / 1.73.0)' }),
  g('clinic.data_retention_v2', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Records are kept and purged as today', { launchLocked: true, gateHint: 'Founder-approved Clinic modification: OFF until the founder records the gate for the organisation (contracts 1.71.0 / 1.73.0)' }),
  g('clinic.onboarding_provider_policy', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'No provider-policy strip in ON-04; the Clinic document-intelligence route answers 403', { launchLocked: true, gateHint: 'Founder-approved Clinic modification: OFF until the founder records the gate for the organisation (contracts 1.71.0 / 1.73.0)' }),
  // Clinic onboarding (contracts 1.74.0): the engine adoption, credential events (OB-24) and the org import receiver (OB-25); default OFF
  g('clinic.onboarding_engine', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'Onboarding, verification and staff invites work exactly as today', { launchLocked: true, gateHint: 'Founder: OFF until the gate is recorded for the organisation (contracts 1.74.0)' }),
  g('clinic.credential_events', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'No credential events leave the Clinic', { launchLocked: true, gateHint: 'Founder: OFF until the gate is recorded for the organisation (contracts 1.74.0)' }),
  g('clinic.org_import_receiver', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'The receiver answers 403; imports work as today', { launchLocked: true, gateHint: 'Founder: OFF until the gate is recorded for the organisation (contracts 1.74.0)' }),
  // Provider onboarding product flags (contracts 1.75.0 Lab OB-27/OB-28, 1.76.0 Pharmacy OB-26, 1.77.0 applicant portal OB-14 and AI consultant OB-35): default OFF
  g('lab.credential_register', 'kiorly-lab', 'LAUNCH_LOCKED', GMO, ['lab.module'], 'The Lab works exactly as today: staff credentials are not recorded or checked', { launchLocked: true, gateHint: 'Founder: OFF until the gate is recorded (contracts 1.75.0 to 1.77.0, provider onboarding)' }),
  g('lab.credential_events', 'kiorly-lab', 'LAUNCH_LOCKED', GMO, ['lab.credential_register'], 'No credential events leave the Lab', { launchLocked: true, gateHint: 'Founder: OFF until the gate is recorded (contracts 1.75.0 to 1.77.0, provider onboarding)' }),
  g('pharmacy.credential_events', 'kiorly-pharmacy', 'LAUNCH_LOCKED', GMO, [], 'No ProviderCredentialStatusChanged is sent to Kiorly', { launchLocked: true, gateHint: 'Founder: OFF until the gate is recorded (contracts 1.75.0 to 1.77.0, provider onboarding)' }),
  g('kiorly.provider_applicant_portal', 'kiorly', 'MODULE', ['GLOBAL', 'MARKET'], [], 'Applicants cannot start or change applications; ops routes are unchanged'), // OB-14, contracts 1.77.0
  g('kiorly.onboarding_ai_consultant', 'kiorly', 'AI', ['GLOBAL', 'MARKET'], ['kiorly.provider_applicant_portal'], 'No AI implementation advice; applicants and ops use the written guidance (the deterministic checklist)', { launchLocked: true, gateHint: 'OB-35: counsel and founder approve the non-clinical AI consultant (recommendations only, approved models, PHI guard)' }), // OB-35, contracts 1.77.0
  // Onboarding verification 4 Dec 2026 (N-1, N-3): fixture document reading and guided WhatsApp stay OFF until the founder records the gate
  g('kiorly.onboarding_document_intelligence', 'kiorly', 'MODULE', ['GLOBAL', 'MARKET'], [], 'Ops reviews uploaded documents by hand; no automated reading'),
  g('kiorly.onboarding_whatsapp', 'kiorly', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET'], [], 'Onboarding updates go by e-mail only', { launchLocked: true, gateHint: 'Founder: approved Meta templates for the onboarding updates and the opt-in wording (OB-12); sends only to an opt-in recorded by Kiorly' }),
  // OB-15 / OB-21 (4 Dec 2026): Provider Operations Center, provisioning orchestration and Mode D enterprise onboarding. Launch-locked, OFF; reads of existing cases, runs and units stay available. TODO(contracts): catalogue keys (close-platform)
  g('kiorly.provider_ops_center', 'kiorly', 'LAUNCH_LOCKED', ['GLOBAL'], [], 'The ops centre is read-only: no detection, assignment, resolution or provider message; applications are worked from the provider application routes', { launchLocked: true, gateHint: 'Founder: ops staff trained on the queues, SLA targets and the maker-checker actions; agents and skills recorded' }),
  g('kiorly.provider_provisioning', 'kiorly', 'LAUNCH_LOCKED', ['GLOBAL'], [], 'No provisioning runs start; products keep their own setup paths', { launchLocked: true, gateHint: 'Founder: each product exposes a signed provisioning endpoint (the mock port is replaced) and compensation is tested against it' }),
  g('kiorly.enterprise_onboarding', 'kiorly', 'LAUNCH_LOCKED', ['GLOBAL'], ['kiorly.provider_provisioning'], 'No enterprise rosters, unit applications or evidence reuse; each branch applies on its own', { launchLocked: true, gateHint: 'Founder plus counsel: the evidence reuse policy (reuse-1, NEEDS_COUNSEL_REVIEW) signed off' }),
  g('kiorly.patient_feedback', 'kiorly', 'MODULE', ['GLOBAL', 'MARKET'], [], 'No review form or rating dimensions; survey links keep the 0-10 survey page; existing single-star reviews still show'), // contracts 1.67.0
  g('kiorly.review_ai_moderation', 'kiorly', 'AI', ['GLOBAL', 'MARKET'], ['kiorly.patient_feedback'], 'Only the lexicon filter and human moderation apply', { launchLocked: true, gateHint: 'Founder rule: AI features stay OFF until the founder approves each one (contracts 1.70.1)' }), // contracts 1.67.0, OFF
  // Patient reliability record (founder 4 Dec 2026: no public patient rating; a private, fact-based record). Launch-locked until counsel has reviewed it.
  g('kiorly.patient_reliability', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.marketplace'], 'No indicator for providers, no patient record page, no new facts from product events; bookings are unaffected', { launchLocked: true, gateIds: ['GREL1'], gateHint: 'GREL1: counsel review (Egypt data protection law 151/2020, medical ethics) before production; legal basis, purpose, retention and the wording confirmed (NEEDS_HUMAN)' }),
  g('kiorly.valued_patient_badge', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.patient_reliability'], 'No valued-patient badge is shown or granted; the patient\'s choice is kept', { launchLocked: true, gateIds: ['GREL1'], gateHint: 'GREL1: counsel review (Egypt data protection law 151/2020, medical ethics) before production (NEEDS_HUMAN)' }),
  g('kiorly.reliability_deposit_rule', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.patient_reliability', 'kiorly.pay_deposits'], 'No reliability deposit is asked; deposits follow the provider\'s own policy only', { launchLocked: true, moneyPath: true, gateIds: ['GREL1', 'GREL2'], gateHint: 'GREL1 counsel review plus GREL2 founder sign-off of the no-show threshold and deposit amount; live payments stay OFF (deposits recorded or simulated) (NEEDS_HUMAN)' }),
  // ADR-110 patient marketplace acquisition (contracts 1.79.0). Launch-locked OFF until counsel + pilot.
  g('patients.marketplace_acquisition', 'kiorly-clinic', 'LAUNCH_LOCKED', GMO, [], 'No automated Kiorly marketplace invitations after Kiorly registration; Mode A/B behaviour only; staff registration and care unaffected', { launchLocked: true, gateHint: 'ADR-110: Egypt counsel (PDPL/e-comms) + 18-provider pilot approval + MessagingHub templates approved (NEEDS_HUMAN)' }),
  g('kiorly.patient_acquisition_activation', 'kiorly', 'LAUNCH_LOCKED', GM, ['patients.marketplace_acquisition'], 'Activation landing and token redeem refuse new starts; existing Kiorly accounts and Health Passport unaffected', { launchLocked: true, gateHint: 'ADR-110: Egypt counsel (PDPL/e-comms) + 18-provider pilot approval + MessagingHub templates approved (NEEDS_HUMAN)' }),
  // Surgical Care & Medical Travel programme 2026-12-08 (engines 0.19.0). Launch-locked OFF.
  // V4.2 patient experience: launch-locked until the founder records GCARE1 (response targets, safety-lane staffing and AR/EN wording confirmed)
  g('kiorly.resolution_center', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'Resolution Center screens and APIs answer 403 FEATURE_DISABLED; the existing complaint form is unaffected; stored cases are kept', { launchLocked: true, gateHint: 'GCARE1: founder confirms response targets, named owners for the safety, privacy, security, identity and money lanes, and AR/EN wording (NEEDS_HUMAN)' }),
  // Control Center executive exception feed (M-2 adapter wired by M-9). Launch-locked OFF: a ranked read over existing Operations Center queues, advisory only, no automatic action.
  g('control_center.exception_feed_v1', 'kiorly', 'LAUNCH_LOCKED', ['GLOBAL'], [], 'The exception feed route answers status DISABLED with no items; Operations Center queues and their domain routes are unaffected', { launchLocked: true, gateHint: 'Founder: ops leads agree the rule thresholds (SLA, backlog, aged) and who owns each feed (NEEDS_HUMAN)' }),
  g('kiorly.patient_care_hub', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'My care (open care steps, calendar, medicine reminders, expenses, guide) answers 403 FEATURE_DISABLED; no detection runs; stored rows are kept', { launchLocked: true, gateHint: 'GCARE1: CMO and counsel review of care-step wording, escalation timings and emergency routing (NEEDS_HUMAN)' }),
  // Depth Master 06.04-06.08 (12 Dec 2026): one chronological patient view, scoped delegation, sharing with access history, referral handoff exceptions, recall. Launch-locked OFF.
  // V7-D section 06 (19 Dec 2026): Family Health Hub. Launch-locked OFF; records nothing outside the patient's own authority.
  g('kiorly.family_hub', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'The Family Health Hub (overview, active-subject checks, queued-action recheck, guardian, payer and delegate permissions) answers 403 FEATURE_DISABLED; stored authority rows are kept; the existing family view and continuity delegation are unaffected', { launchLocked: true, gateHint: 'Family hub: counsel and CMO review of guardian verification evidence, minor age transition wording and payer-without-clinical-access consent text (NEEDS_HUMAN)' }),
  g('kiorly.continuity', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'The patient timeline, delegation scopes, record sharing, access history, recall preferences and the continuity exception queue answer 403 FEATURE_DISABLED; stored rows are kept; no recall message is queued', { launchLocked: true, gateHint: 'GCARE1 follow-on: clinical operations confirm handoff and review targets per protocol; counsel and CMO review recall wording and the delegation and sharing consent text (NEEDS_HUMAN)' }),
  g('kiorly.surgical_care', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.marketplace'], 'Surgical marketplace, case intake, quotations and readiness APIs answer 403 FEATURE_DISABLED; Clinic Operation and ordinary booking unaffected', { launchLocked: true, gateHint: 'Surgical Care: clinical governance + Egypt healthcare advertising/tourism counsel + synthetic pilot rehearsal (NEEDS_HUMAN)' }),
  g('kiorly.identity_relationships', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'Relationship registry, credential, claim and contextual-permission APIs answer 403 FEATURE_DISABLED; stored rows are kept; credential blocks on surgical actions still apply', { launchLocked: true, gateHint: 'Identity framework: privacy review of cross-organisation relationships and the verification policy for claims and credentials (NEEDS_HUMAN)' }),
  g('kiorly.surgical_travel', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.surgical_care'], 'Manual/semi-automated travel reservation APIs answer 403; no live accommodation or transport partner calls', { launchLocked: true, gateHint: 'Surgical travel: partner contracts + tourism licensing review + MANUAL mode ops rehearsal before any sandbox partner (NEEDS_HUMAN)' }),
  g('kiorly.revenue_assurance', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.surgical_care'], 'Surgical revenue assurance APIs (attribution, agreements, fees, statements, alerts, agency intelligence) answer 403 FEATURE_DISABLED; stored rows are kept; surgical care and clinical access are unaffected', { launchLocked: true, moneyPath: true, gateHint: 'Revenue assurance: counsel approval of referral and percentage fees and of the signed agreement templates; founder approval of the accounting treatment (NEEDS_HUMAN)' }),
  g('kiorly.revenue_advisor_ai', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.revenue_assurance'], 'The revenue assurance advisor stays rule-based; no facts are sent to a model', { launchLocked: true, gateHint: 'Founder: model provider agreement (DPA) and review of what is sent (NEEDS_HUMAN)' }),
  // E34 insurance programme 2026-12-08 (contracts 1.81.0). Launch-locked OFF.
  g('kiorly.patient_insurance', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'No patient insurance profile, membership CRUD or insurer-brand discovery; existing bookings unaffected', { launchLocked: true, gateHint: 'Founder: PDPL review for membership identifiers; coverage estimates never shown as payer approval; OCR vendor approved before card capture (NEEDS_HUMAN)' }),
  g('kiorly.insurance_control_center', 'kiorly', 'LAUNCH_LOCKED', ['GLOBAL'], [], 'Insurance Control Center routes answer 403; partner registry and adapter maps stay unavailable in ops', { launchLocked: true, gateHint: 'Founder: ops trained on partner lifecycle honesty (no LIVE without sandbox evidence); secret refs only' }),
  // Professional operating system (identity waves 4 and 5). Launch-locked OFF.
  g('kiorly.professional_workspace', 'kiorly', 'LAUNCH_LOCKED', GM, [], 'Professional and organization home, calendar and product calendar APIs answer 403 FEATURE_DISABLED; booking is unaffected', { launchLocked: true, gateHint: 'Founder: practitioner identity verification process and organisation access grants rehearsed (NEEDS_HUMAN)' }),
  g('kiorly.professional_profiles', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.professional_workspace'], 'No public practitioner directory or profile', { launchLocked: true, gateHint: 'Founder plus counsel: Egypt healthcare advertising rules for public practitioner profiles and reviews (NEEDS_HUMAN)' }),
  g('kiorly.professional_calendar', 'kiorly', 'LAUNCH_LOCKED', GM, ['kiorly.professional_workspace'], 'Marketplace booking does not check the practitioner calendar; Clinic slot holds only', { launchLocked: true, gateHint: 'Founder: provider links verified and a booking rehearsal done, because this can refuse a live booking (NEEDS_HUMAN)' }),
  g('dental.data_requests', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Requests are handled by staff offline'),
  g('radiology.data_requests', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Requests are handled by staff offline'),
  g('pharmacy.data_requests', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Requests are handled by staff offline'),
  g('nurse.data_requests', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Requests are handled by staff offline', { edition: 'NURSE' }),
  g('clinic.physio_data_requests', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Requests are handled by staff offline'),
  g('clinic.data_requests', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Requests are handled by staff offline'), // contracts 1.62.0: founder FC-WC "For the clinic gaps apply them as well for the new features"
  g('dental.referrer_portal', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Referrers are updated by staff'),
  g('radiology.referrer_portal', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Referrers are updated by staff'),
  g('clinic.physio_referrer_portal', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Referrers are updated by staff'),
  g('dental.dictation', 'kiorly-dental', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'Typing only', { launchLocked: true, gateIds: ['AI-CLINICAL'], gateHint: 'Clinical-use and provider decision for dictation (always OFF: clinical AI)' }),
  g('radiology.dictation', 'kiorly-radiology', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'Typing only', { launchLocked: true, gateIds: ['AI-CLINICAL'], gateHint: 'Clinical-use and provider decision for dictation (always OFF: clinical AI)' }),
  g('nurse.dictation', 'kiorly-nurse', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'Typing only', { launchLocked: true, gateIds: ['AI-CLINICAL'], gateHint: 'Clinical-use and provider decision for dictation (always OFF: clinical AI)', edition: 'NURSE' }),
  g('clinic.physio_dictation', 'kiorly-clinic', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'Typing only', { launchLocked: true, gateIds: ['AI-CLINICAL'], gateHint: 'Clinical-use and provider decision for dictation (always OFF: clinical AI)' }),
  g('dental.self_checkin', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Front-desk check-in only'),
  g('radiology.self_checkin', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Front-desk check-in only'),
  g('clinic.physio_self_checkin', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Front-desk check-in only'),
  g('nurse.route_planning', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Manual ordering of the day\'s visits', { edition: 'NURSE' }),
  g('pharmacy.route_planning', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Manual ordering of the day\'s visits'),
  g('dental.provider_splits', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No split reports'),
  g('dental.rx_templates', 'kiorly-dental', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Free-text prescriptions only'),
  g('radiology.structured_reporting', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Free-text reports only'),
  g('radiology.dose_tracking', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No dose records'),
  g('radiology.protocolling', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Default protocol per service'),
  g('radiology.outside_import', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No outside studies'),
  g('radiology.prep_instructions', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Staff give instructions'),
  g('radiology.screening_programme', 'kiorly-radiology', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No screening programmes'),
  g('pharmacy.serial_scan', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No serial capture'),
  g('pharmacy.delivery', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Pick-up only'),
  g('pharmacy.med_sync', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No synchronisation'),
  g('pharmacy.refill_requests', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Refills at the counter only'),
  g('pharmacy.clinical_services', 'kiorly-pharmacy', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No clinical services'),
  g('radiology.edge_gateway', 'kiorly-radiology', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'Manual upload and PACS links only', { launchLocked: true, gateIds: ['E-3'], gateHint: 'Modality validation record E-3' }),
  g('radiology.teleradiology', 'kiorly-radiology', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'Reading by the centre\'s own radiologists', { launchLocked: true, gateIds: ['FD-R07'], gateHint: 'Human gate FD-R07' }),
  g('pharmacy.storefront', 'kiorly-pharmacy', 'LAUNCH_LOCKED', ['GLOBAL', 'MARKET', 'ORG'], [], 'No online ordering', { launchLocked: true, gateIds: ['NH-PH-004'], gateHint: 'Human gate NH-PH-004 (online ordering rules)' }),
  g('nurse.assessments', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Free-text assessments', { edition: 'NURSE' }),
  g('nurse.wound_care', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Free-text wound notes', { edition: 'NURSE' }),
  g('nurse.visit_verification', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No visit verification', { edition: 'NURSE' }),
  g('nurse.family_portal', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Family updates by message only', { edition: 'NURSE' }),
  g('nurse.shift_offers', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Shifts assigned by the agency', { edition: 'NURSE' }),
  g('nurse.procedure_checklists', 'kiorly-nurse', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No checklists', { edition: 'NURSE' }),
  g('clinic.physio_outcomes', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'No outcome measures'),
  g('clinic.physio_hep_app', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'Printed programmes only'),
  g('clinic.group_sessions', 'kiorly-clinic', 'MODULE', ['GLOBAL', 'MARKET', 'ORG'], [], 'One patient per appointment'),
  // ── contracts 1.88.0: V5.1 workforce, continuity events and prescription clarification (same key, scopes, class, gate and whenOff text as the contracts catalogue)
  g('nurse.replacement_suggestions', 'kiorly-nurse', 'LAUNCH_LOCKED', GM, ['nurse.edition'], 'Replacement suggestions endpoint answers 403; assignment unchanged', { launchLocked: true, gateHint: 'V5.1 workforce: clinical safety review of eligibility rules + nursing coordinator pilot (NEEDS_HUMAN)', edition: 'NURSE' }),
  g('nurse.payroll_draft', 'kiorly-nurse', 'LAUNCH_LOCKED', GM, ['nurse.edition'], 'Payroll draft report answers 403; attendance and visits unchanged', { launchLocked: true, gateHint: 'V5.1 workforce: employer/accountant review; draft only, never pays or files payroll tax (NEEDS_HUMAN)', edition: 'NURSE' }),
  g('clinic.continuity_events', 'kiorly-clinic', 'LAUNCH_LOCKED', GM, [], 'No ResultReviewed or RecallInstructionIssued event is sent; the Platform continuity queue is filled by operations only', { launchLocked: true, gateHint: 'Clinical operations confirm review protocol and recall wording; counsel (NEEDS_HUMAN)' }),
  g('lab.continuity_events', 'kiorly-lab', 'LAUNCH_LOCKED', GM, [], 'No ResultReviewed event is sent by the Lab', { launchLocked: true, gateHint: 'Clinical operations confirm review protocol (NEEDS_HUMAN)' }),
  g('pharmacy.rx_clarification', 'kiorly-pharmacy', 'LAUNCH_LOCKED', GM, [], 'The pharmacy cannot request a clarification; no clarification event is sent or accepted', { launchLocked: true, gateHint: 'Clinical governance approves the clarification reason list and prescriber SLA (NEEDS_HUMAN)' }),
  g('clinic.rx_clarification', 'kiorly-clinic', 'LAUNCH_LOCKED', GM, [], 'The Clinic does not show or answer pharmacy clarification requests', { launchLocked: true, gateHint: 'Clinical governance approves the clarification flow (NEEDS_HUMAN)' }),
  // ── All products: market.<country>.live (Egypt seeded; more via admin definitions endpoint)
  g('market.eg.live', 'all', 'LAUNCH_LOCKED', ['GLOBAL'], [], 'Country hidden from sign-up and search; existing tenants unaffected', { launchLocked: true, gateHint: 'Market pack certification + local counsel' }),
];

/** Products with a registration (product key, dev secret outside production). kiorly-radiology and kiorly-dental (ADR-101) send through the communications hub with their own keys. */
export const PRODUCTS: Exclude<FlagProduct, 'all'>[] = ['kiorly-clinic', 'kiorly', 'kiorly-account', 'kiorly-pharmacy', 'kiorly-lab', 'kiorly-radiology', 'kiorly-dental'];

/** Keys evaluated by Kiorly's own modules (flag-OFF contract tests iterate over these). */
/** Flags Kiorly itself enforces: its own product plus `dental.marketplace` (a `kiorly-dental` key in the contracts whose category switch lives in Kiorly search). */
export const KIORLY_OWN_FLAGS = FLAG_CATALOGUE.filter((f) => f.product === 'kiorly' || f.key === 'dental.marketplace' || f.key === 'dental.patient_app').map((f) => f.key);

/**
 * Keys a product's signed snapshot carries IN ADDITION to the keys of its own product (and `all`, and their dependencies). The Marketplace reads these keys of other products
 * (audit W688, 27 Dec 2026); without them the snapshot consumer answers the code default, so an owner OFF on an ordinary key (`clinic.kiorly_listing`,
 * `clinic.record_share_patient_app`) was invisible and a recorded gate on a locked key (`nurse.care_plans`, `dental.marketplace`, `dental.patient_app`) never opened it.
 * Pure addition to the snapshot content: no definition changes its product, default, class or gate, no other product's snapshot changes.
 */
export const SNAPSHOT_EXTRA_KEYS: Readonly<Record<string, readonly string[]>> = {
  kiorly: ['clinic.kiorly_listing', 'clinic.record_share_patient_app', 'nurse.care_plans', 'dental.marketplace', 'dental.patient_app'],
};

/** Flag keys are Kiorly keys only (`kiorly.<name>`; `clinic.kiorly_listing`, `lab.kiorly_bookings`, `pharmacy.kiorly_orders`, `nurse.individual_kiorly_listing`), the same spelling @kiorly/contracts 2.0.0 publishes. */
export const flagKeyNames = (key: string): string[] => [key];

/**
 * Contracts-owned flags (1.89.0 to 1.91.0: free-forever, migration hub, platform.i18n_fr / platform.i18n_es): every key the contracts package publishes that this catalogue
 * does not define itself is derived from the contracts definition (single source of class, scopes, dependencies, whenOff and gate text), so the two can not drift. The i18n
 * rollout flags are Launch-locked and default OFF. Keys with a pattern (`<code>`) are expanded above and skipped here.
 */
{
  const have = new Set(FLAG_CATALOGUE.map((f) => f.key));
  const cls = (c: string): FlagClass => (c === 'Launch-locked' || c === 'LAUNCH_LOCKED' ? 'LAUNCH_LOCKED' : (c.toUpperCase() as FlagClass));
  for (const c of CONTRACT_FLAGS as readonly any[]) {
    if (String(c.key).includes('<') || have.has(c.key)) continue;
    FLAG_CATALOGUE.push({
      key: c.key, product: c.product, class: cls(String(c.class)), scopes: (c.scopes as string[]).map((x) => x.toUpperCase()) as FlagScope[], dependsOn: [...(c.dependsOn ?? [])],
      description: c.key, whenOff: c.whenOff, ...(c.launchLocked ? { launchLocked: true } : {}), ...(c.gate ? { gateHint: c.gate } : {}), ...(c.moneyPath ? { moneyPath: true } : {}), ...(c.gateIds?.length ? { gateIds: [...c.gateIds] } : {}),
    });
    have.add(c.key);
  }
}

/**
 * KUXF kill switches (contracts 2.6.0 onwards: `kuxf.*`, product `all`, class Module, default ON, no launch lock, no gate). They are not enforced by a server route, so they are
 * not part of KIORLY_OWN_FLAGS (whose members the flag-OFF contract tests expect to be enforced), but the apps read them from the public effective-flags answer: absent or true
 * keeps the shared capability ON, only an explicit false turns it off. Derived from the catalogue so a new contracts kill switch is served with no manual step; a launch-locked or
 * gated key (none exists today) is never served here.
 */
export const KUXF_KILL_SWITCH_FLAGS: string[] = FLAG_CATALOGUE.filter((f) => f.key.startsWith('kuxf.') && f.class === 'MODULE' && !f.launchLocked && !f.gateHint && !(f.gateIds?.length)).map((f) => f.key);
