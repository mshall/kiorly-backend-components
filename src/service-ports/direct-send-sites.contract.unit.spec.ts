/**
 * P12-02-4a (W955) part 2, item 5: per-site purpose confirmation. The fixtures below are the argument shapes read from the REAL call sites at Marketplace origin/main `76a48074` (STATIC),
 * not the shapes the design assumed: every site passes a caller-rendered `body` (and `subject` for e-mail and push), several pass `sub`, the push builder passes `{ i, v, collapseId }`, the assistant
 * passes `{ buttons }`, two sites vary the message class per call and one SECURITY-class send is a cost alert. Synthetic values only. Red-first.
 */
import { DIRECT_SEND_PURPOSE_CLASS, DIRECT_SEND_SITES, DirectSendInputError, SEND_DIRECT_PURPOSES, SEND_SECURE_PURPOSES, assertSendDirectInput, assertSendSecureInput } from '../common/ports/direct-send-port';

const NOW = Date.parse('2026-12-27T10:00:00.000Z');
const at = new Date(NOW - 1000).toISOString();
const REF = 'li_' + 'A'.repeat(22); // the shape of INTENT_REF_RE: /^li_[A-Za-z0-9_-]{22}$/
const d = (over: Record<string, unknown>) => ({ templateId: 'tpl_synthetic', locale: 'en', market: 'EG', issuedAt: at, ...over });

describe('PUSH_PASSPORT_LINK: the data is exactly { i, v: 1, collapseId } as buildLockScreenPayload builds it', () => {
  const ok = () => d({ purpose: 'PUSH_PASSPORT_LINK', sub: 'sub-synthetic-1', recipient: { kind: 'DEVICE_TOKEN', value: 'device-token-synthetic' }, subject: 'Kiorly', body: 'You have a new update. Open Kiorly to view it.', messageClass: 'REMINDER', data: { i: REF, v: 1, collapseId: 'kx:0123456789abcdef' } });
  it('accepts the real shape, with either class the site uses (TRANSACTIONAL or REMINDER)', () => {
    expect(() => assertSendDirectInput(ok(), NOW)).not.toThrow();
    expect(() => assertSendDirectInput({ ...ok(), messageClass: 'TRANSACTIONAL' }, NOW)).not.toThrow();
  });
  it.each([
    ['an extra data key', { i: REF, v: 1, collapseId: 'kx:0123456789abcdef', name: 'x' }],
    ['a missing collapseId', { i: REF, v: 1 }],
    ['an intent reference of the wrong shape', { i: 'li_short', v: 1, collapseId: 'kx:0123456789abcdef' }],
    ['v other than 1', { i: REF, v: 2, collapseId: 'kx:0123456789abcdef' }],
    ['a collapseId of the wrong shape', { i: REF, v: 1, collapseId: 'anything' }],
  ])('rejects %s', (_n, data) => { expect(() => assertSendDirectInput({ ...ok(), data }, NOW)).toThrow(DirectSendInputError); });
  it('MARKETING is never accepted, and a class is refused where the site fixes it', () => {
    expect(() => assertSendDirectInput({ ...ok(), messageClass: 'MARKETING' }, NOW)).toThrow(DirectSendInputError);
    expect(() => assertSendDirectInput(d({ purpose: 'LEAD_ACK_AND_TEAM_NOTICE', recipient: { kind: 'EMAIL', value: 'a@example.invalid' }, messageClass: 'TRANSACTIONAL' }), NOW)).toThrow(DirectSendInputError);
  });
});

describe('AI_ASSISTANT_REPLY: WhatsApp interactive buttons as the orchestrator sends them', () => {
  const ok = (data?: unknown) => d({ purpose: 'AI_ASSISTANT_REPLY', sub: 'sub-1', recipient: { kind: 'PHONE_E164', value: '+201000000001' }, body: 'Confirm?', ...(data ? { data } : {}) });
  it('accepts up to 3 buttons { id, title } and rejects a 4th, an overlong id or title, extra keys, and a list', () => {
    expect(() => assertSendDirectInput(ok({ buttons: [{ id: 'CONFIRM:abc', title: 'Confirm' }, { id: 'DECLINE:abc', title: 'Cancel' }] }), NOW)).not.toThrow();
    expect(() => assertSendDirectInput(ok({ buttons: Array.from({ length: 4 }, (_, i) => ({ id: `B${i}`, title: 'x' })) }), NOW)).toThrow(DirectSendInputError);
    expect(() => assertSendDirectInput(ok({ buttons: [{ id: 'x'.repeat(257), title: 'x' }] }), NOW)).toThrow(DirectSendInputError);
    expect(() => assertSendDirectInput(ok({ buttons: [{ id: 'a', title: 'x'.repeat(25) }] }), NOW)).toThrow(DirectSendInputError);
    expect(() => assertSendDirectInput(ok({ buttons: [{ id: 'a', title: 'b', extra: 1 }] }), NOW)).toThrow(DirectSendInputError);
    expect(() => assertSendDirectInput(ok({ list: { buttonLabel: 'x', rows: [] } }), NOW)).toThrow(DirectSendInputError); // no call site uses a list: closed until one does
    expect(() => assertSendDirectInput(ok({ other: 'x' }), NOW)).toThrow(DirectSendInputError);
  });
  it('the other purposes take no data (OPS_LEAD_ALERT too: the notifier adapter sends none)', () => {
    for (const p of SEND_DIRECT_PURPOSES) if (p !== 'PUSH_PASSPORT_LINK' && p !== 'AI_ASSISTANT_REPLY') expect(() => assertSendDirectInput(d({ purpose: p, recipient: { kind: 'EMAIL', value: 'a@example.invalid' }, data: { a: 'b' } }), NOW)).toThrow(DirectSendInputError);
  });
});

describe('caller-rendered body and subject, sub, as every site passes them', () => {
  it.each([
    ['AVAILABILITY_NOTICE', { purpose: 'AVAILABILITY_NOTICE', recipient: { kind: 'EMAIL', value: 'a@example.invalid' }, subject: 'Kiorly', body: 'Launch notice', messageClass: 'REMINDER' }],
    ['LEAD_ACK_AND_TEAM_NOTICE', { purpose: 'LEAD_ACK_AND_TEAM_NOTICE', sub: 'sub-1', recipient: { kind: 'EMAIL', value: 'a@example.invalid' }, subject: 'New join request REF-1', body: 'Open the console.' }],
    ['AI_COST_ALERT', { purpose: 'AI_COST_ALERT', recipient: { kind: 'EMAIL', value: 'a@example.invalid' }, subject: 'Cost cap', body: 'Cap reached.' }],
    ['WA_BOOKING_REPLY', { purpose: 'WA_BOOKING_REPLY', sub: 'sub-1', recipient: { kind: 'PHONE_E164', value: '+201000000001' }, body: 'Booked.' }],
  ])('%s is accepted with its body, subject and sub', (_p, over) => { expect(() => assertSendDirectInput(d(over), NOW)).not.toThrow(); });
  it('AVAILABILITY_NOTICE accepts TRANSACTIONAL and REMINDER; MARKETING (which the site code can pass) is refused here and is a class F question for -5a', () => {
    const mk = (messageClass: string) => d({ purpose: 'AVAILABILITY_NOTICE', recipient: { kind: 'EMAIL', value: 'a@example.invalid' }, body: 'Launch notice', messageClass });
    expect(() => assertSendDirectInput(mk('TRANSACTIONAL'), NOW)).not.toThrow(); expect(() => assertSendDirectInput(mk('REMINDER'), NOW)).not.toThrow();
    expect(() => assertSendDirectInput(mk('MARKETING'), NOW)).toThrow(DirectSendInputError);
  });
  it('subject is bounded (200) and sub is a safe id; sendSecure takes both (the reveal sends pass a subject)', () => {
    expect(() => assertSendDirectInput(d({ purpose: 'AI_COST_ALERT', recipient: { kind: 'EMAIL', value: 'a@example.invalid' }, subject: 'x'.repeat(201) }), NOW)).toThrow(DirectSendInputError);
    expect(() => assertSendDirectInput(d({ purpose: 'AI_COST_ALERT', recipient: { kind: 'EMAIL', value: 'a@example.invalid' }, sub: 'has space' }), NOW)).toThrow(DirectSendInputError);
    const { issuedAt: _i, ...secure } = d({ purpose: 'LEAD_REVEAL_LINK', targets: [{ channel: 'EMAIL', kind: 'EMAIL', value: 'a@example.invalid' }, { channel: 'WHATSAPP', kind: 'PHONE_E164', value: '+201000000001' }], subject: 'Your link', body: 'Link', variables: {} });
    expect(() => assertSendSecureInput(secure)).not.toThrow();
  });
});

describe('the site and class table is the confirmation record', () => {
  it('15 sites in total: 14 direct lines plus the notifier; per-purpose counts equal the design table', () => {
    const per: Record<string, number> = {};
    for (const s of DIRECT_SEND_SITES) per[s.purpose] = (per[s.purpose] ?? 0) + 1;
    expect(DIRECT_SEND_SITES).toHaveLength(15);
    expect(per).toEqual({ WA_BOOKING_REPLY: 1, PUSH_PASSPORT_LINK: 1, AI_ASSISTANT_REPLY: 3, AI_COST_ALERT: 2, AVAILABILITY_NOTICE: 1, LEAD_ACK_AND_TEAM_NOTICE: 4, LEAD_REVEAL_LINK: 1, LEAD_REVEAL_OTP: 1, OPS_LEAD_ALERT: 1 });
    expect(new Set(DIRECT_SEND_SITES.map((s) => s.purpose))).toEqual(new Set([...SEND_DIRECT_PURPOSES, ...SEND_SECURE_PURPOSES]));
    for (const s of DIRECT_SEND_SITES) expect(s.site).toMatch(/^[a-z0-9\-/.]+\.ts:\d+$/);
  });
  it('the message class is the one OBSERVED at the site (parity, no behaviour change), not the design table: AI_COST_ALERT is SECURITY, LEAD_REVEAL_LINK is TRANSACTIONAL', () => {
    expect(DIRECT_SEND_PURPOSE_CLASS).toMatchObject({ AI_COST_ALERT: 'SECURITY', LEAD_REVEAL_LINK: 'TRANSACTIONAL', LEAD_REVEAL_OTP: 'SECURITY', LEAD_ACK_AND_TEAM_NOTICE: 'TRANSACTIONAL', WA_BOOKING_REPLY: 'TRANSACTIONAL', AI_ASSISTANT_REPLY: 'TRANSACTIONAL' });
    expect(DIRECT_SEND_PURPOSE_CLASS.PUSH_PASSPORT_LINK).toEqual(['TRANSACTIONAL', 'REMINDER']);
    expect(DIRECT_SEND_PURPOSE_CLASS.AVAILABILITY_NOTICE).toEqual(['TRANSACTIONAL', 'REMINDER']);
    for (const p of [...SEND_DIRECT_PURPOSES, ...SEND_SECURE_PURPOSES]) expect(JSON.stringify(DIRECT_SEND_PURPOSE_CLASS[p])).not.toContain('MARKETING');
  });
});
