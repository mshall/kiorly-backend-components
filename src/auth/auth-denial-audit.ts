/**
 * Best-effort audit of Control Center authorization denials (workspace / country).
 * Never includes patient identifiers or free-text clinical content — codes, paths, role names only.
 * Audit failure must not convert a deny into an allow.
 */
import type { PrismaService } from '../prisma/prisma.service';

const SAFE_DETAIL_KEYS = new Set([
  'workspace',
  'path',
  'class',
  'market',
  'allowed',
  'kiorlyMarket',
  'kiorlyMarket',
  'claimState',
  'claimError',
]);

export function sanitizeDenialDetail(detail: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!detail) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (!SAFE_DETAIL_KEYS.has(k)) continue;
    if (v == null) {
      out[k] = null;
      continue;
    }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = typeof v === 'string' ? v.slice(0, 128) : v;
      continue;
    }
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
      out[k] = v.map((x) => String(x).slice(0, 32)).slice(0, 20);
    }
  }
  return out;
}

export async function auditAuthDenial(
  prisma: PrismaService | undefined,
  input: {
    actor: string;
    code: 'FORBIDDEN_WORKSPACE' | 'FORBIDDEN_COUNTRY' | 'FORBIDDEN_ROLE' | 'FORBIDDEN_MIXED_ROLES' | 'FORBIDDEN_ASSIGNMENT_CLAIM';
    path?: string;
    roles?: readonly string[];
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  if (!prisma) return;
  try {
    await prisma.auditLog.create({
      data: {
        actor: String(input.actor).slice(0, 128),
        action: `auth.denied.${input.code}`,
        resource: 'control-center-auth',
        resourceId: input.path ? String(input.path).slice(0, 128) : undefined,
        metadata: {
          code: input.code,
          path: input.path ?? null,
          roles: (input.roles ?? []).map(String).slice(0, 20),
          ...sanitizeDenialDetail(input.detail),
        } as object,
      },
    });
  } catch {
    // Denial still stands; do not rethrow.
  }
}
