/**
 * French and Spanish copy of every Kiorly-owned notification template (W2-MP-CONTENT, programme KIORLY_I18N_FR_ES). One row per NotifyKind, so adding a kind to
 * templates.ts without its French and Spanish text fails the build (the type is exhaustive).
 *
 * STATUS: MACHINE_DRAFT, written from the English source with the glossary and style guides of the programme (formal vous and usted, no clinical wording added).
 * Critical wording (financial, consent, clinical) is NEEDS_NATIVE_REVIEW: a native reviewer AND the domain owner must sign it; until then the layer sends the
 * approved English or Arabic source and marks the message as not in the requested language. Nothing here is sent: fr and es stay off for messaging
 * (platform.i18n_fr / platform.i18n_es are ON by default since contracts 2.5.0 but only make the language selectable; I18N_MESSAGING_FR_ES stays OFF) and a
 * MACHINE_DRAFT is never sent whatever the switches say.
 *
 * Typography for messages: plain ASCII space before `:` `?` `!` and a straight apostrophe, not the NBSP and typographic apostrophe of the UI style guide. The same text rides
 * on SMS, push, WhatsApp, e-mail and the inbox; U+00A0, U+202F and U+2019 are not in the GSM-7 alphabet and would force UCS-2 (70 characters a segment) on SMS for no
 * gain. This is a recorded deviation for native review, not an oversight. Placeholders are copied from the English text and checked by the template tests.
 */
import { messageClassOf, TEMPLATES, type NotifyKind } from './templates';
import { registerContentSources } from '../content-i18n/content-i18n-sources-public';
import type { SourceItem } from '../content-i18n/content-i18n-sources-public';
import { PATIENT_NOTICE_COPY } from '../common/patient-notice.templates';

export interface NotifyCopy { fr: string; es: string }

export const NOTIFY_COPY: Record<NotifyKind, NotifyCopy> = {
  BOOKING_CONFIRMED: { fr: 'Votre rendez-vous avec {doctor} est confirmé : {time}.', es: 'Su cita con {doctor} está confirmada: {time}.' },
  BOOKING_PENDING_CLINIC: { fr: 'Votre demande de rendez-vous avec {doctor} attend la confirmation du cabinet.', es: 'Su solicitud de cita con {doctor} está pendiente de confirmación por parte de la clínica.' },
  BOOKING_CHANGED: { fr: 'Votre rendez-vous avec {doctor} a été déplacé : {time}.', es: 'Su cita con {doctor} se ha cambiado: {time}.' },
  BOOKING_CANCELLED: { fr: 'Votre rendez-vous avec {doctor} a été annulé.', es: 'Su cita con {doctor} ha sido cancelada.' },
  BOOKING_CANCELLED_BY_CLINIC: { fr: "L'établissement a annulé votre rendez-vous avec {doctor}. L'acompte éventuel est remboursé automatiquement. Autres options : {alternatives}", es: 'La clínica canceló su cita con {doctor}. El anticipo, si lo hubo, se reembolsa automáticamente. Alternativas: {alternatives}' },
  PROVIDER_UNAVAILABLE: { fr: 'Votre rendez-vous avec {doctor} le {time} pourrait ne pas avoir lieu comme prévu. Ouvrez Kiorly pour choisir un nouveau créneau dans le même cabinet ou avec un autre médecin, ou pour annuler avec remboursement de votre acompte.', es: 'Es posible que su cita con {doctor} del {time} no se realice según lo previsto. Abra Kiorly para elegir un nuevo horario en la misma clínica o con otro médico, o para cancelar y recibir el reembolso de su anticipo.' },
  BOOKING_EXPIRED: { fr: 'Votre demande de rendez-vous avec {doctor} a expiré.', es: 'Su solicitud de cita con {doctor} ha caducado.' },
  REMINDER_24H: { fr: 'Rappel : rendez-vous avec {doctor} demain ({time}).', es: 'Recordatorio: cita con {doctor} mañana ({time}).' },
  REMINDER_2H: { fr: 'Rappel : rendez-vous avec {doctor} dans 2 heures ({time}).', es: 'Recordatorio: cita con {doctor} dentro de 2 horas ({time}).' },
  REVIEW_INVITATION: { fr: "Comment s'est passé votre rendez-vous avec {doctor} ? Donnez votre avis.", es: '¿Cómo fue su cita con {doctor}? Deje su opinión.' },
  WAITLIST_OFFER: { fr: "Un créneau s'est libéré avec {doctor} : {time}. Ouvrez Kiorly pour en profiter avant {until}.", es: 'Se ha liberado un horario con {doctor}: {time}. Abra Kiorly para reservarlo antes de {until}.' },
  FOLLOW_UP_DUE: { fr: 'Il est temps de planifier votre suivi. Ouvrez Kiorly pour prendre rendez-vous.', es: 'Es el momento de su consulta de seguimiento. Abra Kiorly para reservar su cita.' },
  RECORD_SHARED: { fr: 'Un nouveau document de votre cabinet est disponible dans votre espace sécurisé Kiorly.', es: 'Hay un nuevo documento de su clínica en su espacio seguro de Kiorly.' },
  PHARMACY_ORDER_READY: { fr: 'Votre commande de pharmacie est prête.', es: 'Su pedido de la farmacia está listo.' },
  PHARMACY_ORDER_OUT_FOR_DELIVERY: { fr: 'Votre commande de pharmacie est en cours de livraison.', es: 'Su pedido de la farmacia está en camino.' },
  PHARMACY_ORDER_PARTIAL_REFUND: { fr: "La pharmacie n'a pu préparer qu'une partie de votre commande. Le montant de {amount} est remboursé automatiquement ; ouvrez la commande pour le détail du remboursement.", es: 'La farmacia solo pudo preparar una parte de su pedido. Se reembolsa automáticamente {amount}; abra el pedido para ver el detalle del reembolso.' },
  PHARMACY_ORDER_DISPENSED: { fr: 'Votre commande de pharmacie vous a été remise.', es: 'Su pedido de la farmacia le ha sido entregado.' },
  PHARMACY_ORDER_REJECTED: { fr: "La pharmacie n'a pas pu traiter votre commande. Le remboursement est automatique.", es: 'La farmacia no pudo atender su pedido. El reembolso es automático.' },
  LAB_BOOKING_CONFIRMED: { fr: 'Votre rendez-vous au laboratoire est confirmé : {time}.', es: 'Su cita en el laboratorio está confirmada: {time}.' },
  LAB_RESULT_RELEASED: { fr: "Votre compte rendu d'analyses est disponible dans votre espace sécurisé Kiorly.", es: 'Su informe de laboratorio está disponible en su espacio seguro de Kiorly.' },
  LAB_REPORT_WITHDRAWN: { fr: "Le laboratoire a retiré un compte rendu de votre espace sécurisé Kiorly. Ne vous y fiez pas. Ouvrez Kiorly pour plus de détails.", es: 'El laboratorio retiró un informe de su espacio seguro de Kiorly. No se base en él. Abra Kiorly para ver los detalles.' },
  LAB_ORDER_ISSUED: { fr: "Votre médecin vous a envoyé une demande d'analyse. Ouvrez Kiorly pour choisir un laboratoire.", es: 'Su médico le ha enviado una orden de laboratorio. Abra Kiorly para elegir un laboratorio.' },
  IMAGING_REFERRAL_RECEIVED: { fr: "Votre médecin vous a adressé pour un examen d'imagerie. Ouvrez Kiorly pour choisir un centre et prendre rendez-vous.", es: 'Su médico le ha enviado una derivación para un estudio de imagen. Abra Kiorly para elegir un centro y reservar su cita.' },
  IMAGING_BOOKING_CANCELLED: { fr: "Votre rendez-vous d'imagerie a été annulé, car votre médecin a modifié ou retiré la demande. Ouvrez Kiorly pour connaître la suite.", es: 'Su cita de imagen fue cancelada porque su médico modificó o retiró la derivación. Abra Kiorly para ver cómo continuar.' },
  IMAGING_REPORT_RELEASED: { fr: "Votre compte rendu d'imagerie est disponible. Votre médecin le passera en revue avec vous.", es: 'Su informe de imagen ya está disponible. Su médico lo revisará con usted.' },
  TELE_SESSION_READY: { fr: 'Votre téléconsultation avec {doctor} est prête. Vous pouvez la rejoindre.', es: 'Su teleconsulta con {doctor} está lista. Ya puede unirse.' },
  HOME_VISIT_ASSIGNED: { fr: "{assignee} se rendra chez vous pour votre rendez-vous avec {doctor}. Ouvrez Kiorly pour voir sa photo et son badge avant son arrivée.", es: '{assignee} le visitará para su cita con {doctor}. Abra Kiorly para ver su foto y su credencial antes de su llegada.' },
  HOME_VISIT_EN_ROUTE: { fr: 'Votre visite avec {doctor} est en route. Environ {minutes} min (estimation).', es: 'Su visita con {doctor} va en camino. Unos {minutes} min (estimación).' },
  HOME_VISIT_ABORTED: { fr: "Votre visite à domicile avec {doctor} a été interrompue pour des raisons de sécurité. Il ne s'agit pas d'une absence et rien ne vous est facturé. Notre équipe vous contactera au sujet de tout acompte.", es: 'Su visita a domicilio con {doctor} se interrumpió por motivos de seguridad. No se considera una inasistencia y no se le cobra nada. Nuestro equipo se pondrá en contacto con usted sobre cualquier anticipo.' },
  HOME_VISIT_FAMILY_INVITE: { fr: "{patient} a partagé avec vous l'état d'une visite à domicile. Suivez-la ici : {link} (répondez STOP pour arrêter).", es: '{patient} ha compartido con usted el estado de una visita a domicilio. Sígala aquí: {link} (responda STOP para dejar de recibir mensajes).' },
  HOME_VISIT_FAMILY_UPDATE: { fr: 'Mise à jour de la visite de {patient} : {status}. {link}', es: 'Actualización de la visita de {patient}: {status}. {link}' },
  CARE_PLAN_CONFIRMED: { fr: 'Votre plan de soins avec {doctor} est confirmé. Visites planifiées : {count}.', es: 'Su plan de atención con {doctor} está confirmado. Visitas programadas: {count}.' },
  OPS_LEAD_ALERT: { fr: 'Nouveau contact partenaire Kiorly : {org} ({kindLabel}). Ouvrez Ops > Contacts partenaires.', es: 'Nuevo contacto de socio de Kiorly: {org} ({kindLabel}). Abra Ops > Contactos de socios.' },
  RX_CANCELLED: { fr: "Votre cabinet a annulé un document de votre espace sécurisé Kiorly. Ne l'utilisez pas. Ouvrez Kiorly pour plus de détails.", es: 'Su clínica anuló un documento de su espacio seguro de Kiorly. No lo utilice. Abra Kiorly para ver los detalles.' },
  RX_SUPERSEDED: { fr: "Votre cabinet a remplacé un document de votre espace sécurisé Kiorly par une version plus récente. N'utilisez pas l'ancien. Ouvrez Kiorly pour plus de détails.", es: 'Su clínica reemplazó un documento de su espacio seguro de Kiorly por uno más reciente. No utilice el anterior. Abra Kiorly para ver los detalles.' },
  RX_PHARMACY_CHOSEN: { fr: "Le document de votre cabinet sera envoyé à {pharmacy}. Vous pouvez changer de pharmacie dans Kiorly tant que rien n'a été remis.", es: 'El documento de su clínica se enviará a {pharmacy}. Puede cambiar de farmacia en Kiorly mientras no se haya entregado nada.' },
  RX_PHARMACY_CHANGED: { fr: "Vous avez choisi {pharmacy} pour le document de votre cabinet. La pharmacie précédente a été informée de ne pas donner suite.", es: 'Ha cambiado la farmacia de su documento clínico a {pharmacy}. Se ha avisado a la farmacia anterior de que no continúe.' },
  RECALL_REPEAT_CARE: { fr: 'Une étape de soins est à prévoir avec votre prestataire. Ouvrez Kiorly pour la consulter.', es: 'Tiene un paso de atención pendiente con su prestador. Abra Kiorly para verlo.' },
  RECALL_VACCINATION: { fr: 'Un rappel est à traiter. Ouvrez Kiorly pour le consulter.', es: 'Tiene un recordatorio pendiente. Abra Kiorly para verlo.' },
  RECALL_MISSED_VISIT: { fr: "Votre rendez-vous n'a pas eu lieu. Ouvrez Kiorly pour choisir un nouveau créneau. Vous pouvez désactiver ces rappels dans l'application.", es: 'Su cita no se pudo realizar. Abra Kiorly para elegir un nuevo horario. Puede desactivar estos recordatorios en la aplicación.' },
  DEPOSIT_REFUNDED: { fr: 'Votre acompte a été remboursé.', es: 'Su anticipo ha sido reembolsado.' },
  // lifecycle (growth) kinds
  WELCOME: { fr: 'Bienvenue sur Kiorly. Votre compte est prêt.', es: 'Le damos la bienvenida a Kiorly. Su cuenta está lista.' },
  BOOKING_RECOVERY: { fr: "Une demande de rendez-vous n'est pas terminée. Ouvrez Kiorly pour la finaliser.", es: 'Tiene una solicitud de cita sin completar. Abra Kiorly para finalizarla.' },
  DEPOSIT_PENDING_FOLLOWUP: { fr: "Votre demande de rendez-vous du {time} attend le paiement de l'acompte.", es: 'Su solicitud de cita del {time} está pendiente del pago del anticipo.' },
  FEEDBACK_REMINDER: { fr: "Votre avis aide les autres à choisir. Dites-nous comment s'est passé votre rendez-vous.", es: 'Su opinión ayuda a otras personas a elegir. Cuéntenos cómo fue su cita.' },
  REENGAGE_DORMANT: { fr: 'Cela fait un moment. Trouvez un prestataire près de chez vous sur Kiorly.', es: 'Ha pasado un tiempo. Encuentre un prestador cerca de usted en Kiorly.' },
  REFERRAL_INVITE_CARD: { fr: "Connaissez-vous quelqu'un qui pourrait utiliser Kiorly ? Votre lien d'invitation est dans votre compte.", es: '¿Conoce a alguien que podría usar Kiorly? Su enlace de invitación está en su cuenta.' },
  REFERRAL_NUDGE: { fr: "Connaissez-vous quelqu'un qui pourrait utiliser Kiorly ? Partagez votre invitation.", es: '¿Conoce a alguien que podría usar Kiorly? Comparta su invitación.' },
  REWARD_ISSUED: { fr: 'Vous avez reçu une récompense sur Kiorly. Elle est visible dans vos récompenses.', es: 'Ha recibido una recompensa en Kiorly. Puede verla en sus recompensas.' },
  REWARD_REDEEMED: { fr: 'Votre récompense a été utilisée pour votre rendez-vous.', es: 'Su recompensa se utilizó en su cita.' },
  REWARD_REVERSED: { fr: 'Une récompense de votre compte a été annulée, car le rendez-vous associé a changé.', es: 'Se anuló una recompensa de su cuenta porque la cita asociada cambió.' },
  REWARD_EXPIRING: { fr: "Une de vos récompenses expire le {date}.", es: 'Una de sus recompensas vence el {date}.' },
  FAMILY_ONBOARDING_CARD: { fr: 'Vous pouvez ajouter des proches à votre compte Kiorly.', es: 'Puede añadir a sus familiares a su cuenta de Kiorly.' },
  FAMILY_ONBOARDING: { fr: 'Vous pouvez ajouter des proches à votre compte Kiorly.', es: 'Puede añadir a sus familiares a su cuenta de Kiorly.' },
  NEW_DEVICE_NOTICE: { fr: "Votre compte Kiorly a été ouvert sur un nouvel appareil. Si ce n'était pas vous, modifiez votre mode de connexion.", es: 'Se abrió su cuenta de Kiorly en un nuevo dispositivo. Si no fue usted, cambie su método de inicio de sesión.' },
  ...PATIENT_NOTICE_COPY, // V7-I additive: the nine patient service notices
};

/**
 * Critical wording (the contract's `financial`, `consent` and `clinical` domains, critical-keys.json tokens): refunds, deposits, rewards, sharing and opt-out wording,
 * and every clinical message. These stay NEEDS_NATIVE_REVIEW and are not rendered in French or Spanish until NATIVE_CRITICAL_APPROVED.
 */
const FINANCIAL: ReadonlySet<string> = new Set(['BOOKING_CANCELLED_BY_CLINIC', 'PROVIDER_UNAVAILABLE', 'PHARMACY_ORDER_PARTIAL_REFUND', 'PHARMACY_ORDER_REJECTED', 'HOME_VISIT_ABORTED', 'DEPOSIT_REFUNDED', 'DEPOSIT_PENDING_FOLLOWUP', 'REWARD_ISSUED', 'REWARD_REDEEMED', 'REWARD_REVERSED', 'REWARD_EXPIRING']);
const CONSENT: ReadonlySet<string> = new Set(['HOME_VISIT_FAMILY_INVITE', 'HOME_VISIT_FAMILY_UPDATE', 'RECALL_MISSED_VISIT', 'REENGAGE_DORMANT', 'REFERRAL_NUDGE', 'FAMILY_ONBOARDING']);
const CLINICAL_EXTRA: ReadonlySet<string> = new Set(['PHARMACY_ORDER_DISPENSED']);

export type NotifyDomain = 'messaging' | 'financial' | 'consent' | 'clinical';
export function notifyDomainOf(kind: string): NotifyDomain {
  if (FINANCIAL.has(kind)) return 'financial';
  if (CONSENT.has(kind)) return 'consent';
  if (messageClassOf(kind) === 'CLINICAL' || CLINICAL_EXTRA.has(kind)) return 'clinical';
  return 'messaging';
}

/** Every translatable field of every notification template, for the content layer (backfill, stale detection, preview, authoring). */
export function notifySourceItems(): SourceItem[] {
  // a kind registered at runtime (a growth or test template) has no fr/es copy yet: it is simply not translatable, never an error
  return (Object.keys(TEMPLATES) as NotifyKind[]).filter((kind) => NOTIFY_COPY[kind]).map((kind) => {
    const t = TEMPLATES[kind];
    const domain = notifyDomainOf(kind);
    const critical = domain !== 'messaging';
    const review = critical ? 'NEEDS_NATIVE_REVIEW' as const : 'MACHINE_DRAFT' as const;
    // Meta approval is a vendor step nothing here performs: the WhatsApp body of every fr and es template is recorded as pending
    return {
      entity: 'NOTIFY_TEMPLATE' as const, entityKey: kind, field: 'text', en: t.en, ar: t.ar, domain, kind: 'plain' as const, maxLength: 600,
      channels: ['SMS', 'EMAIL', 'WHATSAPP', 'PUSH', 'INAPP'],
      fr: { text: NOTIFY_COPY[kind].fr, review, vendorStatus: 'VENDOR_APPROVAL_PENDING' as const },
      es: { text: NOTIFY_COPY[kind].es, review, vendorStatus: 'VENDOR_APPROVAL_PENDING' as const },
    };
  });
}

registerContentSources('NOTIFY_TEMPLATE', notifySourceItems);
