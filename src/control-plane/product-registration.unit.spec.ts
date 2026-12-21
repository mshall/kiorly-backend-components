import { registerProduct, validateProductRegistrationInput } from './product-registration';

const good = { product: 'kiorly-clinic', keyId: 'pk_clinic_0123456789ab', secret: 'x'.repeat(40) };
describe('product registration provisioning', () => {
  it('accepts a generated key id and secret', () => expect(validateProductRegistrationInput(good)).toEqual([]));
  it('rejects dev values, short secrets, unknown products and http webhooks', () => {
    expect(validateProductRegistrationInput({ ...good, secret: 'ff_dev_secret_change_me' }).length).toBeGreaterThan(0);
    expect(validateProductRegistrationInput({ ...good, keyId: 'ff_kiorly-clinic_dev' }).length).toBeGreaterThan(0);
    expect(validateProductRegistrationInput({ ...good, secret: 'short' }).length).toBeGreaterThan(0);
    expect(validateProductRegistrationInput({ ...good, product: 'nope' }).length).toBeGreaterThan(0);
    expect(validateProductRegistrationInput({ ...good, webhookUrl: 'http://x.test' }).length).toBeGreaterThan(0);
  });
  it('never overwrites an existing row and never echoes a value', async () => {
    process.env.FIELD_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString('base64');
    const created: unknown[] = [];
    const db = { productRegistration: { findUnique: async () => null, create: async (a: unknown) => { created.push(a); return a; } } };
    expect(await registerProduct(db, good)).toBe('created');
    const stored = JSON.stringify(created[0]);
    expect(stored).not.toContain(good.secret);
    const existing = { productRegistration: { findUnique: async () => ({ product: 'kiorly-clinic' }), create: async () => { throw new Error('must not create'); } } };
    expect(await registerProduct(existing, good)).toBe('exists');
    await expect(registerProduct(db, { ...good, secret: 'short' })).rejects.toThrow(/invalid product registration/);
  });
});
