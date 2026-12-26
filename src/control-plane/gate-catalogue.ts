/**
 * Launch-gate registry (founder rule 18 Dec 2026, platform-wide). Every launch-locked flag lists at least one gate id, and every gate id is defined HERE as a
 * first-class record: id, human name and description (English and Arabic), who must approve it, and (derived, never typed) the flags it unlocks.
 *
 * Labels only: nothing in this file records gate evidence. Evidence is recorded by a human super admin through the Control Center (MFA step-up, ADR-024).
 * The `launch_gate` table is seeded from this registry by an additive migration; `gate-catalogue.unit.spec.ts` fails when the two drift or when a launch-locked
 * flag has no defined gate, so the rule holds for every future flag.
 */

export type GateApprover =
  /** Founder super-admin with MFA step-up (the only role the gate route accepts; every gate needs this). */
  | 'FOUNDER_SUPER_ADMIN'
  /** Founder super-admin records it, after a named external or professional review (counsel, CMO, credentialed clinician ...). */
  | 'FOUNDER_AFTER_COUNSEL'
  | 'FOUNDER_AFTER_CLINICAL_REVIEW'
  | 'FOUNDER_AFTER_TECHNICAL_REVIEW';

export interface GateDef {
  id: string;
  nameEn: string;
  nameAr: string;
  descriptionEn: string;
  descriptionAr: string;
  approver: GateApprover;
  /** Who or what must have reviewed before the founder records it (shown to the operator; a policy statement, not enforced by code). */
  requirementEn: string;
  requirementAr: string;
  /** Why the gate exists: the risk or rule it protects (shown in the info popup). Defaults by approver kind unless the gate states its own. */
  whyEn: string;
  whyAr: string;
}

const FSA = 'Founder super-admin with MFA step-up records the evidence.';
const FSA_AR = 'يسجّل المؤسس (سوبر أدمن) الدليل بعد التحقق بخطوة MFA.';
const WHY: Record<GateApprover, [string, string]> = {
  FOUNDER_SUPER_ADMIN: ['A launch-locked flag is OFF by default (ADR-024): this gate makes sure a person with authority decides, on the record, before the capability reaches real users.', 'أي flag مقفول للإطلاق يكون مغلقاً افتراضياً (ADR-024): هذه البوابة تضمن أن صاحب صلاحية يقرر ويسجّل قراره قبل وصول الميزة للمستخدمين الحقيقيين.'],
  FOUNDER_AFTER_COUNSEL: ['Protects against legal and regulatory risk (Egypt PDPL, advertising, payments and licensing rules): the feature must not go live before counsel has cleared it.', 'تحمي من المخاطر القانونية والتنظيمية (PDPL المصري والإعلانات والمدفوعات والتراخيص): لا تعمل الميزة قبل موافقة المستشار القانوني.'],
  FOUNDER_AFTER_CLINICAL_REVIEW: ['Protects patient safety: clinical features must not go live before a qualified clinical reviewer has signed them off.', 'تحمي سلامة المريض: لا تعمل الميزات السريرية قبل اعتماد مراجع سريري مؤهل.'],
  FOUNDER_AFTER_TECHNICAL_REVIEW: ['Protects production stability, security and data handling: the capability must not go live before the technical or governance evidence exists.', 'تحمي استقرار الإنتاج والأمن والتعامل مع البيانات: لا تعمل القدرة قبل وجود الدليل التقني أو الحوكمي.'],
};
const T = (id: string, approver: GateApprover, nameEn: string, nameAr: string, descriptionEn: string, descriptionAr: string, requirementEn = FSA, requirementAr = FSA_AR): GateDef => ({ id, approver, nameEn, nameAr, descriptionEn, descriptionAr, requirementEn, requirementAr, whyEn: WHY[approver][0], whyAr: WHY[approver][1] });
const AFTER = (en: string, ar: string): [string, string] => [`${en}, then founder super-admin with MFA step-up.`, `${ar}، ثم المؤسس بخطوة MFA.`];

export const GATE_CATALOGUE: readonly GateDef[] = Object.freeze([
  // ── existing gate ids (kept, now with names and descriptions) ──
  T('GDN1', 'FOUNDER_AFTER_CLINICAL_REVIEW', 'Dental clinical safety review', 'مراجعة السلامة السريرية للأسنان', 'Clinical safety review of Kiorly Dental by a credentialed dentist before dental features are activated for a practice.', 'مراجعة السلامة السريرية لـ Kiorly Dental بواسطة طبيب أسنان معتمد قبل تفعيل ميزات الأسنان لأي عيادة.', ...AFTER('Credentialed dentist review', 'مراجعة طبيب أسنان معتمد')),
  T('GHV1', 'FOUNDER_AFTER_COUNSEL', 'Home visits: counsel memo', 'الزيارات المنزلية: مذكرة المستشار القانوني', 'Counsel memo on home visits (liability, consent, data handling). Together with GHV2 it unlocks home-visit booking.', 'مذكرة المستشار القانوني عن الزيارات المنزلية (المسؤولية والموافقة والبيانات). مع GHV2 تفتح حجز الزيارات المنزلية.', ...AFTER('Written counsel memo', 'مذكرة مكتوبة من المستشار القانوني')),
  T('GHV2', 'FOUNDER_AFTER_CLINICAL_REVIEW', 'Home visits: CMO safety protocol', 'الزيارات المنزلية: بروتوكول السلامة لدى الـ CMO', 'Chief Medical Officer home-visit safety protocol and a live safety console. Together with GHV1 it unlocks home-visit booking.', 'بروتوكول سلامة الزيارات المنزلية المعتمد من الـ CMO مع لوحة السلامة. مع GHV1 تفتح حجز الزيارات المنزلية.', ...AFTER('CMO sign-off', 'اعتماد الـ CMO')),
  T('GPR1', 'FOUNDER_SUPER_ADMIN', 'Physiotherapy category', 'فئة العلاج الطبيعي', 'Approval to show the physiotherapy category in the patient marketplace.', 'الموافقة على إظهار فئة العلاج الطبيعي في سوق المرضى.'),
  T('GPR2', 'FOUNDER_AFTER_CLINICAL_REVIEW', 'Physiotherapy template board review', 'مراجعة لجنة قالب العلاج الطبيعي', 'Specialty board review of the physiotherapy encounter template, including a physiotherapist reviewer.', 'مراجعة اللجنة التخصصية لقالب الكشف الخاص بالعلاج الطبيعي بما فيها مراجع أخصائي علاج طبيعي.', ...AFTER('Board review including a physiotherapist', 'مراجعة اللجنة بما فيها أخصائي علاج طبيعي')),
  T('GKN1', 'FOUNDER_AFTER_CLINICAL_REVIEW', 'Nurse care: CMO and nursing advisor sign-off', 'التمريض: اعتماد الـ CMO ومستشار التمريض', 'CMO and nursing advisor sign-off for nurse care plans, medication administration records and session plans.', 'اعتماد الـ CMO ومستشار التمريض لخطط الرعاية وسجلات إعطاء الدواء وخطط الجلسات.', ...AFTER('CMO and nursing advisor sign-off', 'اعتماد الـ CMO ومستشار التمريض')),
  T('GKN2', 'FOUNDER_AFTER_COUNSEL', 'Independent home nursing: counsel memo', 'التمريض المنزلي المستقل: مذكرة المستشار القانوني', 'Counsel memo on listing independent home nurses (Q7).', 'مذكرة المستشار القانوني عن إدراج الممرضين المنزليين المستقلين (Q7).', ...AFTER('Written counsel memo', 'مذكرة مكتوبة من المستشار القانوني')),
  T('GPS1', 'FOUNDER_SUPER_ADMIN', 'Provider success nudges wording', 'صياغة تنبيهات نجاح مقدمي الخدمة', 'Founder approves the reminder wording (Arabic and English), the consent wording and the frequency caps; the messaging hub must be live.', 'يعتمد المؤسس صياغة التذكيرات (عربي وإنجليزي) وصياغة الموافقة وحدود التكرار؛ ويجب أن يكون مركز الرسائل شغالاً.'),
  T('GREL1', 'FOUNDER_AFTER_COUNSEL', 'Patient reliability: counsel review', 'موثوقية المريض: مراجعة المستشار القانوني', 'Counsel review (Egypt data protection law 151/2020, medical ethics) of legal basis, purpose, retention and wording for patient reliability signals.', 'مراجعة المستشار القانوني (قانون حماية البيانات 151 لسنة 2020 وأخلاقيات المهنة) للأساس القانوني والغرض والاحتفاظ والصياغة.', ...AFTER('Counsel review', 'مراجعة المستشار القانوني')),
  T('GREL2', 'FOUNDER_SUPER_ADMIN', 'Reliability deposit rule: founder sign-off', 'قاعدة عربون الموثوقية: اعتماد المؤسس', 'Founder sign-off of the no-show threshold and the deposit amount; live payments stay off.', 'اعتماد المؤسس لحد التغيب ومبلغ العربون؛ والمدفوعات الحية تظل مغلقة.'),
  T('AI-CLINICAL', 'FOUNDER_AFTER_CLINICAL_REVIEW', 'Clinical AI use decision', 'قرار استخدام الذكاء الاصطناعي السريري', 'Clinical-use and provider decision for AI dictation. Clinical AI stays off until a human approves each use.', 'قرار الاستخدام السريري والمزود للإملاء بالذكاء الاصطناعي. يظل الذكاء الاصطناعي السريري مغلقاً حتى يوافق إنسان على كل استخدام.', ...AFTER('Clinical safety review', 'مراجعة سلامة سريرية')),
  T('E-3', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Imaging modality validation', 'التحقق من أجهزة التصوير', 'Modality validation record E-3 for the radiology edge gateway.', 'سجل التحقق E-3 لأجهزة التصوير الخاص ببوابة الأشعة الطرفية.', ...AFTER('Modality validation evidence', 'دليل التحقق من الجهاز')),
  T('FD-R07', 'FOUNDER_AFTER_COUNSEL', 'Teleradiology policy', 'سياسة الأشعة عن بُعد', 'Human gate FD-R07 for teleradiology reads.', 'البوابة البشرية FD-R07 لقراءات الأشعة عن بُعد.', ...AFTER('Policy decision', 'قرار السياسة')),
  T('NH-PH-004', 'FOUNDER_AFTER_COUNSEL', 'Pharmacy online ordering rules', 'قواعد الطلب الإلكتروني للصيدلية', 'Human gate NH-PH-004: rules for online ordering from a pharmacy storefront.', 'البوابة البشرية NH-PH-004: قواعد الطلب الإلكتروني من واجهة الصيدلية.', ...AFTER('Counsel confirmation', 'تأكيد المستشار القانوني')),
  T('VE-WC', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Vertical events end-to-end proof', 'إثبات الأحداث العمودية من البداية للنهاية', 'wc-e2e proves the Kiorly consumers of vertical events; founder approval follows.', 'اختبار wc-e2e يثبت المستهلكين لأحداث القطاعات؛ ثم موافقة المؤسس.', ...AFTER('Green wc-e2e evidence', 'نتيجة wc-e2e ناجحة')),
  // ── gates defined by the launch-gate rule (flags that had none) ──
  T('PASSPORT_SCALE_01', 'FOUNDER_SUPER_ADMIN', 'Passport front door launch', 'إطلاق واجهة الجواز (Passport)', 'PASSPORT_SCALE_01: the branded Passport public page, check-in codes, patient inbox and identity claim for Clinic, Pharmacy, Lab and Radiology. Recorded per organisation.', 'PASSPORT_SCALE_01: صفحة Passport العامة وأكواد الحضور وصندوق المريض وطلبات الهوية للعيادة والصيدلية والمعمل والأشعة. تُسجَّل لكل منشأة.'),
  T('NURSING-PASSPORT', 'FOUNDER_AFTER_CLINICAL_REVIEW', 'Nursing home-care page launch', 'إطلاق صفحة التمريض المنزلي', 'NURSING-PASSPORT: the branded Nursing home-care public page and the operational visit request (no clinical data on the public page). Recorded per organisation.', 'NURSING-PASSPORT: صفحة التمريض المنزلي العامة وطلب الزيارة التشغيلي (بدون بيانات سريرية على الصفحة العامة). تُسجَّل لكل منشأة.', ...AFTER('Nursing advisor review of the public home-care page wording and the visit-request intake', 'مراجعة مستشار التمريض لصياغة الصفحة العامة ونموذج طلب الزيارة')),
  T('AI-FOUNDER', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'AI feature founder approval', 'موافقة المؤسس على ميزة ذكاء اصطناعي', 'Founder rule (contracts 1.70.1): every AI feature stays off until the founder approves it, with the model, prompts and data sent reviewed.', 'قاعدة المؤسس (contracts 1.70.1): كل ميزة ذكاء اصطناعي تظل مغلقة حتى يوافق عليها المؤسس بعد مراجعة النموذج والتعليمات والبيانات المرسلة.', ...AFTER('AI governance review (KX-11)', 'مراجعة حوكمة الذكاء الاصطناعي (KX-11)')),
  T('COMMS-HUB-CUTOVER', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Messaging hub cut-over (ADR-101)', 'التحول إلى مركز الرسائل (ADR-101)', 'Shadow-mode parity report for the product, provider go-live of the routed channels in the hub and approved templates before a product sends through the hub.', 'تقرير تطابق الوضع الظلي للمنتج وتشغيل قنوات المزود في المركز وقوالب معتمدة قبل أن يرسل المنتج عبر المركز.', ...AFTER('Parity report and provider go-live', 'تقرير التطابق وتشغيل المزود')),
  T('PAY-ORCHESTRATION-GOLIVE', 'FOUNDER_AFTER_COUNSEL', 'Kiorly Pay go-live per organisation', 'تشغيل Kiorly Pay لكل منشأة', 'Kiorly Pay product API is served, the contract is signed and finance and counsel have reviewed the screens (funds-flow sign-off LG-COM-18); mock providers only until then.', 'واجهة Kiorly Pay متاحة والعقد موقّع والمالية والمستشار راجعا الشاشات (اعتماد تدفق الأموال LG-COM-18)؛ مزودو الاختبار فقط حتى ذلك الحين.', ...AFTER('Finance and counsel review', 'مراجعة المالية والمستشار القانوني')),
  T('COUNSEL-GROWTH', 'FOUNDER_AFTER_COUNSEL', 'Growth programmes: counsel clearance', 'برامج النمو: موافقة المستشار القانوني', 'Counsel opinion on consent, marketing, referral rewards, closed-loop credit, loyalty, corporate and sponsored programmes (Egypt PDPL, advertising, stored-value rules), with approved wording.', 'رأي المستشار القانوني في الموافقة والتسويق ومكافآت الإحالة والرصيد المغلق والولاء والشركات والعروض الممولة (PDPL المصري والإعلانات والقيمة المخزنة) مع صياغة معتمدة.', ...AFTER('Written counsel opinion', 'رأي مكتوب من المستشار القانوني')),
  T('COUNSEL-DIAGNOSTICS', 'FOUNDER_AFTER_COUNSEL', 'Diagnostics marketplace: counsel memo', 'سوق التشخيص: مذكرة المستشار القانوني', 'Counsel memos and policy decisions for lab and imaging bookings, lab orders, results wallet, pharmacy orders and partner ordering (merchant-of-record, pricing display, commission).', 'مذكرات المستشار وقرارات السياسة لحجوزات المعمل والأشعة وطلبات التحاليل ومحفظة النتائج وطلبات الصيدلية والطلب من الشركاء (التاجر المسجل والتسعير والعمولة).', ...AFTER('Written counsel memo', 'مذكرة مكتوبة من المستشار القانوني')),
  T('CLINICAL-GOVERNANCE', 'FOUNDER_AFTER_CLINICAL_REVIEW', 'Clinical governance sign-off', 'اعتماد الحوكمة السريرية', 'Clinical governance and CMO sign-off of care pathways, telemedicine, continuity, prescription clarification and nursing workforce rules.', 'اعتماد الحوكمة السريرية والـ CMO لمسارات الرعاية والطب عن بُعد والاستمرارية وتوضيح الوصفات وقواعد قوى التمريض.', ...AFTER('CMO and clinical governance sign-off', 'اعتماد الـ CMO والحوكمة السريرية')),
  T('GSPEC1', 'FOUNDER_AFTER_CLINICAL_REVIEW', 'Specialty template board sign-off', 'اعتماد لجنة قوالب التخصصات', 'Specialty board sign-off (NH010) of a specialty encounter template before it is offered for new encounters.', 'اعتماد لجنة التخصص (NH010) لقالب الكشف قبل إتاحته للكشوف الجديدة.', ...AFTER('Specialty board sign-off', 'اعتماد لجنة التخصص')),
  T('FOUNDER-CLINIC-MOD', 'FOUNDER_SUPER_ADMIN', 'Founder-approved Clinic modification', 'تعديل العيادة المعتمد من المؤسس', 'Founder approves a modification of an existing Clinic capability (billing, insurance, retention, credentials, onboarding engine); recorded per organisation.', 'يعتمد المؤسس تعديلاً على قدرة قائمة في العيادة (الفوترة والتأمين والاحتفاظ والاعتمادات ومحرك الإلحاق)؛ يُسجَّل لكل منشأة.'),
  T('PROVIDER-ONBOARDING', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Provider onboarding readiness', 'جاهزية إلحاق مقدمي الخدمة', 'Founder readiness gate for provider onboarding: applicant portal review, document intelligence, ops centre training, provisioning endpoints and evidence-reuse policy.', 'بوابة جاهزية المؤسس لإلحاق مقدمي الخدمة: بوابة المتقدمين والذكاء الوثائقي وتدريب مركز العمليات وواجهات التجهيز وسياسة إعادة استخدام الأدلة.', ...AFTER('Readiness review', 'مراجعة الجاهزية')),
  T('IDENTITY-EVENTS-PDPL', 'FOUNDER_AFTER_COUNSEL', 'Cross-product identity events: PDPL counsel', 'أحداث الهوية بين المنتجات: مستشار PDPL', 'G-P1-07: PDPL counsel opinion on cross-product identity events, with a consumer that acts on merges and an ops review of held events.', 'G-P1-07: رأي مستشار PDPL في أحداث الهوية بين المنتجات مع مستهلك يتصرف عند الدمج ومراجعة العمليات للأحداث المعلقة.', ...AFTER('PDPL counsel opinion', 'رأي مستشار PDPL')),
  T('PLATFORM-LANGUAGE-ROLLOUT', 'FOUNDER_SUPER_ADMIN', 'Language rollout (French, Spanish)', 'إطلاق اللغات (الفرنسية والإسبانية)', 'Founder enables a new language per environment (TEST first); the text is a machine draft until a native reviewer approves it.', 'يفعّل المؤسس اللغة الجديدة لكل بيئة (الاختبار أولاً)؛ والنص مسودة آلية حتى يعتمده مراجع ناطق أصلي.'),
  T('MIGRATION-HUB-READINESS', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Migration Hub and Free Forever readiness', 'جاهزية Migration Hub وFree Forever', 'Connector legal and residency certification, router review, agent code-signing and security review, cloud-browser SSRF and cost controls, and founder approval of Free Forever limits.', 'اعتماد قانونية وإقامة البيانات للموصلات ومراجعة الموجّه وتوقيع الوكيل والمراجعة الأمنية وضوابط SSRF والتكلفة واعتماد المؤسس لحدود Free Forever.', ...AFTER('Security and legal reviews', 'مراجعات الأمن والقانون')),
  T('MARKET-PACK-CERT', 'FOUNDER_AFTER_COUNSEL', 'Market pack certification', 'اعتماد حزمة السوق', 'Market pack certification plus local counsel before a market goes live.', 'اعتماد حزمة السوق مع المستشار المحلي قبل تشغيل السوق.', ...AFTER('Certification and local counsel', 'الاعتماد والمستشار المحلي')),
  T('SURGICAL-CARE', 'FOUNDER_AFTER_COUNSEL', 'Surgical care and travel', 'الجراحة والسفر العلاجي', 'Clinical governance, Egypt advertising and tourism counsel, partner contracts and a synthetic pilot rehearsal for surgical care and surgical travel.', 'الحوكمة السريرية ومستشار الإعلان والسياحة والعقود مع الشركاء وبروفة تجريبية للجراحة والسفر العلاجي.', ...AFTER('Counsel and clinical governance', 'المستشار والحوكمة السريرية')),
  T('INSURANCE-PROGRAMME', 'FOUNDER_AFTER_COUNSEL', 'Insurance programme readiness', 'جاهزية برنامج التأمين', 'PDPL review of membership identifiers, honest partner lifecycle (no LIVE without sandbox evidence) and OCR vendor review for patient insurance and its Control Center.', 'مراجعة PDPL لمعرفات العضوية وصدق دورة الشريك (لا LIVE بدون دليل sandbox) ومراجعة مزود OCR للتأمين ومركز التحكم الخاص به.', ...AFTER('PDPL review', 'مراجعة PDPL')),
  T('PROFESSIONAL-OS', 'FOUNDER_AFTER_COUNSEL', 'Professional workspace readiness', 'جاهزية مساحة عمل المهنيين', 'Practitioner identity verification and access grants rehearsed; Egypt advertising rules for public practitioner profiles; provider-link and booking rehearsal for the professional calendar.', 'التحقق من هوية الممارس ومنح الوصول بعد بروفة؛ وقواعد الإعلان المصرية للملفات العامة؛ وبروفة الربط والحجز للتقويم المهني.', ...AFTER('Rehearsal evidence and counsel', 'دليل البروفة والمستشار')),
  T('REVENUE-ASSURANCE', 'FOUNDER_AFTER_COUNSEL', 'Revenue assurance and advisor', 'ضمان الإيرادات والمستشار الآلي', 'Counsel approval of referral and percentage fees and the signed agreement templates; model provider agreement (DPA) for the revenue advisor.', 'اعتماد المستشار لرسوم الإحالة والنسبة ونماذج الاتفاقيات الموقعة؛ واتفاقية مزود النموذج (DPA) للمستشار الآلي.', ...AFTER('Counsel approval', 'اعتماد المستشار القانوني')),
  T('LAB-DEVICE-GO-LIVE', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Lab analyzer go-live', 'تشغيل أجهزة التحليل بالمعمل', 'Hardware validation of each analyzer model at a pilot lab (HARDWARE_VALIDATED evidence) and vendor interface confirmation before the Device Gateway opens.', 'التحقق من كل موديل جهاز تحليل في معمل تجريبي (دليل HARDWARE_VALIDATED) وتأكيد واجهة المورد قبل فتح بوابة الأجهزة.', ...AFTER('Hardware validation evidence', 'دليل التحقق من الأجهزة')),
  T('RADIOLOGY-PARTNER-API', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Radiology partner API (G-XP-01)', 'واجهة شركاء الأشعة (G-XP-01)', 'G-XP-01: Passport client-credentials issuance, partner registration of the centre and a joint test of booking, before the radiology partner API opens.', 'G-XP-01: إصدار بيانات اعتماد Passport وتسجيل المركز كشريك واختبار مشترك للحجز قبل فتح واجهة شركاء الأشعة.', ...AFTER('Joint test evidence', 'دليل الاختبار المشترك')),
  T('SUPPLIER-ORDER-LINK', 'FOUNDER_SUPER_ADMIN', 'Supplier order links', 'روابط طلبات الموردين', 'Founder enables supplier order links per organisation once the hub delivers them and the supplier page is reviewed.', 'يفعّل المؤسس روابط طلبات الموردين لكل منشأة بعد أن يسلّمها المركز وتُراجَع صفحة المورد.'),
  T('DENTAL-PILOT', 'FOUNDER_AFTER_COUNSEL', 'Dental pilot sign-off', 'اعتماد تجربة الأسنان', 'Kiorly Dental pilot sign-off, messaging provider go-live and counsel sign-off on sharing dental records with the patient app. Clinical activation of a practice stays on GDN1.', 'اعتماد تجربة Kiorly Dental وتشغيل مزود الرسائل واعتماد المستشار لمشاركة سجلات الأسنان مع تطبيق المريض. التفعيل السريري للعيادة يبقى على GDN1.', ...AFTER('Pilot sign-off and counsel', 'اعتماد التجربة والمستشار')),
  T('CONTROL-CENTER-OPS', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Control Center operations readiness', 'جاهزية عمليات مركز التحكم', 'Ops leads agree rule thresholds (SLA, backlog, ageing), feed owners and trained queues before an operations feed or workflow runtime is enabled.', 'يتفق قادة العمليات على حدود القواعد (SLA والتراكم والتقادم) وملاك الخلاصات وتدريب الطوابير قبل تفعيل خلاصة عمليات أو محرك سير العمل.', ...AFTER('Ops readiness review', 'مراجعة جاهزية العمليات')),
  T('WHATSAPP-META', 'FOUNDER_AFTER_COUNSEL', 'WhatsApp: Meta approval and consent copy', 'واتساب: موافقة Meta وصياغة الموافقة', 'Meta template approval and consent copy (plus clinical-safety review for AI receptionist flows) before WhatsApp automation sends.', 'موافقة Meta على القوالب وصياغة الموافقة (ومراجعة السلامة السريرية لمسارات الاستقبال الآلي) قبل إرسال أتمتة واتساب.', ...AFTER('Approved Meta templates and consent copy', 'قوالب Meta معتمدة وصياغة الموافقة')),
  T('ALT-FACTORS-BASE', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Alternative sign-in factors: lifecycle safety', 'العوامل البديلة لتسجيل الدخول: سلامة دورة الحياة', 'Umbrella gate for every alternative-factor surface in Passport: adding a factor needs a fresh strong authentication, removal is a soft revoke, a copied authenticator is suspended, every change notifies the person and is audited.', 'بوابة شاملة لكل أسطح العوامل البديلة في Passport: إضافة عامل تتطلب مصادقة قوية حديثة، والإزالة إلغاء ناعم، وإيقاف المصادق المنسوخ، وكل تغيير يُبلغ الشخص ويُسجَّل.', ...AFTER('Technical review of the factor lifecycle', 'مراجعة تقنية لدورة حياة العامل')),
  T('PASSKEY-SIGNIN', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Sign in with a passkey', 'تسجيل الدخول بمفتاح مرور', 'Returning people may sign in with a passkey that verifies the user instead of waiting for a phone code. The code stays for first-time contact proof, account linking and recovery.', 'يمكن للعائدين تسجيل الدخول بمفتاح مرور يتحقق من المستخدم بدل انتظار رمز الهاتف. يبقى الرمز لإثبات جهة الاتصال لأول مرة وربط الحسابات والاستعادة.', ...AFTER('Technical and security review of the sign-in surface', 'مراجعة تقنية وأمنية لسطح تسجيل الدخول')),
  T('STEPUP-ALT-FACTORS', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Step-up with a passkey', 'التحقق الإضافي بمفتاح مرور', 'Sensitive actions may be confirmed with a passkey that verifies the user. Required-MFA roles keep their authenticator app exactly as configured.', 'يمكن تأكيد الإجراءات الحساسة بمفتاح مرور يتحقق من المستخدم. تحتفظ الأدوار ذات MFA الإلزامي بتطبيق المصادقة كما هو مضبوط.', ...AFTER('Technical and security review of the step-up surface', 'مراجعة تقنية وأمنية لسطح التحقق الإضافي')),
  T('TOTP-FIRST-FACTOR', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Authenticator app as a first factor', 'تطبيق المصادقة كعامل أول', 'An authenticator code may replace waiting for a phone code for an account that opted in after a fresh strong factor. Single factor (basic level); the page, the failure and the lock-out are the same for every number.', 'يمكن لرمز تطبيق المصادقة أن يحل محل انتظار رمز الهاتف لحساب فعّله بعد عامل قوي حديث. عامل واحد (مستوى أساسي)؛ والصفحة والفشل والإغلاق متطابقة لكل رقم.', ...AFTER('Enumeration-safety, rate-limit and replay evidence', 'دليل أمان التعداد وحدود المحاولات وإعادة الاستخدام')),
  T('CLINIC-PASSPORT-SIGNIN', 'FOUNDER_AFTER_TECHNICAL_REVIEW', 'Clinic sign-in and physician second factor through Passport', 'دخول العيادة والعامل الثاني للطبيب عبر Passport', 'Clinic staff and physicians sign in through Passport, which is the only verifier; the Clinic WhatsApp login and physician second factor stay as they are until the gate is recorded per organisation.', 'يسجّل موظفو العيادة والأطباء الدخول عبر Passport وهو المُتحقق الوحيد؛ ويبقى دخول واتساب والعامل الثاني الحاليان كما هما حتى تُسجَّل البوابة لكل منشأة.', ...AFTER('Technical review and a TEST rehearsal with synthetic accounts', 'مراجعة تقنية وبروفة اختبار بحسابات تجريبية')),
  T('PATIENT-ACQUISITION', 'FOUNDER_AFTER_COUNSEL', 'Patient acquisition pilot', 'تجربة اكتساب المرضى', 'ADR-110: Egypt counsel (PDPL and e-communications), an 18-provider pilot approval and approved hub templates before patient acquisition messages go out.', 'ADR-110: المستشار المصري (PDPL والاتصالات الإلكترونية) واعتماد تجربة 18 مقدم خدمة وقوالب معتمدة قبل خروج رسائل اكتساب المرضى.', ...AFTER('Counsel and pilot approval', 'المستشار واعتماد التجربة')),
]);

export const GATE_IDS: readonly string[] = GATE_CATALOGUE.map((g) => g.id);
export const gateById = (id: string): GateDef | undefined => GATE_CATALOGUE.find((g) => g.id === id);

/**
 * Which gate unlocks which launch-locked flag that does not name its own gate ids in the flag catalogue: exact keys, then prefixes. The flag catalogue applies
 * this once at load; a launch-locked flag named in neither place has NO gate, which `gate-catalogue.unit.spec.ts` reports as a failure.
 */
const A = (gate: string, ...keys: string[]): Array<[string, string]> => keys.map((k) => [k, gate]);
const ASSIGNMENT: Array<[string, string]> = [
  ...A('PASSPORT_SCALE_01', 'clinic.passport_portal_v1', 'clinic.passport_identity_v1', 'pharmacy.passport_portal', 'lab.passport_portal', 'radiology.passport_portal_v1'),
  ...A('AI-FOUNDER', 'ai_assistant', 'clinic.ai_scribe', 'clinic.no_show_risk', 'patients.voice_draft', 'patients.id_ocr_draft', 'pharmacy.forecasting', 'kiorly.review_ai_moderation', 'kiorly.wallet_ocr', 'kiorly.ai_navigation', 'growth.ai_recommendations', 'growth.assistant_real_model', 'kiorly.onboarding_ai_consultant'),
  ...A('WHATSAPP-META', 'clinic.whatsapp_ai_receptionist', 'kiorly.whatsapp_ai_assistant', 'kiorly.onboarding_whatsapp'),
  ...A('COMMS-HUB-CUTOVER', 'kiorly.comms_ingress', 'account.otp_via_hub', 'kiorly.comms_web_push', 'clinic.comms_via_hub', 'pharmacy.comms_via_hub', 'lab.comms_via_hub', 'radiology.comms_via_hub', 'dental.comms_via_hub'),
  ...A('PAY-ORCHESTRATION-GOLIVE', 'clinic.kiorly_pay_gateway', 'pharmacy.kiorly_pay', 'lab.kiorly_pay', 'radiology.kiorly_pay', 'dental.kiorly_pay', 'clinic.pay_collections'),
  ...A('SUPPLIER-ORDER-LINK', 'pharmacy.supplier_order_link', 'lab.supplier_order_link'),
  ...A('IDENTITY-EVENTS-PDPL', 'kiorly.lab_identity_events', 'lab.identity_events', 'pharmacy.identity_events', 'kiorly.identity_relationships'),
  ...A('PLATFORM-LANGUAGE-ROLLOUT', 'platform.i18n_fr', 'platform.i18n_es'),
  ...A('MIGRATION-HUB-READINESS', 'migration.hub.enabled', 'migration.router.enabled', 'migration.execution.windows_agent', 'migration.execution.cloud_browser', 'clinic.migration_hub_v1', 'clinic.free_forever_v1'),
  ...A('COUNSEL-DIAGNOSTICS', 'kiorly.pharmacy_orders', 'kiorly.lab_bookings', 'kiorly.diagnostic_wallet', 'kiorly.lab_compare', 'kiorly.lab_orders', 'kiorly.lab_order_intake', 'kiorly.radiology_bookings'),
  ...A('CLINICAL-GOVERNANCE', 'kiorly.telemedicine', 'kiorly.patient_care_hub', 'kiorly.continuity', 'kiorly.family_hub', 'kiorly.resolution_center', 'clinic.continuity_events', 'lab.continuity_events', 'pharmacy.rx_clarification', 'clinic.rx_clarification', 'nurse.replacement_suggestions', 'nurse.payroll_draft'),
  ...A('CONTROL-CENTER-OPS', 'kiorly.workflow_automation', 'control_center.exception_feed_v1'),
  ...A('RADIOLOGY-PARTNER-API', 'radiology.partner_api'),
  ...A('LAB-DEVICE-GO-LIVE', 'lab.device_gateway'),
  ...A('DENTAL-PILOT', 'dental.messaging', 'dental.patient_app', 'dental.marketplace'),
  ...A('FOUNDER-CLINIC-MOD', 'clinic.branch_hours_v2', 'clinic.patient_profile_v2', 'clinic.insurance_v2', 'clinic.enterprise_org', 'clinic.invoice_lifecycle', 'clinic.accountant_export', 'clinic.credential_expiry_v2', 'clinic.data_retention_v2', 'clinic.onboarding_provider_policy', 'clinic.onboarding_engine', 'clinic.credential_events', 'clinic.org_import_receiver'),
  ...A('PROVIDER-ONBOARDING', 'lab.credential_register', 'lab.credential_events', 'pharmacy.credential_events', 'kiorly.provider_ops_center', 'kiorly.provider_provisioning', 'kiorly.enterprise_onboarding'),
  ...A('PATIENT-ACQUISITION', 'patients.marketplace_acquisition', 'kiorly.patient_acquisition_activation'),
  ...A('SURGICAL-CARE', 'kiorly.surgical_care', 'kiorly.surgical_travel'),
  ...A('INSURANCE-PROGRAMME', 'kiorly.patient_insurance', 'kiorly.insurance_control_center'),
  ...A('PROFESSIONAL-OS', 'kiorly.professional_workspace', 'kiorly.professional_profiles', 'kiorly.professional_calendar'),
  ...A('REVENUE-ASSURANCE', 'kiorly.revenue_assurance', 'kiorly.revenue_advisor_ai'),
  ...A('MARKET-PACK-CERT', 'market.eg.live'),
];
const PREFIX_ASSIGNMENT: Array<[string, string]> = [
  ['growth.', 'COUNSEL-GROWTH'],
  ['clinic.specialty_templates.', 'GSPEC1'],
];

/** The gate ids assigned to a launch-locked flag that names none of its own (exact key, then prefix); empty when none is assigned. */
export function assignedGateIds(key: string): string[] {
  const exact = ASSIGNMENT.filter(([k]) => k === key).map(([, g]) => g);
  if (exact.length) return exact;
  const p = PREFIX_ASSIGNMENT.find(([pre]) => key.startsWith(pre));
  return p ? [p[1]] : [];
}

/**
 * The gates shown for a flag: its own `gateIds` from the catalogue (STRICT: all must have evidence, only those ids are accepted), otherwise the gate assigned above.
 * An assigned gate is the registry label of a flag whose lock predates gate ids: it keeps its existing rule (any single evidence row satisfies, so no live flag
 * changes state), while the Control Center lists and preselects the assigned gate. Moving a flag to a strict gate is a later, evidence-aware step.
 */
export const effectiveGateIds = (key: string, own: readonly string[] | undefined): string[] => (own?.length ? [...own] : assignedGateIds(key));
