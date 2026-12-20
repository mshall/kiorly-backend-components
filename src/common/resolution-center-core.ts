/**
 * V4.2 patient experience: pure rules of the Customer Resolution Center and the administrative healthcare navigator.
 * The server decides lane, severity and deadlines from the category the patient picks; a patient never chooses them.
 * The navigator is a fixed-rule guide to screens. It is not an AI, and it never diagnoses, prescribes, changes treatment, approves results or judges suitability.
 */
import { detectEmergency, normalizeText } from '../safety/safety-public';

export const RESOLUTION_FLAG = 'kiorly.resolution_center';
export const CARE_HUB_FLAG = 'kiorly.patient_care_hub';

export const LANES = ['ORDINARY', 'CLINICAL_SAFETY', 'PRIVACY', 'SECURITY', 'IDENTITY', 'FINANCIAL'] as const;
export type Lane = (typeof LANES)[number];
export const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const CATEGORIES = {
  BOOKING_PROBLEM: { lane: 'ORDINARY', severity: 'LOW' },
  PROVIDER_SERVICE: { lane: 'ORDINARY', severity: 'MEDIUM' },
  ORDER_OR_DELIVERY: { lane: 'ORDINARY', severity: 'MEDIUM' },
  OTHER: { lane: 'ORDINARY', severity: 'LOW' },
  CARE_SAFETY: { lane: 'CLINICAL_SAFETY', severity: 'HIGH' },
  WRONG_OR_MISSING_RESULT: { lane: 'CLINICAL_SAFETY', severity: 'HIGH' },
  PRIVACY: { lane: 'PRIVACY', severity: 'HIGH' },
  ACCOUNT_SECURITY: { lane: 'SECURITY', severity: 'HIGH' },
  WRONG_IDENTITY: { lane: 'IDENTITY', severity: 'HIGH' },
  PAYMENT_OR_REFUND: { lane: 'FINANCIAL', severity: 'MEDIUM' },
} as const satisfies Record<string, { lane: Lane; severity: Severity }>;
export type Category = keyof typeof CATEGORIES;
export const CATEGORY_CODES = Object.keys(CATEGORIES) as Category[];

/** Hours to acknowledge and to resolve. NEEDS_HUMAN: the founder and the CMO confirm these targets before the flag is enabled. */
export const DEADLINE_HOURS: Record<Severity, { ack: number; resolve: number }> = {
  CRITICAL: { ack: 1, resolve: 24 }, HIGH: { ack: 4, resolve: 72 }, MEDIUM: { ack: 24, resolve: 168 }, LOW: { ack: 48, resolve: 336 },
};

export const OWNER_ROLE: Record<Lane, string> = { ORDINARY: 'support', CLINICAL_SAFETY: 'ops_admin', PRIVACY: 'ops_admin', SECURITY: 'ops_admin', IDENTITY: 'ops_admin', FINANCIAL: 'finance' };

/** Which lanes a console role may see and work. Support never sees safety, privacy, security, identity or money cases. */
export function lanesFor(roles: readonly string[]): Lane[] {
  if (roles.includes('ops_admin') || roles.includes('super_admin')) return [...LANES];
  const out = new Set<Lane>();
  if (roles.includes('support')) out.add('ORDINARY');
  if (roles.includes('finance')) out.add('FINANCIAL');
  return [...out];
}

/** Emergency words in a report raise it to the clinical safety lane at CRITICAL, whatever category was picked. */
export function classify(category: Category, summary: string): { lane: Lane; severity: Severity; emergency: boolean } {
  const e = detectEmergency(summary);
  if (e.emergency) return { lane: 'CLINICAL_SAFETY', severity: 'CRITICAL', emergency: true };
  return { ...CATEGORIES[category], emergency: false };
}

export const deadlines = (severity: Severity, now: Date) => ({
  ackDueAt: new Date(now.getTime() + DEADLINE_HOURS[severity].ack * 3_600_000),
  resolveDueAt: new Date(now.getTime() + DEADLINE_HOURS[severity].resolve * 3_600_000),
});

export const INTENTS = ['EMERGENCY', 'CLINICAL_QUESTION', 'REPORT_PROBLEM', 'PAYMENTS', 'INSURANCE', 'PRESCRIPTIONS', 'RESULTS', 'APPOINTMENTS', 'FAMILY', 'FIND_CARE', 'UNKNOWN'] as const;
export type Intent = (typeof INTENTS)[number];

const ROUTES: Record<Intent, string | null> = {
  EMERGENCY: null, CLINICAL_QUESTION: '/search', REPORT_PROBLEM: '/help/cases', PAYMENTS: '/account/payments', INSURANCE: '/account/insurance',
  PRESCRIPTIONS: '/records', RESULTS: '/wallet', APPOINTMENTS: '/appointments', FAMILY: '/care/family', FIND_CARE: '/search', UNKNOWN: null,
};

// Order matters: the clinical-question test runs before any screen intent, so "should I stop my medicine" never opens the prescriptions screen as if answered.
const TERMS: [Intent, string[]][] = [
  ['CLINICAL_QUESTION', ['should i take', 'should i stop', 'can i stop', 'what dose', 'how much should', 'what is wrong with me', 'do i have', 'is it normal', 'is this serious', 'diagnose', 'diagnosis', 'symptom', 'pain', 'fever', 'am i fit for', 'do i need surgery', 'اخد كام', 'اوقف الدوا', 'عندي ايه', 'هل ده طبيعي', 'محتاج عمليه', 'تشخيص', 'وجع', 'الم', 'حراره', 'سخونيه']],
  ['REPORT_PROBLEM', ['complain', 'complaint', 'problem', 'wrong', 'report', 'privacy', 'hacked', 'شكوي', 'مشكله', 'غلط', 'ابلاغ', 'خصوصيه']],
  ['PAYMENTS', ['refund', 'payment', 'paid', 'invoice', 'receipt', 'money', 'استرداد', 'دفع', 'فلوس', 'فاتوره', 'ايصال']],
  ['INSURANCE', ['insurance', 'insurer', 'coverage', 'tpa', 'تامين']],
  ['PRESCRIPTIONS', ['prescription', 'medicine', 'medication', 'pharmacy', 'روشته', 'وصفه', 'دوا', 'ادويه', 'صيدليه']],
  ['RESULTS', ['result', 'report', 'lab', 'scan', 'x ray', 'xray', 'mri', 'نتيجه', 'نتايج', 'تحليل', 'تحاليل', 'اشعه', 'معمل']],
  ['APPOINTMENTS', ['appointment', 'booking', 'reschedule', 'cancel', 'visit', 'ميعاد', 'موعد', 'حجز', 'الغي', 'زياره']],
  ['FAMILY', ['family', 'child', 'mother', 'father', 'dependant', 'عيله', 'اسره', 'ابني', 'بنتي', 'والدتي', 'والدي']],
  ['FIND_CARE', ['doctor', 'clinic', 'find', 'book', 'dentist', 'nurse', 'دكتور', 'طبيب', 'عياده', 'احجز', 'دور علي']],
];
/**
 * French and Spanish routing words (KIORLY_I18N_FR_ES, W2-MP-SAFETY). ADDITIVE: they only add ways to reach a screen; the emergency test above them (detectEmergency, which now
 * also reads the French and Spanish emergency lists) runs first and can never be bypassed by a word here. A clinical question keeps its priority (the first row), so
 * "dois-je arreter mon medicament" or "debo dejar mi medicina" never opens the prescriptions screen as if it were answered.
 * NEEDS_HUMAN: the CMO approves these words with the emergency lists (tier T3); they are routing keys, not patient-facing copy.
 */
const TERMS_FR_ES: Record<Intent, string[]> = {
  CLINICAL_QUESTION: ['dois-je prendre', 'dois-je arrêter', 'puis-je arrêter', 'quelle dose', 'combien dois-je', "qu'ai-je", "est-ce normal", "est-ce grave", 'diagnostic', 'symptôme', 'douleur', 'fièvre', 'ai-je besoin d\'une opération',
    'debo tomar', 'debo dejar', 'puedo dejar', 'qué dosis', 'cuánto debo', 'qué tengo', 'es normal', 'es grave', 'diagnóstico', 'síntoma', 'dolor', 'fiebre', 'necesito cirugía'],
  REPORT_PROBLEM: ['plainte', 'problème', 'erreur', 'confidentialité', 'signaler', 'queja', 'problema', 'error', 'privacidad', 'reclamo', 'denuncia'],
  PAYMENTS: ['remboursement', 'paiement', 'payé', 'facture', 'reçu', 'argent', 'reembolso', 'pago', 'pagado', 'factura', 'recibo', 'dinero'],
  INSURANCE: ['assurance', 'mutuelle', 'couverture', 'seguro', 'cobertura', 'aseguradora'],
  PRESCRIPTIONS: ['ordonnance', 'médicament', 'médicaments', 'pharmacie', 'receta', 'medicamento', 'medicamentos', 'medicina', 'farmacia'],
  RESULTS: ['résultat', 'résultats', 'analyse', 'analyses', 'laboratoire', 'radio', 'irm', 'scanner', 'resultado', 'resultados', 'análisis', 'laboratorio', 'radiografía', 'resonancia'],
  APPOINTMENTS: ['rendez-vous', 'réservation', 'reporter', 'annuler', 'visite', 'cita', 'reserva', 'reprogramar', 'cancelar', 'visita'],
  FAMILY: ['famille', 'enfant', 'mère', 'père', 'fils', 'fille', 'familia', 'hijo', 'hija', 'madre', 'padre', 'niño', 'niña'],
  FIND_CARE: ['médecin', 'docteur', 'clinique', 'infirmier', 'infirmière', 'dentiste', 'réserver', 'trouver', 'médico', 'doctor', 'clínica', 'enfermero', 'enfermera', 'dentista', 'reservar', 'buscar'],
  EMERGENCY: [], UNKNOWN: [],
};
const NORMALIZED = TERMS.map(([i, l]) => [i, [...l, ...(TERMS_FR_ES[i] ?? [])].map(normalizeText)] as const);

export function route(text: string): { intent: Intent; route: string | null; emergency: boolean } {
  if (detectEmergency(text).emergency) return { intent: 'EMERGENCY', route: null, emergency: true };
  const n = ` ${normalizeText(text).replace(/[.,!?؟،-]/g, ' ').replace(/\s+/g, ' ')} `;
  // whole words only (Arabic words may carry the article), so "lab" does not match "available"
  const hit = NORMALIZED.find(([, list]) => list.some((t) => n.includes(` ${t} `) || n.includes(` ال${t} `) || n.includes(` ${t}s `)));
  const intent: Intent = hit ? hit[0] : 'UNKNOWN';
  return { intent, route: ROUTES[intent], emergency: false };
}
