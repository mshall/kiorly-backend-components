/**
 * D-34 flag governance register (19 Dec 2026).
 *
 * `flag-catalogue.ts` says what a flag IS (product, class, scopes, dependencies, launch lock, gate ids).
 * This module records WHO answers for it, WHY it exists, where it is in its lifecycle, how it behaves with no
 * override and what has to be true before it can be removed. It is a read-only register plus a pure CI audit:
 * it never sets a value, never records a gate and never changes evaluation.
 *
 * Closure-32 S19 discovery (17 Dec 2026, §1.5) listed 24 live flags that had no row in the 12 Dec inventory:
 * 2 enabled MODULE flags (`kiorly.onboarding_kpis`, `kiorly.provider_success`) and 22 LAUNCH_LOCKED flags.
 * All 24 are registered in FLAG_CATALOGUE; their accountable metadata is recorded explicitly below.
 * Every other catalogue flag receives policy-default governance derived from its FlagDef (owner console,
 * class, launch lock and whenOff), with a shared review date; the audit fails if any of those go missing or stale.
 */
import { flagOwner } from '../auth/flag-owner-public';
import type { FlagClass } from './flag-catalogue';

/** The 24 live flags that closure-32 S19 §1.5 (17 Dec 2026) found with no inventory row. Evidence baseline; never shrinks. */
export const S19_UNREGISTERED_FLAG_KEYS = [
  // ON (2)
  'kiorly.onboarding_kpis',
  'kiorly.provider_success',
  // OFF / AWAITING_GATE (22)
  'control_center.exception_feed_v1',
  'growth.cross_product',
  'kiorly.continuity',
  'kiorly.diagnostic_wallet',
  'kiorly.enterprise_onboarding',
  'kiorly.identity_relationships',
  'kiorly.lab_compare',
  'kiorly.lab_order_intake',
  'kiorly.lab_orders',
  'kiorly.patient_care_hub',
  'kiorly.professional_calendar',
  'kiorly.professional_profiles',
  'kiorly.professional_workspace',
  'kiorly.provider_ops_center',
  'kiorly.provider_provisioning',
  'kiorly.provider_success_nudges',
  'kiorly.radiology_bookings',
  'kiorly.resolution_center',
  'kiorly.revenue_advisor_ai',
  'kiorly.revenue_assurance',
  'kiorly.wallet_ocr',
  'kiorly.workflow_automation',
] as const;

/** Lifecycle state of a registered flag. LAUNCH_GATED flags are OFF until a human records gate evidence; DEPRECATED/RETIRED still keep their kill switch until cleanup is approved. */
export type FlagLifecycle = 'ACTIVE' | 'LAUNCH_GATED' | 'DEPRECATED' | 'RETIRED';
/** Behaviour with no override: ON by code default, or OFF until its launch gate is recorded. Dependencies can still make an ON-default flag OFF. */
export type FlagDefaultBehavior = 'ON' | 'OFF_UNTIL_GATE';

/** Structural input accepted by the register: a catalogue FlagDef or a database FlagDefinition row (strings where the catalogue narrows unions). */
export interface FlagGovernanceSource {
  key: string;
  product: string;
  class: string;
  scopes: string[];
  dependsOn: string[];
  launchLocked?: boolean;
  moneyPath?: boolean;
  whenOff?: string | null;
}

export interface FlagGovernanceRecord {
  key: string;
  /** Accountable team label (never a named individual; team labels match the inventory convention). */
  owner: string;
  /** What capability the flag controls. */
  purpose: string;
  lifecycle: FlagLifecycle;
  defaultBehavior: FlagDefaultBehavior;
  /** What must be true before the flag (and its gated-off path) can be removed; removal is never silent. */
  cleanupCriteria: string;
  /** ISO date (YYYY-MM-DD): the owner must re-confirm or clean up the flag by this date; the CI audit fails once it has passed. */
  reviewBy: string;
}

export interface FlagRegisterRow extends FlagGovernanceRecord {
  product: string;
  /** Classification is the catalogue class, never a second copy that can drift. */
  classification: FlagClass;
  scopes: string[];
  dependsOn: string[];
  launchLocked: boolean;
  moneyPath: boolean;
  source: 'explicit' | 'policy-default';
}

export type GovernanceFindingCode =
  | 'DUPLICATE_CATALOGUE_KEY'
  | 'UNKNOWN_GOVERNANCE_KEY'
  | 'REQUIRED_KEY_NOT_IN_CATALOGUE'
  | 'MISSING_REQUIRED_GOVERNANCE'
  | 'OWNERLESS'
  | 'PURPOSE_MISSING'
  | 'CLEANUP_MISSING'
  | 'DEFAULT_MISMATCH'
  | 'LIFECYCLE_LOCK_MISMATCH'
  | 'REVIEW_DATE_INVALID'
  | 'REVIEW_OVERDUE';

export interface GovernanceFinding { code: GovernanceFindingCode; key: string; detail: string }

/** Team label of the console that already owns the flag product (`flagOwner` in auth/internal-roles). */
export const TEAM_BY_CONSOLE: Readonly<Record<'marketplace' | 'business', string>> = Object.freeze({
  marketplace: 'Platform / marketplace team',
  business: 'Business products team',
});

/** Default review date for catalogue flags that have no bespoke record yet: every flag is re-confirmed or cleaned up by this date. */
export const DEFAULT_REVIEW_BY = '2027-06-30';

/** Policy-default cleanup criteria by classification, used only when no explicit record exists. */
export const DEFAULT_CLEANUP_BY_CLASS: Readonly<Record<FlagClass, string>> = Object.freeze({
  MODULE: 'Remove once the capability is permanently ON, no environment or cohort holds an OFF override, no code reads the flag and the owner and founder confirm no active functionality depends on the gate; delete the gate and the key in one change.',
  LAUNCH_LOCKED: 'Remove only after a human records the gate, the capability runs 30 consecutive days without an OFF override, dependencies are permanently ON and the owner and founder approve; never delete active functionality, and never remove while the lock is the only safeguard.',
  COMMERCIAL: 'Remove once the commercial rule is permanent with no live OFF override in any environment and the finance/product owner has signed off; never remove while a money-path kill switch is still required.',
  INTEGRATION: 'Remove once the integration is the only supported path with provider go-live evidence and no environment needs the kill switch; otherwise keep.',
  AI: 'Remove only after the founder has approved the AI capability permanently and no per-feature kill switch is required; never remove while the flag is launch-locked.',
});

export const isIsoDate = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const nonEmpty = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0;

export const defaultBehaviorOf = (d: Pick<FlagGovernanceSource, 'launchLocked'>): FlagDefaultBehavior => (d.launchLocked ? 'OFF_UNTIL_GATE' : 'ON');
export const defaultLifecycleOf = (d: Pick<FlagGovernanceSource, 'launchLocked'>): FlagLifecycle => (d.launchLocked ? 'LAUNCH_GATED' : 'ACTIVE');
export const derivedOwnerOf = (d: Pick<FlagGovernanceSource, 'product'>): string => TEAM_BY_CONSOLE[flagOwner(d.product)];

const rec = (
  key: string,
  purpose: string,
  lifecycle: FlagLifecycle,
  cleanupCriteria: string,
  reviewBy = '2027-03-31',
): FlagGovernanceRecord => ({
  key, owner: TEAM_BY_CONSOLE.marketplace, purpose, lifecycle, defaultBehavior: lifecycle === 'LAUNCH_GATED' ? 'OFF_UNTIL_GATE' : 'ON', cleanupCriteria, reviewBy,
});

/**
 * EXPLICIT governance records for the 24 S19 live-unlisted flags. Owner is the console that owns the `kiorly`
 * product; purpose comes from the owning module; lifecycle mirrors the launch lock in FLAG_CATALOGUE.
 * None of these records changes a flag value or a gate: the evaluator is untouched.
 */
export const FLAG_GOVERNANCE: Readonly<Record<string, FlagGovernanceRecord>> = Object.freeze({
  'kiorly.onboarding_kpis': rec(
    'kiorly.onboarding_kpis',
    'Provider-onboarding funnel and KPI dashboard.',
    'ACTIVE',
    'Keep while the onboarding KPI dashboard is the operations reporting surface; remove once the funnel metrics are folded into standing provider reporting, no environment holds an OFF override and no code reads the flag.',
  ),
  'kiorly.provider_success': rec(
    'kiorly.provider_success',
    'Provider-success evaluation, signals and dashboard for marketplace providers.',
    'ACTIVE',
    'Keep while provider-success scoring is a standing capability; remove once it is permanently ON with no OFF override in any environment for 30 days and the kill switch is no longer required, or when the owner retires the capability.',
  ),
  'kiorly.provider_success_nudges': rec(
    'kiorly.provider_success_nudges',
    'Outbound provider-success reminder messages from detected signals, behind the GPS1 gate and the communications ingress.',
    'LAUNCH_GATED',
    'Remove once GPS1 is recorded, the hub is live and nudges run 30 days without an OFF override; or when the owner abandons the nudge programme. Never remove while GPS1 is the only wording/consent safeguard.',
  ),
  'control_center.exception_feed_v1': rec(
    'control_center.exception_feed_v1',
    'Control Center exception feed for SLA, backlog and ageing exceptions.',
    'LAUNCH_GATED',
    'Remove once ops leads have agreed thresholds and feed owners, the gate is recorded and the feed runs 30 days without an OFF override; or fold the feed into the Operations Center and delete the flag with the route change.',
  ),
  'growth.cross_product': rec(
    'growth.cross_product',
    'Cross-product continuity links from a clinic visit to downstream pharmacy, lab or home-visit orders.',
    'LAUNCH_GATED',
    'Remove once the continuity consent wording and the downstream product gates (kiorly.pharmacy_orders, kiorly.lab_bookings) are recorded and links run 30 days without an OFF override; never remove while a downstream gate is unrecorded.',
  ),
  'kiorly.continuity': rec(
    'kiorly.continuity',
    'Patient continuity timeline, delegation scopes, record sharing, access history and recall preferences.',
    'LAUNCH_GATED',
    'Remove once the GCARE1 follow-on approvals (clinical operations, counsel and CMO review of recall and delegation wording) are recorded and the timeline runs 30 days without an OFF override; retained data stays until an approved retention cleanup.',
  ),
  'kiorly.diagnostic_wallet': rec(
    'kiorly.diagnostic_wallet',
    'Diagnostic wallet: structured results stored and shown to patients.',
    'LAUNCH_GATED',
    'Remove once counsel review of result display wording and pathologist review of the unit table are recorded and the wallet runs 30 days without an OFF override; keep the kiorly.record_vault dependency registered.',
  ),
  'kiorly.lab_compare': rec(
    'kiorly.lab_compare',
    'Cross-lab comparison of diagnostic test prices in the marketplace catalogue.',
    'LAUNCH_GATED',
    'Remove once counsel memo NH-LB-014 and the lab verification state are live, the gate is recorded and comparison runs 30 days without an OFF override.',
  ),
  'kiorly.lab_order_intake': rec(
    'kiorly.lab_order_intake',
    'External doctor intake API for electronic lab orders.',
    'LAUNCH_GATED',
    'Remove once the external-ordering-doctor partner agreement and counsel memo are recorded and intake runs 30 days without an OFF override.',
  ),
  'kiorly.lab_orders': rec(
    'kiorly.lab_orders',
    'Electronic lab orders issued by doctors from telemedicine.',
    'LAUNCH_GATED',
    'Remove once clinical governance sign-off and counsel memo NH-LB-014 are recorded, the dependency gates are satisfied and lab orders run 30 days without an OFF override.',
  ),
  'kiorly.wallet_ocr': rec(
    'kiorly.wallet_ocr',
    'OCR extraction from uploaded reports into the diagnostic wallet; OCR text is never proof.',
    'LAUNCH_GATED',
    'Remove once the AI gateway clinical evaluation (KX11) is recorded and OCR runs 30 days without an OFF override; never remove while the gate is the only safeguard against unverified OCR text.',
  ),
  'kiorly.enterprise_onboarding': rec(
    'kiorly.enterprise_onboarding',
    'Enterprise onboarding rosters, unit applications and evidence reuse.',
    'LAUNCH_GATED',
    'Remove once founder and counsel sign-off on the evidence reuse policy are recorded and enterprise onboarding runs 30 days without an OFF override.',
  ),
  'kiorly.provider_ops_center': rec(
    'kiorly.provider_ops_center',
    'Provider operations centre: detection, assignment and resolution queues and provider messages.',
    'LAUNCH_GATED',
    'Remove once ops staff training, SLA targets and maker-checker skills are recorded and the centre runs 30 days without an OFF override; applications keep their own routes until then.',
  ),
  'kiorly.provider_provisioning': rec(
    'kiorly.provider_provisioning',
    'Signed product provisioning runs for new provider organisations.',
    'LAUNCH_GATED',
    'Remove once every product exposes a signed provisioning endpoint, compensation is tested and provisioning runs 30 days without an OFF override; products keep their own setup paths until then.',
  ),
  'kiorly.identity_relationships': rec(
    'kiorly.identity_relationships',
    'Identity relationship registry: credentials, claims and contextual permissions across organisations.',
    'LAUNCH_GATED',
    'Remove once privacy review of cross-organisation relationships and the verification policy for claims and credentials are recorded and the registry runs 30 days without an OFF override.',
  ),
  'kiorly.patient_care_hub': rec(
    'kiorly.patient_care_hub',
    'Patient My Care hub: care steps, calendar, medicine reminders, expenses and guide.',
    'LAUNCH_GATED',
    'Remove once the GCARE1 CMO and counsel review of care-step wording, escalation timings and emergency routing is recorded and the hub runs 30 days without an OFF override.',
  ),
  'kiorly.professional_calendar': rec(
    'kiorly.professional_calendar',
    'Practitioner calendar availability check used by marketplace booking.',
    'LAUNCH_GATED',
    'Remove once provider links are verified, a booking rehearsal is complete and calendar checks run 30 days without an OFF override; Clinic slot holds stay regardless of this flag.',
  ),
  'kiorly.professional_profiles': rec(
    'kiorly.professional_profiles',
    'Public practitioner directory and profile pages.',
    'LAUNCH_GATED',
    'Remove once founder and counsel approval of Egypt healthcare advertising rules for public practitioner profiles and reviews is recorded and profiles run 30 days without an OFF override.',
  ),
  'kiorly.professional_workspace': rec(
    'kiorly.professional_workspace',
    'Professional and organisation workspace home, calendar and product calendar APIs.',
    'LAUNCH_GATED',
    'Remove once practitioner identity verification and organisation access grants are rehearsed and the workspace runs 30 days without an OFF override; booking is unaffected while gated.',
  ),
  'kiorly.radiology_bookings': rec(
    'kiorly.radiology_bookings',
    'Imaging marketplace: radiology centre listings, referrals and bookings.',
    'LAUNCH_GATED',
    'Remove once the FD-R05 imaging marketplace policy and FD-R03 self-booking allow-list gates are recorded and imaging runs 30 days without an OFF override; kiorly.marketplace stays a registered dependency.',
  ),
  'kiorly.resolution_center': rec(
    'kiorly.resolution_center',
    'Resolution Center complaint and case handling screens and APIs.',
    'LAUNCH_GATED',
    'Remove once GCARE1 confirms response targets, named lane owners and AR/EN wording, the gate is recorded and cases run 30 days without an OFF override; the existing complaint form stays.',
  ),
  'kiorly.revenue_assurance': rec(
    'kiorly.revenue_assurance',
    'Surgical revenue assurance: attribution, agreements, fees, statements, alerts and agency intelligence.',
    'LAUNCH_GATED',
    'Remove once counsel approves referral and percentage fees and signed agreement templates, the founder approves the accounting treatment and the capability runs 30 days without an OFF override; the money-path two-person rule applies to global/market OFF values until removal.',
  ),
  'kiorly.revenue_advisor_ai': rec(
    'kiorly.revenue_advisor_ai',
    'AI advisor over revenue-assurance facts; the advisor stays rule-based while OFF.',
    'LAUNCH_GATED',
    'Remove once the model provider agreement (DPA) and review of what is sent to the model are recorded and the advisor runs 30 days without an OFF override; never remove while the flag is the only control on model use.',
  ),
  'kiorly.workflow_automation': rec(
    'kiorly.workflow_automation',
    'Workflow automation runtime, Studio writes and runs.',
    'LAUNCH_GATED',
    'Remove once the V5.1 runtime qualification review is recorded and workflows run 30 days without an OFF override; the control surface stays readable while gated and is never deleted silently.',
  ),
});

export interface GovernanceOptions {
  /** Explicit records to use instead of FLAG_GOVERNANCE (tests / future registry additions). */
  records?: Readonly<Record<string, FlagGovernanceRecord>>;
  /** Keys that MUST have an explicit record. Defaults to the 24 S19 keys. */
  requiredKeys?: readonly string[];
  /** ISO date used for the staleness check (YYYY-MM-DD). */
  today?: string;
}

/** Resolve one catalogue flag to its governance row. Explicit record > policy default derived from the FlagDef. */
export function flagGovernanceOf(d: FlagGovernanceSource, records: Readonly<Record<string, FlagGovernanceRecord>> = FLAG_GOVERNANCE): FlagRegisterRow {
  const cls = d.class as FlagClass;
  const base = {
    key: d.key, product: d.product, classification: cls, scopes: [...d.scopes], dependsOn: [...d.dependsOn], launchLocked: !!d.launchLocked, moneyPath: !!d.moneyPath,
  };
  const explicit = records[d.key];
  if (explicit) return { ...base, ...explicit, scopes: base.scopes, dependsOn: base.dependsOn, source: 'explicit' };
  return {
    ...base,
    owner: derivedOwnerOf(d),
    purpose: nonEmpty(d.whenOff) ? `Capability behind ${d.key}: when OFF, ${d.whenOff}` : `Capability behind ${d.key}`,
    lifecycle: defaultLifecycleOf(d),
    defaultBehavior: defaultBehaviorOf(d),
    cleanupCriteria: DEFAULT_CLEANUP_BY_CLASS[cls] ?? DEFAULT_CLEANUP_BY_CLASS.MODULE,
    reviewBy: DEFAULT_REVIEW_BY,
    source: 'policy-default',
  };
}

/** The full deduplicated register, sorted by key: one row per catalogue flag with owner, purpose, classification, lifecycle, default, dependencies and cleanup criteria. */
export function buildFlagRegister(catalogue: readonly FlagGovernanceSource[], records: Readonly<Record<string, FlagGovernanceRecord>> = FLAG_GOVERNANCE): FlagRegisterRow[] {
  const seen = new Set<string>();
  const rows: FlagRegisterRow[] = [];
  for (const d of catalogue) {
    if (seen.has(d.key)) continue;
    seen.add(d.key);
    rows.push(flagGovernanceOf(d, records));
  }
  return rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Pure D-34 CI audit. Returns every governance problem, sorted deterministically (key, code); an empty array is the
 * only passing result. Checks registration of the required 24, ownerless/unowned explicit records, missing purpose
 * or cleanup criteria, lifecycle/default mismatch with the launch lock, unknown explicit keys and stale review dates.
 */
export function auditFlagGovernance(catalogue: readonly FlagGovernanceSource[], opts: GovernanceOptions = {}): GovernanceFinding[] {
  const records = opts.records ?? FLAG_GOVERNANCE;
  const requiredKeys = opts.requiredKeys ?? S19_UNREGISTERED_FLAG_KEYS;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const findings: GovernanceFinding[] = [];
  const add = (code: GovernanceFindingCode, key: string, detail: string) => findings.push({ code, key, detail });

  const byKey = new Map<string, FlagGovernanceSource>();
  for (const d of catalogue) {
    if (byKey.has(d.key)) add('DUPLICATE_CATALOGUE_KEY', d.key, 'catalogue lists the key more than once');
    else byKey.set(d.key, d);
  }
  for (const k of Object.keys(records)) if (!byKey.has(k)) add('UNKNOWN_GOVERNANCE_KEY', k, 'explicit governance record has no catalogue definition');
  for (const k of requiredKeys) {
    if (!byKey.has(k)) add('REQUIRED_KEY_NOT_IN_CATALOGUE', k, 'S19 live-unlisted flag is not registered in FLAG_CATALOGUE');
    if (!records[k]) add('MISSING_REQUIRED_GOVERNANCE', k, 'S19 live-unlisted flag has no explicit owner/purpose/lifecycle/cleanup record');
  }
  for (const d of byKey.values()) {
    const r = flagGovernanceOf(d, records);
    if (!nonEmpty(r.owner)) add('OWNERLESS', d.key, 'no accountable owner');
    if (!nonEmpty(r.purpose) || r.purpose.trim() === d.key) add('PURPOSE_MISSING', d.key, 'purpose is missing or only repeats the key');
    if (!nonEmpty(r.cleanupCriteria)) add('CLEANUP_MISSING', d.key, 'no cleanup criteria');
    if (r.defaultBehavior !== defaultBehaviorOf(d)) add('DEFAULT_MISMATCH', d.key, `defaultBehavior ${r.defaultBehavior} disagrees with launchLocked=${!!d.launchLocked}`);
    if (r.lifecycle === 'ACTIVE' && d.launchLocked) add('LIFECYCLE_LOCK_MISMATCH', d.key, 'launch-locked flag recorded as ACTIVE');
    if (r.lifecycle === 'LAUNCH_GATED' && !d.launchLocked) add('LIFECYCLE_LOCK_MISMATCH', d.key, 'non-launch-locked flag recorded as LAUNCH_GATED');
    if (!isIsoDate(r.reviewBy)) add('REVIEW_DATE_INVALID', d.key, `reviewBy ${JSON.stringify(r.reviewBy)} is not a YYYY-MM-DD date`);
    else if (r.reviewBy < today) add('REVIEW_OVERDUE', d.key, `reviewBy ${r.reviewBy} is before ${today}`);
  }
  return findings.sort((a, b) => (a.key === b.key ? (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) : a.key < b.key ? -1 : 1));
}
