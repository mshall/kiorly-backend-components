import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Single communication layer (workspace decision 2 Dec 2026, ADR-101): the platform MessagingHub is the only sender. No module outside the hub may import a provider
 * sender or call a provider's send endpoint directly; everything else asks the hub (engagement notify, the comms ingress, the products' signed requests).
 * Allowed: src/messaging (the hub and its adapters), src/comms (hub ingress), src/channel-config (provider catalogue and configuration), src/common/providers (vendor clients).
 */
const SRC = join(__dirname, '..');
const ALLOWED = ['messaging/', 'comms/', 'channel-config/', 'common/providers/', 'prisma/generated/'];
const SENDER_IMPORT = /from\s+['"][^'"]*(common\/providers\/(vendors\/(twilio-sms|meta-whatsapp|sms-aggregator|smtp|ses|push|apns)|real-adapters)|messaging\/(adapters|smtp\.adapter|whatsapp\/meta\.adapter|test-mode\.adapter|sender))['"]/;
/** Reviewed exceptions: they import a messaging vendor module for something that is not a send. */
const EXCEPTIONS: Record<string, string> = {
  'providers/providers.config.ts': 'generic provider resolver: passes the HTTP/2 transport to provider families; the message families are bridged to src/messaging (providers.service LEGACY_BRIDGED)',
  'growth/integrations-center/integration-registry.ts': 'pushProblems(): configuration diagnostics for the integrations centre, no send',
};
const SEND_HOST = /(fcm\.googleapis\.com|api\.push\.apple\.com|exp\.host\/--\/api\/v2\/push|api\.twilio\.com|api\.sendgrid\.com|api\.mailgun\.net|graph\.facebook\.com\/v[\d.]+\/[^'"`]*\/messages|nodemailer)/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : /\.ts$/.test(n) && !/\.spec\.ts$/.test(n) ? [p] : []; });
}

describe('single communication layer: the hub is the only sender', () => {
  it('no module outside the hub imports a provider sender or calls a provider send endpoint', () => {
    const offenders = files(SRC).map((f) => relative(SRC, f).replace(/\\/g, '/')).filter((rel) => !ALLOWED.some((a) => rel.startsWith(a)) && !EXCEPTIONS[rel])
      .filter((rel) => { const s = readFileSync(join(SRC, rel), 'utf8'); return SENDER_IMPORT.test(s) || SEND_HOST.test(s); });
    expect(offenders).toEqual([]);
  });
  it('the guard itself catches a direct sender (positive control)', () => {
    expect(SENDER_IMPORT.test(`import { TwilioSms } from '../common/providers/vendors/twilio-sms';`)).toBe(true);
    expect(SENDER_IMPORT.test(`import { paymobHmac } from '../common/providers/vendors/paymob';`)).toBe(false); // a payment client is not a message sender
    expect(SEND_HOST.test(`fetch('https://graph.facebook.com/v20.0/123/messages')`)).toBe(true);
    expect(SEND_HOST.test(`https://graph.facebook.com/v20.0/x?fields=conversation_analytics`)).toBe(false); // analytics pull, not a send
  });
});
