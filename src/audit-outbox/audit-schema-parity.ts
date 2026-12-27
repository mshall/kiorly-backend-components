import { AUDIT_PROFILES, AuditProfileName, DEFAULT_AUDIT_PROFILE } from './audit-event.contract';

/**
 * Schema parity check for a consumer of the audit outbox (P12-19 PR C, plan T1: "a test fails if a column is added to AuditLog and not to the contract").
 * The contract has two profiles: `tenant` (`AUDIT_ROW_COLUMNS`, the Clinic `AuditLog` model, default) and `actor` (the standalone Marketplace model). A consumer passes the text of its own `schema.prisma` from a test of its own,
 * so a column added or renamed on either side fails the build instead of failing at apply time on the owner. Pure, no file or database access, shared so it is not copied.
 *
 * Scope (stated, review B2): column NAMES only. An added scalar, scalar list (`String[]`) or enum-typed field (also an enum list) not in the contract fails closed (`extraInSchema`).
 * A field typed by another model is a relation, not a column, and is ignored. A changed scalar TYPE or a changed nullability of an existing column is NOT detected (the contract carries no types); a consumer needs its own real-client apply test for that.
 */
export interface AuditSchemaParity {
  ok: boolean;
  /** The profile the model was compared with. */
  profile: AuditProfileName;
  /** Present in the schema model, absent from the contract (the owner would reject the event as an unknown column, or lose the value). */
  extraInSchema: string[];
  /** Present in the contract, absent from the schema model. */
  missingInSchema: string[];
  /** Scalar columns of the model, in declaration order. */
  columns: string[];
}

const PRISMA_SCALARS = new Set(['String', 'Boolean', 'Int', 'BigInt', 'Float', 'Decimal', 'DateTime', 'Json', 'Bytes']);

/** The body text of `model <name> { ... }`, or null when the model is absent. Comments are stripped. */
function modelBody(schema: string, name: string): string | null {
  const text = schema.replace(/\/\/[^\n]*/g, '');
  const m = new RegExp(`(^|\\n)\\s*model\\s+${name}\\s*\\{`).exec(text);
  if (!m) return null;
  let i = m.index + m[0].length;
  let depth = 1; const start = i;
  while (i < text.length && depth > 0) { if (text[i] === '{') depth++; else if (text[i] === '}') depth--; i++; }
  return depth === 0 ? text.slice(start, i - 1) : null;
}

function enumNames(schema: string): Set<string> {
  const out = new Set<string>();
  const re = /(^|\n)\s*enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;
  const text = schema.replace(/\/\/[^\n]*/g, '');
  for (let m = re.exec(text); m; m = re.exec(text)) out.add(m[2]);
  return out;
}

/** Scalar column names of a Prisma model, plus (second form) the fields that are columns the contract cannot carry: scalar lists and enum-typed fields. Relation fields (a model-typed field) and `@@` attributes are not columns. Throws when the model is missing. */
export function auditLogColumnsFromSchema(schema: string, model = 'AuditLog'): string[] {
  return auditLogFieldsFromSchema(schema, model).columns;
}

export function auditLogFieldsFromSchema(schema: string, model = 'AuditLog'): { columns: string[]; unsupported: string[] } {
  const body = modelBody(schema, model);
  if (body === null) throw new Error(`audit schema parity: model ${model} not found`);
  const cols: string[] = []; const unsupported: string[] = []; const enums = enumNames(schema);
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('@@') || line.startsWith('@')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\]|\?)?(\s|$)/.exec(line);
    if (!m) continue;
    const [, field, type, mod] = m;
    if (PRISMA_SCALARS.has(type)) { if (mod === '[]') unsupported.push(field); else cols.push(field); } // the contract has no list column
    else if (enums.has(type)) unsupported.push(field); // an enum-typed column (or enum list) is a real column the contract cannot carry
    // else: a model-typed field is a relation, not a column
  }
  return { columns: cols, unsupported };
}

/** Compare the scalar columns of the model with the columns of the profile (default `tenant` = `AUDIT_ROW_COLUMNS`; `actor` = `AUDIT_ACTOR_ROW_COLUMNS`). An added list or enum-typed field fails closed (extraInSchema); type and nullability are not compared. */
export function checkAuditSchemaParity(schema: string, model = 'AuditLog', profile: AuditProfileName = DEFAULT_AUDIT_PROFILE): AuditSchemaParity {
  if (!AUDIT_PROFILES[profile]) throw new Error(`audit schema parity: unknown profile ${String(profile)}`);
  const { columns, unsupported } = auditLogFieldsFromSchema(schema, model);
  const contract = AUDIT_PROFILES[profile].columns;
  const extraInSchema = [...columns.filter((c) => !contract.includes(c)), ...unsupported];
  const missingInSchema = contract.filter((c) => !columns.includes(c));
  return { profile, ok: extraInSchema.length === 0 && missingInSchema.length === 0, extraInSchema, missingInSchema: [...missingInSchema], columns };
}
