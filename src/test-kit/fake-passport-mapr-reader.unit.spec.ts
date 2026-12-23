import type { PassportMaprRecord } from '../ops/control-center-seat-assignment-apply';
import { PassportMaprFetchError, type PassportMaprReader } from '../ops/control-center-seat-assignment-passport';
import { FakePassportMaprReader } from './fake-passport-mapr-reader';

const record = (approvalId: string) => ({ approvalId, mappings: [], mappingsDigest: 'd', targetEnvironment: 'test', identityRealm: 'test', policyVersion: 'v', approvalStatus: 'APPROVED', executionStatus: 'EXECUTED' } as PassportMaprRecord);

describe('FakePassportMaprReader (test-kit)', () => {
  it('serves seeded synthetic records and fails closed with NOT_FOUND for anything else', async () => {
    const reader: PassportMaprReader = new FakePassportMaprReader();
    const r = record('MAPR-UNIT-1');
    (reader as FakePassportMaprReader).seed(r);
    expect(await reader.fetchApproval('MAPR-UNIT-1', {})).toBe(r);
    await expect(reader.fetchApproval('MAPR-UNIT-2', {})).rejects.toMatchObject({ reason: 'NOT_FOUND' });
    await expect(reader.fetchApproval('MAPR-UNIT-2', {})).rejects.toBeInstanceOf(PassportMaprFetchError);
    (reader as FakePassportMaprReader).clear();
    await expect(reader.fetchApproval('MAPR-UNIT-1', {})).rejects.toMatchObject({ reason: 'NOT_FOUND' });
  });
});
