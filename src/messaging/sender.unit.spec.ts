import { senderFor } from './sender';
import { sesSendBody } from '../common/providers/vendors/ses';
import { SmtpEmailAdapter } from './smtp.adapter';

describe('ADR-101 sender profile applied by the adapters', () => {
  it('e-mail keeps the verified address and gains only the approved display name; SMS uses the approved sender id; nothing else changes', () => {
    expect(senderFor('EMAIL', 'Kiorly <noreply@kiorly.test>', { emailFromName: 'Al Nour Clinic via Kiorly' })).toBe('"Al Nour Clinic via Kiorly" <noreply@kiorly.test>');
    const evil = senderFor('EMAIL', 'noreply@kiorly.test', { emailFromName: 'Evil" <x@y>\r\nBcc: z' }); // no header injection, no second address
    expect(evil).not.toMatch(/[\r\n]/); expect(evil.match(/</g)).toHaveLength(1); expect(evil.endsWith('<noreply@kiorly.test>')).toBe(true);
    expect(senderFor('EMAIL', 'noreply@kiorly.test', undefined)).toBe('noreply@kiorly.test');
    expect(senderFor('SMS', 'Kiorly', { smsSenderId: 'NileDental' })).toBe('NileDental');
    expect(senderFor('WHATSAPP', '+2010', { smsSenderId: 'NileDental', emailFromName: 'x' })).toBe('+2010');
  });
  it('SES carries Reply-To as ReplyToAddresses', () => {
    expect(sesSendBody({ from: 'a@b.c', to: 'x@y.z', subject: 's', text: 't', replyTo: 'front@clinic.test' })).toMatchObject({ ReplyToAddresses: ['front@clinic.test'] });
    expect(sesSendBody({ from: 'a@b.c', to: 'x@y.z', subject: 's', text: 't' })).not.toHaveProperty('ReplyToAddresses');
  });
  it('SMTP sends From with the display name and a Reply-To header', async () => {
    const sent: any[] = [];
    const a = new SmtpEmailAdapter({ env: { EMAIL_SENDER_ID: 'noreply@kiorly.test', SMTP_HOST: '127.0.0.1', SMTP_PORT: '25', SMTP_SECURE: 'none' } as any, send: async (_c: any, m: any) => { sent.push(m); return { providerRef: 'p1' }; } } as any);
    await a.send({ channel: 'EMAIL', to: 'p@x.test', templateId: 't', locale: 'en', body: 'b', subject: 's', sender: { emailFromName: 'Nile Dental', replyTo: 'front@nile.test' } });
    expect(sent[0]).toMatchObject({ from: '"Nile Dental" <noreply@kiorly.test>', headers: { 'Reply-To': 'front@nile.test' } });
  });
});
