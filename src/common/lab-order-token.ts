import { createHmac } from 'node:crypto';
import { cfg } from './config';

/** The consent token the contract requires on LabOrderIssued: for an order Kiorly itself issues it is a keyed MAC over the digest, so the Lab can check it was minted by the platform. Never a secret in itself. */
export function consentTokenFor(digest: string, patientRef: string): string { return `kxlo1.${createHmac('sha256', cfg().recordShareSecret).update(`${digest}|${patientRef}`).digest('hex').slice(0, 32)}`; }
