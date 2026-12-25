import { OutboxService } from './outbox.service';
import { INTERNAL_CONTRACT_EVENTS, RECORD_ONLY_EVENTS } from './internal-events';

/** W478: the handled-type scope claims only registered types, so every type that is written must be registered somewhere. */
describe('outbox handled types (claim scope)', () => {
  const handled = (svc: OutboxService): string[] => (svc as unknown as { handledTypes(): string[] }).handledTypes();

  it('every record-only and internal contract event is handled in every process', () => {
    const types = handled(new OutboxService({} as never));
    for (const t of [...INTERNAL_CONTRACT_EVENTS, ...RECORD_ONLY_EVENTS]) expect(types).toContain(t);
  });

  it('marketplace Growth events with no subscriber are record-only, never left PENDING for a handler that does not exist (W478)', () => {
    const types = handled(new OutboxService({} as never));
    for (const t of ['IntegrationRunFailed', 'SeoVitalBudgetBreached', 'growth.slug.upserted.v1', 'growth.slug.removed.v1']) expect(types).toContain(t);
  });

  it('a type registered by a module becomes claimable by this process only', () => {
    const a = new OutboxService({} as never); const b = new OutboxService({} as never);
    a.register('analytics.event.recorded.v1', async () => undefined);
    expect(handled(a)).toContain('analytics.event.recorded.v1');
    expect(handled(b)).not.toContain('analytics.event.recorded.v1');
  });
});
