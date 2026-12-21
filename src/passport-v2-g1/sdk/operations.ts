import type { SdkErrorCode } from './errors';
import type { Schema } from './schema';
import { toJsonSchema } from './schema';
import { CONTRACT_VERSION } from './version';

/** Personas the SERVER derives from the authenticated session. The SDK never accepts one from a caller. */
export const PERSONAS = ['RECEPTION', 'CASHIER', 'CLINICIAN', 'TECHNICIAN', 'PHARMACIST', 'NURSE', 'BRANCH_MANAGER', 'ADMIN', 'PATIENT', 'DELEGATE'] as const;
export type Persona = (typeof PERSONAS)[number];
const STAFF_FRONT: Persona[] = ['RECEPTION', 'BRANCH_MANAGER', 'ADMIN'];
const CLINICAL: Persona[] = ['CLINICIAN', 'TECHNICIAN', 'PHARMACIST', 'NURSE'];

export const OPERATION_IDS = [
  'lookupPatient', 'registerPatient', 'scanQr', 'linkPatient', 'invitePatient', 'requestConsent', 'requestDocument', 'releaseDocument',
  'verifyIdentity', 'getFamilyContext', 'recordArrival', 'requestPayment', 'launchPortal', 'resolveIdentityConflict',
] as const;
export type OperationId = (typeof OPERATION_IDS)[number];
/** documents and payments are conditional on what a product supports (s26); everything else is required for certification. */
export type Conditional = 'documents' | 'payments' | null;

export interface OperationDef {
  id: OperationId; method: 'GET' | 'POST'; path: string; summary: string; mutating: boolean;
  idempotency: 'required' | 'none'; paginated: boolean; conditional: Conditional;
  request: Schema; response: Schema; errors: SdkErrorCode[];
  /** Policy HINT shipped with the sandbox; a real server enforces its own policy and consent engine on every call. */
  defaultPersonas: Persona[];
  emits: string[]; audit: string;
  /** Where the capability already lives, so the SDK wraps and never forks it. */
  existing: string;
}
const subjectRef: Schema = { subjectRef: { type: 'string', required: true, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$', description: 'Opaque Passport subject reference returned by lookup/link; not a medical identifier' } };
const status = (values: readonly string[]): Schema => ({ id: { type: 'string', required: true }, status: { type: 'string', required: true, enum: values }, updatedAt: { type: 'iso-datetime', required: true } });
const COMMON = ['VALIDATION_FAILED', 'CLIENT_AUTHORITY_REJECTED', 'UNAUTHENTICATED', 'FORBIDDEN', 'RATE_LIMITED', 'PRODUCT_UNAVAILABLE', 'UNSUPPORTED_BY_PRODUCT', 'UNSUPPORTED_CONTRACT_VERSION'] as SdkErrorCode[];
const MUT = ['IDEMPOTENCY_KEY_REQUIRED', 'IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_IN_PROGRESS'] as SdkErrorCode[];

export const OPERATIONS: Readonly<Record<OperationId, OperationDef>> = {
  lookupPatient: {
    id: 'lookupPatient', method: 'POST', path: '/passport-sdk/v1/patients/lookup', summary: 'Authorised local patient lookup inside the caller organisation. Never cross-tenant; a miss and a foreign record look identical.',
    mutating: false, idempotency: 'none', paginated: true, conditional: null,
    request: { identifier: { type: 'object', required: true, fields: { phone: { type: 'string', maxLength: 20, pattern: '^\\+?[0-9]{6,18}$' }, localRecordNo: { type: 'string', maxLength: 40 }, passportCode: { type: 'string', maxLength: 64 }, name: { type: 'string', maxLength: 120 } } }, cursor: { type: 'string', maxLength: 200 }, limit: { type: 'integer', min: 1, max: 50 }, anonymousAllowed: { type: 'boolean' } },
    response: { items: { type: 'object', required: true }, nextCursor: { type: 'string' } }, errors: [...COMMON],
    defaultPersonas: [...STAFF_FRONT, ...CLINICAL, 'CASHIER'], emits: [], audit: 'passport.sdk.lookup', existing: 'Clinic passport-identity / product patient search',
  },
  registerPatient: {
    id: 'registerPatient', method: 'POST', path: '/passport-sdk/v1/patients', summary: 'Register by context with the minimum fields of the market, service and assurance level. Staff never collect patient authentication secrets.',
    mutating: true, idempotency: 'required', paginated: false, conditional: null,
    request: { name: { type: 'string', required: true, maxLength: 120 }, phone: { type: 'string', maxLength: 20, pattern: '^\\+?[0-9]{6,18}$' }, birthDate: { type: 'iso-date' }, serviceContext: { type: 'string', required: true, enum: ['VISIT', 'SALE', 'SPECIMEN', 'STUDY', 'HOME_VISIT', 'BOOKING'] }, assurance: { type: 'string', enum: ['NONE', 'LOW', 'SUBSTANTIAL'] }, anonymous: { type: 'boolean' }, localRecordNo: { type: 'string', maxLength: 40 } },
    response: { ...status(['REGISTERED', 'PENDING_VERIFICATION']), subjectRef: { type: 'string', required: true } }, errors: [...COMMON, ...MUT, 'IDENTITY_CONFLICT'],
    defaultPersonas: STAFF_FRONT.concat(['PHARMACIST', 'NURSE']), emits: ['patient.registered'], audit: 'passport.sdk.register', existing: 'Clinic registration, product registration, ps-03 reception',
  },
  scanQr: {
    id: 'scanQr', method: 'POST', path: '/passport-sdk/v1/qr/scan', summary: 'Resolve a scanned QR to context. Scanning never redeems, uploads or pays; an explicit follow-up action does. Every failure is the same neutral QR_INVALID.',
    mutating: true, idempotency: 'required', paginated: false, conditional: null,
    request: { code: { type: 'string', required: true, maxLength: 512 }, expectedKind: { type: 'string', enum: ['PATIENT_SHARE', 'CHECK_IN', 'REGISTRATION', 'INVOICE', 'REPORT', 'DOCUMENT_UPLOAD'] } },
    response: { kind: { type: 'string', required: true }, challengeId: { type: 'string', required: true }, redeemable: { type: 'boolean', required: true } }, errors: [...COMMON, ...MUT, 'QR_INVALID'],
    defaultPersonas: [...STAFF_FRONT, ...CLINICAL, 'CASHIER'], emits: [], audit: 'passport.sdk.qr_scan', existing: 'ps-04 passport-consent challenges; ps-03 check-in codes',
  },
  linkPatient: {
    id: 'linkPatient', method: 'POST', path: '/passport-sdk/v1/links', summary: 'Link a local record to a Passport subject after the assurance gate. A link is not consent.',
    mutating: true, idempotency: 'required', paginated: false, conditional: null,
    request: { ...subjectRef, localRecordNo: { type: 'string', required: true, maxLength: 40 }, challengeId: { type: 'string', maxLength: 64 }, assurance: { type: 'string', required: true, enum: ['LOW', 'SUBSTANTIAL'] } },
    response: { ...status(['LINKED', 'PENDING_REVIEW']), subjectRef: { type: 'string', required: true } }, errors: [...COMMON, ...MUT, 'ALREADY_LINKED', 'IDENTITY_CONFLICT', 'NOT_FOUND'],
    defaultPersonas: [...STAFF_FRONT, 'PATIENT'], emits: ['patient.link.confirmed'], audit: 'passport.sdk.link', existing: 'ps-02 passport-identity claims',
  },
  invitePatient: {
    id: 'invitePatient', method: 'POST', path: '/passport-sdk/v1/invitations', summary: 'Invite a person to activate their Passport. Message class is transactional; never promotional; consent and quiet hours are rechecked at delivery.',
    mutating: true, idempotency: 'required', paginated: false, conditional: null,
    request: { ...subjectRef, channel: { type: 'string', required: true, enum: ['SMS', 'WHATSAPP', 'EMAIL', 'QR_PRINT'] }, locale: { type: 'string', enum: ['ar', 'en', 'fr', 'es'] } },
    response: status(['QUEUED', 'SUPPRESSED']), errors: [...COMMON, ...MUT, 'NOT_FOUND'],
    defaultPersonas: [...STAFF_FRONT, 'NURSE'], emits: ['patient.invited'], audit: 'passport.sdk.invite', existing: 'ps-03 passport-portal invites; Messaging Hub (s21)',
  },
  requestConsent: {
    id: 'requestConsent', method: 'POST', path: '/passport-sdk/v1/consent/requests', summary: 'Ask the patient for access. Nothing is preselected and nothing is granted until the patient (or a verified delegate) decides.',
    mutating: true, idempotency: 'required', paginated: false, conditional: null,
    request: { ...subjectRef, purpose: { type: 'string', required: true, enum: ['CARE', 'BILLING', 'DOCUMENT_SHARING', 'FAMILY', 'MARKETPLACE'] }, scopes: { type: 'string[]', required: true, maxItems: 8, enum: ['DEMOGRAPHICS', 'VISITS', 'DOCUMENTS', 'RESULTS', 'PAYMENTS', 'APPOINTMENTS'] }, durationHint: { type: 'string', enum: ['ONE_TIME', 'VISIT', 'DAY', 'WEEK', 'ONGOING'] } },
    response: status(['PENDING', 'GRANTED', 'DENIED', 'EXPIRED']), errors: [...COMMON, ...MUT, 'NOT_FOUND'],
    defaultPersonas: [...CLINICAL, ...STAFF_FRONT], emits: ['consent.requested'], audit: 'passport.sdk.consent_request', existing: 'ps-04 passport-consent requests',
  },
  requestDocument: {
    id: 'requestDocument', method: 'POST', path: '/passport-sdk/v1/documents/requests', summary: 'Ask another provider or the patient for a document through consent. Conditional on the product handling documents.',
    mutating: true, idempotency: 'required', paginated: false, conditional: 'documents',
    request: { ...subjectRef, documentKind: { type: 'string', required: true, enum: ['LAB_RESULT', 'IMAGING_REPORT', 'PRESCRIPTION', 'REFERRAL', 'SUMMARY', 'INVOICE'] }, reason: { type: 'string', maxLength: 200 } },
    response: status(['REQUESTED', 'AWAITING_CONSENT', 'FULFILLED', 'DECLINED']), errors: [...COMMON, ...MUT, 'CONSENT_REQUIRED', 'NOT_FOUND'],
    defaultPersonas: CLINICAL, emits: ['document.requested'], audit: 'passport.sdk.document_request', existing: 'ps-04 vault requests; ps-05 service requests',
  },
  releaseDocument: {
    id: 'releaseDocument', method: 'POST', path: '/passport-sdk/v1/documents/releases', summary: 'Release a document to the patient or a consented recipient. Authority and consent are evaluated server-side at release time. A technician cannot authorise a result outside their role.',
    mutating: true, idempotency: 'required', paginated: false, conditional: 'documents',
    request: { ...subjectRef, documentId: { type: 'string', required: true, maxLength: 64 }, recipient: { type: 'string', required: true, enum: ['PATIENT', 'DELEGATE', 'CONSENTED_PROVIDER'] }, recipientRef: { type: 'string', maxLength: 64 } },
    response: status(['RELEASED', 'HELD_FOR_REVIEW']), errors: [...COMMON, ...MUT, 'CONSENT_REQUIRED', 'CONSENT_REVOKED', 'NOT_FOUND'],
    defaultPersonas: ['CLINICIAN', 'PHARMACIST', 'ADMIN'], emits: ['document.released'], audit: 'passport.sdk.document_release', existing: 'ps-04 vault issue / staff-read; product report release',
  },
  verifyIdentity: {
    id: 'verifyIdentity', method: 'POST', path: '/passport-sdk/v1/verifications', summary: 'Record or start an identity verification at a stated assurance level. Reception never sees authentication secrets; the patient proves possession through their own device.',
    mutating: true, idempotency: 'required', paginated: false, conditional: null,
    request: { ...subjectRef, method: { type: 'string', required: true, enum: ['PATIENT_DEVICE_CHALLENGE', 'DOCUMENT_REVIEW', 'ASSISTED_MANUAL'] }, challengeId: { type: 'string', maxLength: 64 } },
    response: status(['VERIFIED', 'CHALLENGED', 'PENDING_REVIEW', 'FAILED']), errors: [...COMMON, ...MUT, 'NOT_FOUND', 'STEP_UP_REQUIRED'],
    defaultPersonas: [...STAFF_FRONT, 'PATIENT'], emits: ['verification.completed'], audit: 'passport.sdk.verify', existing: 'ps-02 identity assurance; patient-identity library',
  },
  getFamilyContext: {
    id: 'getFamilyContext', method: 'GET', path: '/passport-sdk/v1/family/context', summary: 'Current acting-for context. A stale context (switched in another tab) is reported, never silently reused.',
    mutating: false, idempotency: 'none', paginated: false, conditional: null,
    request: { ...subjectRef },
    response: { actingFor: { type: 'string', required: true }, contextEpoch: { type: 'integer', required: true }, scopes: { type: 'string[]', required: true } }, errors: [...COMMON, 'NOT_FOUND'],
    defaultPersonas: ['PATIENT', 'DELEGATE', ...STAFF_FRONT], emits: [], audit: 'passport.sdk.family_context', existing: 'ps-04 family workspace',
  },
  recordArrival: {
    id: 'recordArrival', method: 'POST', path: '/passport-sdk/v1/arrivals', summary: 'Record arrival (check-in, specimen drop-off, home visit start). Idempotent per appointment or order and branch.',
    mutating: true, idempotency: 'required', paginated: false, conditional: null,
    request: { ...subjectRef, reference: { type: 'string', required: true, maxLength: 64 }, method: { type: 'string', required: true, enum: ['QR', 'MANUAL', 'KIOSK', 'STAFF_START'] } },
    response: status(['ARRIVED', 'ALREADY_ARRIVED']), errors: [...COMMON, ...MUT, 'NOT_FOUND'],
    defaultPersonas: [...STAFF_FRONT, 'NURSE', 'TECHNICIAN', 'PHARMACIST'], emits: ['arrival.recorded'], audit: 'passport.sdk.arrival', existing: 'ps-03 check-in codes',
  },
  requestPayment: {
    id: 'requestPayment', method: 'POST', path: '/passport-sdk/v1/payments/requests', summary: 'Create a payment request (link). A cashier settles without seeing diagnoses. Re-sending never collects twice. Conditional on the product taking payments.',
    mutating: true, idempotency: 'required', paginated: false, conditional: 'payments',
    request: { ...subjectRef, invoiceRef: { type: 'string', required: true, maxLength: 64 }, amountMinor: { type: 'integer', required: true, min: 1, max: 100_000_000 }, currency: { type: 'string', required: true, pattern: '^[A-Z]{3}$' }, payer: { type: 'string', enum: ['PATIENT', 'DELEGATE', 'INSURER', 'CORPORATE'] } },
    response: status(['REQUESTED', 'ALREADY_REQUESTED', 'PAID', 'EXPIRED']), errors: [...COMMON, ...MUT, 'NOT_FOUND'],
    defaultPersonas: ['CASHIER', ...STAFF_FRONT], emits: ['payment.requested'], audit: 'passport.sdk.payment_request', existing: 'ps-06 finance; Kiorly Pay contract (sandbox only here)',
  },
  launchPortal: {
    id: 'launchPortal', method: 'POST', path: '/passport-sdk/v1/portal/launch', summary: 'Issue a short-lived, audience-bound portal launch for the patient. The launch URL carries no medical identifier.',
    mutating: true, idempotency: 'required', paginated: false, conditional: null,
    request: { ...subjectRef, target: { type: 'string', required: true, enum: ['PORTAL', 'DOCUMENTS', 'BOOKINGS', 'PAYMENTS'] }, locale: { type: 'string', enum: ['ar', 'en', 'fr', 'es'] } },
    response: { launchId: { type: 'string', required: true }, url: { type: 'string', required: true }, expiresAt: { type: 'iso-datetime', required: true } }, errors: [...COMMON, ...MUT, 'NOT_FOUND', 'CONSENT_REQUIRED'],
    defaultPersonas: [...STAFF_FRONT, 'PATIENT', 'DELEGATE'], emits: ['portal.launched'], audit: 'passport.sdk.portal_launch', existing: 'ps-03 passport-portal',
  },
  resolveIdentityConflict: {
    id: 'resolveIdentityConflict', method: 'POST', path: '/passport-sdk/v1/identity-conflicts/{conflictId}/resolution', summary: 'Resolve a possible duplicate or wrong-person link. Reversible; never an automatic merge; a different reviewer than the one who opened it.',
    mutating: true, idempotency: 'required', paginated: false, conditional: null,
    request: { conflictId: { type: 'string', required: true, maxLength: 64 }, decision: { type: 'string', required: true, enum: ['KEEP_SEPARATE', 'LINK_CONFIRMED', 'UNLINK'] }, note: { type: 'string', maxLength: 300 } },
    response: status(['RESOLVED', 'ESCALATED']), errors: [...COMMON, ...MUT, 'NOT_FOUND'],
    defaultPersonas: ['BRANCH_MANAGER', 'ADMIN'], emits: ['identity.conflict.resolved'], audit: 'passport.sdk.identity_conflict', existing: 'ps-02 claims review/dispute/unlink; Control Center queues (s23)',
  },
};

export const operationList = (): OperationDef[] => OPERATION_IDS.map((i) => OPERATIONS[i]);

/** The REST definitions as an OpenAPI 3.1 document (generated, so the contract has exactly one source). */
export function toOpenApi(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const o of operationList()) {
    const mutBody = o.method === 'POST';
    const params: unknown[] = [
      { name: 'X-Kiorly-Contract', in: 'header', required: true, schema: { type: 'string', enum: [CONTRACT_VERSION] } },
      ...(o.idempotency === 'required' ? [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', minLength: 16, maxLength: 128 } }] : []),
      ...(o.id === 'getFamilyContext' ? [{ name: 'subjectRef', in: 'query', required: true, schema: { type: 'string' } }] : []),
    ];
    (paths[o.path] ??= {})[o.method.toLowerCase()] = {
      operationId: o.id, summary: o.summary, tags: ['passport-sdk'], parameters: params,
      ...(mutBody ? { requestBody: { required: true, content: { 'application/json': { schema: toJsonSchema(o.request) } } } } : {}),
      responses: { [o.mutating ? '201' : '200']: { description: 'OK', content: { 'application/json': { schema: toJsonSchema(o.response) } } }, default: { description: `Typed error: ${o.errors.join(', ')}`, content: { 'application/json': { schema: { $ref: '#/components/schemas/SdkError' } } } } },
      'x-kiorly': { conditional: o.conditional, paginated: o.paginated, audit: o.audit, emits: o.emits, existing: o.existing, personasHint: o.defaultPersonas },
    };
  }
  return {
    openapi: '3.1.0', info: { title: 'Kiorly Passport Integration SDK', version: CONTRACT_VERSION },
    paths,
    components: { schemas: { SdkError: { type: 'object', required: ['error'], properties: { error: { type: 'object', required: ['code', 'message', 'status', 'retry'], properties: { code: { type: 'string' }, message: { type: 'string' }, status: { type: 'integer' }, retry: { type: 'object' }, requestId: { type: 'string' } } } } } } },
  };
}
