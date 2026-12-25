import { SERVICE_HANDLE_EXPOSURE, MARKETPLACE_LOCAL_ONLY_HANDLES } from './owner-port-catalogue';
import { OwnerPortRemote, remoteServiceHandle } from './owner-port-clients';
import { SVC } from '../common/ports/service-handles';
import { PortError } from './port-contract';
import type { RecordsMetadataPort } from '../common/ports/records-metadata.port';

/** Provider handle-reads wave 5: contract records.metadata.v1 (@kiorly/contracts 2.20.0). Four marketplace-served reads of VAULT METADATA only, fail closed, never `soft`. */
describe('recordsMetadata: marketplace-served vault metadata reads for the provider', () => {
  const METHODS = ['describe', 'labReports', 'releasedDocuments', 'resolveLabResult'];

  it('is exposed as four reads on the marketplace, no command, no soft default, with its own SVC token', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.recordsMetadata;
    expect(ex.zone).toBe('MARKETPLACE'); expect(ex.read).toEqual(METHODS); expect(ex.command).toEqual([]);
    expect(ex.soft).toBeUndefined(); expect(ex.bestEffort).toBeUndefined(); expect(ex.localNoop).toBeUndefined();
    expect(typeof (SVC as Record<string, unknown>).recordsMetadata).toBe('symbol');
    expect(Object.values(SVC).filter((t) => t === SVC.recordsMetadata)).toHaveLength(1);
    expect(MARKETPLACE_LOCAL_ONLY_HANDLES).not.toContain('recordsMetadata');
  });

  it.each([
    ['describe', { sub: 'acct-1', recordId: 'rec-1', kind: 'UPLOAD' }],
    ['labReports', { sub: 'acct-1', orderRefs: ['ord-1'] }],
    ['releasedDocuments', { sub: 'acct-1', clinicId: 'cl-1', kinds: ['VISIT_SUMMARY'], from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z', limit: 5 }],
    ['resolveLabResult', { sub: 'acct-1', reportId: 'rep-1' }],
  ])('remote client: %s is a read routed to service-handle-marketplace with the handle key and the arguments, no idempotency key', async (method, input) => {
    const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
    const up = { call: async (port: string, op: string, i: any, key?: string) => { calls.push({ port, op, input: i, key }); return { asOf: '2027-03-04T09:12:44.000Z' }; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'recordsMetadata') as unknown as Record<string, (i: unknown) => Promise<unknown>>;
    await expect(h[method](input)).resolves.toMatchObject({ asOf: expect.any(String) });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ port: 'service-handle-marketplace', op: 'read', input: { key: 'recordsMetadata', method, args: [input] } });
    expect(calls[0].key).toBeUndefined();
  });

  it('an unreachable marketplace is a typed 503 on every read: no empty list or missing document passed off as real', async () => {
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(down, 'recordsMetadata') as unknown as RecordsMetadataPort;
    await expect(h.describe({ sub: 'a', recordId: 'r' })).rejects.toMatchObject({ status: 503 });
    await expect(h.labReports({ sub: 'a', orderRefs: ['o'] })).rejects.toMatchObject({ status: 503 });
    await expect(h.releasedDocuments({ sub: 'a', clinicId: 'c', kinds: ['LAB_RESULT'], from: '2027-01-01T00:00:00.000Z', to: '2027-02-01T00:00:00.000Z' })).rejects.toMatchObject({ status: 503 });
    await expect(h.resolveLabResult({ sub: 'a', reportId: 'r' })).rejects.toMatchObject({ status: 503 });
  });

  it('a record of another account is the owner 404 and the client passes it through unchanged (no oracle, no rewrite)', async () => {
    const nf = { call: async () => { throw new PortError(404, 'RECORD_NOT_FOUND'); } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(nf, 'recordsMetadata') as unknown as RecordsMetadataPort;
    await expect(h.describe({ sub: 'someone-else', recordId: 'rec-1' })).rejects.toMatchObject({ status: 404 });
  });

  it('methods that are not exposed (a payload or storage read, any write) answer the typed 501 and never reach the owner', () => {
    let reached = 0;
    const up = { call: async () => { reached++; return {}; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'recordsMetadata') as unknown as Record<string, unknown>;
    for (const m of METHODS) expect(typeof h[m]).toBe('function');
    for (const m of ['get', 'getPayload', 'download', 'storageKey', 'create', 'revoke', 'delete', 'list', 'listForSub']) expect(() => (h[m] as () => unknown)()).toThrow();
    expect(reached).toBe(0);
  });
});
