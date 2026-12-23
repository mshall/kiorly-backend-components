/**
 * Provider catalogue: the ONE description of every candidate provider of the five channels. The config schema, the env hydrator, the go-live checklists, the founder-values list in the
 * docs and the ops screen are all generated from it, so they cannot disagree. DATA only: no secret values, no network.
 *
 * Channels: payments | whatsapp_messages | whatsapp_bot | email | sms.  Modes: simulated (the built-in mock, no vendor call) | sandbox (the vendor's test environment, test credentials,
 * messaging restricted to an allow-list) | live (real credentials, real customers). `live` is accepted only in the `prod` environment, `sandbox` never in `prod`.
 */
export const CHANNELS = ['payments', 'whatsapp_messages', 'whatsapp_bot', 'email', 'sms'] as const;
export type Channel = (typeof CHANNELS)[number];
/** PROVIDER-ADAPTERS (1 Dec 2026): the further provider families that share this per-environment document. Hydration to environment variables stays with the five legacy channels; these are read by `src/providers`. */
export const FAMILY_CHANNELS = ['push', 'esign', 'identity_nid', 'identity_otp', 'insurance', 'pacs', 'lab_analyser', 'maps', 'kyc_identity', 'kyc_licence', 'malware_scan', 'bank_feed'] as const;
export type FamilyChannel = (typeof FAMILY_CHANNELS)[number];
export const ALL_CHANNELS = [...CHANNELS, ...FAMILY_CHANNELS] as const;
export type AnyChannel = Channel | FamilyChannel;
export const isFamilyChannel = (c: string): c is FamilyChannel => (FAMILY_CHANNELS as readonly string[]).includes(c);
export const CHANNEL_MODES = ['simulated', 'sandbox', 'live'] as const;
export type ChannelMode = (typeof CHANNEL_MODES)[number];
export const ENVIRONMENTS = ['dev', 'test', 'staging', 'prod'] as const;
export type ChannelEnvironment = (typeof ENVIRONMENTS)[number];

export interface FieldSpec {
  key: string;
  /** Environment variable the runtime reads (target `env`); a `messaging-config` field goes to the MESSAGING_CHANNELS maker-checker payload instead. */
  env?: string;
  target?: 'env' | 'messaging-config';
  /** true = must be a secret REFERENCE (aws-sm: / huawei-csms: / env:); never an inline value. */
  secret: boolean;
  required: boolean;
  /** modes in which a required field is required (default sandbox and live). */
  requiredIn?: ChannelMode[];
  pattern?: RegExp;
  patternHint?: string;
  /** What the founder (or the vendor contact) must supply, in plain words. */
  founder: string;
  /** Secrets Manager / CSMS purpose segment of the `/{product}/{env}/{purpose}` path (secrets only). */
  purpose?: string;
}
export interface ProviderSpec {
  id: string;
  channel: AnyChannel;
  label: string;
  /** Modes the provider offers. */
  modes: ChannelMode[];
  /** Environment variables fixed by choosing this provider in a given mode (never secrets). */
  envBase(mode: ChannelMode): Record<string, string>;
  fields: FieldSpec[];
  webhook?: { path: string; scheme: string; register: string };
  /** Human blockers in the integration go-live runbook (NH-*). */
  needsHuman: string[];
  /** Vendor facts for the checklist. */
  vendorSteps: Array<{ title: string; owner: 'founder' | 'vendor' | 'engineer'; evidence: string }>;
  note?: string;
}

import { FAMILY_PROVIDERS } from './provider-catalog.families';

const https = /^https:\/\/[^\s]+$/;
const digits = /^\d{5,30}$/;
const email = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const f = (o: FieldSpec): FieldSpec => o;

const MSG_COMMON = (kind: 'WHATSAPP' | 'EMAIL' | 'SMS'): FieldSpec[] => [
  f({ key: 'testAllowlist', env: `${kind}_TEST_ALLOWLIST`, secret: false, required: true, requiredIn: ['sandbox'], founder: `Sandbox only: comma list of the internal ${kind === 'EMAIL' ? 'e-mail addresses' : 'phone numbers (E.164)'} that may receive messages while the channel is in sandbox mode (the founder's and testers' own).`, pattern: /^[^,\s][^,]*(,[^,\s][^,]*)*$/, patternHint: 'comma separated, no spaces' }),
];
const PAY_COMMON: FieldSpec[] = [
  f({ key: 'publicBaseUrl', env: 'PUBLIC_BASE_URL', secret: false, required: true, requiredIn: ['sandbox', 'live'], founder: 'The public https origin of this API (callbacks and return URLs are built from it), e.g. the api host name once DNS exists.', pattern: https, patternHint: 'https URL' }),
  f({ key: 'fingerprintPepper', env: 'PAYMENT_FINGERPRINT_PEPPER', secret: true, required: false, purpose: 'payment-fingerprint-pepper', founder: 'Optional: a random 32+ character secret that hashes card fingerprints (generate it yourself, it comes from nobody).' }),
];
const payBase = (psp: string) => (mode: ChannelMode): Record<string, string> => (mode === 'simulated' ? { PAYMENT_MODE: 'mock' } : { PAYMENT_MODE: 'real', PAYMENT_PROVIDER: 'vendor', PAYMENT_ENABLED_PSPS: psp, PAYMENT_ENVIRONMENT: mode === 'live' ? 'live' : 'sandbox' });
const msgBase = (kind: 'WHATSAPP' | 'EMAIL' | 'SMS', provider: string) => (mode: ChannelMode): Record<string, string> => (mode === 'simulated' ? { [`${kind}_MODE`]: 'mock' } : { [`${kind}_MODE`]: 'real', [`${kind}_PROVIDER`]: provider, [`${kind}_TEST_MODE`]: mode === 'sandbox' ? 'true' : 'false' });

export const LEGACY_PROVIDERS: readonly ProviderSpec[] = [
  // ───────────── payments ─────────────
  { id: 'paymob', channel: 'payments', label: 'Paymob Accept (cards, wallets, Egypt)', modes: ['simulated', 'sandbox', 'live'], envBase: payBase('paymob'), needsHuman: ['NH-PSP'],
    fields: [
      f({ key: 'secretKey', env: 'PAYMOB_SECRET_KEY', secret: true, required: true, purpose: 'paymob-secret-key', founder: 'Paymob dashboard > Settings > Account Info > Secret key (egy_sk_test_... for sandbox, egy_sk_live_... for live).' }),
      f({ key: 'publicKey', env: 'PAYMOB_PUBLIC_KEY', secret: true, required: true, purpose: 'paymob-public-key', founder: 'Same page: Public key (egy_pk_test_... / egy_pk_live_...).' }),
      f({ key: 'hmacSecret', env: 'PAYMOB_HMAC_SECRET', secret: true, required: true, purpose: 'paymob-hmac-secret', founder: 'Paymob dashboard > Settings > Account Info > HMAC secret.' }),
      f({ key: 'integrationIds', env: 'PAYMOB_INTEGRATION_IDS', secret: false, required: true, pattern: /^\d+(\s*,\s*\d+)*$/, patternHint: 'comma list of numbers', founder: 'Paymob dashboard > Developers > Payment Integrations: the numeric id of each card integration (and wallet integration) to offer.' }),
      f({ key: 'apiUrl', env: 'PAYMOB_API_URL', secret: false, required: false, pattern: https, patternHint: 'https URL', founder: 'Optional: only if Paymob gives a regional host (default https://accept.paymob.com).' }),
      ...PAY_COMMON],
    webhook: { path: '/api/v1/pay/webhooks/paymob', scheme: 'HMAC-SHA512 over the documented fields, `hmac` query parameter', register: 'Paymob dashboard > Developers > Payment Integrations > each integration > Transaction processed callback' },
    vendorSteps: [{ title: 'Paymob merchant onboarding complete (KYC, settlement bank account)', owner: 'founder', evidence: 'Paymob dashboard shows the live account active' }, { title: 'Card and wallet integrations created, numeric ids noted', owner: 'founder', evidence: 'Payment Integrations list shows each id' }] },
  { id: 'fawry', channel: 'payments', label: 'Fawry (reference codes, Egypt)', modes: ['simulated', 'sandbox', 'live'], envBase: payBase('fawry'), needsHuman: ['NH-PSP'],
    fields: [
      f({ key: 'merchantCode', env: 'FAWRY_MERCHANT_CODE', secret: true, required: true, purpose: 'fawry-merchant-code', founder: 'Fawry merchant code (staging code for sandbox, production code for live).' }),
      f({ key: 'secureKey', env: 'FAWRY_SECURE_KEY', secret: true, required: true, purpose: 'fawry-secure-key', founder: 'Fawry security key issued with the merchant code (staging and production differ).' }),
      f({ key: 'apiUrl', env: 'FAWRY_API_URL', secret: false, required: false, pattern: https, patternHint: 'https URL', founder: 'Optional override; defaults to the Fawry staging / production hosts.' }),
      ...PAY_COMMON],
    webhook: { path: '/api/v1/pay/webhooks/fawry', scheme: 'messageSignature = SHA-256 over refNumber, merchantRefNumber, amounts, status, method and the secure key', register: 'Fawry merchant portal > Integration > Callback URL' },
    vendorSteps: [{ title: 'Fawry merchant agreement signed and staging credentials received', owner: 'founder', evidence: 'merchant code and secure key in hand' }] },
  { id: 'stripe', channel: 'payments', label: 'Stripe (test mode)', modes: ['simulated', 'sandbox'], envBase: payBase('stripe'), needsHuman: ['NH-PSP'],
    fields: [
      f({ key: 'secretKey', env: 'STRIPE_SECRET_KEY', secret: true, required: true, purpose: 'stripe-secret-key', founder: 'Stripe Dashboard (test mode) > Developers > API keys > Secret key (sk_test_...) or a restricted key (rk_test_...).' }),
      f({ key: 'webhookSecret', env: 'STRIPE_WEBHOOK_SECRET', secret: true, required: true, purpose: 'stripe-webhook-secret', founder: 'Stripe Dashboard > Developers > Webhooks > the endpoint > Signing secret (whsec_...).' }),
      f({ key: 'allowLive', env: 'STRIPE_ALLOW_LIVE', secret: false, required: false, pattern: /^(true|false)$/, patternHint: 'true or false', founder: 'Leave unset. Stripe is a test-mode provider; live keys are refused unless the founder deliberately sets this to true.' }),
      ...PAY_COMMON],
    webhook: { path: '/api/v1/pay/webhooks/stripe', scheme: 'Stripe-Signature t=<unix>,v1=<HMAC-SHA256(whsec, "<t>.<rawBody>")>, 300 s tolerance', register: 'Stripe Dashboard (test mode) > Developers > Webhooks > Add endpoint; events checkout.session.*, payment_intent.*, charge.refunded, charge.dispute.*' },
    vendorSteps: [{ title: 'Stripe account created, test mode used', owner: 'founder', evidence: 'Dashboard shows the Test mode toggle on' }], note: 'Test mode only: `live` is not offered. The founder decides separately whether Stripe may ever take live money.' },
  { id: 'kiorly_pay', channel: 'payments', label: 'Kiorly Pay gateway (neutral contract)', modes: ['simulated', 'sandbox', 'live'], envBase: payBase('kiorly_pay'), needsHuman: ['NH-PSP'],
    fields: [
      f({ key: 'apiUrl', env: 'KIORLYPAY_API_URL', secret: false, required: true, pattern: https, patternHint: 'https URL', founder: 'Base URL of the Kiorly Pay gateway for this environment (set by whoever deploys it; no vendor involved).' }),
      f({ key: 'apiKey', env: 'KIORLYPAY_API_KEY', secret: true, required: true, purpose: 'kiorlypay-api-key', founder: 'API key the gateway issues to this deployment (you generate it on the gateway side).' }),
      f({ key: 'webhookSecret', env: 'KIORLYPAY_WEBHOOK_SECRET', secret: true, required: true, purpose: 'kiorlypay-webhook-secret', founder: 'Shared webhook signing secret, at least 16 characters (you generate it; the gateway is configured with the same value).' }),
      ...PAY_COMMON],
    webhook: { path: '/api/v1/pay/webhooks/kiorly_pay', scheme: 'X-Webhook-Timestamp + X-Webhook-Signature = sha256=HMAC-SHA256(secret, "<ts>.<rawBody>")', register: 'Kiorly Pay console: webhook endpoint' },
    vendorSteps: [{ title: 'Kiorly Pay gateway deployed for the environment, funds-flow cleared by counsel', owner: 'founder', evidence: 'counsel gate recorded; gateway health OK' }] },

  // ───────────── whatsapp messages ─────────────
  { id: 'meta', channel: 'whatsapp_messages', label: 'WhatsApp Business Cloud API (Meta)', modes: ['simulated', 'sandbox', 'live'], envBase: msgBase('WHATSAPP', 'meta'), needsHuman: ['NH-WA'],
    fields: [
      f({ key: 'accessToken', env: 'WHATSAPP_API_KEY', secret: true, required: true, purpose: 'whatsapp-access-token', founder: 'Meta Business > System user > permanent access token with whatsapp_business_messaging and whatsapp_business_management.' }),
      f({ key: 'phoneNumberId', env: 'WHATSAPP_SENDER_ID', secret: false, required: true, pattern: digits, patternHint: 'numeric id', founder: 'WhatsApp Manager > API Setup > Phone number ID (not the phone number itself). The Meta test number works for sandbox.' }),
      f({ key: 'appSecret', env: 'WHATSAPP_WEBHOOK_SECRET', secret: true, required: true, purpose: 'whatsapp-app-secret', founder: 'Meta app > Settings > Basic > App secret (signs every webhook with X-Hub-Signature-256).' }),
      f({ key: 'verifyToken', env: 'WHATSAPP_VERIFY_TOKEN', secret: true, required: true, purpose: 'whatsapp-verify-token', founder: 'A random string you choose (16+ characters); type the same value in the Meta webhook setup page.' }),
      f({ key: 'wabaId', env: 'WHATSAPP_WABA_ID', secret: false, required: true, requiredIn: ['live'], pattern: digits, patternHint: 'numeric id', founder: 'WhatsApp Business Account ID (template submission and sync use it). Applied from the environment document; a value saved in the MESSAGING_CHANNELS configuration (maker-checker) takes precedence.' }),
      f({ key: 'apiUrl', env: 'WHATSAPP_API_URL', secret: false, required: false, pattern: https, patternHint: 'https URL', founder: 'Optional override of https://graph.facebook.com/<version>.' }),
      ...MSG_COMMON('WHATSAPP')],
    webhook: { path: '/api/v1/messaging/webhooks/whatsapp', scheme: 'GET hub.challenge with the verify token; POST X-Hub-Signature-256 = sha256 HMAC of the raw body with the app secret', register: 'Meta app > WhatsApp > Configuration > Webhook: callback URL + verify token; subscribe to `messages`' },
    vendorSteps: [
      { title: 'Meta Business verification complete and WABA created', owner: 'founder', evidence: 'Business Manager shows Verified' },
      { title: 'Message templates (EN and AR) submitted and APPROVED', owner: 'vendor', evidence: 'the template registry on the ops screen shows every row APPROVED' },
      { title: 'Display name approved and phone number registered with a payment method on the WABA', owner: 'founder', evidence: 'WhatsApp Manager shows the number Connected' }] },

  // ───────────── whatsapp bot ─────────────
  { id: 'meta', channel: 'whatsapp_bot', label: 'WhatsApp assistant on the same Cloud API number', modes: ['simulated', 'sandbox', 'live'],
    envBase: () => ({}), needsHuman: ['NH-WA', 'NH-LLM'],
    fields: [
      f({ key: 'assistantBaseUrl', env: 'ASSISTANT_BASE_URL', secret: false, required: false, pattern: https, patternHint: 'https URL', founder: 'Only for the AI-assisted bot: the LLM endpoint. Leave empty to keep the deterministic booking state machine (no LLM, the default and the safe launch state).' }),
      f({ key: 'assistantModel', env: 'ASSISTANT_MODEL', secret: false, required: false, founder: 'Only for the AI-assisted bot: model name. Leave empty for the deterministic bot.' }),
      f({ key: 'assistantApiKey', env: 'ASSISTANT_API_KEY', secret: true, required: false, purpose: 'assistant-api-key', founder: 'Only for the AI-assisted bot: the LLM API key (after DPA and data-residency sign-off, NH-LLM).' })],
    webhook: { path: '/api/v1/messaging/webhooks/whatsapp', scheme: 'same webhook as whatsapp_messages (inbound `messages` events)', register: 'already registered for whatsapp_messages; the bot needs no second webhook' },
    vendorSteps: [
      { title: 'whatsapp_messages is in the same mode or higher (the bot shares its number, token and webhook)', owner: 'engineer', evidence: 'cross-channel check on the ops screen is green' },
      { title: 'Flags kiorly.whatsapp_booking (and for the AI path kiorly.whatsapp_ai_assistant, growth.assistant_real_model) approved by a second super admin', owner: 'founder', evidence: 'flag control plane shows ON with an approval record' },
      { title: 'Opt-in wording for WhatsApp approved by counsel (patients message first or opt in on the web)', owner: 'founder', evidence: 'consent text recorded in the consent registry' }],
    note: 'No credentials of its own: it rides on whatsapp_messages. The LLM fields are optional; empty = deterministic bot.' },

  // ───────────── email ─────────────
  { id: 'ses', channel: 'email', label: 'Amazon SES', modes: ['simulated', 'sandbox', 'live'], envBase: msgBase('EMAIL', 'ses'), needsHuman: ['NH-EMAIL'],
    fields: [
      f({ key: 'apiUrl', env: 'EMAIL_API_URL', secret: false, required: true, pattern: /^https:\/\/email\.[a-z]{2}(-[a-z]+)+-\d\.amazonaws\.com$/, patternHint: 'https://email.<region>.amazonaws.com', founder: 'The SES region endpoint, e.g. https://email.eu-central-1.amazonaws.com (the region where the domain is verified).' }),
      f({ key: 'accessKey', env: 'EMAIL_API_KEY', secret: true, required: true, purpose: 'ses-smtp-credentials', founder: 'An IAM user limited to ses:SendEmail; store ONE secret whose value is <ACCESS_KEY_ID>:<SECRET_ACCESS_KEY>.' }),
      f({ key: 'senderId', env: 'EMAIL_SENDER_ID', secret: false, required: true, pattern: email, patternHint: 'name@domain', founder: 'The From address on the verified domain, e.g. the no-reply or care address.' }),
      f({ key: 'webhookSecret', env: 'EMAIL_WEBHOOK_SECRET', secret: true, required: true, purpose: 'ses-webhook-secret', founder: 'A random 16+ character password you choose; it goes in the SNS subscription URL (basic auth) for bounce and complaint notifications.' }),
      f({ key: 'configurationSet', env: 'EMAIL_SES_CONFIGURATION_SET', secret: false, required: false, founder: 'Optional SES configuration set name that publishes delivery / bounce / complaint events to SNS.' }),
      ...MSG_COMMON('EMAIL')],
    webhook: { path: '/api/v1/messaging/webhooks/email', scheme: 'SNS HTTPS subscription with basic-auth password = EMAIL_WEBHOOK_SECRET; SubscriptionConfirmation handled', register: 'SES configuration set > event destination > SNS topic > HTTPS subscription to the callback URL' },
    vendorSteps: [
      { title: 'Sending domain verified in SES with DKIM, SPF and DMARC records published', owner: 'founder', evidence: 'ops domain check shows SPF, DKIM, DMARC all pass' },
      { title: 'SES production access granted (out of the sandbox)', owner: 'vendor', evidence: 'SES console shows Production access: Granted' }] },
  { id: 'smtp', channel: 'email', label: 'SMTP relay (authenticated submission)', modes: ['simulated', 'sandbox', 'live'], envBase: msgBase('EMAIL', 'smtp'), needsHuman: ['NH-EMAIL'],
    fields: [
      f({ key: 'host', env: 'SMTP_HOST', secret: false, required: true, pattern: /^[a-z0-9.-]+$/i, patternHint: 'host name', founder: 'The relay host name from your mail provider (e.g. the SES SMTP endpoint, the hosting mail server).' }),
      f({ key: 'port', env: 'SMTP_PORT', secret: false, required: false, pattern: /^\d{2,5}$/, patternHint: 'port number', founder: 'Port: 587 (STARTTLS, default) or 465 (TLS).' }),
      f({ key: 'secure', env: 'SMTP_SECURE', secret: false, required: false, pattern: /^(starttls|tls|none)$/, patternHint: 'starttls, tls or none', founder: 'starttls (default) or tls. `none` is refused except on loopback.' }),
      f({ key: 'user', env: 'SMTP_USER', secret: false, required: true, founder: 'SMTP user name from the provider.' }),
      f({ key: 'password', env: 'SMTP_PASSWORD', secret: true, required: true, purpose: 'smtp-password', founder: 'SMTP password from the provider.' }),
      f({ key: 'senderId', env: 'EMAIL_SENDER_ID', secret: false, required: true, pattern: email, patternHint: 'name@domain', founder: 'The From address the relay allows you to send as.' }),
      ...MSG_COMMON('EMAIL')],
    vendorSteps: [{ title: 'Sending domain has SPF, DKIM and DMARC published for the relay', owner: 'founder', evidence: 'ops domain check shows SPF, DKIM, DMARC all pass' }],
    note: 'SMTP reports acceptance only: no DELIVERED / READ and no bounce webhook. Prefer SES for production volume.' },

  // ───────────── sms ─────────────
  { id: 'aggregator', channel: 'sms', label: 'Regional SMS aggregator (Egypt)', modes: ['simulated', 'sandbox', 'live'], envBase: msgBase('SMS', 'aggregator'), needsHuman: ['NH-SMS'],
    fields: [
      f({ key: 'apiUrl', env: 'SMS_API_URL', secret: false, required: true, pattern: https, patternHint: 'https URL', founder: 'The aggregator HTTP API base URL from your contract.' }),
      f({ key: 'apiKey', env: 'SMS_API_KEY', secret: true, required: true, purpose: 'sms-api-key', founder: 'The aggregator API key / token.' }),
      f({ key: 'senderId', env: 'SMS_SENDER_ID', secret: false, required: true, founder: 'The registered sender id (alphanumeric, e.g. the approved brand name).' }),
      f({ key: 'webhookSecret', env: 'SMS_WEBHOOK_SECRET', secret: true, required: true, purpose: 'sms-webhook-secret', founder: 'Secret the aggregator uses to sign delivery receipts (16+ characters).' }),
      ...MSG_COMMON('SMS')],
    webhook: { path: '/api/v1/messaging/webhooks/sms', scheme: 'generic X-Webhook-Timestamp + X-Webhook-Signature HMAC-SHA256, or the aggregator DLR token in the URL (wire format in the MESSAGING_CHANNELS aggregator block)', register: 'Aggregator portal: delivery-report URL' },
    vendorSteps: [{ title: 'Sender id registered with the Egyptian operators (via the aggregator)', owner: 'vendor', evidence: 'aggregator portal shows the sender id Approved' }, { title: 'Aggregator request / response format recorded in the MESSAGING_CHANNELS aggregator block', owner: 'engineer', evidence: 'ops connection check passes' }] },
  { id: 'twilio', channel: 'sms', label: 'Twilio-style SMS (Twilio, or any API compatible with its Messages resource)', modes: ['simulated', 'sandbox', 'live'], envBase: msgBase('SMS', 'twilio'), needsHuman: ['NH-SMS'],
    fields: [
      f({ key: 'apiKey', env: 'SMS_API_KEY', secret: true, required: true, purpose: 'sms-api-key', founder: 'Twilio Console: store ONE secret whose value is <AccountSid>:<AuthToken> (test credentials for sandbox).' }),
      f({ key: 'senderId', env: 'SMS_SENDER_ID', secret: false, required: true, founder: 'Twilio sending number (E.164) or alphanumeric sender id or Messaging Service SID.' }),
      f({ key: 'publicWebhookUrl', env: 'SMS_WEBHOOK_PUBLIC_URL', secret: false, required: true, pattern: https, patternHint: 'https URL', founder: 'The exact public https URL Twilio will call for status callbacks (Twilio signs this URL).' }),
      f({ key: 'apiUrl', env: 'SMS_API_URL', secret: false, required: false, pattern: https, patternHint: 'https URL', founder: 'Optional: only for a Twilio-compatible vendor with another host (default https://api.twilio.com).' }),
      ...MSG_COMMON('SMS')],
    webhook: { path: '/api/v1/messaging/webhooks/sms', scheme: 'X-Twilio-Signature = base64 HMAC-SHA1 of URL + sorted POST params with the Auth Token', register: 'Twilio Console > Messaging > number / service > status callback URL' },
    vendorSteps: [{ title: 'Twilio account upgraded, Egypt geo-permission enabled, sender registered', owner: 'founder', evidence: 'Console shows Egypt enabled and the sender Active' }] },
];

export const PROVIDERS: readonly ProviderSpec[] = [...LEGACY_PROVIDERS, ...FAMILY_PROVIDERS];
export const providersFor = (channel: AnyChannel): ProviderSpec[] => PROVIDERS.filter((p) => p.channel === channel);
export const providerSpec = (channel: AnyChannel, id: string): ProviderSpec | undefined => PROVIDERS.find((p) => p.channel === channel && p.id === id);
