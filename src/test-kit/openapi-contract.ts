/**
 * Response-schema contract helpers shared by the services (marketplace, provider): validate a real response body against a COMMITTED OpenAPI document, so
 * web/mobile clients that generate their types from that file break in CI, not in production. No test framework import: the caller asserts on the errors.
 */
export interface OpenApiDoc { paths: Record<string, any>; components?: { schemas?: Record<string, any> } }

/** Collects the mismatches of `v` against `schema` (a subset of OpenAPI 3: $ref, allOf, enum, type, nullable, required, properties, items, additionalProperties). */
export function checkAgainstSchema(doc: OpenApiDoc, schema: any, v: unknown, path: string, errs: string[]): void {
  const schemas = doc.components?.schemas ?? {};
  if (!schema) return;
  if (v === null) { if (!schema.nullable) errs.push(`${path}: null not allowed`); return; }
  if (schema.$ref) return checkAgainstSchema(doc, schemas[schema.$ref.split('/').pop()!], v, path, errs);
  if (schema.allOf) { for (const s of schema.allOf) checkAgainstSchema(doc, s, v, path, errs); return; }
  if (v === undefined) return;
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${path}: ${JSON.stringify(v)} not in enum ${schema.enum.join('|')}`);
  const t = schema.type;
  if (t === 'string' && typeof v !== 'string') errs.push(`${path}: expected string, got ${typeof v}`);
  if (t === 'number' && typeof v !== 'number') errs.push(`${path}: expected number, got ${typeof v}`);
  if (t === 'integer' && !Number.isInteger(v)) errs.push(`${path}: expected integer`);
  if (t === 'boolean' && typeof v !== 'boolean') errs.push(`${path}: expected boolean, got ${typeof v}`);
  if (t === 'array') { if (!Array.isArray(v)) return void errs.push(`${path}: expected array`); v.forEach((x, i) => checkAgainstSchema(doc, schema.items, x, `${path}[${i}]`, errs)); return; }
  if (t === 'object' || schema.properties) {
    if (typeof v !== 'object' || Array.isArray(v)) return void errs.push(`${path}: expected object`);
    const o = v as Record<string, unknown>;
    for (const r of schema.required ?? []) if (!(r in o)) errs.push(`${path}.${r}: required but missing`);
    for (const [k, s] of Object.entries<any>(schema.properties ?? {})) if (k in o) checkAgainstSchema(doc, s, o[k], `${path}.${k}`, errs);
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') for (const [k, x] of Object.entries(o)) if (!(schema.properties ?? {})[k]) checkAgainstSchema(doc, schema.additionalProperties, x, `${path}.${k}`, errs);
  }
}

/** The JSON response schema of one operation (`openApiPath` WITHOUT the `/api/v1` prefix, as the services' specs write it). */
export function responseSchemaOf(doc: OpenApiDoc, method: string, openApiPath: string, status: number): any {
  return doc.paths[`/api/v1${openApiPath}`]?.[method.toLowerCase()]?.responses?.[String(status)]?.content?.['application/json']?.schema;
}

/** Operations (`METHOD /path`) with no 2xx response body schema. */
export function operationsWithout2xxSchema(doc: OpenApiDoc): string[] {
  const missing: string[] = [];
  for (const [p, ops] of Object.entries<any>(doc.paths)) for (const [m, o] of Object.entries<any>(ops)) if (!Object.entries<any>(o.responses ?? {}).some(([c, r]) => c.startsWith('2') && r.content)) missing.push(`${m.toUpperCase()} ${p}`);
  return missing.sort();
}
