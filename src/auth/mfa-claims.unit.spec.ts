import { generateKeyPair, SignJWT } from 'jose';
import { isFreshStepUp } from '../common/auth';
import { mfaClaims } from './mfa-claims';
import { JoseTokenVerifier } from './token-verifier';

const MAIN = 'https://main.example.test/pool';
const STAFF = 'https://staff.example.test/pool';
const MFA = { 'kiorex:acr': 'urn:kiorex:acr:mfa', 'kiorex:amr': ['mfa'] };

describe('privileged sign-in pool', () => {
  const env = { ...process.env };
  beforeEach(() => { process.env.OIDC_ISSUER = MAIN; process.env.OIDC_PRIVILEGED_ISSUER = STAFF; process.env.OIDC_AUDIENCE = 'kiorex-api'; });
  afterAll(() => { process.env = env; });

  const keys = async () => {
    const main = await generateKeyPair('RS256');
    const staff = await generateKeyPair('RS256');
    const verifier = new JoseTokenVerifier((async () => main.publicKey) as never, (async () => staff.publicKey) as never);
    const sign = (iss: string, key: typeof main, aud = 'kiorex-api') =>
      new SignJWT({ sub: 'u', auth_time: Math.floor(Date.now() / 1000), ...MFA }).setProtectedHeader({ alg: 'RS256' }).setIssuer(iss).setAudience(aud).setExpirationTime('5m').sign(key.privateKey);
    return { main, staff, verifier, sign };
  };
  const stepUp = (p: Record<string, unknown>) => isFreshStepUp({ ...mfaClaims(p), authTime: p.auth_time as number });

  it('accepts the staff pool and reads its MFA claims', async () => {
    const { staff, verifier, sign } = await keys();
    expect(stepUp(await verifier.verifyAccess(await sign(STAFF, staff)))).toBe(true);
  });

  it('ignores the same claim names from the patient pool', async () => {
    const { main, verifier, sign } = await keys();
    expect(stepUp(await verifier.verifyAccess(await sign(MAIN, main)))).toBe(false);
  });

  it('refuses a staff-pool issuer signed by the other key, another audience, or a third issuer', async () => {
    const { main, staff, verifier, sign } = await keys();
    await expect(verifier.verifyAccess(await sign(STAFF, main))).rejects.toThrow();
    await expect(verifier.verifyAccess(await sign(STAFF, staff, 'other'))).rejects.toThrow();
    await expect(verifier.verifyAccess(await sign('https://evil.example.test', staff))).rejects.toThrow();
  });

  it('trusts no staff issuer when none is configured', async () => {
    const { staff, verifier, sign } = await keys();
    delete process.env.OIDC_PRIVILEGED_ISSUER;
    await expect(verifier.verifyAccess(await sign(STAFF, staff))).rejects.toThrow();
  });
});
