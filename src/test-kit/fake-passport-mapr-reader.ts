import type { PassportMaprRecord } from '../ops/control-center-seat-assignment-apply';
import { PassportMaprFetchError, type PassportMaprReader } from '../ops/control-center-seat-assignment-passport';

/**
 * Integration-test Passport MAPR reader — authoritative records only; never trusts HTTP body attestations.
 * Shared by the services' harnesses: seed synthetic records, clear between tests.
 */
export class FakePassportMaprReader implements PassportMaprReader {
  private readonly records = new Map<string, PassportMaprRecord>();

  seed(record: PassportMaprRecord) {
    this.records.set(record.approvalId, record);
  }

  clear() {
    this.records.clear();
  }

  async fetchApproval(approvalId: string): Promise<PassportMaprRecord> {
    const rec = this.records.get(approvalId);
    if (!rec) throw new PassportMaprFetchError('NOT_FOUND');
    return rec;
  }
}
