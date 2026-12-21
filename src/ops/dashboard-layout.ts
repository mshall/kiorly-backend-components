import { badRequest } from '../common/errors';

/**
 * Rebuilds a saved layout from the allow-listed parts only (ADR-112): widget ids, sizes and short option values. Anything else is dropped,
 * so a layout row can never carry free text or record data whatever the browser sends.
 */
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SIZES = ['s', 'm', 'l', 't', 'xl'];
const BREAKPOINTS = ['wide', 'medium', 'narrow'];
const MAX = 60;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const entries = (v: unknown) => (isObject(v) ? Object.entries(v).slice(0, 20) : []);

export function checkKey(name: string, v: unknown): string {
  if (!isId(v)) throw badRequest('VALIDATION', `${name} is not valid`);
  return v;
}

export function cleanLayout(raw: unknown) {
  const bad = () => badRequest('VALIDATION', 'layout is not valid');
  if (!isObject(raw) || raw.schemaVersion !== 1 || !isId(raw.templateId) || !isId(raw.dashboardId) || !Number.isInteger(raw.templateVersion)
    || !Array.isArray(raw.instances) || raw.instances.length > MAX) throw bad();
  const instances = raw.instances.map((x: unknown) => {
    if (!isObject(x) || !isId(x.instanceId) || !isId(x.typeId) || !Number.isInteger(x.schemaVersion) || !SIZES.includes(x.size as string)) throw bad();
    const sizes = entries(x.sizes).filter(([bp, s]) => BREAKPOINTS.includes(bp) && SIZES.includes(s as string));
    const options = entries(x.options).filter(([k, v]) => isId(k) && (typeof v === 'boolean' || Number.isFinite(v) || isId(v)));
    return {
      instanceId: x.instanceId, typeId: x.typeId, schemaVersion: x.schemaVersion as number, size: x.size as string,
      ...(sizes.length ? { sizes: Object.fromEntries(sizes) as Record<string, string> } : {}),
      ...(options.length ? { options: Object.fromEntries(options) as Record<string, string | number | boolean> } : {}),
      hidden: x.hidden === true,
    };
  });
  const orders = entries(raw.orders).filter(([bp, o]) => BREAKPOINTS.includes(bp) && Array.isArray(o)).map(([bp, o]) => [bp, (o as unknown[]).filter(isId).slice(0, MAX)]);
  return {
    schemaVersion: 1, templateId: raw.templateId, templateVersion: raw.templateVersion as number, dashboardId: raw.dashboardId, instances,
    ...(orders.length ? { orders: Object.fromEntries(orders) as Record<string, string[]> } : {}),
  };
}
