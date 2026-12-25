import { WalletIssuanceError } from './types';
import { WALLET_NEVER_ELIGIBLE, WALLET_TEMPLATE_IDS, type WalletTemplateId } from './vocabulary';

export type FieldSpec = { readonly type: 'iso_time'; readonly required?: boolean } | { readonly type: 'enum'; readonly values: readonly string[]; readonly required?: boolean };
export type TemplateStatus = 'draft' | 'active' | 'retired';
export interface TemplateDef {
  readonly id: WalletTemplateId;
  readonly version: number;
  readonly status: TemplateStatus;
  /** Longest validity a pass of this template may have. */
  readonly lifetimeCapSeconds: number;
  /** CLOSED field schema: only these names, only these value shapes. No free text exists, so a name, initials, phone or amount cannot be carried. */
  readonly fields: Readonly<Record<string, FieldSpec>>;
  /** Lock-screen string keys come from the strings table, never from data. */
  readonly stringKeys: readonly string[];
  /** The caller must have recorded an identity step-up (Passport rules) before authorization. */
  readonly requiresStepUp: boolean;
}
const DAY = 86_400;
const STATUS_FIELD: FieldSpec = { type: 'enum', values: ['VALID', 'PAUSED'] };
const base = (id: WalletTemplateId, capDays: number, fields: Record<string, FieldSpec> = {}, requiresStepUp = false): TemplateDef => ({
  id, version: 1, status: 'active', lifetimeCapSeconds: capDays * DAY, fields, stringKeys: [`wallet.${id}.title`, `wallet.${id}.subtitle`], requiresStepUp,
});
export const DEFAULT_TEMPLATES: readonly TemplateDef[] = [
  base('patient_identity_ref', 366, {}, true),
  base('passport_ref', 366, { status: STATUS_FIELD }, true),
  base('appointment', 90, { startsAt: { type: 'iso_time', required: true } }),
  base('membership', 366),
  base('loyalty', 366),
  base('provider_identification', 366, {}, true),
  base('facility_access', 7),
  base('event_service', 90, { startsAt: { type: 'iso_time', required: true } }),
  base('queue_ticket', 1),
];

// A field NAME that suggests personal, clinical or monetary content is refused when a template is registered (defence in depth; the schema is closed anyway).
const FORBIDDEN_FIELD_NAME = /name|initial|phone|mobile|email|diagnos|doctor|clinic|patient|address|location|amount|balance|price|national|ssn|dob|birth|record|mrn|licen[cs]e|note|text|title/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export interface TemplateRegistry {
  /** Latest ACTIVE version when `version` is omitted. A retired or draft version answers WALLET_TEMPLATE_RETIRED / UNKNOWN for new passes. */
  resolveForNewPass(id: string, version?: number): TemplateDef;
  /** Any registered version, any status (used for existing passes). */
  get(id: string, version: number): TemplateDef | null;
  versions(id: string): readonly TemplateDef[];
  /** Additive only: a new version of a known id, version = latest + 1. Existing versions are immutable. */
  register(def: TemplateDef): void;
  retire(id: string, version: number): void;
  validateFields(def: TemplateDef, fields: Readonly<Record<string, string>> | undefined): Record<string, string>;
}

export function createTemplateRegistry(initial: readonly TemplateDef[] = DEFAULT_TEMPLATES): TemplateRegistry {
  const byId = new Map<string, TemplateDef[]>();
  const check = (d: TemplateDef): void => {
    if (!(WALLET_TEMPLATE_IDS as readonly string[]).includes(d.id) || (WALLET_NEVER_ELIGIBLE as readonly string[]).includes(d.id)) throw new WalletIssuanceError('WALLET_NEVER_ELIGIBLE');
    if (!Number.isInteger(d.version) || d.version < 1 || !Number.isInteger(d.lifetimeCapSeconds) || d.lifetimeCapSeconds < 60) throw new WalletIssuanceError('WALLET_INVALID_INPUT');
    for (const name of Object.keys(d.fields)) if (!/^[a-zA-Z][a-zA-Z0-9]{0,31}$/.test(name) || FORBIDDEN_FIELD_NAME.test(name)) throw new WalletIssuanceError('WALLET_NEVER_ELIGIBLE');
  };
  const add = (d: TemplateDef): void => {
    check(d);
    const list = byId.get(d.id) ?? [];
    if (d.version !== (list.length ? list[list.length - 1].version + 1 : 1)) throw new WalletIssuanceError('WALLET_INVALID_INPUT');
    byId.set(d.id, [...list, Object.freeze({ ...d, fields: Object.freeze({ ...d.fields }) })]);
  };
  for (const d of initial) add(d);
  return {
    resolveForNewPass(id, version) {
      const list = byId.get(id);
      if (!list) throw new WalletIssuanceError('WALLET_TEMPLATE_UNKNOWN');
      const d = version === undefined ? [...list].reverse().find((t) => t.status === 'active') : list.find((t) => t.version === version);
      if (!d) throw new WalletIssuanceError(version === undefined ? 'WALLET_TEMPLATE_RETIRED' : 'WALLET_TEMPLATE_UNKNOWN');
      if (d.status !== 'active') throw new WalletIssuanceError('WALLET_TEMPLATE_RETIRED');
      return d;
    },
    get: (id, version) => byId.get(id)?.find((t) => t.version === version) ?? null,
    versions: (id) => byId.get(id) ?? [],
    register: add,
    retire(id, version) {
      const list = byId.get(id); const i = list ? list.findIndex((t) => t.version === version) : -1;
      if (!list || i < 0) throw new WalletIssuanceError('WALLET_TEMPLATE_UNKNOWN');
      list[i] = Object.freeze({ ...list[i], status: 'retired' as const });
    },
    validateFields(def, fields) {
      const input = fields ?? {};
      if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new WalletIssuanceError('WALLET_INVALID_INPUT');
      const out: Record<string, string> = {};
      for (const k of Object.keys(input)) if (!Object.prototype.hasOwnProperty.call(def.fields, k)) throw new WalletIssuanceError('WALLET_INVALID_INPUT'); // unknown fields refused
      for (const [k, spec] of Object.entries(def.fields)) {
        const v = input[k];
        if (v === undefined) { if (spec.required) throw new WalletIssuanceError('WALLET_INVALID_INPUT'); continue; }
        if (typeof v !== 'string') throw new WalletIssuanceError('WALLET_INVALID_INPUT');
        if (spec.type === 'enum') { if (!spec.values.includes(v)) throw new WalletIssuanceError('WALLET_INVALID_INPUT'); out[k] = v; continue; }
        if (!ISO_RE.test(v) || Number.isNaN(Date.parse(v))) throw new WalletIssuanceError('WALLET_INVALID_INPUT');
        out[k] = new Date(v).toISOString();
      }
      return out;
    },
  };
}
