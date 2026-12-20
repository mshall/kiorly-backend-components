/**
 * French and Spanish copy of the hub's Kiorly-owned communication templates (ADR-101 registry; W2-MP-CONTENT, programme KIORLY_I18N_FR_ES).
 *
 * One entry per template NAME (`otp`, `receipt`, ...): the same text applies to every product prefix (`clinic.otp`, `pharmacy.otp`, ...), exactly as the English and Arabic
 * text does, so there are twenty records here instead of one hundred and forty. A product-specific override is a row whose entityKey is the full key; the exact key wins.
 *
 * STATUS: MACHINE_DRAFT. Financial, clinical and consent wording is NEEDS_NATIVE_REVIEW and is not rendered in French or Spanish until NATIVE_CRITICAL_APPROVED (the hub then
 * sends the approved English or Arabic source and records that it did). Nothing is sent from here. Variable syntax is the registry's: `{name}`, `{name? text}`.
 * Typography for messages: plain space before `:` and `?`, straight apostrophe (GSM-7 friendly; see engagement/templates.i18n.ts).
 */
import { registerContentSources } from '../content-i18n/content-i18n-sources-public';
import type { SourceItem } from '../content-i18n/content-i18n-sources-public';
import { COMMS_TEMPLATES } from './comms-templates';

interface Copy { fr: { text: string; subject: string }; es: { text: string; subject: string }; domain: 'messaging' | 'financial' | 'consent' | 'clinical' }

/** Keyed by the template name (the part after the product prefix). */
export const COMMS_COPY: Record<string, Copy> = {
  otp: { domain: 'messaging',
    fr: { text: 'Votre code de vérification est {code}. Ne le communiquez à personne.', subject: 'Votre code de vérification' },
    es: { text: 'Su código de verificación es {code}. No lo comparta con nadie.', subject: 'Su código de verificación' } },
  account_security: { domain: 'messaging',
    fr: { text: "Une modification de sécurité a été effectuée sur votre compte{at? le {at}}. Si ce n'était pas vous, contactez l'assistance.", subject: 'Alerte de sécurité du compte' },
    es: { text: 'Se realizó un cambio de seguridad en su cuenta{at? el {at}}. Si no fue usted, comuníquese con el servicio de asistencia.', subject: 'Aviso de seguridad de la cuenta' } },
  appointment_confirmation: { domain: 'messaging',
    fr: { text: 'Votre rendez-vous chez {org}{clinician? avec {clinician}} est confirmé le {date} à {time}.', subject: 'Rendez-vous confirmé' },
    es: { text: 'Su cita en {org}{clinician? con {clinician}} está confirmada para el {date} a las {time}.', subject: 'Cita confirmada' } },
  appointment_reminder: { domain: 'messaging',
    fr: { text: 'Rappel : votre rendez-vous chez {org}{clinician? avec {clinician}} a lieu le {date} à {time}.', subject: 'Rappel de rendez-vous' },
    es: { text: 'Recordatorio: su cita en {org}{clinician? con {clinician}} es el {date} a las {time}.', subject: 'Recordatorio de cita' } },
  appointment_change: { domain: 'messaging',
    fr: { text: "Votre rendez-vous chez {org} a été modifié{date? pour le {date}}{time? à {time}}. Ouvrez l'application pour plus de détails.", subject: 'Rendez-vous modifié' },
    es: { text: 'Su cita en {org} ha cambiado{date? al {date}}{time? a las {time}}. Abra la aplicación para ver los detalles.', subject: 'Cita modificada' } },
  waitlist_offer: { domain: 'messaging',
    fr: { text: "Un créneau s'est libéré chez {org} le {date} à {time}. Ouvrez l'application pour le réserver.", subject: 'Un créneau est disponible' },
    es: { text: 'Se ha liberado un horario en {org} el {date} a las {time}. Abra la aplicación para reservarlo.', subject: 'Hay un horario disponible' } },
  result_ready: { domain: 'clinical',
    fr: { text: "Un résultat de {org} est disponible. Ouvrez l'application pour le consulter en toute sécurité.", subject: 'Votre résultat est disponible' },
    es: { text: 'Hay un resultado de {org} disponible. Abra la aplicación para verlo de forma segura.', subject: 'Su resultado está disponible' } },
  order_update: { domain: 'messaging',
    fr: { text: "Votre commande auprès de {org} a été mise à jour. Ouvrez l'application pour plus de détails.", subject: 'Mise à jour de la commande' },
    es: { text: 'Hay una actualización de su pedido en {org}. Abra la aplicación para ver los detalles.', subject: 'Actualización del pedido' } },
  prescription_update: { domain: 'clinical',
    fr: { text: "Une mise à jour concerne votre ordonnance chez {org}. Ouvrez l'application pour plus de détails.", subject: "Mise à jour de l'ordonnance" },
    es: { text: 'Hay una actualización sobre su receta en {org}. Abra la aplicación para ver los detalles.', subject: 'Actualización de la receta' } },
  safety_alert: { domain: 'clinical',
    fr: { text: 'Urgent : {org} requiert votre attention immédiate. Ouvrez le tableau de bord.', subject: 'Alerte urgente' },
    es: { text: 'Urgente: {org} requiere su atención de inmediato. Abra el panel de control.', subject: 'Alerta urgente' } },
  staff_alert: { domain: 'messaging',
    fr: { text: '{org} : éléments en attente : {count}.', subject: 'Éléments en attente' },
    es: { text: '{org}: elementos en espera: {count}.', subject: 'Elementos en espera' } },
  receipt: { domain: 'financial',
    fr: { text: 'Reçu de {org} : {money}{date? en date du {date}}. Merci.', subject: 'Votre reçu' },
    es: { text: 'Recibo de {org}: {money}{date? del {date}}. Gracias.', subject: 'Su recibo' } },
  payment_reminder: { domain: 'financial',
    fr: { text: 'Rappel de {org} : un paiement{money? de {money}} arrive à échéance{date? le {date}}.', subject: 'Rappel de paiement' },
    es: { text: 'Recordatorio de {org}: vence un pago{money? de {money}}{date? el {date}}.', subject: 'Recordatorio de pago' } },
  recall_reminder: { domain: 'clinical',
    fr: { text: "Il est temps de planifier votre bilan chez {org}. Prenez rendez-vous dans l'application.", subject: 'Il est temps de prendre rendez-vous' },
    es: { text: 'Es hora de su control en {org}. Reserve su cita en la aplicación.', subject: 'Es hora de su control' } },
  family_update: { domain: 'consent',
    fr: { text: "Mise à jour de {org} concernant un proche{date? le {date}}{time? à {time}}. Ouvrez l'application pour plus de détails.", subject: 'Information concernant un proche' },
    es: { text: 'Actualización de {org} sobre un familiar{date? el {date}}{time? a las {time}}. Abra la aplicación para ver los detalles.', subject: 'Novedad sobre un familiar' } },
  review_invitation: { domain: 'messaging',
    fr: { text: "Comment s'est passé votre rendez-vous chez {org} ?{link? Donnez votre avis ici : {link}}{nolink? Donnez votre avis dans l'application.}", subject: 'Donnez votre avis' },
    es: { text: '¿Cómo fue su visita a {org}?{link? Comparta su valoración aquí: {link}}{nolink? Comparta su valoración en la aplicación.}', subject: 'Valore su visita' } },
  supplier_order: { domain: 'messaging',
    fr: { text: "{org} vous a envoyé le document {reference}{date? pour une livraison le {date}}.{link? Consultez-le ici (lecture seule, lien temporaire) : {link}}{nolink? Veuillez ouvrir votre portail fournisseur ou vos e-mails pour plus de détails.}", subject: 'Nouveau document {reference}' },
    es: { text: '{org} le envió el documento {reference}{date? para entrega el {date}}.{link? Consúltelo aquí (solo lectura, caduca): {link}}{nolink? Abra su portal de proveedores o su correo electrónico para ver los detalles.}', subject: 'Nuevo documento {reference}' } },
  fi_briefing_daily: { domain: 'messaging',
    fr: { text: "Votre synthèse d'activité quotidienne pour {org} est prête{date? ({date})}.{link? Ouvrez-la ici : {link}}{nolink? Ouvrez le tableau de bord pour la lire.}", subject: "Synthèse d'activité quotidienne" },
    es: { text: 'Su resumen diario de actividad de {org} está listo{date? ({date})}.{link? Ábralo aquí: {link}}{nolink? Abra el panel de control para leerlo.}', subject: 'Resumen diario de actividad' } },
  fi_briefing_weekly: { domain: 'messaging',
    fr: { text: "Votre synthèse d'activité hebdomadaire pour {org} est prête{date? ({date})}.{link? Ouvrez-la ici : {link}}{nolink? Ouvrez le tableau de bord pour la lire.}", subject: "Synthèse d'activité hebdomadaire" },
    es: { text: 'Su resumen semanal de actividad de {org} está listo{date? ({date})}.{link? Ábralo aquí: {link}}{nolink? Abra el panel de control para leerlo.}', subject: 'Resumen semanal de actividad' } },
  report_delivery: { domain: 'messaging',
    fr: { text: 'Votre rapport pour {org} est prêt{date? ({date})}.', subject: 'Votre rapport est prêt' },
    es: { text: 'Su informe de {org} está listo{date? ({date})}.', subject: 'Su informe está listo' } },
};

/** `*.otp` for every name: the generic key the content layer resolves a product key to when no product-specific row exists. */
export function commsSourceItems(): SourceItem[] {
  const out: SourceItem[] = [];
  for (const [name, copy] of Object.entries(COMMS_COPY)) {
    const base = COMMS_TEMPLATES.find((t) => t.key.endsWith(`.${name}`));
    if (!base) continue;
    const critical = copy.domain !== 'messaging';
    const review = critical ? 'NEEDS_NATIVE_REVIEW' as const : 'MACHINE_DRAFT' as const;
    // WhatsApp bodies of hub templates go through the hub's approved Meta mapping; fr and es have none, so they are recorded as pending (nothing is submitted)
    out.push({ entity: 'COMMS_TEMPLATE', entityKey: `*.${name}`, field: 'text', en: base.text.en, ar: base.text.ar, domain: copy.domain, kind: 'plain', maxLength: 600, channels: ['SMS', 'EMAIL', 'WHATSAPP', 'PUSH'],
      fr: { text: copy.fr.text, review, vendorStatus: 'VENDOR_APPROVAL_PENDING' }, es: { text: copy.es.text, review, vendorStatus: 'VENDOR_APPROVAL_PENDING' } });
    out.push({ entity: 'COMMS_TEMPLATE', entityKey: `*.${name}`, field: 'subject', en: base.subject.en, ar: base.subject.ar, domain: copy.domain, kind: 'plain', maxLength: 150, channels: ['EMAIL', 'PUSH'],
      fr: { text: copy.fr.subject, review }, es: { text: copy.es.subject, review } });
  }
  return out;
}

registerContentSources('COMMS_TEMPLATE', commsSourceItems);
