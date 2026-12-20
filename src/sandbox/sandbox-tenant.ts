/**
 * V5-03 prospect sandbox tenant (server side). Pure, no I/O. One isolated, resumable SYNTHETIC tenant per prospect:
 * server-authoritative quotas and TTL, demo personas only, delivery and real payments hard-off, and a conversion preview
 * that can only ever carry the allowlisted join configuration (never picks, people, receipts or ids).
 */
export const SANDBOX_TTL_MS = 24 * 60 * 60 * 1000;
export const SANDBOX_MAX_STEPS = 48;
export const SANDBOX_MAX_RESETS = 24;
export const SANDBOX_MAX_PICKS_PER_SECTOR = 12;

export const SECTORS = ['clinic', 'dental', 'nursing', 'pharmacy', 'lab', 'radiology'] as const;
export type Sector = (typeof SECTORS)[number];
export const PERSONAS = ['reception', 'clinician', 'pharmacist', 'lab_tech', 'imaging', 'nurse', 'owner'] as const;
export type Persona = (typeof PERSONAS)[number];

/** The only fields that may leave the sandbox when a prospect converts. */
export const CONVERSION_ALLOWLIST = ['module', 'type', 'product'] as const;
export type ConversionConfig = Record<(typeof CONVERSION_ALLOWLIST)[number], string>;
/** Join configuration per sector (the same table the Business site uses for its "request a full trial" link). */
export const SECTOR_JOIN: Record<Sector, ConversionConfig> = {
  clinic: { module: 'CLINIC', type: 'CLINIC', product: 'clinic' },
  dental: { module: 'DENTAL', type: 'DENTAL', product: 'dental' },
  nursing: { module: 'NURSE', type: 'NURSING', product: 'nurse' },
  pharmacy: { module: 'PHARMACY', type: 'PHARMACY', product: 'pharmacy' },
  lab: { module: 'LAB', type: 'LAB', product: 'lab' },
  radiology: { module: 'RADIOLOGY', type: 'RADIOLOGY', product: 'radiology' },
};

export interface SandboxTenant {
  id: string; // SYN-TENANT-…
  persona: Persona;
  sectors: Partial<Record<Sector, string[]>>;
  stepsUsed: number;
  resetsUsed: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  flags: { externalDeliveryEnabled: false; realPaymentsEnabled: false };
}

export const OPTION_ID = /^[a-z0-9_-]{1,40}$/i;
export const isSector = (x: unknown): x is Sector => typeof x === 'string' && (SECTORS as readonly string[]).includes(x);
export const isPersona = (x: unknown): x is Persona => typeof x === 'string' && (PERSONAS as readonly string[]).includes(x);

export function newTenant(now: Date, rand: string): SandboxTenant {
  return {
    id: `SYN-TENANT-${rand}`, persona: 'owner', sectors: {}, stepsUsed: 0, resetsUsed: 0,
    createdAt: now.toISOString(), updatedAt: now.toISOString(), expiresAt: new Date(now.getTime() + SANDBOX_TTL_MS).toISOString(),
    flags: { externalDeliveryEnabled: false, realPaymentsEnabled: false },
  };
}
export const isExpired = (t: Pick<SandboxTenant, 'expiresAt'>, now: Date): boolean => Date.parse(t.expiresAt) <= now.getTime();
export const remaining = (t: SandboxTenant) => ({ steps: Math.max(0, SANDBOX_MAX_STEPS - t.stepsUsed), resets: Math.max(0, SANDBOX_MAX_RESETS - t.resetsUsed) });

export type Refusal = 'EXPIRED' | 'BAD_SECTOR' | 'BAD_PICKS' | 'STEP_QUOTA' | 'RESET_QUOTA' | 'BAD_PERSONA';
export type Outcome = { ok: true; tenant: SandboxTenant } | { ok: false; reason: Refusal };

/** Sets the picks of one sector. Growth counts steps against the quota; shrinking is free. */
export function applyPicks(t: SandboxTenant, sector: unknown, picks: unknown, now: Date): Outcome {
  if (isExpired(t, now)) return { ok: false, reason: 'EXPIRED' };
  if (!isSector(sector)) return { ok: false, reason: 'BAD_SECTOR' };
  if (!Array.isArray(picks) || picks.length > SANDBOX_MAX_PICKS_PER_SECTOR || picks.some((p) => typeof p !== 'string' || !OPTION_ID.test(p))) return { ok: false, reason: 'BAD_PICKS' };
  const next = [...new Set(picks as string[])];
  const grew = Math.max(0, next.length - (t.sectors[sector]?.length ?? 0));
  if (t.stepsUsed + grew > SANDBOX_MAX_STEPS) return { ok: false, reason: 'STEP_QUOTA' };
  return { ok: true, tenant: { ...t, sectors: { ...t.sectors, [sector]: next }, stepsUsed: t.stepsUsed + grew, updatedAt: now.toISOString() } };
}
export function applyPersona(t: SandboxTenant, persona: unknown, now: Date): Outcome {
  if (isExpired(t, now)) return { ok: false, reason: 'EXPIRED' };
  if (!isPersona(persona)) return { ok: false, reason: 'BAD_PERSONA' };
  return { ok: true, tenant: { ...t, persona, updatedAt: now.toISOString() } };
}
/** Reset wipes every sector fixture, keeps the tenant until its TTL and counts against the reset quota. */
export function applyReset(t: SandboxTenant, now: Date): Outcome {
  if (isExpired(t, now)) return { ok: false, reason: 'EXPIRED' };
  if (t.resetsUsed >= SANDBOX_MAX_RESETS) return { ok: false, reason: 'RESET_QUOTA' };
  return { ok: true, tenant: { ...t, sectors: {}, resetsUsed: t.resetsUsed + 1, updatedAt: now.toISOString() } };
}

/** What a conversion would copy: allowlisted join configuration of the sectors the prospect worked in, nothing else. */
export function conversionPreview(t: SandboxTenant): { copied: ConversionConfig[]; notCopied: string[] } {
  const worked = SECTORS.filter((s) => (t.sectors[s]?.length ?? 0) > 0);
  const sectors = worked.length ? worked : [];
  return { copied: sectors.map((s) => ({ module: SECTOR_JOIN[s].module, type: SECTOR_JOIN[s].type, product: SECTOR_JOIN[s].product })), notCopied: ['picks', 'people', 'appointments', 'receipts', 'payments', 'persona', 'tenant id'] };
}

/** Defensive read of a stored row: anything damaged is treated as absent. */
export function readTenant(raw: unknown): SandboxTenant | null {
  const j = raw as Partial<SandboxTenant> | null;
  if (!j || typeof j !== 'object' || typeof j.id !== 'string' || !/^SYN-TENANT-[a-z0-9-]+$/i.test(j.id) || !isPersona(j.persona)) return null;
  if (typeof j.expiresAt !== 'string' || typeof j.createdAt !== 'string' || typeof j.updatedAt !== 'string') return null;
  const sectors: SandboxTenant['sectors'] = {};
  for (const s of SECTORS) { const p = (j.sectors as Record<string, unknown> | undefined)?.[s]; if (Array.isArray(p)) sectors[s] = p.filter((x): x is string => typeof x === 'string' && OPTION_ID.test(x)).slice(0, SANDBOX_MAX_PICKS_PER_SECTOR); }
  const n = (x: unknown, max: number) => Math.max(0, Math.min(max, Math.trunc(Number(x) || 0)));
  return { id: j.id, persona: j.persona, sectors, stepsUsed: n(j.stepsUsed, SANDBOX_MAX_STEPS), resetsUsed: n(j.resetsUsed, SANDBOX_MAX_RESETS), createdAt: j.createdAt, updatedAt: j.updatedAt, expiresAt: j.expiresAt, flags: { externalDeliveryEnabled: false, realPaymentsEnabled: false } };
}
