/** P12-02-6: one-cycle boot assertion for WA_CONVERSATION_REMOTE (design section 3.4): all four pieces together, or all LOCAL. */
import { assertWaConversationRemote } from './port-config';

const RECEIVE = 'SEPARATION_PORT_NOTIFY_RECEIVEINBOUND_REMOTE';
const SEND_DIRECT = 'SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE';
describe('assertWaConversationRemote: the WhatsApp conversation flag and its port ops move together', () => {
  it('all unset / false = LOCAL and accepted', () => {
    expect(assertWaConversationRemote({})).toBe(false);
    expect(assertWaConversationRemote({ WA_CONVERSATION_REMOTE: 'false', [RECEIVE]: 'false', [SEND_DIRECT]: 'false' })).toBe(false);
  });
  it('WA on with receiveInbound and sendDirect remote = accepted', () => {
    expect(assertWaConversationRemote({ WA_CONVERSATION_REMOTE: 'true', [RECEIVE]: 'true', [SEND_DIRECT]: 'true' })).toBe(true);
  });
  it('WA on while receiveInbound is LOCAL fails the start naming both flags', () => {
    expect(() => assertWaConversationRemote({ WA_CONVERSATION_REMOTE: 'true', [SEND_DIRECT]: 'true' })).toThrow(/WA_CONVERSATION_REMOTE.*SEPARATION_PORT_NOTIFY_RECEIVEINBOUND_REMOTE/);
  });
  it('WA on while sendDirect is LOCAL fails the start naming both flags', () => {
    expect(() => assertWaConversationRemote({ WA_CONVERSATION_REMOTE: 'true', [RECEIVE]: 'true' })).toThrow(/WA_CONVERSATION_REMOTE.*SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE/);
  });
  it('receiveInbound remote while WA is LOCAL fails (the owner would relay but no receiver exists)', () => {
    expect(() => assertWaConversationRemote({ [RECEIVE]: 'true' })).toThrow(/SEPARATION_PORT_NOTIFY_RECEIVEINBOUND_REMOTE.*WA_CONVERSATION_REMOTE/);
  });
  it('sendDirect remote alone is allowed: the non-conversational -5a/-5d sites do not need the WhatsApp flag', () => {
    expect(assertWaConversationRemote({ [SEND_DIRECT]: 'true' })).toBe(false);
  });
  it('a value other than true/false on any of the three flags is a start-up error naming the variable, never the value', () => {
    expect(() => assertWaConversationRemote({ WA_CONVERSATION_REMOTE: 'yes-secret-ish' })).toThrow(/WA_CONVERSATION_REMOTE/);
    let m = ''; try { assertWaConversationRemote({ WA_CONVERSATION_REMOTE: 'yes-secret-ish' }); } catch (e) { m = (e as Error).message; }
    expect(m).not.toContain('yes-secret-ish');
    expect(() => assertWaConversationRemote({ [RECEIVE]: 'maybe' })).toThrow(new RegExp(RECEIVE));
  });
});
