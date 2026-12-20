import { providerSpec, type Channel, type ChannelMode } from './provider-catalog';

/**
 * Go-live checklist per provider, generated from the catalogue (the vendor-specific steps) and the common sequence every channel follows. Items marked `auto` are evaluated by the ops
 * screen from live state (config valid, secret references resolve, runtime problems); the rest are human items with the evidence that closes them. Nothing here is ever "ticked" by an agent.
 */
export type CheckState = 'PASS' | 'FAIL' | 'PENDING' | 'NA';
export type SecretState = 'SET' | 'MISSING' | 'NO_BACKEND' | 'ERROR' | 'INVALID' | 'NOT_SET';
export interface ChecklistItem { id: string; phase: 'vendor' | 'secrets' | 'config' | 'verify' | 'launch' | 'rollback'; title: string; owner: 'founder' | 'vendor' | 'engineer' | 'ops'; evidence: string; auto?: 'config-valid' | 'secrets-resolve' | 'runtime-ready' | 'mode-live'; state: CheckState }
export interface ChecklistState { mode: ChannelMode; configProblems: string[]; secrets: Record<string, SecretState>; runtimeProblems: string[]; runtimeMode: 'mock' | 'real' | null }

export function goLiveChecklist(channel: Channel, providerId: string, st: ChecklistState): ChecklistItem[] {
  const spec = providerSpec(channel, providerId); if (!spec) return [];
  const secretFields = spec.fields.filter((x) => x.secret && x.required);
  const secretsOk = secretFields.every((x) => st.secrets[x.key] === 'SET');
  const anySecretBad = secretFields.some((x) => ['MISSING', 'ERROR', 'INVALID', 'NO_BACKEND'].includes(st.secrets[x.key] ?? ''));
  const items: ChecklistItem[] = [];
  const add = (i: Omit<ChecklistItem, 'state'> & { state?: CheckState }) => items.push({ state: 'PENDING', ...i });
  spec.vendorSteps.forEach((v, n) => add({ id: `vendor-${n + 1}`, phase: 'vendor', title: v.title, owner: v.owner, evidence: v.evidence }));
  spec.needsHuman.forEach((h) => add({ id: `needs-human-${h}`, phase: 'vendor', title: `Blocking human item ${h} in the integration go-live runbook is closed`, owner: 'founder', evidence: 'the runbook table row shows it done, with the date' }));
  for (const fs of secretFields) add({ id: `store-${fs.key}`, phase: 'secrets', title: `Store ${fs.key} in the secret store at /{product}/{env}/${fs.purpose} (AWS Secrets Manager on AWS, CSMS on Huawei); a human types the value, nobody pastes it into chat, a ticket or a file`, owner: 'founder', evidence: 'the reference resolves (the secrets-resolve item)' });
  add({ id: 'config-valid', phase: 'config', title: 'The environment document validates (modes allowed for this environment, required fields present, no inline secrets)', owner: 'engineer', evidence: 'ops screen: Configuration is green', auto: 'config-valid', state: st.configProblems.length ? 'FAIL' : 'PASS' });
  add({ id: 'secrets-resolve', phase: 'config', title: 'Every secret reference resolves in this environment (presence only, values never shown)', owner: 'engineer', evidence: 'ops screen: every secret shows SET', auto: 'secrets-resolve', state: st.mode === 'simulated' ? 'NA' : secretsOk ? 'PASS' : anySecretBad ? 'FAIL' : 'PENDING' });
  add({ id: 'runtime-ready', phase: 'config', title: 'The provider startup check passes with this configuration (no missing or invalid variable)', owner: 'engineer', evidence: '/health/providers shows ready for the channel', auto: 'runtime-ready', state: st.mode === 'simulated' ? 'NA' : st.runtimeProblems.length ? 'FAIL' : st.runtimeMode === 'real' ? 'PASS' : 'PENDING' });
  if (spec.webhook) add({ id: 'webhook-registered', phase: 'verify', title: `Register the callback ${spec.webhook.path} at the vendor: ${spec.webhook.register}. Signature: ${spec.webhook.scheme}`, owner: 'founder', evidence: 'the vendor console shows the endpoint verified; the first delivery or payment event arrives and is accepted' });
  if (channel === 'whatsapp_messages' || channel === 'whatsapp_bot') add({ id: 'templates-approved', phase: 'verify', title: 'Every WhatsApp template (EN and AR) is APPROVED by Meta; a template that is not approved is never sent', owner: 'ops', evidence: 'template registry on the ops screen: all APPROVED, none REJECTED or PAUSED' });
  add({ id: 'sandbox-test', phase: 'verify', title: channel === 'payments' ? 'Sandbox payment, refund and webhook end to end with the vendor test credentials; reconciliation shows no mismatch' : 'Safe test send in sandbox to an allow-listed internal recipient arrives (and the delivery status webhook is seen where the vendor has one)', owner: 'ops', evidence: channel === 'payments' ? 'payment CAPTURED, refund SETTLED, ledger balanced' : 'the test-send result on the ops screen plus the message on the device' });
  add({ id: 'dead-letter-drill', phase: 'verify', title: 'Failure drill: a deliberately failing send lands in the dead-letter list, retries with backoff, and can be requeued or discarded', owner: 'ops', evidence: 'dead-letter list shows the row and its decision' });
  if (channel !== 'payments') add({ id: 'consent-quiet-hours', phase: 'verify', title: 'Opt-in, opt-out and quiet hours checked: an opted-out recipient is skipped, a send inside quiet hours is deferred, marketing e-mail carries a one-click unsubscribe', owner: 'ops', evidence: 'engagement outcomes SKIPPED_OPTOUT and DEFERRED seen on test recipients' });
  add({ id: 'approval', phase: 'launch', title: 'Real mode approved in the Integrations Control Center (INTEGRATION_MODES, proposed by one super admin, approved by a second)', owner: 'founder', evidence: 'no REAL_NOT_APPROVED drift for this integration' });
  add({ id: 'mode-live', phase: 'launch', title: 'The production document sets mode live; the channel runs real', owner: 'founder', evidence: 'ops screen shows live and runtime real', auto: 'mode-live', state: st.mode === 'live' && st.runtimeMode === 'real' ? 'PASS' : 'PENDING' });
  add({ id: 'first-live', phase: 'launch', title: channel === 'payments' ? 'First live payment of the smallest amount by the founder, then refund it' : 'First live message to the founder, then watch delivery and error rates for a day', owner: 'founder', evidence: 'receipt or delivery status seen; no alarm' });
  add({ id: 'rollback', phase: 'rollback', title: 'Rollback rehearsed: set the channel mode to simulated and redeploy (or switch the control-center mode back to mock); no code change', owner: 'engineer', evidence: 'the channel returns to simulated within one deploy' });
  return items;
}
