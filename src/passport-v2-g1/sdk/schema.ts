/** A deliberately small schema language: enough for the SDK contracts, convertible to JSON Schema, no dependency. */
export type FieldType = 'string' | 'integer' | 'boolean' | 'object' | 'string[]' | 'iso-date' | 'iso-datetime';
export interface FieldDef {
  type: FieldType; required?: boolean; maxLength?: number; minLength?: number; pattern?: string; enum?: readonly string[];
  min?: number; max?: number; description?: string; maxItems?: number; fields?: Schema;
}
export type Schema = Record<string, FieldDef>;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export interface Violation { path: string; rule: string }
export function validate(schema: Schema, value: unknown, path = '', opts: { allowUnknown?: boolean } = {}): Violation[] {
  const out: Violation[] = [];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [{ path: path || '$', rule: 'must be an object' }];
  const v = value as Record<string, unknown>;
  if (!opts.allowUnknown) for (const k of Object.keys(v)) if (!(k in schema)) out.push({ path: `${path}${k}`, rule: 'unknown field' });
  for (const [k, def] of Object.entries(schema)) {
    const p = `${path}${k}`; const x = v[k];
    if (x === undefined || x === null) { if (def.required) out.push({ path: p, rule: 'required' }); continue; }
    switch (def.type) {
      case 'string': case 'iso-date': case 'iso-datetime':
        if (typeof x !== 'string') { out.push({ path: p, rule: 'must be a string' }); break; }
        if (def.maxLength !== undefined && x.length > def.maxLength) out.push({ path: p, rule: `max length ${def.maxLength}` });
        if (def.minLength !== undefined && x.length < def.minLength) out.push({ path: p, rule: `min length ${def.minLength}` });
        if (def.pattern && !new RegExp(def.pattern).test(x)) out.push({ path: p, rule: 'pattern' });
        if (def.enum && !def.enum.includes(x)) out.push({ path: p, rule: `one of ${def.enum.join('|')}` });
        if (def.type === 'iso-date' && !ISO_DATE.test(x)) out.push({ path: p, rule: 'ISO date' });
        if (def.type === 'iso-datetime' && !ISO_DT.test(x)) out.push({ path: p, rule: 'ISO date-time' });
        break;
      case 'integer':
        if (typeof x !== 'number' || !Number.isInteger(x)) { out.push({ path: p, rule: 'must be an integer' }); break; }
        if (def.min !== undefined && x < def.min) out.push({ path: p, rule: `min ${def.min}` });
        if (def.max !== undefined && x > def.max) out.push({ path: p, rule: `max ${def.max}` });
        break;
      case 'boolean': if (typeof x !== 'boolean') out.push({ path: p, rule: 'must be a boolean' }); break;
      case 'string[]':
        if (!Array.isArray(x) || x.some((i) => typeof i !== 'string')) { out.push({ path: p, rule: 'must be a string array' }); break; }
        if (def.maxItems !== undefined && x.length > def.maxItems) out.push({ path: p, rule: `max items ${def.maxItems}` });
        if (def.enum) for (const i of x as string[]) if (!def.enum.includes(i)) out.push({ path: p, rule: `item one of ${def.enum.join('|')}` });
        break;
      case 'object':
        if (def.fields) out.push(...validate(def.fields, x, `${p}.`, opts));
        else if (typeof x !== 'object' || Array.isArray(x)) out.push({ path: p, rule: 'must be an object' });
        break;
    }
  }
  return out;
}

export function toJsonSchema(schema: Schema, title?: string): Record<string, unknown> {
  const props: Record<string, unknown> = {}; const required: string[] = [];
  for (const [k, d] of Object.entries(schema)) {
    if (d.required) required.push(k);
    const base: Record<string, unknown> = {};
    if (d.description) base.description = d.description;
    switch (d.type) {
      case 'string': base.type = 'string'; break;
      case 'iso-date': base.type = 'string'; base.format = 'date'; break;
      case 'iso-datetime': base.type = 'string'; base.format = 'date-time'; break;
      case 'integer': base.type = 'integer'; break;
      case 'boolean': base.type = 'boolean'; break;
      case 'string[]': base.type = 'array'; base.items = { type: 'string', ...(d.enum ? { enum: d.enum } : {}) }; if (d.maxItems) base.maxItems = d.maxItems; break;
      case 'object': Object.assign(base, d.fields ? toJsonSchema(d.fields) : { type: 'object', additionalProperties: true }); break;
    }
    if (d.maxLength !== undefined) base.maxLength = d.maxLength;
    if (d.minLength !== undefined) base.minLength = d.minLength;
    if (d.pattern) base.pattern = d.pattern;
    if (d.enum && d.type === 'string') base.enum = d.enum;
    if (d.min !== undefined) base.minimum = d.min;
    if (d.max !== undefined) base.maximum = d.max;
    props[k] = base;
  }
  return { ...(title ? { title } : {}), type: 'object', additionalProperties: false, properties: props, ...(required.length ? { required } : {}) };
}
