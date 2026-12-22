import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * P0 privileged MFA: financial mutations must declare `@StepUp()` (KA-10).
 * Source-level gate avoids loading Nest controllers (Prisma client not required).
 */
function src(rel: string): string {
  return readFileSync(join(__dirname, rel), 'utf8');
}

function hasStepUpOn(method: string, file: string): boolean {
  // Match @StepUp() on the same decorator cluster as the named method (within ~400 chars before the method name).
  const re = new RegExp(`@[\\s\\S]{0,400}?\\b${method}\\s*\\(`, 'm');
  const m = file.match(re);
  return !!m && /@StepUp\s*\(/.test(m[0]);
}

describe('Control Center privileged StepUp declarations', () => {
  it('requires fresh MFA on ops refund / held-deposit review / payouts', () => {
    const f = src('ops.controller.ts');
    const pay = src('../pay/pay-money-ops.controller.ts');
    for (const m of ['reviewRelease', 'reviewRefund']) {
      expect(hasStepUpOn(m, pay)).toBe(true); // moved to the pay module (DEFECT-12)
      expect(f).not.toMatch(new RegExp(`${m}\\(`));
    }
    expect(hasStepUpOn('refund', src('../pay/pay-money-ops.controller.ts'))).toBe(true); // moved to the pay module: the service that owns the payment rows executes it
    expect(hasStepUpOn('runPayouts', src('../pay/pay-money-ops.controller.ts'))).toBe(true); // payouts/run moved with it (DEFECT-12)
    expect(f).not.toMatch(/Post\('payouts\/run'\)/);
    expect(f).not.toMatch(/Post\('payments\/refund'\)/);
  });

  it('requires fresh MFA on commission approve/decide paths', () => {
    expect(hasStepUpOn('decide', src('../commissions/marketplace-commission.controller.ts'))).toBe(true);
    expect(hasStepUpOn('decide', src('../commissions/commission-rates.controller.ts'))).toBe(true);
    expect(hasStepUpOn('decide', src('../commissions/commission-policy.controller.ts'))).toBe(true);
    expect(hasStepUpOn('decide', src('../commissions/commission-ops.controller.ts'))).toBe(true);
  });

  it('requires fresh MFA on payment kill-switch engage and lift', () => {
    const f = src('../pay/orchestration/pay-control-plane.controller.ts');
    expect(hasStepUpOn('killOn', f)).toBe(true);
    expect(hasStepUpOn('lift', f)).toBe(true);
  });
});
