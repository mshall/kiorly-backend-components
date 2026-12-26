import { FLAG_CATALOGUE, KIORLY_OWN_FLAGS, KUXF_KILL_SWITCH_FLAGS } from './flag-catalogue';
import type { EvalContext, EvalResult } from './flag-evaluator';

/** The flag read surface `effectiveFlags` needs (both `FlagsService` and `SnapshotFlagsService` have it). */
export interface EffectiveFlagsSource {
  evaluate(key: string, ctx?: EvalContext): Promise<EvalResult>;
  currentVersion(): Promise<number>;
}

/** Effective state of every Kiorly-own flag for web and mobile clients (`GET flags/effective`). One body for the owner controller and the snapshot read path. */
export async function effectiveFlags(flags: EffectiveFlagsSource, market = 'EG') {
  const out: Record<string, { enabled: boolean; reason: string; scope?: string }> = {};
  for (const f of FLAG_CATALOGUE.filter((x) => KIORLY_OWN_FLAGS.includes(x.key) || KUXF_KILL_SWITCH_FLAGS.includes(x.key))) {
    const r = await flags.evaluate(f.key, { market });
    out[f.key] = { enabled: r.effective, reason: r.reason, scope: r.scope };
  }
  return { market: market.toUpperCase(), version: await flags.currentVersion(), flags: out };
}
