import {
  canTransition, checkTranslation, commsKeyCandidates, effectiveMessagingStatus, emailHtml, initialReviewFor, placeholdersOf, renderability, sourceRevision, tagsOf, truncateForPush,
} from './content-i18n.core';

describe('content-i18n core: source revision and staleness', () => {
  it('changes when either source language changes, ignores Unicode composition, and is stable', () => {
    const a = sourceRevision({ en: 'Hello {doctor}', ar: 'مرحبا {doctor}' });
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(sourceRevision({ en: 'Hello {doctor}', ar: 'مرحبا {doctor}' })).toBe(a);
    expect(sourceRevision({ en: 'Hello {doctor}.', ar: 'مرحبا {doctor}' })).not.toBe(a);
    expect(sourceRevision({ en: 'Hello {doctor}', ar: 'أهلا {doctor}' })).not.toBe(a);
    expect(sourceRevision({ en: 'Café' })).toBe(sourceRevision({ en: 'Café' })); // NFC
  });

  it('a stale translation is never renderable, whatever its review status', () => {
    const row = { reviewStatus: 'HUMAN_REVIEWED', domain: 'messaging', sourceRevision: 'aaaa', lifecycle: 'PUBLISHED' };
    expect(renderability(row, 'aaaa')).toEqual({ ok: true });
    expect(renderability(row, 'bbbb')).toEqual({ ok: false, reason: 'STALE' });
    expect(effectiveMessagingStatus(row, 'bbbb')).toBe('MACHINE_DRAFT');
  });
});

describe('content-i18n core: review rules per domain', () => {
  const r = (reviewStatus: string, domain: string) => renderability({ reviewStatus, domain, sourceRevision: 'x', lifecycle: 'PUBLISHED' }, 'x');
  it('messaging needs a human reviewer; a machine draft is never shown', () => {
    expect(r('MACHINE_DRAFT', 'messaging')).toEqual({ ok: false, reason: 'UNREVIEWED' });
    expect(r('HUMAN_REVIEWED', 'messaging')).toEqual({ ok: true });
    expect(r('NATIVE_CRITICAL_APPROVED', 'messaging')).toEqual({ ok: true });
  });
  it('financial, consent, clinical and legal copy needs NATIVE_CRITICAL_APPROVED: NEEDS_NATIVE_REVIEW and HUMAN_REVIEWED are not enough', () => {
    for (const d of ['financial', 'consent', 'clinical', 'legal']) {
      expect(r('NEEDS_NATIVE_REVIEW', d)).toEqual({ ok: false, reason: 'NEEDS_NATIVE_REVIEW' });
      expect(r('MACHINE_DRAFT', d)).toEqual({ ok: false, reason: 'NEEDS_NATIVE_REVIEW' });
      expect(r('HUMAN_REVIEWED', d)).toEqual({ ok: false, reason: 'NEEDS_NATIVE_REVIEW' });
      expect(r('NATIVE_CRITICAL_APPROVED', d)).toEqual({ ok: true });
    }
  });
  it('seo needs HUMAN_REVIEWED (indexable text), ui and marketing may show a machine draft', () => {
    expect(r('MACHINE_DRAFT', 'seo').ok).toBe(false);
    expect(r('HUMAN_REVIEWED', 'seo').ok).toBe(true);
    expect(r('MACHINE_DRAFT', 'ui').ok).toBe(true);
  });
  it('only published rows render', () => {
    expect(renderability({ reviewStatus: 'HUMAN_REVIEWED', domain: 'messaging', sourceRevision: 'x', lifecycle: 'APPROVED' }, 'x')).toEqual({ ok: false, reason: 'NOT_PUBLISHED' });
  });
  it('a fresh machine draft of critical copy is flagged for native review', () => {
    expect(initialReviewFor('financial')).toBe('NEEDS_NATIVE_REVIEW');
    expect(initialReviewFor('messaging')).toBe('MACHINE_DRAFT');
  });
});

describe('content-i18n core: lifecycle', () => {
  it('only moves forward; nothing leaves SUPERSEDED or WITHDRAWN', () => {
    expect(canTransition('DRAFT', 'IN_REVIEW')).toBe(true);
    expect(canTransition('IN_REVIEW', 'APPROVED')).toBe(true);
    expect(canTransition('APPROVED', 'PUBLISHED')).toBe(true);
    expect(canTransition('DRAFT', 'PUBLISHED')).toBe(false); // review cannot be skipped
    expect(canTransition('IN_REVIEW', 'PUBLISHED')).toBe(false);
    expect(canTransition('PUBLISHED', 'SUPERSEDED')).toBe(true);
    expect(canTransition('SUPERSEDED', 'PUBLISHED')).toBe(false);
    expect(canTransition('WITHDRAWN', 'DRAFT')).toBe(false);
  });
});

describe('content-i18n core: translation checks', () => {
  it('requires the same placeholders, including optional ones', () => {
    expect(placeholdersOf('A {doctor} {time? at {time}} {nolink? x}')).toEqual(['doctor', 'nolink', 'time']);
    expect(checkTranslation('Visit with {doctor} at {time}.', 'Rendez-vous avec {doctor} à {time}.')).toEqual([]);
    expect(checkTranslation('Visit with {doctor} at {time}.', 'Rendez-vous avec {doctor}.').map((i) => i.code)).toContain('PLACEHOLDERS');
    expect(checkTranslation('Visit with {doctor}.', 'Rendez-vous avec {docteur}.').map((i) => i.code)).toContain('PLACEHOLDERS');
  });
  it('refuses hidden characters, bidi controls, mojibake, empty text and corrupted characters', () => {
    expect(checkTranslation('Hello', '').map((i) => i.code)).toEqual(['EMPTY']);
    expect(checkTranslation('Hello', 'Bonjour‮').map((i) => i.code)).toContain('HIDDEN_CHARACTERS');
    expect(checkTranslation('Hello', 'Bon​jour').map((i) => i.code)).toContain('HIDDEN_CHARACTERS');
    expect(checkTranslation('Hello', 'Bonjour �').map((i) => i.code)).toContain('REPLACEMENT_CHARACTER');
    expect(checkTranslation('Hello', 'RÃ©servation').map((i) => i.code)).toContain('MOJIBAKE');
    expect(checkTranslation('Hello', 'Bonjour é').map((i) => i.code)).toContain('NOT_NFC');
  });
  it('copies links unchanged and keeps plain text plain', () => {
    expect(checkTranslation('Open https://a.example/x', 'Ouvrez https://a.example/y').map((i) => i.code)).toContain('URLS');
    expect(checkTranslation('Open it', 'Ouvrez <b>ça</b>').map((i) => i.code)).toContain('MARKUP');
  });
  it('html: the tags and their order must match the source', () => {
    const src = '<p>Hello <a href="/x">there</a></p>';
    expect(tagsOf(src)).toEqual(['p', 'a', '/a', '/p']);
    expect(checkTranslation(src, '<p>Bonjour <a href="/x">vous</a></p>', { kind: 'html' })).toEqual([]);
    expect(checkTranslation(src, '<p>Bonjour <script>x()</script></p>', { kind: 'html' }).map((i) => i.code)).toContain('MARKUP');
  });
  it('flags text left in English', () => {
    expect(checkTranslation('Your deposit was refunded.', 'Your deposit was refunded.').map((i) => i.code)).toContain('SAME_AS_SOURCE');
  });
});

describe('content-i18n core: channel helpers', () => {
  it('push: cuts at a word with an ellipsis, never splits an astral character, and reports the cut', () => {
    const long = `${'mot '.repeat(60)}fin`;
    const r = truncateForPush(long, 100);
    expect(r.truncated).toBe(true);
    expect([...r.text].length).toBeLessThanOrEqual(100);
    expect(r.text.endsWith('…')).toBe(true);
    expect(truncateForPush('court').truncated).toBe(false);
    expect(truncateForPush('😀'.repeat(300), 50).text).not.toMatch(/�/);
  });
  it('email html escapes everything, keeps direction, and turns a https link into a link and a button; no other markup can appear', () => {
    const h = emailHtml('Suivez-la ici : https://kiorly.example/o/abc <script>alert(1)</script>', 'ltr', 'Ouvrir');
    expect(h).toContain('dir="ltr"');
    expect(h).toContain('<a href="https://kiorly.example/o/abc">https://kiorly.example/o/abc</a>');
    expect(h).toContain('>Ouvrir</a>');
    expect(h).not.toContain('<script>');
    expect(h).toContain('&lt;script&gt;');
    expect(emailHtml('texte', 'ltr', 'Ouvrir')).not.toContain('<a '); // no link, no button
  });
  it('comms keys: a product key falls back to the generic name', () => {
    expect(commsKeyCandidates('clinic.otp')).toEqual(['clinic.otp', '*.otp']);
    expect(commsKeyCandidates('otp')).toEqual(['otp']);
  });
});
