/**
 * Runnable example: a brand new vertical ("Hearing Centre") joins the Passport network in about forty lines.
 * Run:  cd apps/api && npx ts-node --transpile-only src/passport-v2-g1/examples/quickstart.ts
 * It builds the adapter, certifies it in the sandbox, then calls the SDK as reception would. No network, no database, no real data.
 */
import { MemoryLocal } from '../sdk/adopters/local-memory';
import { createHarness } from '../sdk/sandbox/harness';
import { defineProductAdapter } from '../starter/starter-adapter';
import { certify, toMarkdown, compatReport } from '../certification/runner';
import { excluded } from '../sdk/adopters/common';

class HearingLocal extends MemoryLocal {
  readonly namespace = 'hearing.client';
  constructor() { super('HC'); this.addRef('org_sandbox_a', 'FITTING-1'); this.addInvoice('org_sandbox_a', 'INV-1'); }
}
const factory = (pp: Parameters<typeof defineProductAdapter>[0]['passport']) => {
  const local = new HearingLocal();
  const adapter = defineProductAdapter({
    product: 'HEARING_CENTRE', local, passport: pp, owner: 'hearing-owner', evidenceBase: 'docs/hearing',
    fixtures: { arrivalReference: 'FITTING-1', invoiceRef: 'INV-1', registerContext: 'VISIT' },
    unsupported: { requestDocument: excluded('No documents are issued', 'docs/hearing/scope.md'), releaseDocument: excluded('No documents are issued', 'docs/hearing/scope.md') },
  });
  return { adapter, local };
};
(async () => {
  const report = await certify(factory);
  console.log(`certification: ${report.result} (${report.counts.pass} pass, ${report.counts.fail} fail, ${report.counts.notApplicable} not applicable)`);
  const h = createHarness(factory);
  const reception = h.clientAs('reception');
  const found = await reception.call('lookupPatient', { identifier: { phone: '+201000000001' } });
  console.log('lookup items:', (found.items as unknown[]).length);
  const link = await reception.call('invitePatient', { subjectRef: 'sub_sandbox_001', channel: 'SMS', locale: 'ar' });
  console.log('invitation:', link.status, '(queued to the test sink only)');
  console.log(toMarkdown(await compatReport({ HEARING_CENTRE: factory })).split('\n').slice(0, 6).join('\n'));
  process.exit(report.result === 'PASS' ? 0 : 1);
})();
