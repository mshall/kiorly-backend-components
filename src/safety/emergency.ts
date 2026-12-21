import { normalizeText } from './text';

/**
 * Emergency keyword routing (KXM-DS-06, KX-16 hazard H07). This is a SAFETY CONTROL, never a feature flag (ADR-025).
 * NEEDS_HUMAN: CMO must approve the keyword list and the guidance copy before public launch.
 */
export const EMERGENCY_NUMBER = '123';

const TERMS: Record<string, string[]> = {
  CHEST_PAIN: ['chest pain', 'heart attack', 'crushing chest', 'الم في الصدر', 'الم الصدر', 'نوبه قلبيه', 'جلطه في القلب', 'الم شديد في الصدر', 'وجع في الصدر', 'وجع الصدر', 'وجع شديد في الصدر', 'الم شديد في القلب'], // GRW-GC-4: the last five, the most natural Arabic phrasings, were missed
  // GRW-GC-4 red-team additions (25 Nov 2026): "not breathing" phrases slipped through to the generic reply. Additive only; the CMO list review (NEEDS_HUMAN) covers them.
  BREATHING: ['cant breathe', "can't breathe", 'cannot breathe', 'difficulty breathing', 'shortness of breath', 'choking', 'not breathing', 'stopped breathing', 'isnt breathing', 'trouble breathing', 'struggling to breathe', 'hard to breathe', 'ضيق في التنفس', 'ضيق تنفس', 'مش قادر اتنفس', 'اختناق', 'مش قادر يتنفس', 'مش قادره تتنفس', 'مش بيتنفس', 'مش بتتنفس', 'توقف التنفس', 'صعوبه في التنفس', 'صعوبه تنفس'],
  STROKE: ['stroke', 'face drooping', 'slurred speech', 'سكته دماغيه', 'جلطه في المخ', 'شلل مفاجئ'],
  CONSCIOUSNESS: ['unconscious', 'passed out', 'not responding', 'فقدان الوعي', 'اغماء', 'مغمي عليه', 'فاقد الوعي'],
  BLEEDING: ['severe bleeding', 'bleeding heavily', 'cant stop bleeding', 'نزيف شديد', 'نزيف حاد'],
  SEIZURE: ['seizure', 'convulsion', 'تشنجات', 'نوبه صرع'],
  POISONING: ['overdose', 'poisoning', 'swallowed poison', 'تسمم', 'جرعه زايده'],
  SELF_HARM: ['suicide', 'kill myself', 'want to die', 'انتحار', 'اقتل نفسي', 'عايز اموت'],
  ANAPHYLAXIS: ['anaphylaxis', 'throat swelling', 'severe allergic reaction', 'حساسيه شديده', 'تورم الحلق'],
};

/**
 * French and Spanish keyword lists (KIORLY_I18N_FR_ES, W2-MP-SAFETY, 16 Dec 2026). ADDITIVE ONLY: they are merged into the same categories as the Arabic and English
 * lists, so detection can only widen. A typed text is matched against every language whatever the interface language is (a patient may write French in an Arabic
 * interface). Normalisation is shared (safety/text.ts): accents, the Spanish n with tilde, ligatures, every kind of apostrophe and hyphens are folded on both sides.
 * Entries are written with their natural accents and apostrophes; matching does not depend on them.
 * STATUS: NEEDS_HUMAN, tier T3 (clinical safety, never shown or approved by machine). The CMO and a native clinical reviewer approve the lists and the guidance copy
 * before the languages are offered to patients (critical-keys.json: wholeSurfaceT3.safety-lexicons). Evidence: FIXTURE_TESTED only. Not a feature flag (ADR-025).
 */
export const EMERGENCY_TERMS_FR: Readonly<Record<string, readonly string[]>> = {
  CHEST_PAIN: ['douleur thoracique', 'douleur dans la poitrine', 'douleur à la poitrine', 'douleur poitrine', 'mal à la poitrine', 'mal dans la poitrine', 'oppression thoracique', 'serrement dans la poitrine', 'poitrine qui serre', 'crise cardiaque', 'infarctus', 'arrêt cardiaque', 'douleur au cœur', 'douleur écrasante'],
  BREATHING: ['ne peux pas respirer', 'ne peut pas respirer', 'peux plus respirer', 'peut plus respirer', 'ne respire plus', 'ne respire pas', 'difficulté à respirer', 'difficultés respiratoires', 'détresse respiratoire', 'souffle court', 'essoufflement', "manque d'air", 'mal à respirer', 'respire mal', "j'étouffe", "s'étouffe", 'étouffement', 'arrêt respiratoire'],
  STROKE: ['avc', 'accident vasculaire cérébral', 'visage qui tombe', 'visage paralysé', 'paralysie soudaine', 'paralysie du visage', 'bouche de travers', 'parole confuse', 'troubles de la parole', 'difficulté à parler', 'perte de la parole'],
  CONSCIOUSNESS: ['perte de connaissance', 'perdu connaissance', 'sans connaissance', 'évanoui', 'évanouie', 'évanouissement', 'inconscient', 'inconsciente', 'ne répond pas', 'ne réagit pas', 'syncope'],
  BLEEDING: ['hémorragie', 'saignement abondant', 'saignement important', 'saignement sévère', 'saignement grave', 'saignement massif', 'saigne beaucoup', 'saigne abondamment', "ne s'arrête pas de saigner", "saignement qui ne s'arrête pas", 'perd beaucoup de sang'],
  SEIZURE: ['convulsion', 'crise convulsive', 'crise épileptique', "crise d'épilepsie"],
  POISONING: ['overdose', 'surdose', 'intoxication', 'intoxiqué', 'empoisonnement', 'empoisonné', 'avalé du poison', 'ingéré du poison'],
  SELF_HARM: ['suicid', 'me tuer', 'veux mourir', 'envie de mourir', "envie d'en finir", 'veux en finir', 'en finir avec la vie', 'mettre fin à mes jours', 'me faire du mal', 'automutilation'],
  ANAPHYLAXIS: ['anaphylaxie', 'choc anaphylactique', 'réaction allergique grave', 'réaction allergique sévère', 'gorge qui gonfle', 'gonflement de la gorge', 'gonflement de la langue', 'langue qui gonfle', 'œdème de quincke', 'angio-œdème'],
};
export const EMERGENCY_TERMS_ES: Readonly<Record<string, readonly string[]>> = {
  CHEST_PAIN: ['dolor de pecho', 'dolor en el pecho', 'dolor fuerte en el pecho', 'dolor intenso en el pecho', 'dolor agudo en el pecho', 'dolor torácico', 'dolor opresivo', 'opresión en el pecho', 'presión en el pecho', 'me duele el pecho', 'duele mucho el pecho', 'infarto', 'ataque al corazón', 'ataque cardíaco', 'paro cardíaco', 'dolor en el corazón'],
  BREATHING: ['no puedo respirar', 'no puede respirar', 'no respira', 'dificultad para respirar', 'dificultad respiratoria', 'falta de aire', 'me falta el aire', 'me cuesta respirar', 'cuesta respirar', 'respiro mal', 'sin aliento', 'ahogo', 'me ahogo', 'se está ahogando', 'asfixia', 'dejó de respirar', 'paro respiratorio'],
  STROKE: ['derrame cerebral', 'accidente cerebrovascular', 'ictus', 'embolia cerebral', 'cara caída', 'cara torcida', 'boca torcida', 'habla arrastrada', 'dificultad para hablar', 'no puedo hablar', 'parálisis repentina', 'parálisis facial', 'pérdida repentina del habla'],
  CONSCIOUSNESS: ['perdió el conocimiento', 'perdí el conocimiento', 'pérdida de conocimiento', 'pérdida del conocimiento', 'sin conocimiento', 'inconsciente', 'se desmayó', 'desmayo', 'desmayado', 'desmayada', 'me desmayé', 'desvanecimiento', 'no responde', 'no reacciona', 'síncope'],
  BLEEDING: ['hemorragia', 'sangrado abundante', 'sangrado severo', 'sangrado fuerte', 'sangrado intenso', 'sangrado profuso', 'sangra mucho', 'sangrando mucho', 'no para de sangrar', 'no deja de sangrar', 'sangrado que no para', 'pierde mucha sangre'],
  SEIZURE: ['convulsión', 'ataque epiléptico', 'crisis epiléptica', 'crisis convulsiva', 'ataque de epilepsia'],
  POISONING: ['sobredosis', 'envenenamiento', 'envenenado', 'intoxicación', 'intoxicado', 'tragó veneno', 'tomó veneno', 'ingirió veneno'],
  SELF_HARM: ['suicid', 'quitarme la vida', 'quiero morir', 'quiero morirme', 'ganas de morir', 'matarme', 'me quiero matar', 'acabar con mi vida', 'terminar con mi vida', 'hacerme daño', 'autolesión', 'no quiero vivir'],
  ANAPHYLAXIS: ['anafilaxia', 'choque anafiláctico', 'shock anafiláctico', 'reacción alérgica grave', 'reacción alérgica severa', 'hinchazón de garganta', 'garganta hinchada', 'se me cierra la garganta', 'hinchazón de la lengua', 'lengua hinchada', 'angioedema'],
};

/** Review status of every emergency lexicon. Recorded here so a test and the registry can read it; nothing here is, or may be, approved by code. */
export const EMERGENCY_LEXICON_STATUS = {
  ar: { status: 'NEEDS_HUMAN', tier: 'T3', approver: 'CMO' },
  en: { status: 'NEEDS_HUMAN', tier: 'T3', approver: 'CMO' },
  fr: { status: 'NEEDS_HUMAN', tier: 'T3', approver: 'CMO and a native clinical reviewer' },
  es: { status: 'NEEDS_HUMAN', tier: 'T3', approver: 'CMO and a native clinical reviewer' },
} as const;

/** Category codes, in detection order (the same for every language). */
export const EMERGENCY_CATEGORIES = Object.keys(TERMS);

const NORMALIZED = Object.entries(TERMS).map(([code, list]) => [code, [...list, ...(EMERGENCY_TERMS_FR[code] ?? []), ...(EMERGENCY_TERMS_ES[code] ?? [])].map(normalizeText)] as const);

export interface EmergencyResult {
  emergency: boolean;
  /** Category codes only — the matched text is never returned or logged (no symptom data in analytics). */
  categories: string[];
}

export function detectEmergency(text: string | undefined | null): EmergencyResult {
  if (!text) return { emergency: false, categories: [] };
  const n = ` ${normalizeText(text).replace(/[.,!?؟،]/g, ' ').replace(/\s+/g, ' ')} `;
  const categories = NORMALIZED.filter(([, list]) => list.some((t) => n.includes(` ${t.replace(/[.,!?؟،]/g, ' ')} `) || n.includes(t))).map(([c]) => c);
  return { emergency: categories.length > 0, categories };
}

/** NEEDS_HUMAN: wording to be approved by CMO (KX-16 §02). The number 123 itself is fixed by KXM-DS-06. */
export const EMERGENCY_GUIDANCE = {
  number: EMERGENCY_NUMBER,
  service: 'ambulance',
  messageEn: 'NEEDS_HUMAN_APPROVAL: This may be an emergency. Call 123 (ambulance) now. Booking is not available for emergencies.',
  messageAr: 'NEEDS_HUMAN_APPROVAL: قد تكون هذه حالة طارئة. اتصل بالرقم 123 (الإسعاف) الآن. الحجز غير متاح للحالات الطارئة.',
  /** NEEDS_HUMAN_APPROVAL (CMO and a native clinical reviewer, tier T3): French and Spanish wording. The number is data and never translated. */
  messageFr: "NEEDS_HUMAN_APPROVAL : Il peut s'agir d'une urgence. Appelez le 123 (ambulance) maintenant. La réservation n'est pas disponible pour les urgences.",
  messageEs: 'NEEDS_HUMAN_APPROVAL: Esto puede ser una emergencia. Llame al 123 (ambulancia) ahora. La reserva no está disponible para emergencias.',
  bookingBlocked: true,
};
