import { AUDIT_ROW_COLUMNS } from './audit-event.contract';

/**
 * Schema parity check for a consumer of the audit outbox (P12-19 PR C, plan T1: "a test fails if a column is added to AuditLog and not to the contract").
 * The contract (`AUDIT_ROW_COLUMNS`) follows the Clinic `AuditLog` model. A consumer passes the text of its own `schema.prisma` from a test of its own,
 * so a column added or renamed on either side fails the build instead of failing at apply time on the owner. Pure, no file or database access, shared so it is not copied.
 */
export interface AuditSchemaParity {
  ok: boolean;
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

/** Scalar column names of a Prisma model; relation fields (a model-typed field) and `@@` attributes are not columns. Throws when the model is missing. */
export function auditLogColumnsFromSchema(schema: string, model = 'AuditLog'): string[] {
  const body = modelBody(schema, model);
  if (body === null) throw new Error(`audit schema parity: model ${model} not found`);
  const cols: string[] = [];
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('@@') || line.startsWith('@')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\]|\?)?(\s|$)/.exec(line);
    if (!m) continue;
    const [, field, type, mod] = m;
    if (mod === '[]') continue; // the audit contract has no list column; a list in the model shows as missing if it replaced one
    if (PRISMA_SCALARS.has(type)) cols.push(field); // a model- or enum-typed field is not a scalar column
  }
  return cols;
}

/** Compare the scalar columns of the model with `AUDIT_ROW_COLUMNS`. An enum-typed column is not a scalar here and would show as missingInSchema (fail closed). */
export function checkAuditSchemaParity(schema: string, model = 'AuditLog'): AuditSchemaParity {
  const columns = auditLogColumnsFromSchema(schema, model);
  const contract = AUDIT_ROW_COLUMNS as readonly string[];
  const extraInSchema = columns.filter((c) => !contract.includes(c));
  const missingInSchema = contract.filter((c) => !columns.includes(c));
  return { ok: extraInSchema.length === 0 && missingInSchema.length === 0, extraInSchema, missingInSchema: [...missingInSchema], columns };
}
