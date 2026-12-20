import { COMMS_PURPOSES, COMMS_TEMPLATE_CATALOGUE, COMMS_TEMPLATE_PREFIX, templateKeyFor } from '@kiorly/contracts';
import { render, templateOf, withLinks } from './comms-templates';

/** Contracts 1.60.0 / 1.61.0: every key a product can get from templateKeyFor resolves in the hub registry with the same variables and required list, so no product send falls back to TEMPLATE_UNKNOWN. */
describe('hub template registry vs the contract catalogue', () => {
  it('every (product, purpose) key resolves, with the contract variables and required list', () => {
    const missing: string[] = []; let n = 0;
    for (const product of Object.keys(COMMS_TEMPLATE_PREFIX)) for (const p of COMMS_PURPOSES) {
      const contractKey = templateKeyFor(product, p.code);
      if (!contractKey) continue;
      const key = contractKey.replace(/^kiorex\./, 'kiorly.'); // the vendored contract still names the hub's own product with the old word
      n++;
      const hub = templateOf(key); const cat = COMMS_TEMPLATE_CATALOGUE.find((t) => t.purpose === p.code)!;
      if (!hub) { missing.push(key); continue; }
      expect({ key, purposes: hub.purposes, variables: hub.variables, required: hub.required }).toEqual({ key, purposes: [p.code], variables: cat.variables, required: cat.required });
    }
    expect(missing).toEqual([]);
    expect(n).toBeGreaterThan(40);
    for (const k of ['radiology.waitlist_offer', 'radiology.recall_reminder', 'radiology.review_invitation', 'pharmacy.review_invitation', 'dental.review_invitation']) expect(templateOf(k)).toBeTruthy();
  });
  it('review invitation: the survey link goes to the Kiorly survey host, else the product host, else the in-app wording (never a bare token)', () => {
    const t = templateOf('pharmacy.review_invitation')!;
    const v = { org: 'Demo Pharmacy', link: 'svy_abcdef123456' };
    expect(render(t, 'en', withLinks(t.key, v, { COMMS_SURVEY_BASE_URL: 'https://kiorex.example/survey/', COMMS_LINK_BASE_URL_PHARMACY: 'https://pharmacy.example/o/' })).text).toBe('How was your visit to Demo Pharmacy? Share your rating here: https://kiorex.example/survey/svy_abcdef123456');
    expect(render(t, 'en', withLinks(t.key, v, { COMMS_LINK_BASE_URL_PHARMACY: 'https://pharmacy.example/o/' })).text).toContain('https://pharmacy.example/o/svy_abcdef123456');
    const none = render(t, 'ar', withLinks(t.key, v, {})).text;
    expect(none).toContain('شارك تقييمك في التطبيق'); expect(none).not.toContain('svy_');
    expect(render(t, 'en', withLinks(t.key, { org: 'Demo Pharmacy' }, {})).text).toBe('How was your visit to Demo Pharmacy? Share your rating in the app.');
  });
});
