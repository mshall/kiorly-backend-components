import { Prisma } from '@kiorly/prisma-client';

/**
 * Wire codec of the owner read/write ports. The plain port transport sends JSON, which would flatten the Prisma values a table read returns (Date, bigint,
 * Decimal, bytes) into strings and so change the shape the caller sees. Here those values are tagged on the way out and restored on the way in, so an
 * http read hands the caller the same types as the in-process read. `undefined` object members are dropped (Prisma treats them as absent).
 */
const TAG = '$t';
type Tagged = { [TAG]: 'D' | 'B' | 'N' | 'X' | 'O'; v: unknown };

const isDecimal = (v: object): boolean => v instanceof Prisma.Decimal || (v.constructor?.name === 'Decimal' && typeof (v as { toFixed?: unknown }).toFixed === 'function');

export function encodeWire(v: unknown): unknown {
  if (v === null || v === undefined) return v === undefined ? undefined : null;
  if (typeof v === 'bigint') return { [TAG]: 'B', v: v.toString() } satisfies Tagged;
  if (typeof v !== 'object') return v;
  if (v instanceof Date) return { [TAG]: 'D', v: v.toISOString() } satisfies Tagged;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { [TAG]: 'X', v: Buffer.from(v).toString('base64') } satisfies Tagged;
  if (isDecimal(v)) return { [TAG]: 'N', v: String(v) } satisfies Tagged;
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : encodeWire(x)));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) { if (x !== undefined) out[k] = encodeWire(x); }
  return TAG in out ? ({ [TAG]: 'O', v: out } satisfies Tagged) : out; // a payload that itself uses the tag key is escaped, never mistaken for a value
}

export function decodeWire(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(decodeWire);
  const o = v as Record<string, unknown>;
  const t = o[TAG];
  if (typeof t === 'string' && 'v' in o && Object.keys(o).length === 2) {
    switch (t) {
      case 'D': return new Date(String(o.v));
      case 'B': return BigInt(String(o.v));
      case 'N': return new Prisma.Decimal(String(o.v));
      case 'X': return Buffer.from(String(o.v), 'base64');
      case 'O': return Object.fromEntries(Object.entries(o.v as object).map(([k, x]) => [k, decodeWire(x)]));
    }
  }
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, decodeWire(x)]));
}
