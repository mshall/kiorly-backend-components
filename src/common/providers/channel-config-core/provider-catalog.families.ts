import type { FieldSpec, ProviderSpec } from './provider-catalog';

/**
 * PROVIDER-ADAPTERS (1 Dec 2026): catalogue entries of the provider families built under `src/providers`. DATA only, like the rest of the catalogue: field names, secret REFERENCE purposes
 * and what the founder or the vendor must supply. Every adapter listed here is FIXTURE_TESTED (built to the vendor's documented API shape and exercised against recorded fixtures through an
 * injected transport); none has been verified against a real provider. `simulated` mode needs no entry: the deterministic fixture adapter of the family is used.
 * Nothing here is AWS-specific: the secret reference grammar already carries aws-sm, huawei-csms and env.
 */
const https = /^https:\/\/[^\s]+$/;
const f = (o: FieldSpec): FieldSpec => o;
const url = (key: string, founder: string, required = true): FieldSpec => f({ key, secret: false, required, pattern: https, patternHint: 'https URL', founder });
const sec = (key: string, purpose: string, founder: string, required = true): FieldSpec => f({ key, secret: true, required, purpose, founder });
const txt = (key: string, founder: string, required = true, pattern?: RegExp, patternHint?: string): FieldSpec => f({ key, secret: false, required, founder, ...(pattern ? { pattern, patternHint } : {}) });
const base = () => ({ envBase: () => ({}) as Record<string, string> });
const MODES: ProviderSpec['modes'] = ['simulated', 'sandbox', 'live'];
const FIXTURE_NOTE = 'FIXTURE_TESTED: built to the vendor documentation and exercised against recorded fixtures only; never verified against the real provider.';

export const FAMILY_PROVIDERS: readonly ProviderSpec[] = [
  // ───────────── push ─────────────
  { id: 'fcm', channel: 'push', label: 'Firebase Cloud Messaging (HTTP v1)', modes: MODES, ...base(), needsHuman: ['NH-PUSH'], note: FIXTURE_NOTE,
    fields: [sec('serviceAccountJson', 'fcm-service-account', 'Firebase console > Project settings > Service accounts > generate a key; store the JSON as one secret.'), txt('projectId', 'Firebase project id.', true, /^[a-z0-9-]{4,40}$/, 'project id')],
    vendorSteps: [{ title: 'Firebase project created and the Android / iOS apps registered', owner: 'founder', evidence: 'Firebase console lists both apps' }] },
  { id: 'expo', channel: 'push', label: 'Expo push service', modes: MODES, ...base(), needsHuman: ['NH-PUSH'], note: FIXTURE_NOTE,
    fields: [sec('accessToken', 'expo-access-token', 'expo.dev > Account settings > Access tokens (enhanced push security).')],
    vendorSteps: [{ title: 'Expo project linked to the app build', owner: 'engineer', evidence: 'an Expo push token is minted by a test build' }] },
  { id: 'apns', channel: 'push', label: 'Apple Push Notification service (token auth, HTTP/2)', modes: MODES, ...base(), needsHuman: ['NH-PUSH', 'NH-APPLE'], note: FIXTURE_NOTE,
    fields: [sec('keyP8', 'apns-key-p8', 'Apple Developer > Keys > APNs key (.p8 contents).'), txt('keyId', 'The 10 character key id.', true, /^[A-Z0-9]{10}$/, '10 characters'), txt('teamId', 'Apple team id.', true, /^[A-Z0-9]{10}$/, '10 characters'), txt('bundleId', 'The app bundle id (apns-topic).', true, /^[A-Za-z0-9.-]{3,100}$/, 'bundle id')],
    vendorSteps: [{ title: 'Apple Developer Program account with push capability on the bundle id', owner: 'founder', evidence: 'App ID shows Push Notifications enabled' }] },

  // ───────────── e-signature (never a legal-validity claim) ─────────────
  { id: 'docusign', channel: 'esign', label: 'DocuSign eSignature REST v2.1 (envelopes, Connect webhook)', modes: MODES, ...base(), needsHuman: ['NH-ESIGN'], note: `${FIXTURE_NOTE} Legal validity is never claimed by this layer.`,
    fields: [url('baseUrl', 'The account base URI from the DocuSign login-info (demo or production).'), txt('accountId', 'DocuSign API account id (GUID).', true, /^[0-9a-f-]{36}$/i, 'GUID'), sec('accessToken', 'docusign-access-token', 'A JWT-grant access token minted by your integration key (store the token source; this layer reads the current value).'), sec('connectHmacKey', 'docusign-connect-hmac', 'DocuSign Connect > HMAC key used to sign webhooks.')],
    webhook: { path: '/api/v1/admin/provider-adapters/webhooks/esign/docusign', scheme: 'X-DocuSign-Signature-1 = base64 HMAC-SHA256 of the raw body', register: 'DocuSign admin > Connect > Add configuration' },
    vendorSteps: [{ title: 'Integration key created and consent granted; legal review of the signature type per document class', owner: 'founder', evidence: 'counsel note on which document classes may use which signature type' }] },
  { id: 'csc', channel: 'esign', label: 'Cloud Signature Consortium API v2 (remote qualified/advanced signing service)', modes: MODES, ...base(), needsHuman: ['NH-ESIGN', 'NH-TSP'], note: `${FIXTURE_NOTE} For a trust service provider that exposes the CSC standard API; whether a signature is legally valid is the provider's and counsel's decision, never this layer's.`,
    fields: [url('baseUrl', 'The trust service provider CSC API base URL.'), txt('credentialId', 'The signing credential id issued to this deployment.', true, /^[A-Za-z0-9_.:-]{4,120}$/, 'credential id'), sec('accessToken', 'csc-access-token', 'OAuth2 access token source for the CSC service.')],
    vendorSteps: [{ title: 'Contract with a licensed trust service provider and a signing credential issued', owner: 'founder', evidence: 'credential id in hand and certificate chain reviewed by counsel' }] },

  // ───────────── identity: national id lookup and OTP ─────────────
  { id: 'nid_partner', channel: 'identity_nid', label: 'National-ID verification partner (contract-defined REST API)', modes: MODES, ...base(), needsHuman: ['NH-NID'], note: `${FIXTURE_NOTE} No public Egyptian national-ID API exists: this adapter implements Kiorly's neutral contract; the partner's real request mapping is added once a contract and sandbox exist.`,
    fields: [url('baseUrl', 'Partner API base URL from the contract.'), sec('apiKey', 'nid-api-key', 'Partner API key.'), sec('signingSecret', 'nid-signing-secret', 'Shared secret used to sign requests and webhooks (HMAC-SHA256).')],
    webhook: { path: '/api/v1/admin/provider-adapters/webhooks/identity_nid/nid_partner', scheme: 'X-Webhook-Timestamp + X-Webhook-Signature = sha256=HMAC-SHA256(secret, "<ts>.<rawBody>")', register: 'Partner portal' },
    vendorSteps: [{ title: 'Data-processing agreement and lawful basis for national-ID lookups approved by counsel', owner: 'founder', evidence: 'counsel gate recorded' }, { title: 'Partner contract, sandbox account and IP allow-list entry', owner: 'founder', evidence: 'sandbox call succeeds from the allow-listed address' }] },
  { id: 'twilio_verify', channel: 'identity_otp', label: 'Twilio Verify v2 (OTP)', modes: MODES, ...base(), needsHuman: ['NH-SMS'], note: FIXTURE_NOTE,
    fields: [sec('credentials', 'twilio-verify-credentials', 'Store ONE secret whose value is <AccountSid>:<AuthToken>.'), txt('serviceSid', 'Verify service SID.', true, /^VA[0-9a-f]{32}$/i, 'VA + 32 hex'), url('baseUrl', 'Optional host override (default https://verify.twilio.com).', false)],
    vendorSteps: [{ title: 'Verify service created and Egypt geo-permission enabled', owner: 'founder', evidence: 'Console shows the service and Egypt enabled' }] },
  { id: 'sms_otp', channel: 'identity_otp', label: 'Kiorly-generated OTP over the SMS channel (hashed at rest, expiry, attempt limit)', modes: MODES, ...base(), needsHuman: ['NH-SMS'], note: `${FIXTURE_NOTE} Sends through the existing sms channel; its own mode must be at least this mode.`,
    fields: [sec('otpPepper', 'otp-pepper', 'A random 32+ character secret that peppers the stored OTP hash (generate it yourself).')],
    vendorSteps: [{ title: 'sms channel configured and approved in the same mode', owner: 'engineer', evidence: 'sms channel overview is green' }] },

  // ───────────── insurance and claims ─────────────
  { id: 'fhir_r4', channel: 'insurance', label: 'HL7 FHIR R4 payer API (CoverageEligibilityRequest, Claim, ClaimResponse)', modes: MODES, ...base(), needsHuman: ['NH-INSURER'], note: `${FIXTURE_NOTE} Insurers in Egypt publish no open API: each insurer mapping is added on top of this FHIR R4 contract once the insurer supplies its specification.`,
    fields: [url('baseUrl', 'The payer FHIR base URL.'), sec('clientSecret', 'insurer-client-secret', 'OAuth2 client secret for the client-credentials grant.'), txt('clientId', 'OAuth2 client id.', true, /^[A-Za-z0-9_.:-]{4,120}$/, 'client id'), url('tokenUrl', 'The payer OAuth2 token endpoint.')],
    vendorSteps: [{ title: 'Payer agreement, API specification, sandbox account and IP allow-list', owner: 'founder', evidence: 'sandbox eligibility call succeeds' }] },

  // ───────────── PACS / DICOMweb ─────────────
  { id: 'dicomweb', channel: 'pacs', label: 'DICOMweb (QIDO-RS, WADO-RS, STOW-RS)', modes: MODES, ...base(), needsHuman: ['NH-PACS'], note: FIXTURE_NOTE,
    fields: [url('baseUrl', 'DICOMweb root of the PACS (e.g. .../dicom-web).'), sec('bearerToken', 'pacs-bearer-token', 'Access token or API key accepted by the PACS gateway.'), url('viewerUrl', 'Base URL of the viewer used to build study links.', false)],
    vendorSteps: [{ title: 'PACS reachable from the API over a private link (VPN or allow-list) and a service account created', owner: 'founder', evidence: 'QIDO studies query succeeds' }] },
  { id: 'orthanc', channel: 'pacs', label: 'Orthanc REST API', modes: MODES, ...base(), needsHuman: ['NH-PACS'], note: FIXTURE_NOTE,
    fields: [url('baseUrl', 'Orthanc base URL.'), txt('username', 'Orthanc user name.'), sec('password', 'orthanc-password', 'Orthanc password.'), url('viewerUrl', 'Base URL of the viewer used to build study links.', false)],
    vendorSteps: [{ title: 'Orthanc exposed over TLS on a private link with a read-only user', owner: 'founder', evidence: 'system call returns the version' }] },

  // ───────────── lab analyser interfaces ─────────────
  { id: 'hl7_mllp', channel: 'lab_analyser', label: 'HL7 v2 over MLLP (ORU^R01 results, ORM^O01 orders)', modes: MODES, ...base(), needsHuman: ['NH-ANALYSER'], note: FIXTURE_NOTE,
    fields: [txt('host', 'LIS / analyser interface engine host.', true, /^[a-z0-9.-]+$/i, 'host name'), txt('port', 'MLLP port.', true, /^\d{2,5}$/, 'port'), txt('sendingApplication', 'MSH-3 sending application name.', false), txt('sendingFacility', 'MSH-4 sending facility.', false)],
    vendorSteps: [{ title: 'Analyser or middleware vendor supplies its HL7 interface specification and a test channel', owner: 'vendor', evidence: 'a captured ORU^R01 sample' }] },
  { id: 'astm', channel: 'lab_analyser', label: 'ASTM E1381/E1394 serial or TCP analyser protocol', modes: MODES, ...base(), needsHuman: ['NH-ANALYSER'], note: FIXTURE_NOTE,
    fields: [txt('host', 'Analyser or serial-to-IP gateway host.', true, /^[a-z0-9.-]+$/i, 'host name'), txt('port', 'TCP port.', true, /^\d{2,5}$/, 'port')],
    vendorSteps: [{ title: 'Analyser vendor supplies its ASTM record layout and test mode', owner: 'vendor', evidence: 'a captured result frame sequence' }] },

  // ───────────── maps and geocoding ─────────────
  { id: 'amazon_location', channel: 'maps', label: 'Amazon Location Service Places v2', modes: MODES, ...base(), needsHuman: ['NH-MAPS'], note: FIXTURE_NOTE,
    fields: [url('baseUrl', 'https://places.geo.<region>.amazonaws.com'), sec('apiKey', 'maps-api-key', 'Amazon Location API key.')], vendorSteps: [{ title: 'API key restricted to the Places actions', owner: 'founder', evidence: 'console shows the restriction' }] },
  { id: 'google_geocoding', channel: 'maps', label: 'Google Geocoding API', modes: MODES, ...base(), needsHuman: ['NH-MAPS'], note: FIXTURE_NOTE,
    fields: [sec('apiKey', 'maps-api-key', 'Google Cloud API key restricted to the Geocoding API and the server address.'), url('baseUrl', 'Optional override (default https://maps.googleapis.com).', false)], vendorSteps: [{ title: 'Billing enabled and key restricted', owner: 'founder', evidence: 'Cloud console shows the restriction' }] },
  { id: 'nominatim', channel: 'maps', label: 'OpenStreetMap Nominatim (self-hosted or a commercial host)', modes: MODES, ...base(), needsHuman: ['NH-MAPS'], note: `${FIXTURE_NOTE} The public Nominatim host is not for production use: point this at your own instance.`,
    fields: [url('baseUrl', 'Your Nominatim base URL.'), txt('userAgent', 'A descriptive User-Agent required by the Nominatim usage policy.', true, /^[\x20-\x7e]{6,120}$/, 'ASCII text')], vendorSteps: [{ title: 'Self-hosted Nominatim with an Egypt extract', owner: 'engineer', evidence: 'status endpoint returns OK' }] },

  // ───────────── KYC and provider licence verification ─────────────
  { id: 'onfido', channel: 'kyc_identity', label: 'Onfido-style document and selfie check (applicants, checks, signed webhook)', modes: MODES, ...base(), needsHuman: ['NH-KYC'], note: FIXTURE_NOTE,
    fields: [url('baseUrl', 'API base URL (region host from the vendor).'), sec('apiToken', 'kyc-api-token', 'API token.'), sec('webhookToken', 'kyc-webhook-token', 'Webhook signing token (HMAC-SHA256).')],
    webhook: { path: '/api/v1/admin/provider-adapters/webhooks/kyc_identity/onfido', scheme: 'X-SHA2-Signature = hex HMAC-SHA256 of the raw body', register: 'Vendor dashboard > Webhooks' },
    vendorSteps: [{ title: 'Vendor account, sandbox token and data-residency decision', owner: 'founder', evidence: 'sandbox applicant can be created' }] },
  { id: 'licence_registry', channel: 'kyc_licence', label: 'Professional licence registry (medical syndicate; contract-defined REST API)', modes: MODES, ...base(), needsHuman: ['NH-LICENCE'], note: `${FIXTURE_NOTE} No public registry API is documented: this implements Kiorly's neutral contract; a verified result only ever RECOMMENDS, the human review decision stays with ops.`,
    fields: [url('baseUrl', 'Registry or partner API base URL.'), sec('apiKey', 'licence-api-key', 'Registry or partner API key.')],
    vendorSteps: [{ title: 'Written agreement with the registry (or its licensed data partner) and a sandbox', owner: 'founder', evidence: 'sandbox lookup succeeds' }] },

  // ───────────── upload malware scanning ─────────────
  { id: 'clamd', channel: 'malware_scan', label: 'ClamAV clamd (INSTREAM over TCP)', modes: MODES, ...base(), needsHuman: ['NH-SCAN'], note: FIXTURE_NOTE,
    fields: [txt('host', 'clamd host (a sidecar or private service).', true, /^[a-z0-9.-]+$/i, 'host name'), txt('port', 'clamd TCP port (default 3310).', false, /^\d{2,5}$/, 'port')],
    vendorSteps: [{ title: 'clamd deployed as a sidecar or private service with fresh signatures', owner: 'engineer', evidence: 'PING returns PONG and the EICAR test file is detected' }] },
  { id: 'virustotal_hash', channel: 'malware_scan', label: 'VirusTotal v3 hash lookup (file contents never leave Kiorly)', modes: MODES, ...base(), needsHuman: ['NH-SCAN'], note: `${FIXTURE_NOTE} A hash that is unknown to the service is reported UNKNOWN, never CLEAN.`,
    fields: [sec('apiKey', 'virustotal-api-key', 'VirusTotal API key.'), url('baseUrl', 'Optional override (default https://www.virustotal.com).', false)], vendorSteps: [{ title: 'API key with an acceptable quota', owner: 'founder', evidence: 'quota shown in the account' }] },

  // ───────────── bank statement feeds ─────────────
  { id: 'berlin_group', channel: 'bank_feed', label: 'Berlin Group NextGenPSD2 XS2A account information (open-banking style)', modes: MODES, ...base(), needsHuman: ['NH-BANK'], note: `${FIXTURE_NOTE} Egyptian banks mostly offer file delivery instead; see camt053_sftp.`,
    fields: [url('baseUrl', 'The bank XS2A base URL.'), sec('accessToken', 'bank-access-token', 'OAuth2 access token source for the AIS consent.'), txt('consentId', 'Established AIS consent id.', true, /^[A-Za-z0-9_.:-]{6,120}$/, 'consent id')],
    vendorSteps: [{ title: 'Bank onboarding as an account information service provider, consent established by the account holder', owner: 'founder', evidence: 'consent status valid' }] },
  { id: 'camt053_sftp', channel: 'bank_feed', label: 'ISO 20022 camt.053 / MT940 statement files (bank host-to-host drop)', modes: MODES, ...base(), needsHuman: ['NH-BANK'], note: `${FIXTURE_NOTE} The file source (SFTP drop or bucket) is injected; the parser is the contract.`,
    fields: [txt('host', 'SFTP host of the bank drop.', true, /^[a-z0-9.-]+$/i, 'host name'), txt('user', 'SFTP user.'), sec('privateKey', 'bank-sftp-private-key', 'SFTP private key.'), txt('directory', 'Remote directory of statement files.', true, /^\/[A-Za-z0-9_./-]{0,200}$/, 'absolute path')],
    vendorSteps: [{ title: 'Bank enables statement file delivery and registers the Kiorly key and source address', owner: 'founder', evidence: 'a test camt.053 file arrives' }] },
];
