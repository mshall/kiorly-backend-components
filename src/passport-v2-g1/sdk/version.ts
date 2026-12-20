/**
 * Kiorly Passport Integration SDK (PASSPORT_NETWORK_02 s01). Pure TypeScript, no I/O, no framework, no database.
 * The SDK is a CLIENT-SIDE convenience and a contract: it never decides access. The server derives actor, organisation,
 * branch, persona and subject and evaluates the consent engine on every call (see context.ts).
 */
export const SDK_NAME = '@kiorly/passport-sdk';
export const SDK_VERSION = '1.0.0';
/** The REST contract generation. A breaking change needs a new generation, the previous one stays supported for the window below. */
export const CONTRACT_VERSION = 'kiorly.passport-sdk/1';
/** Contract generations a server must still accept. Version 1.0 is the first; entries are added, never removed without a dated notice. */
export const SUPPORTED_CONTRACT_VERSIONS: readonly string[] = ['kiorly.passport-sdk/1'] as const;
/** Request shapes accepted from older consumers (additive-only evolution). `deprecatedFields` map old name to new name. */
export const DEPRECATED_REQUEST_FIELDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  lookupPatient: { phone: 'identifier.phone' },
  registerPatient: { fullName: 'name' },
};
export const LOCALES = ['ar', 'en', 'fr', 'es'] as const;
export type Locale = (typeof LOCALES)[number];
export const PRODUCTS = ['CLINIC', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY', 'NURSING'] as const;
export type Product = (typeof PRODUCTS)[number];
