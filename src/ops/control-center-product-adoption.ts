/**
 * OPS-02 — Product Adoption Analytics (Final Directive §30).
 *
 * Pure rules (no Nest, no Prisma, no clock reads). Projects customer-level product usage from
 * operational metadata and existing events only — never clinical record copies, never invented
 * subscription billing dates. Each healthcare vertical has its own activation milestone set;
 * Clinic ≠ Pharmacy ≠ Lab ≠ Radiology ≠ Dental ≠ Nursing.
 *
 * Gated by CONTROL_CENTER_PRODUCT_ADOPTION_ENABLED (OFF by default). Customer Success routes that
 * embed this projection also require CONTROL_CENTER_CUSTOMER_SUCCESS_ENABLED.
 */

import {
  ACTIVE_USAGE_DEFINITION_VERSION,
  evaluateCompletionAggregate,
  type ActiveUsageAggregateEvaluation,
} from './active-usage';

export const PRODUCT_ADOPTION_ENABLE_ENV = 'CONTROL_CENTER_PRODUCT_ADOPTION_ENABLED';

/** OFF by default: only an explicit true / 1 / on enables product-adoption projections. */
export function productAdoptionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[PRODUCT_ADOPTION_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function productAdoptionDenial(env: NodeJS.ProcessEnv = process.env): {
  code: 'FEATURE_DISABLED'; key: string; scope: 'env'; message: string;
} | null {
  if (productAdoptionEnabled(env)) return null;
  return {
    code: 'FEATURE_DISABLED',
    key: PRODUCT_ADOPTION_ENABLE_ENV,
    scope: 'env',
    message: `Product adoption analytics is off (set ${PRODUCT_ADOPTION_ENABLE_ENV}=true to enable)`,
  };
}

export const ADOPTION_VERTICALS = ['CLINIC', 'NURSE', 'PHARMACY', 'LAB', 'RADIOLOGY', 'DENTAL'] as const;
export type AdoptionVertical = (typeof ADOPTION_VERTICALS)[number];

/** Map PartnerConnection.kind / application vertical aliases onto the six OPS-02 verticals. */
export function normalizeAdoptionVertical(raw: string | null | undefined): AdoptionVertical | null {
  if (!raw) return null;
  const u = raw.trim().toUpperCase().replace(/-/g, '_');
  if (u === 'NURSING' || u === 'HOME_NURSING' || u === 'LAB_NURSE') return 'NURSE';
  if ((ADOPTION_VERTICALS as readonly string[]).includes(u)) return u as AdoptionVertical;
  return null;
}

export interface AdoptionStep { key: string; status: string }
export interface AdoptionCounts {
  doctors?: number;
  nurses?: number;
  staff?: number;
  branches?: number;
  facilities?: number;
  invitesPending?: number;
  seatsUsed?: number;
  seatsLimit?: number;
  catalogueItems?: number;
  tests?: number;
  services?: number;
}

/**
 * Operational facts gathered by the CS service. Counts and timestamps only — no patient identifiers,
 * no clinical payloads, no free-text answers.
 */
export interface ProductAdoptionFacts {
  orgRef: string;
  market: string;
  vertical: AdoptionVertical | null;
  name: string | null;
  nameAr: string | null;
  connectionStatus: string | null;
  liveAt: string | null;
  registrationId: string | null;
  partnerRegistrationActive: boolean | null;
  handshakeStatus: string | null;
  credentialsStatus: string | null;
  readinessSteps: AdoptionStep[];
  readinessCounts: AdoptionCounts;
  listingsLive: number;
  listingHasFees: boolean;
  listingHasNextSlot: boolean;
  applicationStatus: string | null;
  onboardingPct: number | null;
  subscriptionReady: boolean | null;
  workspaceProvisioned: boolean | null;
  /** Clinic marketplace first successful booking (BookingIntent CONFIRMED|CHECKED_IN|COMPLETED). */
  firstMarketplaceBookingAt: string | null;
  marketplaceBookingsInWindow: number;
  /** Vertical first confirmed booking (VerticalBooking CONFIRMED) for DENTAL|RADIOLOGY|NURSE. */
  firstVerticalBookingAt: string | null;
  verticalBookingsInWindow: number;
  /**
   * Pharmacy/Lab integration adoption: count of inbound operational events in the window
   * (eventType + orgId only; payload never read).
   */
  integrationEventsInWindow: number;
  firstIntegrationEventAt: string | null;
  /**
   * FINAL-020 — Standalone Business product workflow (NOT marketplace-booking-only).
   * Sourced from signed product adoption/billing partner reads when present; never invented.
   * Examples: Clinic first completed in-product appointment; Pharmacy first POS sale/dispense;
   * Lab first released order — timestamps + counts only (no PHI).
   */
  firstStandaloneWorkflowAt: string | null;
  standaloneWorkflowsInWindow: number;
  standaloneWorkflowKind:
    | 'CLINIC_COMPLETED_VISIT'
    | 'NURSE_COMPLETED_VISIT'
    | 'PHARMACY_DISPENSE_OR_SALE'
    | 'LAB_RESULT_RELEASED'
    | 'RADIOLOGY_STUDY_COMPLETED'
    | 'DENTAL_VISIT_COMPLETED'
    | 'UNKNOWN'
    | null;
  /** D-65: organisation-level synthetic/test/demo marker; synthetic organisations never count as active usage. */
  syntheticOrg?: boolean;
  /** D-65: window (days) the partner-reported standalone completion count covers; null when unknown. */
  standaloneWindowDays?: number | null;
}

export type AdoptionMilestoneKey = string;
export interface AdoptionMilestone {
  key: AdoptionMilestoneKey;
  reached: boolean;
  at: string | null;
  applicable: boolean;
  source: string;
  labelEn: string;
  labelAr: string;
}

export interface VerticalMilestoneDefinition {
  vertical: AdoptionVertical;
  firstSuccessfulWorkflow: string;
  milestones: ReadonlyArray<{
    key: string;
    labelEn: string;
    labelAr: string;
    source: string;
    /** Short, non-clinical description of how the milestone is judged. */
    ruleEn: string;
    ruleAr: string;
  }>;
}

const stepDone = (steps: AdoptionStep[], keys: string[]) =>
  keys.some((k) => steps.some((s) => s.key === k && ['done', 'DONE', 'skipped'].includes(s.status)));
const stepOpen = (steps: AdoptionStep[], keys: string[]) =>
  keys.filter((k) => steps.some((s) => s.key === k && !['done', 'DONE', 'skipped'].includes(s.status)));
const live = (f: ProductAdoptionFacts) => f.connectionStatus === 'LIVE' || f.listingsLive > 0;
const activated = (f: ProductAdoptionFacts) => !!f.applicationStatus && ['ACTIVATED', 'RESTRICTED'].includes(f.applicationStatus);

const CATALOGUE = ['fees', 'appointment_types', 'nurse_services', 'nurse_prices', 'services', 'catalogue', 'prices', 'tests', 'price_list'];
const AVAILABILITY = ['availability', 'doctor_availability', 'nurse_availability', 'schedule', 'hours', 'slots'];
const INVITES = ['invite_receptionist', 'invite_staff', 'staff', 'team'];
const ENTITLEMENT = ['entitlement', 'subscription', 'plan'];

/**
 * Documented, vertical-specific activation milestone catalogues (OPS-02).
 * Do not collapse these into one generic “first booking” definition.
 */
export const VERTICAL_MILESTONE_DEFINITIONS: readonly VerticalMilestoneDefinition[] = [
  {
    vertical: 'CLINIC',
    /** FINAL-020: standalone clinic day wins over marketplace-only booking. */
    firstSuccessfulWorkflow: 'FIRST_STANDALONE_CLINIC_WORKFLOW',
    milestones: [
      { key: 'WORKSPACE_PROVISIONED', labelEn: 'Workspace provisioned', labelAr: 'تم تجهيز مساحة العمل', source: 'ProviderApplication.record.facts.workspaceProvisioned', ruleEn: 'Provisioning engine marked the clinic workspace ready', ruleAr: 'محرك التجهيز اعتبر مساحة العيادة جاهزة' },
      { key: 'SUBSCRIPTION_READY', labelEn: 'Entitlement ready', labelAr: 'الاستحقاق جاهز', source: 'ProviderApplication.facts.subscriptionReady / readiness entitlement steps', ruleEn: 'Subscription/entitlement step ready (billing SoR stays in product)', ruleAr: 'خطوة الاشتراك/الاستحقاق جاهزة (مصدر الفوترة يبقى في المنتج)' },
      { key: 'PRODUCT_LIVE', labelEn: 'Clinic listing live', labelAr: 'صفحة العيادة مباشرة', source: 'PartnerConnection.status / Provider.status', ruleEn: 'Connection LIVE or at least one LIVE listing', ruleAr: 'الاتصال LIVE أو قائمة مباشرة' },
      { key: 'CATALOGUE_READY', labelEn: 'Services & fees ready', labelAr: 'الخدمات والرسوم جاهزة', source: 'readiness fees/appointment_types or listing fees', ruleEn: 'Fee/appointment catalogue steps done or LIVE listing has fees', ruleAr: 'خطوات الرسوم/أنواع المواعيد مكتملة أو القائمة المباشرة لها رسوم' },
      { key: 'AVAILABILITY_READY', labelEn: 'Bookable availability', labelAr: 'أوقات قابلة للحجز', source: 'readiness availability steps or listing nextSlot', ruleEn: 'Availability steps done or LIVE listing has a next slot', ruleAr: 'خطوات التوافر مكتملة أو القائمة المباشرة لها موعد تالٍ' },
      { key: 'WORKFORCE_ACTIVE', labelEn: 'Workforce active', labelAr: 'القوى العاملة نشطة', source: 'readiness.counts.doctors|staff / invite steps', ruleEn: 'Doctor/staff count > 0 or invite steps completed', ruleAr: 'عدد الأطباء/الموظفين > 0 أو اكتمال خطوات الدعوة' },
      { key: 'FIRST_STANDALONE_CLINIC_WORKFLOW', labelEn: 'First standalone clinic workflow', labelAr: 'أول سير عمل عيادة مستقل', source: 'Product adoption/billing partner read (FINAL-020) — completed visit/day in Clinic SoR', ruleEn: 'First successful in-product clinic workflow without requiring a marketplace booking', ruleAr: 'أول سير عمل ناجح داخل المنتج دون اشتراط حجز سوقي' },
      { key: 'FIRST_MARKETPLACE_BOOKING', labelEn: 'First successful marketplace booking', labelAr: 'أول حجز سوقي ناجح', source: 'BookingIntent CONFIRMED|CHECKED_IN|COMPLETED', ruleEn: 'Optional connected channel — first marketplace booking (not the sole activation proof)', ruleAr: 'قناة متصلة اختيارية — أول حجز سوقي (ليس دليل التفعيل الوحيد)' },
    ],
  },
  {
    vertical: 'NURSE',
    firstSuccessfulWorkflow: 'FIRST_HOME_VISIT_BOOKING',
    milestones: [
      { key: 'WORKSPACE_PROVISIONED', labelEn: 'Nursing workspace provisioned', labelAr: 'تم تجهيز مساحة التمريض', source: 'ProviderApplication.record.facts.workspaceProvisioned', ruleEn: 'Nursing workspace provisioned', ruleAr: 'مساحة التمريض مُجهَّزة' },
      { key: 'PRODUCT_LIVE', labelEn: 'Nursing product live', labelAr: 'منتج التمريض مباشر', source: 'PartnerConnection.status NURSE', ruleEn: 'Nurse connection LIVE or LIVE listings', ruleAr: 'اتصال التمريض LIVE أو قوائم مباشرة' },
      { key: 'SERVICES_PRICED', labelEn: 'Nurse services priced', labelAr: 'خدمات التمريض مُسعَّرة', source: 'readiness nurse_services / nurse_prices', ruleEn: 'Nurse service and price steps done', ruleAr: 'خطوات خدمات وأسعار التمريض مكتملة' },
      { key: 'AVAILABILITY_READY', labelEn: 'Nurse schedule ready', labelAr: 'جدول التمريض جاهز', source: 'readiness nurse_availability / schedule', ruleEn: 'Nurse availability steps done', ruleAr: 'خطوات توافر التمريض مكتملة' },
      { key: 'WORKFORCE_ACTIVE', labelEn: 'Nursing workforce active', labelAr: 'فريق التمريض نشط', source: 'readiness.counts.nurses|staff', ruleEn: 'Nurse/staff count > 0 or invites completed', ruleAr: 'عدد الممرضين/الموظفين > 0 أو اكتمال الدعوات' },
      { key: 'FIRST_HOME_VISIT_BOOKING', labelEn: 'First confirmed home-visit booking', labelAr: 'أول حجز زيارة منزلية مؤكد', source: 'VerticalBooking CONFIRMED product=NURSE', ruleEn: 'First confirmed nursing vertical booking (operational hold→confirm path)', ruleAr: 'أول حجز تمريض عمودي مؤكد (مسار الحجز التشغيلي)' },
    ],
  },
  {
    vertical: 'PHARMACY',
    firstSuccessfulWorkflow: 'INTEGRATION_GO_LIVE',
    milestones: [
      { key: 'CREDENTIALS_REGISTERED', labelEn: 'Partner credentials registered', labelAr: 'تم تسجيل اعتمادات الشريك', source: 'PartnerConnection.registrationId / checks.credentials', ruleEn: 'Partner registration linked or credentials check PASSED', ruleAr: 'تسجيل الشريك مرتبط أو فحص الاعتمادات PASSED' },
      { key: 'HANDSHAKE_PASSED', labelEn: 'Signed catalogue handshake', labelAr: 'مصافحة الكتالوج الموقّعة', source: 'PartnerConnection.checks.handshake', ruleEn: 'Signed pharmacy catalogue handshake PASSED', ruleAr: 'مصافحة كتالوج الصيدلية الموقّعة PASSED' },
      { key: 'CATALOGUE_SYNCED', labelEn: 'Catalogue sync ready', labelAr: 'مزامنة الكتالوج جاهزة', source: 'readiness catalogue/prices or handshake item count', ruleEn: 'Catalogue/price steps done or handshake returned catalogue items', ruleAr: 'خطوات الكتالوج/الأسعار مكتملة أو المصافحة أعادت عناصر' },
      { key: 'PRODUCT_LIVE', labelEn: 'Pharmacy connection live', labelAr: 'اتصال الصيدلية مباشر', source: 'PartnerConnection.status PHARMACY', ruleEn: 'Pharmacy partner connection LIVE', ruleAr: 'اتصال شريك الصيدلية LIVE' },
      { key: 'INTEGRATION_GO_LIVE', labelEn: 'First successful integration go-live', labelAr: 'أول تشغيل تكامل ناجح', source: 'LIVE + handshake PASSED (+ liveAt)', ruleEn: 'Live connection with a passing handshake (first successful partner workflow)', ruleAr: 'اتصال مباشر مع مصافحة ناجحة (أول سير عمل شريك ناجح)' },
      { key: 'INTEGRATION_UTILIZED', labelEn: 'Integration utilized', labelAr: 'التكامل مُستخدَم', source: 'InboundEventInbox eventType counts (no payload)', ruleEn: '≥1 operational inbound pharmacy event in the adoption window', ruleAr: '≥1 حدث صيدلية وارد تشغيلي خلال نافذة التبني' },
    ],
  },
  {
    vertical: 'LAB',
    firstSuccessfulWorkflow: 'INTEGRATION_GO_LIVE',
    milestones: [
      { key: 'CREDENTIALS_REGISTERED', labelEn: 'Lab credentials registered', labelAr: 'تم تسجيل اعتمادات المعمل', source: 'PartnerConnection.registrationId / checks.credentials', ruleEn: 'Lab partner registration linked or credentials PASSED', ruleAr: 'تسجيل شريك المعمل مرتبط أو الاعتمادات PASSED' },
      { key: 'HANDSHAKE_PASSED', labelEn: 'Signed tests handshake', labelAr: 'مصافحة الفحوصات الموقّعة', source: 'PartnerConnection.checks.handshake', ruleEn: 'Signed lab /tests handshake PASSED', ruleAr: 'مصافحة /tests للمعمل الموقّعة PASSED' },
      { key: 'TEST_MENU_READY', labelEn: 'Test menu ready', labelAr: 'قائمة الفحوصات جاهزة', source: 'readiness tests/catalogue or handshake test count', ruleEn: 'Tests/catalogue steps done or handshake returned tests', ruleAr: 'خطوات الفحوصات/الكتالوج مكتملة أو المصافحة أعادت فحوصات' },
      { key: 'PRODUCT_LIVE', labelEn: 'Lab connection live', labelAr: 'اتصال المعمل مباشر', source: 'PartnerConnection.status LAB', ruleEn: 'Lab partner connection LIVE', ruleAr: 'اتصال شريك المعمل LIVE' },
      { key: 'INTEGRATION_GO_LIVE', labelEn: 'First successful lab go-live', labelAr: 'أول تشغيل معمل ناجح', source: 'LIVE + handshake PASSED', ruleEn: 'Live lab connection with passing handshake', ruleAr: 'اتصال معمل مباشر مع مصافحة ناجحة' },
      { key: 'INTEGRATION_UTILIZED', labelEn: 'Lab integration utilized', labelAr: 'تكامل المعمل مُستخدَم', source: 'InboundEventInbox eventType counts (no payload)', ruleEn: '≥1 operational inbound lab event in the adoption window', ruleAr: '≥1 حدث معمل وارد تشغيلي خلال نافذة التبني' },
    ],
  },
  {
    vertical: 'RADIOLOGY',
    firstSuccessfulWorkflow: 'FIRST_IMAGING_BOOKING',
    milestones: [
      { key: 'CREDENTIALS_REGISTERED', labelEn: 'Radiology credentials present', labelAr: 'اعتمادات الأشعة موجودة', source: 'checks.credentials / registration', ruleEn: 'Credentials check PASSED or registration present', ruleAr: 'فحص الاعتمادات PASSED أو التسجيل موجود' },
      { key: 'HANDSHAKE_PASSED', labelEn: 'Passport handshake', labelAr: 'مصافحة الجواز الصحي', source: 'checks.handshake (Passport client-credentials)', ruleEn: 'Radiology Passport handshake PASSED or simulated WARN accepted in fixture', ruleAr: 'مصافحة جواز الأشعة PASSED أو WARN مقبول في الاختبارات' },
      { key: 'FACILITIES_READY', labelEn: 'Facilities / branches ready', labelAr: 'المرافق / الفروع جاهزة', source: 'readiness.counts.facilities|branches', ruleEn: 'Facility or branch count > 0', ruleAr: 'عدد المرافق أو الفروع > 0' },
      { key: 'PRODUCT_LIVE', labelEn: 'Radiology connection live', labelAr: 'اتصال الأشعة مباشر', source: 'PartnerConnection.status RADIOLOGY', ruleEn: 'Radiology connection LIVE', ruleAr: 'اتصال الأشعة LIVE' },
      { key: 'FIRST_IMAGING_BOOKING', labelEn: 'First confirmed imaging booking', labelAr: 'أول حجز أشعة مؤكد', source: 'VerticalBooking CONFIRMED product=RADIOLOGY', ruleEn: 'First confirmed radiology vertical booking', ruleAr: 'أول حجز أشعة عمودي مؤكد' },
    ],
  },
  {
    vertical: 'DENTAL',
    firstSuccessfulWorkflow: 'FIRST_DENTAL_BOOKING',
    milestones: [
      { key: 'CREDENTIALS_REGISTERED', labelEn: 'Dental credentials present', labelAr: 'اعتمادات الأسنان موجودة', source: 'checks.credentials / registration', ruleEn: 'Credentials PASSED or registration present', ruleAr: 'الاعتمادات PASSED أو التسجيل موجود' },
      { key: 'SERVICES_READY', labelEn: 'Dental services ready', labelAr: 'خدمات الأسنان جاهزة', source: 'readiness services/prices or counts.services', ruleEn: 'Services/prices steps done or service count > 0', ruleAr: 'خطوات الخدمات/الأسعار مكتملة أو عدد الخدمات > 0' },
      { key: 'PRODUCT_LIVE', labelEn: 'Dental connection live', labelAr: 'اتصال الأسنان مباشر', source: 'PartnerConnection.status DENTAL', ruleEn: 'Dental connection LIVE', ruleAr: 'اتصال الأسنان LIVE' },
      { key: 'FIRST_DENTAL_BOOKING', labelEn: 'First confirmed dental booking', labelAr: 'أول حجز أسنان مؤكد', source: 'VerticalBooking CONFIRMED product=DENTAL', ruleEn: 'First confirmed dental vertical booking', ruleAr: 'أول حجز أسنان عمودي مؤكد' },
    ],
  },
];

const DEF = new Map(VERTICAL_MILESTONE_DEFINITIONS.map((d) => [d.vertical, d]));

export function verticalMilestoneCatalogue(vertical?: AdoptionVertical | null) {
  if (vertical) {
    const d = DEF.get(vertical);
    return d ? [d] : [];
  }
  return [...VERTICAL_MILESTONE_DEFINITIONS];
}

function ms(
  key: string,
  reached: boolean,
  at: string | null,
  applicable: boolean,
  source: string,
  labelEn: string,
  labelAr: string,
): AdoptionMilestone {
  return { key, reached: applicable && reached, at: applicable && reached ? at : null, applicable, source, labelEn, labelAr };
}

function defLabels(vertical: AdoptionVertical, key: string): { labelEn: string; labelAr: string; source: string } {
  const row = DEF.get(vertical)?.milestones.find((m) => m.key === key);
  return { labelEn: row?.labelEn ?? key, labelAr: row?.labelAr ?? key, source: row?.source ?? 'operational metadata' };
}

/** Vertical-specific activation milestones for one organisation. */
export function verticalMilestonesFor(f: ProductAdoptionFacts): AdoptionMilestone[] {
  const v = f.vertical;
  if (!v) return [];
  const L = (key: string) => defLabels(v, key);
  const isLive = live(f);
  const handshakeOk = f.handshakeStatus === 'PASSED' || f.handshakeStatus === 'WARN';
  const credOk = f.credentialsStatus === 'PASSED' || !!f.registrationId;
  const workforce = (f.readinessCounts.doctors ?? 0) + (f.readinessCounts.nurses ?? 0) + (f.readinessCounts.staff ?? 0);
  const invitesDone = !stepOpen(f.readinessSteps, INVITES).length && (stepDone(f.readinessSteps, INVITES) || workforce > 0);
  const entitlementReady = f.subscriptionReady === true || stepDone(f.readinessSteps, ENTITLEMENT);

  if (v === 'CLINIC') {
    return [
      ms('WORKSPACE_PROVISIONED', f.workspaceProvisioned === true, null, f.applicationStatus != null || f.workspaceProvisioned != null, L('WORKSPACE_PROVISIONED').source, L('WORKSPACE_PROVISIONED').labelEn, L('WORKSPACE_PROVISIONED').labelAr),
      ms('SUBSCRIPTION_READY', entitlementReady, null, f.applicationStatus != null || f.readinessSteps.some((s) => ENTITLEMENT.includes(s.key)), L('SUBSCRIPTION_READY').source, L('SUBSCRIPTION_READY').labelEn, L('SUBSCRIPTION_READY').labelAr),
      ms('PRODUCT_LIVE', isLive, isLive ? f.liveAt : null, true, L('PRODUCT_LIVE').source, L('PRODUCT_LIVE').labelEn, L('PRODUCT_LIVE').labelAr),
      ms('CATALOGUE_READY', stepDone(f.readinessSteps, CATALOGUE) || f.listingHasFees, null, isLive || f.readinessSteps.length > 0, L('CATALOGUE_READY').source, L('CATALOGUE_READY').labelEn, L('CATALOGUE_READY').labelAr),
      ms('AVAILABILITY_READY', stepDone(f.readinessSteps, AVAILABILITY) || f.listingHasNextSlot, null, isLive || f.readinessSteps.length > 0, L('AVAILABILITY_READY').source, L('AVAILABILITY_READY').labelEn, L('AVAILABILITY_READY').labelAr),
      ms('WORKFORCE_ACTIVE', workforce > 0 || invitesDone, null, true, L('WORKFORCE_ACTIVE').source, L('WORKFORCE_ACTIVE').labelEn, L('WORKFORCE_ACTIVE').labelAr),
      ms(
        'FIRST_STANDALONE_CLINIC_WORKFLOW',
        !!f.firstStandaloneWorkflowAt,
        f.firstStandaloneWorkflowAt,
        true,
        L('FIRST_STANDALONE_CLINIC_WORKFLOW').source,
        L('FIRST_STANDALONE_CLINIC_WORKFLOW').labelEn,
        L('FIRST_STANDALONE_CLINIC_WORKFLOW').labelAr,
      ),
      // FINAL-020: marketplace booking is optional connected-channel evidence — not required for activation.
      ms(
        'FIRST_MARKETPLACE_BOOKING',
        !!f.firstMarketplaceBookingAt,
        f.firstMarketplaceBookingAt,
        !!f.firstMarketplaceBookingAt || f.marketplaceBookingsInWindow > 0,
        L('FIRST_MARKETPLACE_BOOKING').source,
        L('FIRST_MARKETPLACE_BOOKING').labelEn,
        L('FIRST_MARKETPLACE_BOOKING').labelAr,
      ),
    ];
  }
  if (v === 'NURSE') {
    return [
      ms('WORKSPACE_PROVISIONED', f.workspaceProvisioned === true, null, f.applicationStatus != null || f.workspaceProvisioned != null, L('WORKSPACE_PROVISIONED').source, L('WORKSPACE_PROVISIONED').labelEn, L('WORKSPACE_PROVISIONED').labelAr),
      ms('PRODUCT_LIVE', isLive, isLive ? f.liveAt : null, true, L('PRODUCT_LIVE').source, L('PRODUCT_LIVE').labelEn, L('PRODUCT_LIVE').labelAr),
      ms('SERVICES_PRICED', stepDone(f.readinessSteps, ['nurse_services', 'nurse_prices', 'services', 'prices']), null, isLive || f.readinessSteps.length > 0, L('SERVICES_PRICED').source, L('SERVICES_PRICED').labelEn, L('SERVICES_PRICED').labelAr),
      ms('AVAILABILITY_READY', stepDone(f.readinessSteps, AVAILABILITY), null, isLive || f.readinessSteps.length > 0, L('AVAILABILITY_READY').source, L('AVAILABILITY_READY').labelEn, L('AVAILABILITY_READY').labelAr),
      ms('WORKFORCE_ACTIVE', workforce > 0 || invitesDone, null, true, L('WORKFORCE_ACTIVE').source, L('WORKFORCE_ACTIVE').labelEn, L('WORKFORCE_ACTIVE').labelAr),
      ms('FIRST_HOME_VISIT_BOOKING', !!f.firstVerticalBookingAt, f.firstVerticalBookingAt, isLive || !!f.firstVerticalBookingAt, L('FIRST_HOME_VISIT_BOOKING').source, L('FIRST_HOME_VISIT_BOOKING').labelEn, L('FIRST_HOME_VISIT_BOOKING').labelAr),
    ];
  }
  if (v === 'PHARMACY') {
    const goLive = isLive && handshakeOk;
    return [
      ms('CREDENTIALS_REGISTERED', credOk, null, true, L('CREDENTIALS_REGISTERED').source, L('CREDENTIALS_REGISTERED').labelEn, L('CREDENTIALS_REGISTERED').labelAr),
      ms('HANDSHAKE_PASSED', handshakeOk, null, true, L('HANDSHAKE_PASSED').source, L('HANDSHAKE_PASSED').labelEn, L('HANDSHAKE_PASSED').labelAr),
      ms('CATALOGUE_SYNCED', stepDone(f.readinessSteps, CATALOGUE) || (f.readinessCounts.catalogueItems ?? 0) > 0, null, true, L('CATALOGUE_SYNCED').source, L('CATALOGUE_SYNCED').labelEn, L('CATALOGUE_SYNCED').labelAr),
      ms('PRODUCT_LIVE', isLive, isLive ? f.liveAt : null, true, L('PRODUCT_LIVE').source, L('PRODUCT_LIVE').labelEn, L('PRODUCT_LIVE').labelAr),
      ms('INTEGRATION_GO_LIVE', goLive, goLive ? f.liveAt : null, true, L('INTEGRATION_GO_LIVE').source, L('INTEGRATION_GO_LIVE').labelEn, L('INTEGRATION_GO_LIVE').labelAr),
      ms('INTEGRATION_UTILIZED', f.integrationEventsInWindow > 0 || !!f.firstIntegrationEventAt, f.firstIntegrationEventAt, goLive || f.integrationEventsInWindow > 0, L('INTEGRATION_UTILIZED').source, L('INTEGRATION_UTILIZED').labelEn, L('INTEGRATION_UTILIZED').labelAr),
    ];
  }
  if (v === 'LAB') {
    const goLive = isLive && handshakeOk;
    return [
      ms('CREDENTIALS_REGISTERED', credOk, null, true, L('CREDENTIALS_REGISTERED').source, L('CREDENTIALS_REGISTERED').labelEn, L('CREDENTIALS_REGISTERED').labelAr),
      ms('HANDSHAKE_PASSED', handshakeOk, null, true, L('HANDSHAKE_PASSED').source, L('HANDSHAKE_PASSED').labelEn, L('HANDSHAKE_PASSED').labelAr),
      ms('TEST_MENU_READY', stepDone(f.readinessSteps, ['tests', 'catalogue', 'prices']) || (f.readinessCounts.tests ?? 0) > 0, null, true, L('TEST_MENU_READY').source, L('TEST_MENU_READY').labelEn, L('TEST_MENU_READY').labelAr),
      ms('PRODUCT_LIVE', isLive, isLive ? f.liveAt : null, true, L('PRODUCT_LIVE').source, L('PRODUCT_LIVE').labelEn, L('PRODUCT_LIVE').labelAr),
      ms('INTEGRATION_GO_LIVE', goLive, goLive ? f.liveAt : null, true, L('INTEGRATION_GO_LIVE').source, L('INTEGRATION_GO_LIVE').labelEn, L('INTEGRATION_GO_LIVE').labelAr),
      ms('INTEGRATION_UTILIZED', f.integrationEventsInWindow > 0 || !!f.firstIntegrationEventAt, f.firstIntegrationEventAt, goLive || f.integrationEventsInWindow > 0, L('INTEGRATION_UTILIZED').source, L('INTEGRATION_UTILIZED').labelEn, L('INTEGRATION_UTILIZED').labelAr),
    ];
  }
  if (v === 'RADIOLOGY') {
    return [
      ms('CREDENTIALS_REGISTERED', credOk, null, true, L('CREDENTIALS_REGISTERED').source, L('CREDENTIALS_REGISTERED').labelEn, L('CREDENTIALS_REGISTERED').labelAr),
      ms('HANDSHAKE_PASSED', handshakeOk, null, true, L('HANDSHAKE_PASSED').source, L('HANDSHAKE_PASSED').labelEn, L('HANDSHAKE_PASSED').labelAr),
      ms('FACILITIES_READY', (f.readinessCounts.facilities ?? 0) + (f.readinessCounts.branches ?? 0) > 0, null, true, L('FACILITIES_READY').source, L('FACILITIES_READY').labelEn, L('FACILITIES_READY').labelAr),
      ms('PRODUCT_LIVE', isLive, isLive ? f.liveAt : null, true, L('PRODUCT_LIVE').source, L('PRODUCT_LIVE').labelEn, L('PRODUCT_LIVE').labelAr),
      ms('FIRST_IMAGING_BOOKING', !!f.firstVerticalBookingAt, f.firstVerticalBookingAt, isLive || !!f.firstVerticalBookingAt, L('FIRST_IMAGING_BOOKING').source, L('FIRST_IMAGING_BOOKING').labelEn, L('FIRST_IMAGING_BOOKING').labelAr),
    ];
  }
  // DENTAL
  return [
    ms('CREDENTIALS_REGISTERED', credOk, null, true, L('CREDENTIALS_REGISTERED').source, L('CREDENTIALS_REGISTERED').labelEn, L('CREDENTIALS_REGISTERED').labelAr),
    ms('SERVICES_READY', stepDone(f.readinessSteps, ['services', 'prices', 'fees']) || (f.readinessCounts.services ?? 0) > 0, null, true, L('SERVICES_READY').source, L('SERVICES_READY').labelEn, L('SERVICES_READY').labelAr),
    ms('PRODUCT_LIVE', isLive, isLive ? f.liveAt : null, true, L('PRODUCT_LIVE').source, L('PRODUCT_LIVE').labelEn, L('PRODUCT_LIVE').labelAr),
    ms('FIRST_DENTAL_BOOKING', !!f.firstVerticalBookingAt, f.firstVerticalBookingAt, isLive || !!f.firstVerticalBookingAt, L('FIRST_DENTAL_BOOKING').source, L('FIRST_DENTAL_BOOKING').labelEn, L('FIRST_DENTAL_BOOKING').labelAr),
  ];
}

export interface ProductAdoptionProjection {
  enabled: true;
  orgRef: string;
  vertical: AdoptionVertical | null;
  market: string;
  name: string | null;
  nameAr: string | null;
  /** Active organisation = LIVE connection/listing or ACTIVATED application. */
  activeOrg: boolean;
  /** Workforce headcount from readiness counts only (no people identifiers). */
  activeWorkforce: number;
  branchUtilization: { branches: number; facilities: number };
  seatUtilization: { used: number | null; limit: number | null; invitesPending: number };
  entitlementUtilization: { ready: boolean | null; openSteps: string[] };
  onboardingCompletion: { pct: number | null; applicationStatus: string | null };
  integrationAdoption: {
    registered: boolean;
    handshakeStatus: string | null;
    partnerRegistrationActive: boolean | null;
    eventsInWindow: number;
  };
  firstSuccessfulWorkflow: { key: string | null; reached: boolean; at: string | null };
  featureActivation: { done: string[]; open: string[]; pct: number | null };
  featureUtilization: {
    kind: 'STANDALONE_WORKFLOWS' | 'MARKETPLACE_BOOKINGS' | 'VERTICAL_BOOKINGS' | 'INTEGRATION_EVENTS' | 'NONE';
    inWindow: number;
    windowDays: number;
    /**
     * D-65: set only when the figure is canonical active usage (completed transactions). `null` marks a
     * legacy operational proxy (bookings, confirmed vertical bookings, processed inbound events) that is
     * NOT active usage under D-65 and must not be reported as such.
     */
    definitionVersion: typeof ACTIVE_USAGE_DEFINITION_VERSION | null;
    basis: 'COMPLETION' | 'LEGACY_OPERATIONAL_PROXY';
  };
  /**
   * D-65 canonical, versioned active usage for the requested window. Only a completed transaction of
   * the vertical counts; mere bookings, holds, paid-only orders, processed messages, logins,
   * synthetic data, cancellations and automated events never do.
   */
  activeUsage: ActiveUsageAggregateEvaluation;
  /** FINAL-020 honesty: activation must not require marketplace bookings alone. */
  standaloneAdoption: {
    reached: boolean;
    at: string | null;
    kind: ProductAdoptionFacts['standaloneWorkflowKind'];
    inWindow: number;
  };
  milestones: AdoptionMilestone[];
  milestonesReached: number;
  milestonesTotal: number;
  activationComplete: boolean;
  privacy: 'OPERATIONAL_METADATA_ONLY';
}

export function projectProductAdoption(f: ProductAdoptionFacts, windowDays: number): ProductAdoptionProjection {
  const milestones = verticalMilestonesFor(f);
  const applicable = milestones.filter((m) => m.applicable);
  const reached = applicable.filter((m) => m.reached);
  const def = f.vertical ? DEF.get(f.vertical) : undefined;
  const firstKey = def?.firstSuccessfulWorkflow ?? null;
  const first = firstKey ? milestones.find((m) => m.key === firstKey) : undefined;
  const doneSteps = f.readinessSteps.filter((s) => ['done', 'DONE', 'skipped'].includes(s.status)).map((s) => s.key);
  const openSteps = f.readinessSteps.filter((s) => !['done', 'DONE', 'skipped'].includes(s.status)).map((s) => s.key);
  const workforce = (f.readinessCounts.doctors ?? 0) + (f.readinessCounts.nurses ?? 0) + (f.readinessCounts.staff ?? 0);

  // D-65: the only existing completion-kind evidence is the signed partner adoption aggregate
  // (CLINIC_COMPLETED_VISIT, PHARMACY_DISPENSE_OR_SALE, …). It is admissible only for its own
  // vertical, the requested window, and a non-synthetic organisation. Everything else here
  // (bookings, confirmed vertical bookings, processed inbound events) is a legacy proxy.
  const activeUsage = evaluateCompletionAggregate({
    vertical: f.vertical,
    completionKind: f.standaloneWorkflowKind,
    countInWindow: f.standaloneWorkflowsInWindow,
    reportedWindowDays: f.standaloneWindowDays ?? null,
    windowDays,
    syntheticOrg: f.syntheticOrg === true,
  });

  let utilKind: ProductAdoptionProjection['featureUtilization']['kind'] = 'NONE';
  let inWindow = 0;
  let utilDefinitionVersion: typeof ACTIVE_USAGE_DEFINITION_VERSION | null = null;
  let utilBasis: ProductAdoptionProjection['featureUtilization']['basis'] = 'LEGACY_OPERATIONAL_PROXY';
  // FINAL-020: prefer standalone product utilization when the partner reported it.
  if (f.standaloneWorkflowsInWindow > 0 || f.firstStandaloneWorkflowAt) {
    utilKind = 'STANDALONE_WORKFLOWS';
    // D-65: canonical completion count only (0 when the kind/window is inadmissible or synthetic).
    inWindow = activeUsage.count;
    utilDefinitionVersion = ACTIVE_USAGE_DEFINITION_VERSION;
    utilBasis = 'COMPLETION';
  } else if (f.vertical === 'CLINIC') {
    utilKind = 'MARKETPLACE_BOOKINGS';
    inWindow = f.marketplaceBookingsInWindow;
  } else if (f.vertical === 'NURSE' || f.vertical === 'DENTAL' || f.vertical === 'RADIOLOGY') {
    utilKind = 'VERTICAL_BOOKINGS';
    inWindow = f.verticalBookingsInWindow;
  } else if (f.vertical === 'PHARMACY' || f.vertical === 'LAB') {
    utilKind = 'INTEGRATION_EVENTS';
    inWindow = f.integrationEventsInWindow;
  }

  const standaloneReached = !!f.firstStandaloneWorkflowAt;
  const firstReached = !!first?.reached || (firstKey === 'FIRST_STANDALONE_CLINIC_WORKFLOW' && standaloneReached);
  const firstAt =
    firstKey === 'FIRST_STANDALONE_CLINIC_WORKFLOW'
      ? f.firstStandaloneWorkflowAt
      : first?.at ?? null;

  return {
    enabled: true,
    orgRef: f.orgRef,
    vertical: f.vertical,
    market: f.market,
    name: f.name,
    nameAr: f.nameAr,
    activeOrg: live(f) || activated(f),
    activeWorkforce: workforce,
    branchUtilization: { branches: f.readinessCounts.branches ?? 0, facilities: f.readinessCounts.facilities ?? 0 },
    seatUtilization: {
      used: f.readinessCounts.seatsUsed ?? null,
      limit: f.readinessCounts.seatsLimit ?? null,
      invitesPending: f.readinessCounts.invitesPending ?? 0,
    },
    entitlementUtilization: {
      ready: f.subscriptionReady === true || stepDone(f.readinessSteps, ENTITLEMENT) ? true : f.subscriptionReady === false ? false : f.readinessSteps.some((s) => ENTITLEMENT.includes(s.key)) ? false : null,
      openSteps: stepOpen(f.readinessSteps, ENTITLEMENT),
    },
    onboardingCompletion: { pct: f.onboardingPct, applicationStatus: f.applicationStatus },
    integrationAdoption: {
      registered: !!f.registrationId || f.credentialsStatus === 'PASSED',
      handshakeStatus: f.handshakeStatus,
      partnerRegistrationActive: f.partnerRegistrationActive,
      eventsInWindow: f.integrationEventsInWindow,
    },
    firstSuccessfulWorkflow: { key: firstKey, reached: firstReached, at: firstAt },
    featureActivation: {
      done: doneSteps,
      open: openSteps,
      pct: f.readinessSteps.length ? Math.floor((doneSteps.length * 100) / f.readinessSteps.length) : null,
    },
    featureUtilization: { kind: utilKind, inWindow, windowDays, definitionVersion: utilDefinitionVersion, basis: utilBasis },
    activeUsage,
    standaloneAdoption: {
      reached: standaloneReached,
      at: f.firstStandaloneWorkflowAt,
      kind: f.standaloneWorkflowKind,
      inWindow: activeUsage.count,
    },
    milestones,
    milestonesReached: reached.length,
    milestonesTotal: applicable.length,
    activationComplete: applicable.length > 0 && reached.length === applicable.length,
    privacy: 'OPERATIONAL_METADATA_ONLY',
  };
}

/** Portfolio aggregate for the adoption report (org references only). */
export function buildAdoptionReport(rows: readonly ProductAdoptionProjection[]) {
  const byVertical: Record<string, { orgs: number; activeOrgs: number; activeUsageOrgs: number; activationComplete: number; firstWorkflowReached: number; utilized: number }> = {};
  for (const v of ADOPTION_VERTICALS) byVertical[v] = { orgs: 0, activeOrgs: 0, activeUsageOrgs: 0, activationComplete: 0, firstWorkflowReached: 0, utilized: 0 };
  for (const r of rows) {
    const v = r.vertical ?? 'UNKNOWN';
    if (!byVertical[v]) byVertical[v] = { orgs: 0, activeOrgs: 0, activeUsageOrgs: 0, activationComplete: 0, firstWorkflowReached: 0, utilized: 0 };
    byVertical[v].orgs++;
    if (r.activeOrg) byVertical[v].activeOrgs++;
    if (r.activeUsage.active) byVertical[v].activeUsageOrgs++;
    if (r.activationComplete) byVertical[v].activationComplete++;
    if (r.firstSuccessfulWorkflow.reached) byVertical[v].firstWorkflowReached++;
    if (r.featureUtilization.inWindow > 0) byVertical[v].utilized++;
  }
  return {
    kind: 'adoption' as const,
    catalogue: VERTICAL_MILESTONE_DEFINITIONS,
    summary: {
      organisations: rows.length,
      activeOrgs: rows.filter((r) => r.activeOrg).length,
      /** D-65: organisations with at least one countable completed transaction in the window (versioned below). */
      activeUsageOrgs: rows.filter((r) => r.activeUsage.active).length,
      activeUsageDefinitionVersion: ACTIVE_USAGE_DEFINITION_VERSION,
      activationComplete: rows.filter((r) => r.activationComplete).length,
      firstWorkflowReached: rows.filter((r) => r.firstSuccessfulWorkflow.reached).length,
      byVertical,
    },
    columns: ['orgRef', 'name', 'vertical', 'market', 'activeOrg', 'activeWorkforce', 'milestones', 'firstWorkflow', 'utilizedInWindow', 'activationComplete'] as const,
    rows: rows.map((r) => ({
      orgRef: r.orgRef,
      name: r.name,
      vertical: r.vertical,
      market: r.market,
      activeOrg: r.activeOrg,
      activeWorkforce: r.activeWorkforce,
      milestones: `${r.milestonesReached}/${r.milestonesTotal}`,
      firstWorkflow: r.firstSuccessfulWorkflow.reached ? r.firstSuccessfulWorkflow.key : null,
      utilizedInWindow: r.featureUtilization.inWindow,
      activationComplete: r.activationComplete,
    })),
  };
}

/** Parse readiness.counts into numeric operational counts only. */
export function readinessCountsOf(readiness: unknown): AdoptionCounts {
  const c = (readiness as { counts?: Record<string, unknown> } | null)?.counts ?? {};
  const n = (k: string) => {
    const v = c[k];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
  };
  return {
    doctors: n('doctors'), nurses: n('nurses'), staff: n('staff'),
    branches: n('branches'), facilities: n('facilities'), invitesPending: n('invitesPending'),
    seatsUsed: n('seatsUsed') ?? n('seats'), seatsLimit: n('seatsLimit') ?? n('maxSeats'),
    catalogueItems: n('catalogueItems') ?? n('items'), tests: n('tests'), services: n('services'),
  };
}

export function checkStatusOf(checks: unknown, key: string): string | null {
  const row = (checks as Record<string, { status?: unknown } | null> | null)?.[key];
  return row && typeof row.status === 'string' ? row.status : null;
}
