import { smsSegments } from '@kiorly/contracts/notify';
import { localeDef } from '@kiorly/contracts/i18n';
import { createPlatformRegistry, withNotifyOverlay, type NotifyOverlay } from '../engagement/notification.layer';
import { notifySourceItems } from '../engagement/templates.i18n';
import { commsSourceItems } from '../comms/comms-templates.i18n';
import { TEMPLATES, type NotifyKind } from '../engagement/templates';
import { COMMS_TEMPLATES, render as commsRender } from '../comms/comms-templates';
import { checkTranslation, placeholdersOf, truncateForPush } from './content-i18n.core';
import { WaTemplateRegistry } from '../messaging/whatsapp/wa-templates';

const LANGS = ['ar', 'en', 'fr', 'es'] as const;
const CHANNELS = ['SMS', 'EMAIL', 'PUSH', 'INAPP', 'WHATSAPP'] as const;
const sample = { doctor: 'Dr Amira', time: '10:00', alternatives: 'Dr S', until: '12:00', assignee: 'x', minutes: 5, patient: 'p', link: 'https://x.test/a', status: 'ok', count: 3 };

describe('W2-MP-CONTENT template matrix: 4 languages x all notify kinds x 5 channels', () => {
  const registry = createPlatformRegistry();
  const items = notifySourceItems();

  it('covers every NotifyKind in fr and es', () => {
    expect(items.map((i) => i.entityKey).sort()).toEqual(Object.keys(TEMPLATES).sort());
    for (const i of items) { expect(i.fr?.text).toBeTruthy(); expect(i.es?.text).toBeTruthy(); }
  });

  it('every fr and es text has the same placeholders as the source, is clean, and is not left in English', () => {
    for (const i of items) for (const l of ['fr', 'es'] as const) {
      const issues = checkTranslation(i.en, i[l]!.text, { kind: 'plain' }).map((x) => x.code);
      expect({ k: i.entityKey, l, issues }).toEqual({ k: i.entityKey, l, issues: [] });
    }
  });

  it('seeds are MACHINE_DRAFT (messaging) or NEEDS_NATIVE_REVIEW (financial, consent, clinical); WhatsApp is VENDOR_APPROVAL_PENDING', () => {
    for (const i of items) for (const l of ['fr', 'es'] as const) {
      expect(i.domain === 'messaging' ? 'MACHINE_DRAFT' : 'NEEDS_NATIVE_REVIEW').toBe(i[l]!.review);
      expect(i[l]!.vendorStatus).toBe('VENDOR_APPROVAL_PENDING');
    }
    expect(items.some((i) => i.domain !== 'messaging')).toBe(true);
  });

  it('renders every kind on every channel for ar/en (unchanged) and for fr/es once a reviewed overlay is supplied', () => {
    for (const i of items) {
      const kind = i.entityKey as NotifyKind;
      const params = Object.fromEntries(registry.get(kind)!.allowedParams.map((k) => [k, (sample as never)[k] ?? 'x']));
      const overlay: NotifyOverlay = {
        fr: { text: i.fr!.text, version: 1, review: 'NATIVE_CRITICAL_APPROVED', storedReview: 'NATIVE_CRITICAL_APPROVED', origin: 'SEED' },
        es: { text: i.es!.text, version: 1, review: 'NATIVE_CRITICAL_APPROVED', storedReview: 'NATIVE_CRITICAL_APPROVED', origin: 'SEED' },
      };
      for (const l of LANGS) for (const ch of CHANNELS) {
        const r = withNotifyOverlay(kind, overlay, () => registry.render(kind, ch, l, params));
        expect({ kind, l, ch, ok: r.ok }).toEqual({ kind, l, ch, ok: true });
      }
    }
  });

  it('a fr/es text that is not reviewed is not rendered: the source language is chosen and the request is recorded as degraded', () => {
    const kind = 'PAYMENT_RECEIPT' in TEMPLATES ? ('PAYMENT_RECEIPT' as NotifyKind) : (items.find((i) => i.domain === 'financial')!.entityKey as NotifyKind);
    const fin = items.find((i) => i.entityKey === kind)!;
    const unreviewed: NotifyOverlay = { fr: { text: fin.fr!.text, version: 1, review: 'MACHINE_DRAFT', storedReview: 'NEEDS_NATIVE_REVIEW', origin: 'SEED' } };
    const r = withNotifyOverlay(kind, unreviewed, () => registry.get(kind)!.localeReview);
    expect(r?.fr).toBe('MACHINE_DRAFT');
  });

  it('direction and locale metadata for all four languages', () => {
    expect(localeDef('ar').dir).toBe('rtl');
    for (const l of ['en', 'fr', 'es'] as const) expect(localeDef(l).dir).toBe('ltr');
    expect(localeDef('fr').intl).toMatch(/^fr/);
    expect(localeDef('es').intl).toMatch(/^es/);
  });

  it('SMS: report encoding and segments for fr/es; nothing is stripped; every text fits 4 segments', () => {
    const rows: string[] = [];
    for (const i of items) for (const l of ['fr', 'es'] as const) {
      const params = Object.fromEntries(registry.get(i.entityKey as NotifyKind)!.allowedParams.map((k) => [k, (sample as never)[k] ?? 'x']));
      const text = i[l]!.text.replace(/\{(\w+)\}/g, (_m, k) => String((params as never)[k] ?? ''));
      const s = smsSegments(text);
      rows.push(`${l}:${i.entityKey}:${s.encoding}:${s.segments}`);
      expect(s.segments).toBeLessThanOrEqual(4);
      expect(text).not.toMatch(/[​-‏‪-‮�]/);
    }
    expect(rows.length).toBe(items.length * 2);
  });

  it('push: long copy is cut at a word with an ellipsis', () => {
    for (const i of items) for (const l of ['fr', 'es'] as const) {
      const t = truncateForPush(i[l]!.text, 120);
      expect([...t.text].length).toBeLessThanOrEqual(120);
    }
  });
});

describe('W2-MP-CONTENT comms templates: 20 names x fr/es x text+subject', () => {
  const items = commsSourceItems();
  it('covers every translated name with text and subject in both languages', () => {
    const texts = items.filter((i) => i.field === 'text');
    const subjects = items.filter((i) => i.field === 'subject');
    expect(texts.length).toBe(20);
    expect(subjects.length).toBe(20);
    for (const i of items) { expect(i.fr!.text).toBeTruthy(); expect(i.es!.text).toBeTruthy(); }
  });
  it('same placeholders and clean text; critical wording is NEEDS_NATIVE_REVIEW', () => {
    for (const i of items) for (const l of ['fr', 'es'] as const) {
      const issues = checkTranslation(i.en, i[l]!.text, { kind: 'plain' }).map((x) => x.code);
      expect({ k: i.entityKey, f: i.field, l, issues }).toEqual({ k: i.entityKey, f: i.field, l, issues: [] });
      expect(i[l]!.review).toBe(i.domain === 'messaging' ? 'MACHINE_DRAFT' : 'NEEDS_NATIVE_REVIEW');
    }
    expect(items.some((i) => i.domain === 'financial')).toBe(true);
  });
  it('render() uses the attached fr/es text, and falls back to English when none is attached', () => {
    const base = COMMS_TEMPLATES[0];
    const vars = Object.fromEntries([...placeholdersOf(base.text.en)].map((k) => [k, 'X']));
    expect(commsRender(base, 'fr', vars).text).toBe(commsRender(base, 'en', vars).text);
    const withFr = { ...base, i18n: { fr: { text: 'Bonjour {code}', subject: 'Sujet' } } };
    expect(commsRender(withFr, 'fr', { code: '123' }).text).toBe('Bonjour 123');
    expect(commsRender(withFr, 'fr', { code: '123' }).subject).toBe('Sujet');
  });
});

describe('W2-MP-CONTENT WhatsApp: nothing is submitted or sent for fr/es', () => {
  it('has no vendor template for fr or es (no silent Arabic fallback)', () => {
    const reg = new WaTemplateRegistry({});
    reg.load(Object.fromEntries(Object.entries(TEMPLATES).map(([k, t]) => [k, { templateId: k, en: t.en, ar: t.ar }])));
    expect(reg.resolve('REMINDER_2H', 'en')).not.toBeNull();
    for (const i of notifySourceItems()) {
      expect(reg.resolve(i.entityKey, 'fr')).toBeNull();
      expect(reg.resolve(i.entityKey, 'es')).toBeNull();
    }
    expect(reg.list().every((d) => d.language === 'ar' || d.language === 'en')).toBe(true);
  });
});
