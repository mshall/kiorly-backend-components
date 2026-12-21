/**
 * V7-I section 14: the nine patient service notices. Every text is deliberately generic and private: it names no provider, test, medicine, amount, date or condition, so a lock
 * screen or a shared phone learns nothing. The record itself opens only after the person signs in (see PatientNoticeService.resolve). Copy rules, enforced by a test: no guilt,
 * no diagnostic wording, no urgency or scarcity pressure, no emoji. ar and en are the approved-by-default languages; fr and es are MACHINE_DRAFT and are never sent until the
 * native review gate (NEEDS_HUMAN, see Docs/NEEDS_HUMAN.md) marks them reviewed (the engagement layer already enforces that for every NotifyKind).
 */
export const NOTICE_PURPOSES = ['ACCOUNT', 'RESULTS', 'BOOKINGS', 'REMINDERS', 'DOCUMENTS', 'SHARING', 'PAYMENTS', 'AREA_AVAILABILITY'] as const;
export type NoticePurpose = (typeof NOTICE_PURPOSES)[number];
/** Purposes that are on until the person turns them off; AREA_AVAILABILITY is opt-in (off until the person asked for it); ACCOUNT cannot be turned off (activation and sign-in safety). */
export const PURPOSE_DEFAULT_ON: Record<NoticePurpose, boolean> = { ACCOUNT: true, RESULTS: true, BOOKINGS: true, REMINDERS: true, DOCUMENTS: true, SHARING: true, PAYMENTS: true, AREA_AVAILABILITY: false };
export const PURPOSE_LOCKED_ON: ReadonlySet<NoticePurpose> = new Set(['ACCOUNT']);

export const NOTICE_KINDS = ['PN_ACTIVATION', 'PN_RESULT_AVAILABLE', 'PN_BOOKING_CONFIRMATION', 'PN_UPCOMING_APPOINTMENT', 'PN_DOCUMENT_SAVED', 'PN_SHARE_REQUEST', 'PN_EXPIRY', 'PN_INSTALLMENT', 'PN_AREA_AVAILABLE'] as const;
export type PatientNoticeKind = (typeof NOTICE_KINDS)[number];

/** What the opaque reference of a notice points at (opened only after verification). */
export type NoticeRefType = 'ACCOUNT' | 'RECORD' | 'BOOKING' | 'DOCUMENT' | 'SHARE_GRANT' | 'FAMILY_GRANT' | 'INSTALLMENT' | 'AREA_INTEREST';

export interface NoticeDef {
  kind: PatientNoticeKind; purpose: NoticePurpose; refType: NoticeRefType;
  /** REMINDER purpose in the notify layer (REMINDERS consent + quiet hours); otherwise TRANSACTIONAL. */
  reminder: boolean;
  /** screen the app opens after sign-in; the id travels as `ref`, never as text */
  route: string;
  /** a notice that needs a live grant at delivery time (withdrawal check) */
  needsGrant: boolean;
  en: string; ar: string; fr: string; es: string;
}

const GENERIC = {
  en: 'You have a new update in Kiorly. Open the app and sign in to view it.',
  ar: 'عندك تحديث جديد في كيورلي. افتح التطبيق وسجّل دخولك عشان تشوفه.',
  fr: 'Vous avez une mise à jour dans Kiorly. Ouvrez l\'application et connectez-vous pour la voir.',
  es: 'Tiene una novedad en Kiorly. Abra la aplicación e inicie sesión para verla.',
};

export const NOTICE_CATALOGUE: Record<PatientNoticeKind, NoticeDef> = {
  PN_ACTIVATION: { kind: 'PN_ACTIVATION', purpose: 'ACCOUNT', refType: 'ACCOUNT', reminder: false, route: '/account', needsGrant: false,
    en: 'Your Kiorly account is ready to activate. Open the app to finish.', ar: 'حسابك على كيورلي جاهز للتفعيل. افتح التطبيق وكمّل.',
    fr: 'Votre compte Kiorly est prêt à être activé. Ouvrez l\'application pour terminer.', es: 'Su cuenta de Kiorly está lista para activarse. Abra la aplicación para terminar.' },
  PN_RESULT_AVAILABLE: { kind: 'PN_RESULT_AVAILABLE', purpose: 'RESULTS', refType: 'RECORD', reminder: false, route: '/vault/item', needsGrant: false, ...GENERIC },
  PN_BOOKING_CONFIRMATION: { kind: 'PN_BOOKING_CONFIRMATION', purpose: 'BOOKINGS', refType: 'BOOKING', reminder: false, route: '/bookings', needsGrant: false, ...GENERIC },
  PN_UPCOMING_APPOINTMENT: { kind: 'PN_UPCOMING_APPOINTMENT', purpose: 'REMINDERS', refType: 'BOOKING', reminder: true, route: '/bookings', needsGrant: false, ...GENERIC },
  PN_DOCUMENT_SAVED: { kind: 'PN_DOCUMENT_SAVED', purpose: 'DOCUMENTS', refType: 'DOCUMENT', reminder: false, route: '/vault/item', needsGrant: false, ...GENERIC },
  PN_SHARE_REQUEST: { kind: 'PN_SHARE_REQUEST', purpose: 'SHARING', refType: 'SHARE_GRANT', reminder: false, route: '/sharing/requests', needsGrant: true, ...GENERIC },
  PN_EXPIRY: { kind: 'PN_EXPIRY', purpose: 'SHARING', refType: 'SHARE_GRANT', reminder: true, route: '/sharing', needsGrant: true,
    en: 'One of your sharing choices ends soon. You can review it in Kiorly.', ar: 'واحد من اختيارات المشاركة عندك هيخلص قريب. تقدر تراجعه في كيورلي.',
    fr: 'Un de vos choix de partage se termine bientôt. Vous pouvez le consulter dans Kiorly.', es: 'Una de sus opciones para compartir termina pronto. Puede revisarla en Kiorly.' },
  PN_INSTALLMENT: { kind: 'PN_INSTALLMENT', purpose: 'PAYMENTS', refType: 'INSTALLMENT', reminder: true, route: '/wallet/installments', needsGrant: false,
    en: 'You have an installment update in Kiorly. Open the app to see it.', ar: 'عندك تحديث على قسط في كيورلي. افتح التطبيق عشان تشوفه.',
    fr: 'Vous avez une mise à jour de paiement échelonné dans Kiorly. Ouvrez l\'application pour la voir.', es: 'Tiene una novedad sobre un pago a plazos en Kiorly. Abra la aplicación para verla.' },
  PN_AREA_AVAILABLE: { kind: 'PN_AREA_AVAILABLE', purpose: 'AREA_AVAILABILITY', refType: 'AREA_INTEREST', reminder: false, route: '/early-access', needsGrant: false,
    en: 'You asked to hear when Kiorly is available in your area. There is news in the app.', ar: 'انت طلبت تعرف لما كيورلي يتوفر في منطقتك. فيه خبر جديد في التطبيق.',
    fr: 'Vous avez demandé à être informé quand Kiorly est disponible dans votre zone. Il y a une nouveauté dans l\'application.', es: 'Pidió saber cuándo Kiorly esté disponible en su zona. Hay una novedad en la aplicación.' },
};

export const isNoticeKind = (k: string): k is PatientNoticeKind => (NOTICE_KINDS as readonly string[]).includes(k);

/** Words a service notice may never carry (guilt, diagnosis, urgency). The catalogue test runs every language against this list. */
export const FORBIDDEN_NOTICE_PATTERNS: RegExp[] = [
  // urgency and scarcity
  /\b(urgent|urgently|immediately|hurry|last chance|act now|don'?t miss|limited|only \d+ left|expires? today|urgent[e]?s?|inmediatamente|vite|dernier|ultima oportunidad|derniere chance)\b/i,
  /(عاجل|فورا|فوراً|بسرعة|آخر فرصة|متفوتش|لو سمحت اسرع)/,
  // guilt
  /\b(you forgot|you missed|you failed|you must|you should have|we miss you|disappointed|olvid|manque|vous avez oublie)\b/i,
  /(نسيت|فاتك|مقصر|زعلانين)/,
  // diagnostic or clinical content
  /\b(diagnos|cancer|diabet|tumou?r|hiv|pregnan|abnormal|critical|positive|negative|result shows|your test|lab name|medicine|prescription|dose|enceinte|embarazo|diagnostic|ordonnance|receta)\b/i,
  /(تشخيص|سرطان|سكر|حمل|ورم|نتيجة التحليل|روشتة|دواء|جرعة)/,
  // emoji
  /\p{Extended_Pictographic}/u,
];
