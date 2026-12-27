import * as outboxPublic from './outbox-public';
import type { ReplicaChange } from './outbox-public';
import { ReplicaService, REPLICA_EVENT } from './data-split/replica';

describe('outbox-public replica surface (W915): what a product publisher imports through the facade', () => {
  it('exports the same ReplicaService class and REPLICA_EVENT value as the implementation module', () => {
    expect(outboxPublic.ReplicaService).toBe(ReplicaService);
    expect(outboxPublic.REPLICA_EVENT).toBe(REPLICA_EVENT);
    expect(outboxPublic.REPLICA_EVENT).toBe('xdb.replica.changed');
    expect(typeof outboxPublic.ReplicaService.prototype.publishChange).toBe('function');
  });
  it('exports the ReplicaChange type (compile-time) and nothing else from replica', () => {
    const change: ReplicaChange = { model: 'X', recordId: 'r1' };
    expect(change.model).toBe('X');
    expect(Object.keys(outboxPublic)).not.toContain('REPLICA_CONSUMER');
  });
});
