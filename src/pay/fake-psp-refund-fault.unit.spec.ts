import { FakePspAdapter } from './psp';

describe('FakePspAdapter refund fault switch (fake mode only)', () => {
  const saved = process.env.FAKE_PSP_REFUND_FAIL;
  afterEach(() => { if (saved === undefined) delete process.env.FAKE_PSP_REFUND_FAIL; else process.env.FAKE_PSP_REFUND_FAIL = saved; });
  it('refunds by default; FAKE_PSP_REFUND_FAIL=1 makes the refund fail per call and clearing it restores the refund', async () => {
    const a = new FakePspAdapter('card');
    delete process.env.FAKE_PSP_REFUND_FAIL;
    await expect(a.refund({ refundId: 'r1' } as never)).resolves.toEqual({ pspRefundRef: 'fake_rf_r1' });
    process.env.FAKE_PSP_REFUND_FAIL = '1';
    await expect(a.refund({ refundId: 'r2' } as never)).rejects.toThrow('FAKE_PSP_REFUND_FAILED');
    process.env.FAKE_PSP_REFUND_FAIL = '0';
    await expect(a.refund({ refundId: 'r3' } as never)).resolves.toEqual({ pspRefundRef: 'fake_rf_r3' });
  });
});
