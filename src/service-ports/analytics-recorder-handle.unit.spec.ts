import { SERVICE_HANDLE_EXPOSURE, MARKETPLACE_LOCAL_ONLY_HANDLES } from './owner-port-catalogue';
import { OwnerPortRemote, remoteServiceHandle } from './owner-port-clients';
import { SVC } from '../common/ports/service-handles';
import { PortError } from './port-contract';
import { FLAG_CATALOGUE } from '../control-plane/flag-catalogue';
import type { AnalyticsRecorderPort } from '../common/ports/analytics-recorder.port';

/** Contract analytics.event.v1, write half (W418): one marketplace-served keyed command, fail closed, business key = the eventKey. Synthetic data only. */
const EVENT = { eventKey: 'booking_confirmed:synthetic-booking-0001', action: 'booking_confirmed', market: 'EG', occurredAt: '2027-03-04T09:12:44.000Z', careType: 'DOCTORS', serviceLocation: 'IN_CLINIC' };

describe('analyticsRecorder: marketplace-served idempotent analytics write for the provider outbox', () => {
  it('is exposed as one strict command on the marketplace, no read, no soft default, with its own SVC token', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.analyticsRecorder;
    expect(ex.zone).toBe('MARKETPLACE'); expect(ex.read).toEqual([]); expect(ex.command).toEqual(['record']);
    expect(ex.soft).toBeUndefined(); expect(ex.bestEffort).toBeUndefined(); expect(ex.localNoop).toBeUndefined(); expect(ex.tx).toBeUndefined();
    expect(typeof (SVC as Record<string, unknown>).analyticsRecorder).toBe('symbol');
    expect(Object.values(SVC).filter((t) => t === SVC.analyticsRecorder)).toHaveLength(1);
    expect(MARKETPLACE_LOCAL_ONLY_HANDLES).not.toContain('analyticsRecorder');
  });

  it('wire: the business key is the eventKey, so the same event from any process replays and two events never share a key', () => {
    const wire = SERVICE_HANDLE_EXPOSURE.analyticsRecorder.wire!.record;
    expect(wire([EVENT])).toEqual({ args: [EVENT], businessKey: `analytics-record:${EVENT.eventKey}` });
    expect(wire([{ ...EVENT }]).businessKey).toBe(wire([EVENT]).businessKey);
    expect(wire([{ ...EVENT, eventKey: 'no_show:synthetic-booking-0002' }]).businessKey).not.toBe(wire([EVENT]).businessKey);
  });

  it('wire: an event with no eventKey is refused before any call (never a random key that could count twice)', () => {
    const wire = SERVICE_HANDLE_EXPOSURE.analyticsRecorder.wire!.record;
    for (const bad of [undefined, null, {}, { eventKey: '' }, { eventKey: 7 }]) expect(() => wire([bad])).toThrow(/eventKey/);
  });

  it('remote client: record is a keyed command routed to service-handle-marketplace with the handle key and the event', async () => {
    const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
    const up = { call: async (port: string, op: string, input: any, key?: string) => { calls.push({ port, op, input, key }); return { outcome: 'RECORDED' }; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'analyticsRecorder') as unknown as AnalyticsRecorderPort;
    await expect(h.record(EVENT)).resolves.toEqual({ outcome: 'RECORDED' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ port: 'service-handle-marketplace', op: 'command', input: { key: 'analyticsRecorder', method: 'record', args: [EVENT] }, key: `handle:analyticsRecorder.record:analytics-record:${EVENT.eventKey}` });
  });

  it('an unreachable marketplace fails closed (typed 503): the provider outbox keeps the row and retries', async () => {
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(down, 'analyticsRecorder') as unknown as AnalyticsRecorderPort;
    await expect(h.record(EVENT)).rejects.toMatchObject({ status: 503 });
  });

  it('a method that is not exposed (a read of analytics rows) answers the typed 501 and never reaches the owner', async () => {
    let reached = 0;
    const up = { call: async () => { reached++; return {}; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'analyticsRecorder') as unknown as Record<string, unknown>;
    expect(typeof h.record).toBe('function');
    expect(() => (h.aggregate as () => unknown)()).toThrow();
    expect(reached).toBe(0);
  });

  it('the kill switch is a catalogued Kiorly Module flag: no launch lock, no gate, no money path (default ON by the founder rule)', () => {
    const f = FLAG_CATALOGUE.find((x) => x.key === 'kiorly.analytics_event_delivery');
    expect(f).toBeDefined();
    expect(f).toMatchObject({ product: 'kiorly', class: 'MODULE' });
    expect(f!.launchLocked).toBeFalsy(); expect(f!.gateHint).toBeUndefined(); expect(f!.gateIds ?? []).toEqual([]); expect(f!.moneyPath).toBeFalsy();
    expect(FLAG_CATALOGUE.filter((x) => x.key === f!.key)).toHaveLength(1);
  });
});
