/**
 * CLOSE-018 — Executive Intelligence authoritative SaaS metrics from signed product billing reads.
 */
import { metricOk, metricUnavailable, type ExecMetric } from './executive-dashboard';
import type { AuthoritativeBillingAssembly } from './partner-read-contracts';

/**
 * CLOSE-018 — materialise authoritative billing metrics. Each key is either measured from signed product
 * rows or UNAVAILABLE with the assembly reason; never org_count × list_price, never a partial sum as total.
 */
export function pushAuthoritativeBillingMetrics(metrics: ExecMetric[], a: AuthoritativeBillingAssembly): void {
  const t = a.totals;
  const excluded = t.excludedVerticals.map((x) => `${x.vertical}:${x.reasonCode}`).join(', ');
  const limitation = `${a.limitations.join(' ')}${excluded ? ` Excluded: ${excluded}.` : ''}`;
  const ok = t.state === 'ok';
  const cur = t.currency ?? 'EGP';
  const money = (key: string, value: number | null, note: string) =>
    metrics.push(ok && value != null
      ? metricOk(key, 'business', value, { unit: 'minor', currency: cur, provenance: 'authoritative', revenueKind: 'contracted_authoritative', note, limitation })
      : metricUnavailable(key, 'business', t.reasonCode ?? 'UNAVAILABLE', { unit: 'minor', currency: cur, revenueKind: 'unavailable', limitation }));
  const count = (key: string, value: number | null, note: string) =>
    metrics.push(value != null && (ok || t.reasonCode === 'MIXED_CURRENCY')
      ? metricOk(key, 'business', value, { unit: 'count', provenance: 'authoritative', note, limitation })
      : metricUnavailable(key, 'business', t.reasonCode ?? 'UNAVAILABLE', { unit: 'count', limitation }));

  money('subscription.mrrContractedAuthoritativeMinor', t.contractedMrrMinor, a.formulas.contractedMrrMinor!);
  money('subscription.arrContractedAuthoritativeMinor', t.contractedArrMinor, a.formulas.contractedArrMinor!);
  count('subscription.activePaidCount', t.paidCount, a.formulas.paidCount!);
  count('orgs.paying', t.paidCount, a.formulas.paidCount!);
  count('subscription.trialCount', t.trialCount, a.formulas.trialCount!);
  money('financial.arpcMinor', t.arpcMinor, a.formulas.arpcMinor!);

  for (const v of a.verticals) {
    const key = `subscription.mrrContractedAuthoritativeByVertical.${v.vertical.toLowerCase()}`;
    const by = v.contractedMrrMinorByCurrency;
    const currencies = by ? Object.keys(by) : [];
    if (v.state === 'ok' && by && currencies.length <= 1) {
      metrics.push(metricOk(key, 'business', currencies.length ? by[currencies[0]!]! : 0, {
        unit: 'minor', currency: currencies[0] ?? cur, provenance: 'authoritative', revenueKind: 'contracted_authoritative',
        note: `${v.vertical}: ${v.paidCount} paid / ${v.trialCount} trialing; freshness ${v.freshness} @ ${v.fetchedAt}`,
        limitation: 'Signed product billing-projection rows (paid statuses only)',
      }));
    } else {
      metrics.push(metricUnavailable(key, 'business', v.reasonCode ?? (v.state === 'no_billing_sor' ? 'NO_SAAS_BILLING_SOR' : 'UNAVAILABLE'), {
        unit: 'minor', currency: cur, revenueKind: 'unavailable',
        limitation: v.state === 'no_billing_sor' ? 'Product has no SaaS billing SoR — excluded, not zero' : 'Signed product read unavailable — never shown as 0',
      }));
    }
  }

  // Clinic PA-05 recognized MRR = Clinic + Nurse paid contractual monthly-equivalent (same SoR, same formula).
  const clinic = a.verticals.filter((v) => v.vertical === 'CLINIC' || v.vertical === 'NURSING');
  const clinicOk = clinic.length === 2 && clinic.every((v) => v.state === 'ok');
  const clinicCurrencies = new Set(clinic.flatMap((v) => Object.keys(v.contractedMrrMinorByCurrency ?? {})));
  if (clinicOk && clinicCurrencies.size <= 1) {
    const c = [...clinicCurrencies][0];
    const value = clinic.reduce((s, v) => s + (c ? (v.contractedMrrMinorByCurrency?.[c] ?? 0) : 0), 0);
    metrics.push(metricOk('subscription.mrrRecognizedMinor', 'business', value, {
      unit: 'minor', currency: c ?? cur, provenance: 'authoritative', revenueKind: 'recognized',
      note: 'Clinic PA-05: Σ monthlyEquivalent(PlanPrice) for paid Clinic + Nurse subscriptions via the signed Clinic door',
      limitation: 'Clinic/Nurse only; other verticals are in subscription.mrrContractedAuthoritativeMinor',
    }));
  } else {
    metrics.push(metricUnavailable('subscription.mrrRecognizedMinor', 'business', clinic.find((v) => v.state !== 'ok')?.reasonCode ?? 'MIXED_CURRENCY', {
      unit: 'minor', currency: cur, revenueKind: 'unavailable',
      limitation: 'Clinic Subscription × PlanPrice via the signed Clinic billing door; unavailable when that door is unconfigured or failing',
    }));
  }
}
