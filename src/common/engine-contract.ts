/**
 * Contract boundary. The vendored @kiorly/engines and @kiorly/contracts packages still validate some values and headers with the old brand spelling. Every other file in this
 * repo uses the Kiorly names and calls these functions at the wire. This is the ONLY place where the old spelling is written, as plain text (never escaped or split), so the
 * naming inventory lists it and the gate sees it. Delete the pairs when the packages ship the Kiorly spelling (external owner: @kiorly/engines and @kiorly/contracts).
 */
import type { providerOnboarding, providerOnboardingWorkflow } from '@kiorly/engines';

const PAIRS: ReadonlyArray<readonly [string, string]> = [
  // operating mode (engines)
  ['KIORLY_MARKETPLACE', 'KIOREX_MARKETPLACE'],
  // wire enums (contracts): channels, consent channels, booking channel, prescription source, issuer kind, licence code
  ['KIORLY_VAULT', 'KIOREX_VAULT'], ['KIORLY_WHATSAPP', 'KIOREX_WHATSAPP'], ['KIORLY_APP', 'KIOREX_APP'], ['KIORLY_BOOKING', 'KIOREX_BOOKING'],
  ['KIORLY_ORDER', 'KIOREX_ORDER'], ['KIORLY_TELEMEDICINE', 'KIOREX_TELEMEDICINE'], ['KIORLY_CURATED', 'KIOREX_CURATED'],
  // the producing system named in engine commands, outbox targets and partner event envelopes
  ['KIORLY', 'KIOREX'], ['kiorly', 'kiorex'],
  // hub products named in the per-purpose product lists
  ['kiorly-account', 'kiorex-account'],
];
const TO_WIRE = new Map(PAIRS), FROM_WIRE = new Map(PAIRS.map(([a, b]) => [b, a] as const));
/** Kiorly value -> the spelling the vendored contract / engine / partner API validates (identity for every other value). */
export const toWire = (v: string): string => TO_WIRE.get(v) ?? v;
/** A value received from a partner or stored by an older release -> the Kiorly value. */
export const fromWire = (v: string): string => FROM_WIRE.get(v) ?? v;

export const toEngineMode = toWire;
export const fromEngineMode = fromWire;
export const toContractIssuerKind = toWire;
export const toContractProduct = toWire;

/** The `source` named in engine commands and facts (the producing system); typed from the engine's own literal. */
export type EngineSource = NonNullable<Extract<providerOnboardingWorkflow.Command, { type: 'RISK' }>['source']>;
export const ENGINE_SOURCE = toWire('KIORLY') as EngineSource;

/** Verification record type of the vendored engine package (its type name still carries the old spelling). */
export type EngineVerification = providerOnboarding.KiorexVerification;

/** Product-key header as the contract signs it (a contract bump changes this with no code edit here). */
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const PRODUCT_KEY_HEADER: string = (require('@kiorly/contracts') as { CONTROL_PLANE_PRODUCT_KEY_HEADER: string }).CONTROL_PLANE_PRODUCT_KEY_HEADER.toLowerCase();
/** Partner-intake enrolment header as the contract signs it. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const INTAKE_ENROLMENT_HEADER_LC: string = (require('@kiorly/contracts') as { INTAKE_ENROLMENT_HEADER: string }).INTAKE_ENROLMENT_HEADER.toLowerCase();
