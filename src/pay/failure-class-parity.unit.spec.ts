import { HttpException } from '@nestjs/common';
import { FAILURE_CLASSES as CONTRACT_CLASSES, FAILURE_POLICY } from '@kiorly/pay-contract';
import { ProviderError } from '../common/providers/http';
import { RealModeNotApprovedError } from '../common/providers/mode-guard';
import { classifyFailure, FAILURE_CLASSES } from './failure-class';
import { PspCircuitOpenError } from './psp-breaker';

/** W65 gap 2: the backend classifier may never be MORE permissive than the contract's FAILURE_POLICY (failover, retry) or claim money cannot have moved where the contract says it may. */
const codes = ['RATE_LIMITED', 'UNAUTHORIZED', 'INVALID_REQUEST', 'REJECTED', 'TIMEOUT', 'NETWORK', 'PROVIDER_UNAVAILABLE', 'BAD_RESPONSE', 'SOMETHING_NEW'];
const samples: Array<[string, unknown]> = [
  ...codes.map((c): [string, unknown] => [`ProviderError ${c}`, new ProviderError(c as never, true)]),
  ['circuit open', new PspCircuitOpenError('acct', 1000)],
  ['real mode not approved', new RealModeNotApprovedError('acct', 'x')],
  ...[404, 429, 503, 400, 402, 403, 409, 422, 500, 502].map((st): [string, unknown] => [`HTTP ${st}`, new HttpException({ code: `H${st}` }, st)]),
  ['plain Error', new Error('boom')], ['string', 'x'], ['null', null],
];
describe('backend failure classifier agrees with the pay-contract policy', () => {
  it('uses exactly the contract classes', () => { expect([...FAILURE_CLASSES].sort()).toEqual([...CONTRACT_CLASSES].sort()); });
  it.each(samples)('%s: never more permissive than FAILURE_POLICY', (_n, err) => {
    const v = classifyFailure(err); const pol = FAILURE_POLICY[v.failureClass];
    expect(v.failoverAllowed && !pol.failoverAllowed).toBe(false);          // failover only where the contract allows it
    expect(v.sameProviderRetryAllowed && !pol.retrySameProvider).toBe(false);
    expect(v.providerMayHaveActed).toBe(pol.mayHaveCharged);                  // money-may-have-moved is the same fact in both
  });
  it('RETRYABLE never fails over (the W65 decision) and rate limiting is RETRYABLE', () => {
    const v = classifyFailure(new ProviderError('RATE_LIMITED' as never, true));
    expect(v).toMatchObject({ failureClass: 'RETRYABLE', failoverAllowed: false, sameProviderRetryAllowed: true, providerMayHaveActed: false });
    expect(FAILURE_POLICY.RETRYABLE.failoverAllowed).toBe(false);
  });
  it('an unknown or unexpected error is UNKNOWN: may have acted, no failover', () => {
    for (const e of [new Error('x'), 'x', null, new ProviderError('SOMETHING_NEW' as never, true)]) expect(classifyFailure(e)).toMatchObject({ failureClass: 'UNKNOWN', providerMayHaveActed: true, failoverAllowed: false });
  });
});
