import type { SpecialtyCode } from './symptoms';

/**
 * V4.3 section 70: labelled search queries (English, Arabic, Egyptian colloquial) with the specialty a booking desk would route them to.
 * Written and labelled by engineering, not by a clinician; the clinical review of the keyword map is still open.
 */
export const RELEVANCE_QUERIES: ReadonlyArray<readonly [query: string, expected: SpecialtyCode]> = [
  ['skin rash', 'dermatology'], ['acne treatment', 'dermatology'], ['عندي حبوب في وشي', 'dermatology'], ['شعري بيقع', 'dermatology'],
  ['my baby has a fever', 'paediatrics'], ['دكتور اطفال', 'paediatrics'], ['ابني سخن', 'paediatrics'],
  ['pregnancy follow up', 'obgyn'], ['متابعة حمل', 'obgyn'], ['الدورة متأخرة', 'obgyn'], ['دكتور نسا', 'obgyn'],
  ['knee pain', 'orthopaedics'], ['ركبتي بتوجعني', 'orthopaedics'], ['وجع في ضهري', 'orthopaedics'], ['دكتور عضم', 'orthopaedics'],
  ['ear pain', 'ent'], ['ودني بتوجعني', 'ent'], ['انف واذن', 'ent'], ['التهاب في الزور', 'ent'],
  ['high blood pressure', 'internal_medicine'], ['دكتور باطنة', 'internal_medicine'], ['عندي السكر', 'internal_medicine'],
  ['heart palpitations', 'cardiology'], ['دكتور قلب', 'cardiology'], ['قلبي بيدق بسرعة', 'cardiology'],
  ['anxiety and insomnia', 'psychiatry'], ['دكتور نفسي', 'psychiatry'], ['مش عارف انام', 'psychiatry'],
  ['blurry vision', 'ophthalmology'], ['دكتور عيون', 'ophthalmology'], ['عيني حمرا', 'ophthalmology'], ['نضارة نظر', 'ophthalmology'],
  ['kidney stones', 'urology'], ['حرقان في البول', 'urology'], ['بروستاتا', 'urology'],
  ['toothache', 'dentistry'], ['ضرسي بيوجعني', 'dentistry'], ['دكتور سنان', 'dentistry'], ['تنضيف جير', 'dentistry'],
  ['food allergy', 'allergy_immunology'], ['حساسية', 'allergy_immunology'],
  ['stutter', 'audiology'], ['جلسات تخاطب', 'audiology'],
  ['stomach reflux', 'gastroenterology'], ['القولون العصبي', 'gastroenterology'], ['اسهال', 'gastroenterology'],
  ['hernia', 'general_surgery'], ['المرارة', 'general_surgery'],
  ['migraine', 'neurology'], ['صداع نصفي', 'neurology'], ['تنميل في ايدي', 'neurology'],
  ['weight loss diet', 'nutrition'], ['عايز اخس', 'nutrition'],
  ['chronic cough', 'pulmonology'], ['كحة وضيق تنفس', 'pulmonology'],
  ['mri scan', 'radiology'], ['سونار على البطن', 'radiology'],
  ['varicose veins', 'vascular_surgery'], ['دوالي الساقين', 'vascular_surgery'],
  ['physiotherapy session', 'physiotherapy'], ['علاج طبيعي', 'physiotherapy'],
  ['nose job', 'plastic_surgery'], ['شفط دهون', 'plastic_surgery'],
  ['diabetes endocrinologist', 'diabetes_endocrinology'], ['الغدة الدرقية', 'diabetes_endocrinology'],
];

/** Written before the keyword map was tuned and never used to tune it: the honest figure for queries the map has not seen. */
export const HELD_OUT_QUERIES: ReadonlyArray<readonly [query: string, expected: SpecialtyCode]> = [
  ['itchy skin', 'dermatology'], ['فطريات في الرجل', 'dermatology'], ['vaccination for my infant', 'paediatrics'], ['تطعيم الرضيع', 'paediatrics'],
  ['irregular periods', 'obgyn'], ['تكيس مبايض', 'obgyn'], ['sprained shoulder', 'orthopaedics'], ['خشونة في الركبة', 'orthopaedics'],
  ['blocked nose', 'ent'], ['طنين في الأذن', 'ent'], ['dental cleaning', 'dentistry'], ['تقويم الأسنان', 'dentistry'],
  ['panic attacks', 'psychiatry'], ['red eye', 'ophthalmology'], ['كشف نظر', 'ophthalmology'], ['burning urine', 'urology'],
  ['constipation', 'gastroenterology'], ['انتفاخ وإمساك', 'gastroenterology'], ['shortness of breath', 'pulmonology'], ['ضيق في التنفس', 'pulmonology'],
  ['numbness in hands', 'neurology'], ['ultrasound', 'radiology'], ['أشعة رنين', 'radiology'], ['gout', 'rheumatology'],
];
