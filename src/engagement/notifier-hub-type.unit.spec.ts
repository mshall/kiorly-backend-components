/** P12-02-4a (W955) part 2, item 4: `createPlatformNotifier` takes `Pick<MessagingHub, 'send' | 'channelMode'>`, so a port-backed shim with exactly those two members is accepted. This is a TYPE check: it is red under `tsc --noEmit` (ts-jest diagnostics are off). */
import { createPlatformNotifier } from './notification.layer';
import type { MessagingHub } from '../messaging/messaging.hub';

describe('createPlatformNotifier hub parameter', () => {
  it('accepts a shim with only send and channelMode', () => {
    const shim: Pick<MessagingHub, 'send' | 'channelMode'> = { send: (async () => ({ ok: true })) as unknown as MessagingHub['send'], channelMode: () => 'mock' };
    const prefs = { get: async () => undefined } as any;
    expect(() => createPlatformNotifier(shim, prefs)).not.toThrow();
  });
});
