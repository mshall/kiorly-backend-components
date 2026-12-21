import { findFeedClient, parseFeedClients } from './reference-feed-clients';

const S = (c: string) => c.repeat(32);
describe('reference feed clients (KIORLY_REFERENCE_FEED_CLIENTS)', () => {
  it('parses one entry per product and finds by key id', () => {
    const { clients, problems } = parseFeedClients(JSON.stringify([{ product: 'kiorly-pharmacy', keyId: 'pharmacy-key-1', secret: S('a') }, { product: 'kiorly-lab', keyId: 'lab-key-00001', secret: S('b') }]));
    expect(problems).toEqual([]); expect(clients).toHaveLength(2);
    expect(findFeedClient(clients, 'lab-key-00001')?.product).toBe('kiorly-lab'); expect(findFeedClient(clients, 'nope')).toBeNull();
  });
  it('allows two active secrets per product, refuses a third and duplicate key ids', () => {
    const e = (id: string) => ({ product: 'kiorly-lab', keyId: id, secret: S('c') });
    const r = parseFeedClients(JSON.stringify([e('lab-key-00001'), e('lab-key-00002'), e('lab-key-00003'), e('lab-key-00001')]));
    expect(r.clients.map((c) => c.keyId)).toEqual(['lab-key-00001', 'lab-key-00002']); expect(r.problems).toHaveLength(2);
  });
  it('drops weak or unknown entries and never repeats a secret in a problem', () => {
    const r = parseFeedClients(JSON.stringify([{ product: 'kiorly-clinic', keyId: 'clinic-key-1', secret: S('d') }, { product: 'kiorly-lab', keyId: 'short', secret: S('d') }, { product: 'kiorly-lab', keyId: 'lab-key-00001', secret: 'tooshortsecret' }]));
    expect(r.clients).toEqual([]); expect(r.problems).toHaveLength(3); expect(JSON.stringify(r.problems)).not.toContain('tooshortsecret');
  });
  it('fails closed on unset, bad JSON and non-arrays', () => {
    expect(parseFeedClients(undefined).clients).toEqual([]); expect(parseFeedClients('{').problems).toHaveLength(1); expect(parseFeedClients('{"a":1}').clients).toEqual([]);
  });
});
