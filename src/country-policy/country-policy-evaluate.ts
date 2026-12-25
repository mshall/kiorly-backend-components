import type { ActivationWindow, EvaluationContext, PolicyCore, PolicyEvaluation, PolicySet, Registry, VersionBundle } from './country-policy-core.port';

const ms = (s: string): number => Date.parse(s);
const inScope = (s: PolicySet, c: EvaluationContext): boolean => s.country === c.country
  && (s.legalEntityId === undefined || s.legalEntityId === c.legalEntityId) && (s.productCode === undefined || s.productCode === c.productCode) && (s.providerClass === undefined || s.providerClass === c.providerClass);
const specificity = (s: PolicySet): number => (s.legalEntityId ? 1 : 0) + (s.productCode ? 1 : 0) + (s.providerClass ? 1 : 0);
const inForce = (b: VersionBundle, t: string): boolean => ms(b.version.effectiveFrom) <= ms(t) && (b.version.effectiveTo === undefined || ms(t) < ms(b.version.effectiveTo));

/**
 * The shared core's `evaluate`, plus ONE store-level guard it does not have yet (reported to W493 as a core gap): a more specific set (legal entity, product, provider class) whose
 * version is in force but SUSPENDED (or lapsed) and holds a value this operation needs SHADOWS the country-wide set. The general value must never be applied to an entity that has its own
 * override just because the override is suspended. Everything else is the core's answer, unchanged.
 */
export function evaluateGuarded(core: PolicyCore, reg: Registry, sets: readonly PolicySet[], acts: readonly ActivationWindow[], c: EvaluationContext): PolicyEvaluation {
  const op = reg.operations[c.operation];
  if (op?.class === 'GATED' && op.keys.length > 0) {
    for (const s of sets.filter((x) => inScope(x, c) && specificity(x) > 0).sort((a, b) => specificity(b) - specificity(a))) {
      const shadowing = s.versions.some((b) => inForce(b, c.asOf) && core.effectiveStateAt(reg, b, c.asOf) === 'SUSPENDED' && b.version.params.some((p) => op.keys.includes(p.key) && p.value !== null && p.value !== undefined));
      if (shadowing) return core.evaluate(reg, [s], acts, c);
    }
  }
  return core.evaluate(reg, sets, acts, c);
}
