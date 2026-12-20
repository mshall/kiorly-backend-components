/**
 * Customer Revenue Intelligence slice 1: Arabic and English strings (wired into the ops console by M-9 through
 * apps/ops/src/i18n/controlCenterIntel.json; a unit spec keeps them identical). Keyed by the codes the block returns.
 */
export type RevenueCopyLocale = 'en' | 'ar';

export const PROV_REVENUE_COPY: Record<RevenueCopyLocale, {
  title: string;
  statuses: Record<'VERIFIED' | 'STALE' | 'PARTIAL' | 'UNAVAILABLE', string>;
  mrrClass: Record<'PAID' | 'AT_RISK' | 'EXCLUDED', string>;
  rules: Record<'TRIAL_CONVERSION' | 'PRODUCT_REPORTED_EXPANSION' | 'AT_RISK_RECOVERY', string>;
  labels: Record<'potential' | 'notContracted' | 'needsFounder' | 'noCrossCurrency' | 'unavailableNotZero', string>;
  reasons: Record<string, string>;
}> = {
  en: {
    title: 'Contracted revenue (from product billing)',
    statuses: {
      VERIFIED: 'Verified',
      STALE: 'Stale',
      PARTIAL: 'Partial',
      UNAVAILABLE: 'Unavailable',
    },
    mrrClass: { PAID: 'Paid MRR', AT_RISK: 'At risk (reported separately)', EXCLUDED: 'Not counted as MRR' },
    rules: {
      TRIAL_CONVERSION: 'Trial could convert to paid',
      PRODUCT_REPORTED_EXPANSION: 'Expansion reported by the product',
      AT_RISK_RECOVERY: 'Recover an at-risk subscription',
    },
    labels: {
      potential: 'Potential',
      notContracted: 'Not contracted; not included in MRR or ARR',
      needsFounder: 'Needs founder decision: whether past-due, grace and read-only subscriptions count as paid MRR. Only active subscriptions are counted for now.',
      noCrossCurrency: 'Each currency is shown on its own and is never converted or added to another currency.',
      unavailableNotZero: 'Unavailable means the source did not provide the value. It is not zero.',
    },
    reasons: {
      NOT_CONFIGURED: 'The product billing connection is not set up.',
      CIRCUIT_OPEN: 'The product billing source is temporarily paused after repeated failures.',
      TIMEOUT: 'The product billing source did not answer in time.',
      NETWORK: 'The product billing source could not be reached.',
      HTTP_5XX: 'The product billing source reported an error.',
      REJECTED_4XX: 'The product billing source rejected the request.',
      INVALID_SCHEMA: 'The product billing answer did not match the agreed format.',
      NO_BILLING_DOOR_FOR_PRODUCT: 'This product has no billing source.',
      NO_SAAS_BILLING_SOR: 'The product declares it has no subscription billing.',
      NO_SUBSCRIPTION_ROW_FOR_ORG: 'The product has no subscription row for this organisation.',
      SOURCE_CACHED_STALE: 'Showing the last good answer because the source is not reachable now.',
      SOURCE_FRESHNESS_UNKNOWN: 'The freshness of the source cannot be proven.',
      SNAPSHOT_OLDER_THAN_THRESHOLD: 'The source snapshot is older than the freshness limit.',
      SNAPSHOT_AS_OF_MISSING: 'The source did not state when the snapshot was taken.',
      ROWS_DROPPED_SCHEMA: 'Some source rows were rejected as malformed and are not shown.',
      ROW_NOT_AUTHORITATIVE_OR_AMOUNT_MISSING: 'At least one subscription has no authoritative amount or currency.',
      RENEWAL_NOT_REPORTED: 'No renewal date was reported.',
      INVOICE_STATUS_NOT_IN_CONTRACT: 'The source gives invoice references only, not their paid or outstanding status.',
    },
  },
  ar: {
    title: 'الإيراد التعاقدي (من فوترة المنتج)',
    statuses: {
      VERIFIED: 'موثّق',
      STALE: 'قديم',
      PARTIAL: 'جزئي',
      UNAVAILABLE: 'غير متاح',
    },
    mrrClass: { PAID: 'إيراد شهري متكرر مدفوع', AT_RISK: 'معرّض للخطر (يُعرض منفصلًا)', EXCLUDED: 'غير محتسب ضمن الإيراد الشهري المتكرر' },
    rules: {
      TRIAL_CONVERSION: 'يمكن أن تتحول الفترة التجريبية إلى اشتراك مدفوع',
      PRODUCT_REPORTED_EXPANSION: 'توسّع أبلغ عنه المنتج',
      AT_RISK_RECOVERY: 'استعادة اشتراك معرّض للخطر',
    },
    labels: {
      potential: 'محتمل',
      notContracted: 'غير متعاقد عليه؛ غير داخل في الإيراد الشهري أو السنوي المتكرر',
      needsFounder: 'يحتاج قرار المؤسس: هل تُحتسب الاشتراكات المتأخرة وفترة السماح والقراءة فقط ضمن الإيراد الشهري المتكرر المدفوع. حاليًا تُحتسب الاشتراكات النشطة فقط.',
      noCrossCurrency: 'تُعرض كل عملة على حدة ولا تُحوَّل ولا تُجمع مع عملة أخرى.',
      unavailableNotZero: 'غير متاح يعني أن المصدر لم يوفّر القيمة. وليس صفرًا.',
    },
    reasons: {
      NOT_CONFIGURED: 'اتصال فوترة المنتج غير مُعدّ.',
      CIRCUIT_OPEN: 'مصدر فوترة المنتج متوقف مؤقتًا بعد إخفاقات متكررة.',
      TIMEOUT: 'لم يستجب مصدر فوترة المنتج في الوقت المحدد.',
      NETWORK: 'تعذّر الوصول إلى مصدر فوترة المنتج.',
      HTTP_5XX: 'أبلغ مصدر فوترة المنتج عن خطأ.',
      REJECTED_4XX: 'رفض مصدر فوترة المنتج الطلب.',
      INVALID_SCHEMA: 'رد فوترة المنتج لا يطابق الصيغة المتفق عليها.',
      NO_BILLING_DOOR_FOR_PRODUCT: 'لا يوجد مصدر فوترة لهذا المنتج.',
      NO_SAAS_BILLING_SOR: 'يعلن المنتج أنه لا يملك فوترة اشتراكات.',
      NO_SUBSCRIPTION_ROW_FOR_ORG: 'لا يوجد لدى المنتج سجل اشتراك لهذه المنشأة.',
      SOURCE_CACHED_STALE: 'يُعرض آخر رد سليم لأن المصدر غير متاح الآن.',
      SOURCE_FRESHNESS_UNKNOWN: 'لا يمكن إثبات حداثة المصدر.',
      SNAPSHOT_OLDER_THAN_THRESHOLD: 'لقطة المصدر أقدم من حد الحداثة.',
      SNAPSHOT_AS_OF_MISSING: 'لم يذكر المصدر وقت أخذ اللقطة.',
      ROWS_DROPPED_SCHEMA: 'رُفضت بعض سجلات المصدر لعدم سلامتها ولا تُعرض.',
      ROW_NOT_AUTHORITATIVE_OR_AMOUNT_MISSING: 'اشتراك واحد على الأقل بلا مبلغ أو عملة معتمدة.',
      RENEWAL_NOT_REPORTED: 'لم يُبلَّغ عن تاريخ التجديد.',
      INVOICE_STATUS_NOT_IN_CONTRACT: 'يوفّر المصدر مراجع الفواتير فقط وليس حالة سدادها أو استحقاقها.',
    },
  },
};
